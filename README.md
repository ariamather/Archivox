<div align="center">

# Archivox

**面向 AI Agent 的 Minecraft 工程级建筑与世界工作台**

**简体中文** · [English](README.en.md)

[![下载最新版本](https://img.shields.io/github/v/release/ariamather/Archivox?label=Release&color=2563eb)](https://github.com/ariamather/Archivox/releases/latest)
[![开源协议](https://img.shields.io/badge/License-Apache_2.0-16a34a.svg)](LICENSE)
[![目标版本](https://img.shields.io/badge/Minecraft-Java_1.20.1-f59e0b.svg)](#格式支持与兼容矩阵)
[![GitHub Stars](https://img.shields.io/github/stars/ariamather/Archivox?style=flat)](https://github.com/ariamather/Archivox)

连接 **Claude Code、Codex、Antigravity** 等主流 Coding Agent，通过本地 MCP、程序化几何原语、可编排工作流与多工程总装，把一句话变成**可审查、可返修、可直接走进去游玩的 Minecraft 建筑与整片世界**。

[下载最新版本](https://github.com/ariamather/Archivox/releases/latest) · [快速开始](#快速开始) · [作品展示](#作品展示) · [核心能力](#核心能力) · [常见问题](#常见问题与社区)

</div>

[![《失落灵脉 · 紫雾古水道》：1024×1024 多单元总装世界实景](assets/hero-lost-veins.webp)](https://github.com/ariamather/Archivox/releases/download/v2.1.0/Archivox-Story-96s.mp4)

<p align="center">
  <sub><b>《失落灵脉 · 紫雾古水道》</b>——由 Archivox 多工程总装（<code>.voxelsite</code>）拼装并直接导出为 Minecraft Java 1.20.1 原版世界（<code>1024 × 1024</code>，约 1,520 万编辑格，10 个独立可编辑单元，零模组；实拍开启光影）。<a href="https://github.com/ariamather/Archivox/releases/download/v2.1.0/Archivox-Story-96s.mp4">观看 96 秒 1080p 发版片 ↗</a></sub>
</p>

---

## 快速开始

### 1. 下载安装

**2.1.1 更新**　导出可能丢失信息的蓝图时，桌面端会等待你的确认。连续提交的文件任务按顺序处理。此版本还修复了自动取景和画布串色问题，并在 Agent 切换历史版本时保护工作流锁定的外壳方块。

前往 [GitHub Releases](https://github.com/ariamather/Archivox/releases/latest) 下载对应平台发行包（推荐优先使用**桌面客户端**，内置本地 MCP 中继与原生 SQLite 工程库）：

| 平台 | 发行包 | 说明 |
| --- | --- | --- |
| **macOS（Apple Silicon）** | `Archivox_2.1.1_aarch64.dmg` | 核验 `SHA256SUMS` 后挂载映像，拖入「应用程序」。 |
| **Windows（x64 安装版）** | `Archivox_2.1.1_x64-setup.exe` | 标准安装向导，内置本地 MCP 中继。 |
| **Windows（x64 便携版）** | `Archivox_2.1.1_x64-portable.zip` | 免安装解压即用。 |
| **Web 版（自托管）** | `candidate-web.zip` | 静态部署或运行本机服务（默认 `http://127.0.0.1:4194/`）。 |

<details>
<summary>下载校验与系统安全提示（macOS 未公证 / Windows SmartScreen）</summary>

- 安装前请对照同次 Release 的 `SHA256SUMS` 核验文件摘要；校验不符或系统提示「已损坏」请立即停止安装。
- **macOS**：当前桌面包未经 Apple 公证，首次打开如提示「无法验证开发者」，请参阅 [Apple 官方安全打开指南](https://support.apple.com/en-us/102445)。
- **Windows**：如 SmartScreen 提示未知发布者，确认 `SHA256SUMS` 一致后点击「仍要运行」。

</details>

### 2. 一行命令接入你的 AI Agent

> 📹 **[观看新版实机上手教程（1080p）](assets/archivox-tutorial-v2.mp4)**

打开 Archivox 桌面端并打开任意工程，在右侧 **Agent → 本地 MCP** 确认「**本机 MCP 已就绪**」（默认 `http://127.0.0.1:4189/mcp`，无需静态鉴权头），然后按你使用的客户端执行或粘贴对应配置：

```bash
# Claude Code
claude mcp add --transport http archivox http://127.0.0.1:4189/mcp

# Codex CLI
codex mcp add archivox --url http://127.0.0.1:4189/mcp
```

<details>
<summary><b>Google Antigravity 及其他 Streamable HTTP 客户端配置</b></summary>

**Google Antigravity**（在 MCP 配置文件的 `mcpServers` 中添加）：

```json
{
  "mcpServers": {
    "archivox": {
      "serverUrl": "http://127.0.0.1:4189/mcp"
    }
  }
}
```

**其他支持 Streamable HTTP 的客户端**（Cursor / Windsurf / OpenCode 等）：
- 传输类型选择 **Streamable HTTP**，地址填写面板中显示的 `/mcp` URL（桌面端默认 `http://127.0.0.1:4189/mcp`，本机 Web 服务默认 `http://127.0.0.1:4194/mcp`）。
- 如从早期版本升级，请删除旧的静态 `Authorization` 请求头。
- 重载配置后，先让 Agent 调用 `scene_state` 核对当前工程名称与尺寸；不需要外部访问时可随时在面板点击「**暂停本地 MCP**」。

</details>

### 3. 直接试试这几句委托

| 场景 | 可直接发给 Agent 的示例指令 |
| --- | --- |
| **精准局部改动** | `只修改我选中的这面墙。先看正面视图，在墙中央预览一扇带石框的拱窗并报告改动格数，等我确认后再提交。` |
| **工作流建完整建筑** | `用工作流在当前空地建造一座二层临水工坊：石砌基座、双坡木屋顶、内部有可通行楼梯通往二楼露台。先完成外壳并通过结构和动线体检，再进入室内。` |
| **多工程总装规划** | `查看当前本机总装列表，新建一个名为 Harbor 的总装，把当前工程作为主建筑单元放进去并提交布局，然后聚焦到该单元继续精修。` |

---

## 工作台实机一览

![Archivox 桌面工作台实机截图：《回归 · 北城 · 天穹中枢》（400 × 240 × 160，417,239 个方块），右侧展示协作写入范围与本机 MCP 面板](assets/studio-workbench.jpg)

<p align="center">
  <sub>在 Archivox 桌面端直接预览与编辑 <code>400 × 240 × 160</code>（417,239 格）城市级建筑群；顶部一键切换「建筑 / 工作流画板 / 工程库 / 总装」，右侧控制选区写入守卫与本机 MCP（<code>http://127.0.0.1:4189/mcp</code>）。</sub>
</p>

---

## 作品展示

### 1. 从单栋建筑到整片世界：《失落灵脉 · 紫雾古水道》（Lost Veins）

> **规模**：`1024 × 1024`（4,096 区块） · **约 1,520 万编辑格** · **10 个独立可编辑 `.voxelproj` 单元** · **Java 1.20.1 原版零模组直出**

全区域拆分为码头、水闸、断拱浮晶潭（95.9 万格）、根雨洞窟（124.5 万格）、天桥（38.8 万格）、源泉圣殿（137.9 万格）与四向连廊，在 Archivox 总装（`.voxelsite`）中统一排布、验证跨区步行路线，并流式导出为可直接游玩的 Java 1.20.1 存档。任意单元都可随时单独聚焦精修。

| 古水道与林冠 | 晶穹庭院 | 根雨洞窟 | 月夜断拱 |
| --- | --- | --- | --- |
| ![古水道与林冠](assets/lost-veins-aqueduct.webp) | ![晶穹庭院](assets/lost-veins-court.webp) | ![根雨洞窟](assets/lost-veins-grotto.webp) | ![月夜断拱](assets/lost-veins-moon.webp) |

[观看 96 秒 1080p 发版片](https://github.com/ariamather/Archivox/releases/download/v2.1.0/Archivox-Story-96s.mp4) · [下载总装工程（`LostVeins-v8-Studio.voxelsite`）](https://github.com/ariamather/Archivox/releases/download/v2.1.0/LostVeins-v8-Studio.voxelsite) · [下载可直接游玩的 Java 1.20.1 世界（`Brook-Play.zip`）](https://github.com/ariamather/Archivox/releases/download/v2.1.0/Brook-Play.zip)

> **存档导入提示**：下载 `Brook-Play.zip` 后先解压外层压缩包，再解压其中的 `Stillmoon-Brook-Java-1.20.1.zip`，将直接包含 `level.dat` 的 `Stillmoon-Brook` 文件夹复制到 Java 1.20.1 实例的 `saves/` 目录（路径为 `saves/Stillmoon-Brook/level.dat`）；外层附带的可选光影补丁按包内 `README.md` 准备兼容光影环境即可。

### 2. 不止静态奇观：真实运转的机械与物理装置

借助准确的方块状态、朝向与程序化施工校验，Agent 同样可以搭建在游戏里真实运转的工业产线与物理机械系统：

| 械特科技 01 号 · 单区块枯萎灌木重工 | 松灵 Piper · 纯物理抓取机械臂 | HALO 04 · 现代满级蒸汽发电厂 |
| --- | --- | --- |
| ![单区块枯萎灌木重工运转实拍动图](assets/create-deadbush.gif) | ![松灵 Piper 纯物理抓取搬运实拍动图](assets/create-piper-arm.gif) | ![HALO 04 满级蒸汽发电厂动力大厅运转实拍动图](assets/create-halo04.gif) |
| `16 × 16 × 16` 单区块、2,374 格、277 台加工设备、`360,960 SU`，零创造块冷启动，实测产出 **3,000+ 棵枯萎灌木/小时**。 | 多关节构型与纯物理夹爪完成抓取、抬升、90° 回转搬运并精准释放至目标工位，全流程真实物理驱动。 | 4 座满级 LVL 18 锅炉 × 72 蒸汽引擎，单网 **`1,179,648 SU @ 64 RPM`**，兼顾现代厂房外观与真实运行动力大厅。 |

> **说明**：以上三组 Create 6.0.10 / Aeronautics 动图截取自基于 Archivox 工具链的 **Minecraft 1.21.1 扩展实验**；当前公开发行的 Archivox 工作台默认面向 **Minecraft Java 1.20.1**，原生支持 Java 1.20.1 原版及 Create / Copycats+ 模组资源。

---

## 为什么不只是让 AI 写 `/setblock`？

| 维度 | 直接写原版命令 / `.mcfunction` | 使用 Archivox + Agent 工作台 |
| --- | --- | --- |
| **几何构造** | 手算坐标、逐格堆叠，拱廊与曲面易碎 | 内置 `scoped_v2` 程序化几何原语（拱门、悬链线、放样、屋顶场、可通行楼梯、表面布景） |
| **质量与返修** | 一次性盲写，浮空、堵路、不对称难发现 | 自动结构/净空/动线体检 + 候选预览 + 按部件定向返修 + 原子撤销 |
| **规模与多建筑** | 几千格即上下文过载，难做区域协同 | 百万级二进制分片候选与归属存储、16³ 分页渲染、千万级流式蓝图，以及多工程总装（`.voxelsite`） |
| **模组与交付** | 局限于基础原版方块，与存档流程割裂 | 解析本地 Java 1.20.1 原版与模组 JAR（含 Create / Copycats+ 亚体素），一键导出可玩世界与主流蓝图 |

---

## 核心能力

### 1. 上下文友好的本地 MCP 与可控人机边界
- **极简入口，按需发现**：`/mcp` 只暴露 **13 项顶层工具**，通过 `domain_describe` / `domain_call` 动态展开 **10 个能力域**（场景、工程、材料、结构、程序化施工、工作流、总装等），不浪费 Agent 上下文。
- **零摩擦本机托管**：桌面端内置回环中继，重启或切换工程自动重挂载，支持一键「暂停 / 恢复本地 MCP」；托管公网 HTTPS 部署则自动切换为 Web OAuth。
- **人审主权与幂等安全**：支持框选锁定写入边界；写操作携带固定 `opId` 与持久回执，网络抖动可安全核查不重放；工作流审批与可选的总装布局审批均在工作台可控，全部改动支持原子撤销。
- **可选自带模型 API（BYOK）**：工作台内置兼容 Chat Completions 的模型接入（桌面密钥存于系统凭据库），适合快速选区换材或局部预览；大型建造优先推荐外部 Coding Agent 接入 MCP。

### 2. 程序化施工内核、工作流 DAG 与文本 Skill
- **百万级工程施工与返修**：隔离的 QuickJS 沙盒运行 `scoped_v2` 几何原语，配合候选改动（`VSCAND01`）与部件归属（`VSOWNR01`）双二进制分片存储，支持百万级方块的生成、叠加检查与多轮定向返修。
- **显式工作流编排**：内置「整栋自由建」「外壳再室内」「导入建筑精装」「照片复刻」4 套模板，也可在画布自由增删连接节点、按部件拆解施工。
- **可复用 Skill 体系**：在「技能库」导入或编写 `.md` / `.txt` 工艺规范并挂载到节点，按内容哈希冻结版本，让不同模型稳定复用同一套风格与施工准则。
- **自动体检闭环**：内置门洞净空、楼梯净高、50 万格级悬浮检查与室内外动线可达性检查，配合三维视口与部件隔离快速核验后定向返修。

### 3. 多工程总装（Site / `.voxelsite`）与流式新世界导出
- **一等总装资产与全套 MCP 闭环**：工程库并列管理「本机工程」与「本机总装」，Agent 可通过 `site.list` / `site.create` / `site.open` / `site.propose` / `site.focus_unit` / `site.unfocus_unit` 全流程自主协同推进整片区域；`site.propose` 默认原子直写生效，亦可在总装面板按需开启「布局人工审批」。
- **完整场地组织**：支持高度场地形、地块平整遮罩、统一站点风格（SiteStyle）、单元拆分/合并、远近景 LOD 视口与命名快照。
- **带上下文的聚焦编辑**：聚焦进入任意建筑单元独立编辑与撤销，同时以只读方式保留周围 16 格真实地形与相邻建筑，确保道路、桥梁与立面自然衔接。
- **一键直出可玩世界**：流式写出可直接放入 `saves/` 游玩的 **Minecraft Java 1.20.1 新世界**（桌面端写出目录，Web 端下载单根 `<安全工程名>.zip`）。
- **虚空世界**：在单工程导出面板选择「Java 1.20.1 虚空世界」，或使用 `pnpm voxel export flat-world build.voxelproj --out MyVoid --preset void`。主世界不生成地形。建筑默认从 Y=64 开始，超过 256 格时自动下移，最高支持 384 格。

### 4. 真实模组资源解析与千万级蓝图互操作
- **本地 JAR 自动解析**：导入你的 Java 1.20.1 原版与受支持模组 JAR（如 Create、Copycats+），自动提取有效方块状态、朝向与亚体素模板（面板、台阶、八分块），Agent 先查再建。
- **流式大体积交换**：流式编解码支持 Sponge `.schem` 单体最高 **1,600 万格**、Litematica `.litematic` 单区 **1,600 万格 / 多区合计 6,400 万格**。

---

## 格式支持与兼容矩阵

| 格式 | 方向 | 保留内容与典型用途 |
| --- | --- | --- |
| **`.voxelproj`（v6，兼容读 v5）** | 读 / 写 | Archivox 便携工程包；支持「完整历史与素材」或「仅当前历史位置」导出，也支持 Agent 通过 MCP 导出。 |
| **`.voxelsite`** | 读 / 写 | 多工程总装包；保存地形高度场、多单元布局、站点风格与快照（按单元可选保留完整历史）。 |
| **Minecraft Java 1.20.1 世界** | 导出 | 含 `level.dat` 与完整区块的可玩新世界，放入游戏 `saves/` 即可进入游览。 |
| **WorldEdit `.schem`（Sponge v1/v2/v3）** | 读 / 写 | 流式支持单体最高 1,600 万格，保留方块状态与类型化方块实体。 |
| **Litematica `.litematic`** | 读 / 写 | 流式支持单区 1,600 万 / 多区合计 6,400 万格蓝图。 |
| **Java / Create `.nbt` & Structurize** | 读 / 写 | 兼容原版结构方块与 Create 蓝图桌，保留 Create / Copycats+ 伪装块实体数据。 |
| **`.mcfunction` / Bedrock / genMC JSON** | 导出 / 交换 | 原版命令脚本、基岩版结构与跨工具轻量交换。 |

---

## 从源码构建

环境要求：**Node.js 24+**、**pnpm 11+**。

```bash
git clone https://github.com/ariamather/Archivox.git && cd Archivox
pnpm install --frozen-lockfile
pnpm build        # 构建 Studio 生产产物
pnpm serve:web    # 启动本机 Web 工作台与同源 MCP（http://127.0.0.1:4194/）
```

常用开发命令：`pnpm dev`（开发服务器）、`pnpm typecheck`（类型检查）、`pnpm voxel`（CLI 入口）。

<details>
<summary>桌面端构建（Tauri / Rust 1.90+）</summary>

- macOS 需要 Xcode Command Line Tools；Windows 需要 MSVC C++ Build Tools 与 WebView2。
- 构建脚本：`apps/desktop/build-macos.sh`（Apple Silicon） / `apps/desktop/build-windows.ps1`（Windows x64）。

</details>

---

## 路线图

- **L1 · 单工程与 Agent 施工工作台**（已发布，持续演进）：S2 内容寻址存储、v6 工程包、16³ 分页渲染、百万级二进制分片候选与归属审批、13 入口 / 10 域本地 MCP 与 Skill 体系。
- **L2 · 多工程总装与新世界生成**（本版核心）：`.voxelsite` 一等资产库、高度场地形与平整遮罩、远近景 LOD、聚焦单单元编辑（16 格只读邻域）与流式 Java 1.20.1 新世界导出。
- **L3 · 已有运行世界治理与高版本适配**（探索中）：面向已有运行世界的协作写入协议，以及 Java 1.21.1 等新版本生态适配。

---

## 常见问题与社区

<details>
<summary><b>为什么当前默认目标是 Minecraft Java 1.20.1？</b></summary>

1.20.1 是当前大型建筑与机械动力（Create / Copycats+）模组生态最稳定的长期版本，Archivox 的方块状态表、高度图与世界导出均按 Java 1.20.1（`DataVersion = 3465`）严格对齐。更高版本（如 1.21.1）的适配正在探索推进中。

</details>

<details>
<summary><b>本地 MCP 连接报 401 / 鉴权失败或提示窗口被占用怎么办？</b></summary>

1. 确认客户端填写的是面板中显示的 `/mcp` 地址（桌面默认 `http://127.0.0.1:4189/mcp`），并**移除早期版本残留的静态 `Authorization` 请求头**。
2. 同一本机中继同一时刻仅服务一个活动工作台窗口；如打开了多个窗口，在目标窗口点击「接入此窗口」或先关闭/暂停旧窗口即可。

</details>

<details>
<summary><b>导出的 Java 1.20.1 世界放进游戏后存档列表看不到？</b></summary>

请确认放入 Minecraft `saves/` 目录的是**直接包含 `level.dat` 的那一层文件夹**（Web 端下载的 `<工程名>.zip` 解压后若外层多套了一层同名目录，需把内层含 `level.dat` 的文件夹移入 `saves/`）。

</details>

欢迎通过 [GitHub Issues](https://github.com/ariamather/Archivox/issues) 反馈问题、提出需求，或分享你的建筑 Skill 与 `.voxelproj` / `.voxelsite` 作品！

---

## 费用、许可与声明

- **Archivox 工作台本身完全免费**；接入外部 Agent 或模型 API 产生的费用由所用服务商决定。
- 本仓库源码依据 [Apache License 2.0](LICENSE) 开源；展示素材、示例工程、附加作品及第三方开源组件声明见 [NOTICE.md](NOTICE.md)。
- Archivox 是独立开发的第三方工具，未经 Mojang 或 Microsoft 认可，亦无隶属关系。
