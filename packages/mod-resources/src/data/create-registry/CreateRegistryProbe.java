package voxelregistry.probe;
import java.lang.reflect.Method;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.TreeMap;
import java.util.TreeSet;

import com.google.gson.GsonBuilder;
import net.minecraftforge.fml.common.Mod;
import net.minecraftforge.fml.event.lifecycle.FMLCommonSetupEvent;
import net.minecraftforge.fml.javafmlmod.FMLJavaModLoadingContext;

/** Runs once at Forge common setup in an isolated, worldless 1.20.1 instance. */
@Mod("voxelregistryprobe")
public final class CreateRegistryProbe {
    public CreateRegistryProbe() {
        FMLJavaModLoadingContext.get().getModEventBus().addListener(this::dump);
    }

    private void dump(FMLCommonSetupEvent event) {
        event.enqueueWork(() -> {
            try {
                String output = System.getProperty("voxel.registry.output");
                if (output == null) throw new IllegalStateException("Missing voxel.registry.output");
                Class<?> forgeRegistries = Class.forName("net.minecraftforge.registries.ForgeRegistries");
                Object registry = forgeRegistries.getField("BLOCKS").get(null);
                Class<?> registryType = Class.forName("net.minecraftforge.registries.IForgeRegistry");
                Class<?> location = Class.forName("net.minecraft.resources.ResourceLocation");
                Method lookup = registryType.getMethod("getValue", location);

                // Names below are the Forge 1.20.1 SRG names from MCPConfig
                // 1.20.1-20230612.114412. The readable names document their
                // correspondence to the Mojang 1.20.1 mappings.
                Class<?> block = Class.forName("net.minecraft.world.level.block.Block");
                Method definition = block.getMethod("m_49965_"); // getStateDefinition
                Method defaultState = block.getMethod("m_49966_"); // defaultBlockState
                Class<?> stateDefinition = Class.forName("net.minecraft.world.level.block.state.StateDefinition");
                Method properties = stateDefinition.getMethod("m_61092_"); // getProperties
                Class<?> stateHolder = Class.forName("net.minecraft.world.level.block.state.StateHolder");
                Method defaults = stateHolder.getMethod("m_61148_"); // getValues
                Class<?> property = Class.forName("net.minecraft.world.level.block.state.properties.Property");
                Method name = property.getMethod("m_61708_"); // getName()
                Method values = property.getMethod("m_6908_"); // getPossibleValues
                Method serialize = property.getMethod("m_6940_", Comparable.class); // getName(value)

                var blocks = new TreeMap<String, Object>();
                for (Object key : (Collection<?>) registryType.getMethod("getKeys").invoke(registry)) {
                    String id = key.toString();
                    if (!id.startsWith("create:")) continue;
                    Object value = lookup.invoke(registry, key);
                    var stateValues = new TreeMap<String, Object>();
                    var defaultValues = new TreeMap<String, String>();
                    Map<?, ?> current = (Map<?, ?>) defaults.invoke(defaultState.invoke(value));
                    for (Object field : (Collection<?>) properties.invoke(definition.invoke(value))) {
                        String propertyName = (String) name.invoke(field);
                        var options = new TreeSet<String>();
                        for (Object option : (Collection<?>) values.invoke(field)) {
                            options.add((String) serialize.invoke(field, option));
                        }
                        String defaultValue = (String) serialize.invoke(field, current.get(field));
                        if (!options.contains(defaultValue)) throw new IllegalStateException(id + "/" + propertyName);
                        stateValues.put(propertyName, new ArrayList<>(options));
                        defaultValues.put(propertyName, defaultValue);
                    }
                    var fields = new LinkedHashMap<String, Object>();
                    fields.put("states", stateValues);
                    fields.put("defaults", defaultValues);
                    blocks.put(id, fields);
                }
                if (blocks.isEmpty()) throw new IllegalStateException("Create registered no blocks");
                Files.writeString(Path.of(output), new GsonBuilder().setPrettyPrinting().create().toJson(blocks) + "\n");
                System.out.println("Registry probe wrote " + blocks.size() + " Create block definitions");
                System.exit(0);
            } catch (ReflectiveOperationException | java.io.IOException | RuntimeException failure) {
                failure.printStackTrace();
                System.exit(1);
            }
        });
    }
}
