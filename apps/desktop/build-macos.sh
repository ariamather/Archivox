#!/bin/sh
set -eu

cd "$(dirname "$0")"
case "$(uname -sm)" in
    'Darwin arm64') ;;
    *) echo 'The macOS release script requires an Apple Silicon Mac.' >&2; exit 1 ;;
esac

# Pin the official standalone runtime, including its third-party license notices.
# Only the release bundle needs this sidecar. Debug builds can use the developer's Node.
stage=src-tauri/target/relay-runtime
archive=$stage/node-v24.22.3-darwin-arm64.tar.gz
sha=ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd
mkdir -p "$stage"
verify_archive() {
    printf '%s  %s\n' "$sha" "$archive" | shasum -a 256 -c - >/dev/null
}
if ! [ -f "$archive" ] || ! verify_archive; then
    curl -fL --retry 3 "https://nodejs.org/dist/v24.22.3/node-v24.22.3-darwin-arm64.tar.gz" -o "$archive"
    verify_archive
fi
tar -xzf "$archive" -C "$stage" node-v24.22.3-darwin-arm64/bin/node node-v24.22.3-darwin-arm64/LICENSE
cp "$stage/node-v24.22.3-darwin-arm64/bin/node" "$stage/archivox-node-aarch64-apple-darwin"
# Cargo's encoded form keeps a path containing spaces in a single rustc argument.
# An existing encoded flag list takes precedence over RUSTFLAGS, just as in Cargo.
CARGO_ENCODED_RUSTFLAGS="$(node --input-type=module -e '
    import { realpathSync } from "node:fs";
    import { resolve } from "node:path";
    import { homedir } from "node:os";
    const env = process.env;
    const sep = "\x1f";
    const flags = env.CARGO_ENCODED_RUSTFLAGS !== undefined
        ? env.CARGO_ENCODED_RUSTFLAGS.split(sep).filter(Boolean)
        : (env.RUSTFLAGS || "").split(/\s+/).filter(Boolean);
    const paths = new Map();
    for (const [path, label] of [
        [resolve("../.."), "archivox"],
        [env.CARGO_HOME || resolve(homedir(), ".cargo"), "cargo"],
        [env.RUSTUP_HOME || resolve(homedir(), ".rustup"), "rustup"],
        [env.CARGO_TARGET_DIR || resolve("src-tauri/target"), "target"],
        [env.TMPDIR, "tmp"],
    ]) {
        if (!path) continue;
        paths.set(resolve(path), label);
        try { paths.set(realpathSync(path), label); } catch { /* A new target may not exist yet. */ }
    }
    for (const [path, label] of [...paths].sort(([a], [b]) => a.length - b.length)) {
        flags.push(`--remap-path-prefix=${path}=/${label}`);
    }
    process.stdout.write(flags.join(sep));
')"
export CARGO_ENCODED_RUSTFLAGS
export APPLE_SIGNING_IDENTITY="${APPLE_SIGNING_IDENTITY:--}"
pnpm dlx '@tauri-apps/cli@2.12.6' build --bundles app,dmg --ci \
    --config '{"bundle":{"externalBin":["target/relay-runtime/archivox-node"],"resources":{"target/relay-runtime/node-v24.22.3-darwin-arm64/LICENSE":"licenses/node-LICENSE.txt"}}}' \
    -- --locked
