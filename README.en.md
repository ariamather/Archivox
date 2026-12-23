<div align="center">

# Archivox

**An engineering-grade Minecraft building & world workbench for AI agents.**

[简体中文](README.md) · **English**

[![Latest Release](https://img.shields.io/github/v/release/ariamather/Archivox?label=Release&color=2563eb)](https://github.com/ariamather/Archivox/releases/latest)
[![License](https://img.shields.io/badge/License-Apache_2.0-16a34a.svg)](LICENSE)
[![Target Game](https://img.shields.io/badge/Minecraft-Java_1.20.1-f59e0b.svg)](#format-support--compatibility)
[![GitHub Stars](https://img.shields.io/github/stars/ariamather/Archivox?style=flat)](https://github.com/ariamather/Archivox)

Connect **Claude Code, Codex, Antigravity**, or any MCP-compatible coding agent. Go from a prompt to **inspected, repairable builds and multi-unit Minecraft worlds**—backed by local MCP, procedural geometry primitives, explicit workflows, and streaming world export.

[Download Latest Release](https://github.com/ariamather/Archivox/releases/latest) · [Quick Start](#quick-start) · [Showcase](#showcase) · [Core Capabilities](#core-capabilities) · [FAQ & Community](#faq--community)

</div>

[![Lost Veins: 1024×1024 multi-unit .voxelsite world exported directly to Minecraft Java 1.20.1](assets/hero-lost-veins.webp)](https://github.com/ariamather/Archivox/releases/download/v2.1.0/Archivox-Story-96s.mp4)

<p align="center">
  <sub><b><em>Lost Veins</em></b> — assembled in Archivox as a multi-unit <code>.voxelsite</code> and exported directly to vanilla Minecraft Java 1.20.1 (<code>1024 × 1024</code>, ~15.2M edited cells, 10 independently editable units, zero mods required; captured with shaders). <a href="https://github.com/ariamather/Archivox/releases/download/v2.1.0/Archivox-Story-96s.mp4">Watch 96s 1080p release film ↗</a></sub>
</p>

---

## Quick Start

### 1. Download & Install

Grab the package for your platform from [GitHub Releases](https://github.com/ariamather/Archivox/releases/latest) (the **desktop app** is recommended for its built-in local MCP relay and native SQLite project store):

| Platform | Package | Notes |
| --- | --- | --- |
| **macOS (Apple Silicon)** | `Archivox_2.1.0_aarch64.dmg` | Verify `SHA256SUMS`, mount the disk image, and drag to Applications. |
| **Windows (x64 Installer)** | `Archivox_2.1.0_x64-setup.exe` | Standard installer with bundled local MCP relay. |
| **Windows (x64 Portable)** | `Archivox_2.1.0_x64-portable.zip` | Extract and run without installation. |
| **Web (Self-Hosted)** | `candidate-web.zip` | Static bundle or local server (`http://127.0.0.1:4194/` by default). |

<details>
<summary>Checksum verification & OS security notices (macOS / Windows SmartScreen)</summary>

- Always verify downloads against `SHA256SUMS` from the same release. Stop immediately if the checksum mismatches or the OS reports a damaged archive.
- **macOS**: Desktop builds are not yet Apple-notarized. If Gatekeeper blocks first launch, follow [Apple's official guide for opening apps safely](https://support.apple.com/en-us/102445).
- **Windows**: If SmartScreen warns about an unknown publisher, confirm `SHA256SUMS` matches and click **Run anyway**.

</details>

### 2. Connect Your AI Agent in One Command

> 📹 **[Watch the new hands-on tutorial (1080p)](assets/archivox-tutorial-v2.mp4)**

Launch the Archivox desktop app, open any project, and confirm **Local MCP Ready** (`http://127.0.0.1:4189/mcp`, no static auth headers needed) under **Agent → Local MCP**. Then register it in your client:

```bash
# Claude Code
claude mcp add --transport http archivox http://127.0.0.1:4189/mcp

# Codex CLI
codex mcp add archivox --url http://127.0.0.1:4189/mcp
```

<details>
<summary><b>Google Antigravity & other Streamable HTTP MCP clients</b></summary>

**Google Antigravity** (add under `mcpServers` in your MCP config):

```json
{
  "mcpServers": {
    "archivox": {
      "serverUrl": "http://127.0.0.1:4189/mcp"
    }
  }
}
```

**Other Streamable HTTP clients** (Cursor, Windsurf, OpenCode, etc.):
- Select **Streamable HTTP** transport and paste the `/mcp` URL shown in the Studio panel (`http://127.0.0.1:4189/mcp` on desktop, `http://127.0.0.1:4194/mcp` for local Web service).
- If upgrading from an earlier version, remove any legacy static `Authorization` header.
- Reload your client config and ask the agent to call `scene_state` to verify the active project name and bounds. Click **Pause Local MCP** in Studio anytime to suspend local access.

</details>

### 3. Try These Prompts Right Away

| Use Case | Copy-Paste Prompt |
| --- | --- |
| **Scoped Local Edit** | `Only edit the wall I selected. Inspect the front view first, preview a stone-framed arched window centered on the wall with the changed block count, and wait for my approval before committing.` |
| **Workflow Build** | `Use a workflow to build a two-story waterside workshop on this plot: stone foundation, gable timber roof, and a walkable interior staircase to an upper terrace. Complete and inspect the shell for structure and walkability before starting the interior.` |
| **Multi-Unit Site Assembly** | `List my local Sites, create a new Site named Harbor, place the current project as the anchor unit, commit the layout, and focus into that unit for detailed work.` |

---

## Inside the Workbench

![Archivox desktop workbench screenshot showing a 400 × 240 × 160 (417,239-block) cyberpunk district with write-scope guards and Local MCP panel on the right](assets/studio-workbench.jpg)

<p align="center">
  <sub>Inspect and edit a <code>400 × 240 × 160</code> (417,239-block) skyline live in Archivox Studio—switch between Build, Workflow Canvas, Project Library, and Site Assembly along the top bar while controlling write-scope locks and Local MCP (<code>http://127.0.0.1:4189/mcp</code>) on the right.</sub>
</p>

---

## Showcase

### 1. From Single Structures to Full Worlds: *Lost Veins*

> **Scale**: `1024 × 1024` (4,096 chunks) · **~15.2M edited cells** · **10 independent `.voxelproj` units** · **Vanilla Minecraft Java 1.20.1 (zero mods)**

Split into a jetty, watergate, rift-pool sanctuary (959k blocks), root grotto (1.24M blocks), sky bridges (388k blocks), source sanctum (1.38M blocks), and four directional connectors—assembled in one `.voxelsite`, checked for cross-zone walkability, and streamed directly into a playable Java 1.20.1 world. Any unit can be focused and edited independently without disturbing its neighbors.

| Aqueducts & Canopy | Crystal Court | Root Grotto | Moonlit Arches |
| --- | --- | --- | --- |
| ![Aqueducts and canopy](assets/lost-veins-aqueduct.webp) | ![Crystal court](assets/lost-veins-court.webp) | ![Root grotto](assets/lost-veins-grotto.webp) | ![Moonlit arches](assets/lost-veins-moon.webp) |

[Watch 96s 1080p Release Film](https://github.com/ariamather/Archivox/releases/download/v2.1.0/Archivox-Story-96s.mp4) · [Download Site Archive (`LostVeins-v8-Studio.voxelsite`)](https://github.com/ariamather/Archivox/releases/download/v2.1.0/LostVeins-v8-Studio.voxelsite) · [Download Playable Java 1.20.1 World (`Brook-Play.zip`)](https://github.com/ariamather/Archivox/releases/download/v2.1.0/Brook-Play.zip)

> **World install note**: Extract `Brook-Play.zip`, then extract `Stillmoon-Brook-Java-1.20.1.zip` inside it and copy the `Stillmoon-Brook` folder (directly containing `level.dat`) into your Java 1.20.1 instance's `saves/` directory (`saves/Stillmoon-Brook/level.dat`). Optional shader patch files are documented in the outer `README.md`.

### 2. Beyond Static Architecture: Working Machines & Physics Contraptions

With exact block states, orientations, and programmatic validation, agents can also engineer functional industrial plants and physics-driven contraptions that actually run in-game:

| Xiete-01 · Single-Chunk Dead Bush Factory | Piper · Pure-Physics Robotic Arm | HALO 04 · Quad-Boiler Power Plant |
| --- | --- | --- |
| ![Single-chunk factory running in-game](assets/create-deadbush.gif) | ![Piper pure-physics robotic arm pick-and-place animation](assets/create-piper-arm.gif) | ![HALO 04 steam power plant turbine hall animation](assets/create-halo04.gif) |
| `16 × 16 × 16` single chunk, 2,374 blocks, 277 machines, `360,960 SU`, zero creative blocks—benchmarked at **3,000+ dead bushes/hour**. | Multi-joint arm clamping, lifting, rotating 90°, and releasing an oak crate onto the target station—pure physics end to end. | Four max-level LVL 18 boilers × 72 steam engines delivering **`1,179,648 SU @ 64 RPM`** inside a finished modern turbine hall. |

> **Note**: The three Create 6.0.10 / Aeronautics GIFs above come from an experimental **Minecraft 1.21.1** pipeline built on the Archivox toolchain. The public Archivox workbench targets **Minecraft Java 1.20.1** with native vanilla and Create / Copycats+ resource support.

---

## Why Not Just Ask an LLM for `/setblock`?

| Dimension | Raw Vanilla Commands / `.mcfunction` | Archivox + Agent Workbench |
| --- | --- | --- |
| **Geometry** | Manual coordinate math; arches and roofs break easily | Built-in `scoped_v2` procedural primitives (arches, catenaries, lofts, roof fields, walkable stairs, surface scattering) |
| **Quality & Repair** | One-shot blind writes; floating blocks & blocked paths slip through | Automated structure, clearance & walkability checks + candidate preview + per-part repair + atomic undo |
| **Scale & Composition** | Context saturates after a few thousand blocks | Binary-sharded million-block candidates & ownership, 16³ paged rendering, multi-million-block streaming schematics & `.voxelsite` assembly |
| **Mods & Delivery** | Basic vanilla blocks only; disconnected from playable saves | Parses local Java 1.20.1 vanilla & mod JARs (Create / Copycats+ sub-voxels); exports directly to playable worlds & schematics |

---

## Core Capabilities

### 1. Context-Efficient Local MCP & Human-in-the-Loop Guardrails
- **Compact tool surface**: `/mcp` exposes **13 top-level tools** with on-demand discovery across **10 capability domains** (scene, project, materials, structure, programmatic build, workflow, site assembly, etc.) so schemas never bloat agent context.
- **Zero-friction local hosting**: The desktop app bundles a loopback relay that re-mounts automatically across restarts and project switches, with one-click **Pause / Resume Local MCP**. Public HTTPS deployments automatically switch to Web OAuth.
- **Explicit write sovereignty**: Lock edits to a selection box; idempotent `opId` write receipts survive network drops without duplicate commits; workflow gates and optional Site layout review remain under your control in Studio, and every committed edit supports atomic undo.
- **Optional BYOK Model API**: Configure any Chat Completions-compatible endpoint right inside Studio (OS keychain on desktop) for quick material swaps or previews; use external coding agents over MCP for complex multi-stage builds.

### 2. Procedural Construction Kernel, Explicit Workflow DAGs & Reusable Skills
- **Sandboxed million-block engine**: Runs `scoped_v2` geometry primitives inside QuickJS with binary-sharded candidate changes (`VSCAND01`) and part ownership (`VSOWNR01`), supporting million-block generation, overlay inspection, and multi-round targeted repair.
- **Composable workflows**: Start from 4 built-in templates (*Whole Build*, *Shell then Interior*, *Imported Fit-Out*, *Photo Replica*) or wire custom build/review nodes on the canvas by named part.
- **Reusable text Skills**: Import or author `.md` / `.txt` architectural guides in the Skill Library, attach them to workflow nodes, and freeze versions by content hash so any model follows the same standards.
- **Automated QA loop**: Built-in checks for doorway clearance, stair headroom, 500k-block floating-cluster inspection, and walkability—paired with the 3D viewport and part isolation for targeted fixes.

### 3. Multi-Project Site Assembly (`.voxelsite`) & Streaming World Export
- **First-class Site library & full MCP loop**: Manage local projects (`.voxelproj`) and Sites (`.voxelsite`) side by side; agents can run `site.list` / `site.create` / `site.open` / `site.propose` / `site.focus_unit` / `site.unfocus_unit` end to end. `site.propose` commits atomically by default, with an opt-in **Manual Layout Approval** toggle in the Site panel.
- **World-scale composition**: Combine independent building units with heightfield terrain, parcel-grade clearing masks, shared SiteStyles, unit split/merge, near/far LOD viewports, and named snapshots.
- **Focused unit editing with live context**: Enter any single unit to edit and undo in isolation while seeing a read-only 16-block perimeter of surrounding terrain and neighboring units so roads, bridges, and facades line up cleanly.
- **Direct playable world export**: Stream single projects or complete Sites straight into a ready-to-play **Minecraft Java 1.20.1 world** (native folder on desktop, single-root `<safe-name>.zip` on Web).

### 4. Real Mod Resource Parsing & Multi-Million-Block Schematic I/O
- **Local JAR derivation**: Import your Java 1.20.1 vanilla and supported mod JARs (Create, Copycats+) to derive valid block states, orientations, and sub-voxel templates (panels, steps, bytes) that agents query before building.
- **Streaming large-scale exchange**: Streaming codecs handle Sponge `.schem` up to **16M blocks** and Litematica `.litematic` up to **16M blocks per region / 64M total**.

---

## Format Support & Compatibility

| Format | Direction | What Is Preserved & Typical Use |
| --- | --- | --- |
| **`.voxelproj` (v6, reads v5)** | Read / Write | Portable Archivox project; export full history & assets or current snapshot only. Also exportable via MCP. |
| **`.voxelsite`** | Read / Write | Multi-project Site archive with heightfield terrain, unit placements, SiteStyle, and snapshots (per-unit full history optional). |
| **Minecraft Java 1.20.1 World** | Export | Ready-to-play world with `level.dat` and chunks; copy into `saves/` and explore immediately. |
| **WorldEdit `.schem` (Sponge v1/v2/v3)** | Read / Write | Streaming codec up to 16M blocks; preserves block states and typed block entities. |
| **Litematica `.litematic`** | Read / Write | Streaming multi-region support up to 16M blocks/region (64M total). |
| **Java / Create `.nbt` & Structurize** | Read / Write | Compatible with vanilla Structure Blocks and Create Schematic Table (preserves Create & Copycats+ block entities). |
| **`.mcfunction` / Bedrock / genMC JSON** | Export / Exchange | Placement command scripts, Bedrock structures, and lightweight cross-tool exchange. |

---

## Build from Source

Requires **Node.js 24+** and **pnpm 11+**.

```bash
git clone https://github.com/ariamather/Archivox.git && cd Archivox
pnpm install --frozen-lockfile
pnpm build        # Build Studio production bundle
pnpm serve:web    # Run local Web workbench + same-origin MCP (http://127.0.0.1:4194/)
```

Common dev commands: `pnpm dev` (dev server), `pnpm typecheck`, `pnpm voxel` (CLI).

<details>
<summary>Desktop builds (Tauri / Rust 1.90+)</summary>

- Requires Xcode Command Line Tools on macOS, or MSVC C++ Build Tools + WebView2 on Windows.
- Build scripts: `apps/desktop/build-macos.sh` (Apple Silicon) and `apps/desktop/build-windows.ps1` (Windows x64).

</details>

---

## Roadmap

- **L1 · Single-Project Studio & Agent Workbench** *(Shipped & evolving)*: S2 content-addressed storage, v6 project archives, 16³ paged rendering, binary-sharded million-block candidates & ownership, 13-tool / 10-domain local MCP, and reusable Skills.
- **L2 · Multi-Project Site Assembly & World Export** *(Featured in this release)*: First-class `.voxelsite` library, heightfield terrain & parcel-grade masks, near/far LOD viewport, focused unit editing with 16-block read-only context, and streaming Java 1.20.1 world export.
- **L3 · Existing-World Governance & Newer Game Versions** *(Exploring)*: Collaborative editing for existing live worlds and exploration toward newer Minecraft versions (such as Java 1.21.1).

---

## FAQ & Community

<details>
<summary><b>Why does Archivox currently target Minecraft Java 1.20.1?</b></summary>

1.20.1 remains the most mature long-term ecosystem for architectural and Create / Copycats+ modpacks. Archivox's block state tables, heightmaps, and world exporter are strictly verified against Java 1.20.1 (`DataVersion = 3465`). Support for newer versions (such as 1.21.1) is being explored on the roadmap.

</details>

<details>
<summary><b>Local MCP returns 401 / auth errors or says another window holds the relay?</b></summary>

1. Verify your client points to the exact `/mcp` URL shown in Studio (`http://127.0.0.1:4189/mcp` on desktop) and **remove any legacy static `Authorization` header** from earlier versions.
2. One local relay serves one active Studio window at a time; if multiple windows are open, click **Attach This Window** in the target window or pause/close the previous one.

</details>

<details>
<summary><b>Exported Java 1.20.1 world doesn't appear in Minecraft's single-player list?</b></summary>

Make sure the folder placed inside Minecraft's `saves/` directory **directly contains `level.dat`**. If extracting a Web `.zip` created an extra nested wrapper folder, move the inner folder containing `level.dat` directly into `saves/`.

</details>

Feedback, bug reports, architectural Skills, and `.voxelproj` / `.voxelsite` showcases are always welcome via [GitHub Issues](https://github.com/ariamather/Archivox/issues).

---

## Pricing, License & Disclaimer

- **Archivox itself is free to download and use.** Inference costs for external AI agents or BYOK model APIs are billed by your chosen provider.
- Source code is released under the [Apache License 2.0](LICENSE). Showcase media, example projects, release showcase attachments, and third-party notices are detailed in [NOTICE.md](NOTICE.md).
- Archivox is an independent third-party tool and is not affiliated with or endorsed by Mojang or Microsoft.
