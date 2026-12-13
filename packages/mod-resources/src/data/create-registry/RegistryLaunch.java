package voxelregistry.launch;

import cpw.mods.modlauncher.api.ServiceRunner;
import net.minecraftforge.fml.loading.targets.ForgeServerLaunchHandler;

/** Loads Forge registries with the server distribution without starting a Minecraft world. */
public final class RegistryLaunch extends ForgeServerLaunchHandler {
    @Override
    public String name() {
        return "forgeregistry";
    }

    @Override
    protected ServiceRunner makeService(String[] args, ModuleLayer layer) {
        return () -> {
            ClassLoader minecraft = layer.findLoader("minecraft");
            Class.forName("net.minecraft.SharedConstants", true, minecraft).getMethod("m_142977_").invoke(null);
            Class.forName("net.minecraft.server.Bootstrap", true, minecraft).getMethod("m_135870_").invoke(null);
            Class.forName("net.minecraftforge.server.loading.ServerModLoader", true, minecraft).getMethod("load").invoke(null);
            throw new IllegalStateException("Registry probe did not produce its file");
        };
    }
}
