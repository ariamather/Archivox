$ErrorActionPreference = 'Stop'

function Invoke-Step([scriptblock] $Command) {
    & $Command
    if ($LASTEXITCODE -ne 0) {
        throw "Command failed with exit code $LASTEXITCODE while running $Command"
    }
}

$repository = Resolve-Path (Join-Path $PSScriptRoot '../..')
$target = 'x86_64-pc-windows-msvc'
$targetDirectory = Join-Path $PSScriptRoot 'src-tauri/target'
$priorTargetDirectory = $env:CARGO_TARGET_DIR
$priorEncodedRustFlags = $env:CARGO_ENCODED_RUSTFLAGS
$env:CARGO_TARGET_DIR = $targetDirectory
$runtime = Join-Path $targetDirectory 'relay-runtime'
$nodeRelease = 'node-v24.22.3-win-x64'
$nodeSha256 = 'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f'

Push-Location $repository
try {
    [void](New-Item -ItemType Directory -Force -Path $runtime)
    $archive = Join-Path $runtime "$nodeRelease.zip"
    if (!(Test-Path -LiteralPath $archive) -or (Get-FileHash $archive).Hash -ne $nodeSha256) {
        Invoke-WebRequest "https://nodejs.org/dist/v24.22.3/$nodeRelease.zip" -OutFile $archive -UseBasicParsing
    }
    if ((Get-FileHash $archive).Hash -ne $nodeSha256) {
        throw 'The Windows Node.js runtime failed SHA-256 verification.'
    }
    Invoke-Step { tar.exe -xf $archive -C $runtime "$nodeRelease/node.exe" "$nodeRelease/LICENSE" }
    Copy-Item (Join-Path $runtime "$nodeRelease/node.exe") (Join-Path $runtime "archivox-node-$target.exe") -Force
    $configuration = @{
        bundle = @{
            externalBin = @('target/relay-runtime/archivox-node')
            resources = @{ "target/relay-runtime/$nodeRelease/LICENSE" = 'licenses/node-LICENSE.txt' }
        }
    } | ConvertTo-Json -Depth 4
    $configurationPath = Join-Path $runtime 'bundle.windows.json'
    [IO.File]::WriteAllText($configurationPath, $configuration, [Text.UTF8Encoding]::new($false))
    Invoke-Step { pnpm install --frozen-lockfile }
    Invoke-Step { pnpm typecheck }
    Invoke-Step { pnpm test }
    Invoke-Step { pnpm build }
    Invoke-Step { cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --target $target --features custom-protocol }

    # Cargo's unit separator keeps each remap argument intact across spaces in Windows paths.
    $separator = [char]31
    $flags = @()
    if ($priorEncodedRustFlags) { $flags += $priorEncodedRustFlags.Split($separator) }
    elseif ($env:RUSTFLAGS) { $flags += $env:RUSTFLAGS.Trim() -split '\s+' }
    $cargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $env:USERPROFILE '.cargo' }
    $sysroot = & rustc --print sysroot
    if ($LASTEXITCODE -ne 0) { throw 'Unable to locate the Rust toolchain.' }
    $flags += "--remap-path-prefix=$($repository.Path)=/archivox"
    $flags += "--remap-path-prefix=$((Resolve-Path $cargoHome).Path)=/cargo"
    $flags += "--remap-path-prefix=$sysroot=/rust"
    $flags += "--remap-path-prefix=$([IO.Path]::GetFullPath($targetDirectory))=/target"
    $env:CARGO_ENCODED_RUSTFLAGS = $flags -join $separator
    Push-Location $PSScriptRoot
    try {
        Invoke-Step { pnpm dlx '@tauri-apps/cli@2.12.6' build --config $configurationPath --target $target --bundles nsis --ci '--' '--locked' }
    } finally {
        Pop-Location
    }

    $release = Join-Path $targetDirectory "$target/release"
    $tauri = Get-Content (Join-Path $PSScriptRoot 'src-tauri/tauri.conf.json') -Raw | ConvertFrom-Json
    $version = $tauri.version
    $installer = Join-Path $release "bundle/nsis/Archivox_${version}_x64-setup.exe"
    if (!(Test-Path -LiteralPath $installer -PathType Leaf)) {
        throw 'No NSIS installer was produced.'
    }
    $portable = Join-Path $release "bundle/Archivox_${version}_x64-portable.zip"
    $entries = @('voxel-studio-desktop.exe', 'archivox-node.exe', 'licenses/node-LICENSE.txt')
    foreach ($resource in $tauri.bundle.resources.psobject.Properties) {
        $source = Join-Path (Join-Path $PSScriptRoot 'src-tauri') $resource.Name
        if ((Get-Item -LiteralPath $source).PSIsContainer) {
            $base = (Get-Item -LiteralPath $source).FullName.TrimEnd('\')
            $entries += Get-ChildItem -LiteralPath $source -File -Recurse | ForEach-Object {
                Join-Path $resource.Value $_.FullName.Substring($base.Length + 1)
            }
        } else {
            $entries += $resource.Value
        }
    }
    foreach ($required in $entries) {
        if (!(Test-Path -LiteralPath (Join-Path $release $required))) { throw "Missing packaged resource: $required" }
    }
    Invoke-Step { tar.exe -a -cf $portable -C $release @entries }
    Get-FileHash -Algorithm SHA256 $installer, $portable | Format-List
} finally {
    Pop-Location
    $env:CARGO_TARGET_DIR = $priorTargetDirectory
    $env:CARGO_ENCODED_RUSTFLAGS = $priorEncodedRustFlags
}
