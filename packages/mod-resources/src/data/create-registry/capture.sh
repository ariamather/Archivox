#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 3 ]; then
  echo "Usage: capture.sh FORGE_INSTALLER.jar CREATE.jar OUTPUT_DIRECTORY" >&2
  exit 2
fi
absolute_file() { (cd "$(dirname "$1")" && printf '%s/%s\n' "$PWD" "$(basename "$1")"); }
probe_source=$(cd "$(dirname "$0")" && pwd)
installer=$(absolute_file "$1")
create_jar=$(absolute_file "$2")
node --input-type=module - "$installer" "$create_jar" <<'JS'
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
const expected = [
  "d615397a6b2f1e99d4b454e2db2b4ca2e94be91d5e0243c8c7e023d965db39e7",
  "6fbb910c367dbce8e4fc7e5bf64b6edd4de980906ed00af8e47e4af843c0d9b0",
];
for (const [index, file] of process.argv.slice(2).entries()) {
  const hash = createHash("sha256").update(readFileSync(file)).digest("hex");
  if (hash !== expected[index]) throw new Error(index === 0 ? "Unexpected Forge installer." : "Unexpected Create JAR.");
}
JS
mkdir -p "$3"
output=$(cd "$3" && pwd)
scratch=$(mktemp -d "${TMPDIR:-/tmp}/voxel-create-registry.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
mkdir -p "$scratch/forge"
cd "$scratch/forge"
java -jar "$installer" --installServer
args=libraries/net/minecraftforge/forge/1.20.1-47.4.28/unix_args.txt
test -f "$args"
mkdir -p mods "$scratch/probe/META-INF" "$scratch/launcher/META-INF/services"
cp "$create_jar" mods/
cp "$probe_source/mods.toml" "$scratch/probe/META-INF/"
printf '%s\n' voxelregistry.launch.RegistryLaunch > "$scratch/launcher/META-INF/services/cpw.mods.modlauncher.api.ILaunchHandlerService"
classpath=$(find "$PWD/libraries" -name '*.jar' -type f | paste -sd ':' -)
javac -proc:none --release 17 -cp "$classpath" -d "$scratch/probe" "$probe_source/CreateRegistryProbe.java"
javac -proc:none --release 17 -cp "$classpath" -d "$scratch/launcher" "$probe_source/RegistryLaunch.java"
jar --create --file mods/voxel-registry-probe.jar -C "$scratch/probe" .
jar --create --file voxel-registry-launch.jar -C "$scratch/launcher" .
sed -e '/^-DlegacyClassPath=/s/$/:voxel-registry-launch.jar/' \
  -e 's/^--launchTarget forgeserver$/--launchTarget forgeregistry/' "$args" > probe-args.txt
java -Xmx2300m "-Dvoxel.registry.output=$output/registry.json" @probe-args.txt 2>&1 | tee "$output/forge-probe.log"
node "$probe_source/measure-create-assets.mjs" "$create_jar" "$output/registry.json" "$output"
