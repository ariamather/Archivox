# Archivox 2.0.2

**一句话，建造你自己的奇观建筑。**

从「想要一座登得上二楼的钟楼茶坊」开始。让 Agent 搭起外壳，在 Archivox 里沿楼板剖开，看楼梯通向哪里。满意后，把工程导出为能走进去的 Minecraft Java 1.20.1 世界。

[![钟楼茶坊完整工作流的东南侧视图，点击观看横屏宣传片](assets/archivox-film.jpg)](assets/archivox-wide.mp4)

[下载最新版本（Releases）](https://github.com/ariamather/Archivox/releases/latest) · [观看 1 分钟上手教程 · 62 秒](assets/archivox-tutorial.mp4) · [观看横屏宣传片 · 97 秒](assets/archivox-wide.mp4) · [观看竖屏宣传片 · 78 秒](assets/archivox-vertical.mp4) · [问题反馈（Issues）](https://github.com/ariamather/Archivox/issues)

> 源码依据 **Apache License 2.0** 开源发布（见 [LICENSE](LICENSE)）。

---

## 下载与安装

前往 [GitHub Releases](https://github.com/ariamather/Archivox/releases/latest) 下载对应平台的发行包与 `SHA256SUMS`：

| 平台 | 发行包 | 说明 |
| --- | --- | --- |
| **macOS（Apple Silicon）** | `Archivox_2.0.2_aarch64.dmg` | 先确认下载来源可信，并对照 `SHA256SUMS` 核验磁盘映像的 SHA-256。校验不符或系统提示「已损坏」时请停止安装。校验通过后挂载映像，将应用拖入「应用程序」。本版未经 Apple 公证，如提示无法验证开发者，请参阅 [Apple 官方安全打开指南](https://support.apple.com/en-us/102445)。 |
| **Windows（x64 安装版）** | `Archivox_2.0.2_x64-setup.exe` | 运行安装程序即可；如 SmartScreen 提示未知发布者，核对 `SHA256SUMS` 后点击「仍要运行」。 |
| **Windows（x64 便携版）** | `Archivox_2.0.2_x64-portable.zip` | 免安装解压即用，核对 `SHA256SUMS` 后运行目录内程序即可。 |
| **Web 版（自托管）** | `candidate-web.zip` | 解压后静态部署或本地 HTTP 服务打开；桌面端内置本地 MCP 中继，推荐优先使用桌面客户端。 |

---

## 同一个模型，同一道建筑题

我们给模型同一份 32 × 28 × 32 格的委托：在青石台基上建一座二层钟楼茶坊，包含双坡飞檐、正门拱廊、一楼茶室、二楼观景书房，以及连接两层的楼梯。下面六张图均由 Archivox 打开实际工程并使用内置配色渲染。第一排看东南侧外观，第二排移到同一高度 `Y = 8` 看楼面。

| 直接写原版命令 | 单个外壳施工节点 | 完整工作流与模组选材 |
| --- | --- | --- |
| ![裸跑组东南侧外观，钟盘嵌在塔楼墙面](assets/raw-exterior.webp) | ![单节点东南侧外观，飞檐下出现三跨拱廊](assets/shell-exterior.webp) | ![完整工作流东南侧外观，黄铜钟楼和青铜屋瓦](assets/full-exterior.webp) |
| ![裸跑组 Y=8，木质楼板和开口](assets/raw-floor.webp) | ![单节点 Y=8，楼板边可见楼梯口](assets/shell-floor.webp) | ![完整工作流 Y=8，可见书房布局、阅读桌和外围座位](assets/full-floor.webp) |
| 4,638 格。179 条 `.mcfunction` 命令搭出了钟面、楼层和家具，未规划路线供程序检查。 | 5,957 格。拱门和悬链线撑起屋檐，二楼留出了梯口，书房尚待布置。 | 5,265 格。五段外壳施工、四段室内施工分别完成钟面、折梯、茶席、书房和齿轮台。 |

下载后在工作台点「导入」，即可自己转动、剖切三份真实工程，对照同一高度的楼面：[裸跑工程 (raw.voxelproj)](examples/raw.voxelproj) · [单节点工程 (shell.voxelproj)](examples/shell.voxelproj) · [完整工作流成品 (full.voxelproj)](examples/full.voxelproj)。

**正门也会造错。** 完整组第一次外观检查发现南立面有四对方块不对称。返修把双扇门分列中柱两旁，镜像门铰，并将入口走道对齐。这个工程把包括门洞净空、楼梯净高和路线可达性在内的六项规则设为强制检查。最终外观与室内两份报告均为 **0 错误、0 警告**。

---

## 第一次接入 Agent（本地 MCP）

[![Archivox 2.0 四步接入 AI 造建筑实机上手教程，点击观看（62 秒）](assets/archivox-tutorial.jpg)](assets/archivox-tutorial.mp4)

> [观看 1 分钟上手教程（工业蒸汽电厂示例 · 62 秒）](assets/archivox-tutorial.mp4) · [下载教程电厂工程 (power-plant.voxelproj)](examples/power-plant.voxelproj)

1. 打开对应平台的 Archivox 桌面客户端。可以先用自带的起始工程，也可以在「导入」中打开上面的示例 `.voxelproj` 或自己的 `.schem`。启动后桌面端会自动拉起本机 MCP 中继并挂载当前工程，在右侧 **Agent → 本地 MCP** 可看到「**本机 MCP 已就绪**」与地址 `http://127.0.0.1:4189/mcp`。
2. 在你的 Agent 客户端添加 **Streamable HTTP** 类型的 MCP 服务，**只需填写纯地址**（本机默认免鉴权、无需临时 Token 或 OAuth 配对码；从旧版升级请移除旧的 `Authorization` 请求头）：
   - **Codex CLI**：运行 `codex mcp add archivox --url http://127.0.0.1:4189/mcp`（或点击面板中的「**复制地址**」写入配置）。
   - **Claude Code / Cursor / Antigravity 等**：在 MCP 设置中添加 Streamable HTTP 服务，URL 填 `http://127.0.0.1:4189/mcp` 即可。
   - 重启 Archivox 桌面端、切换工程或恢复窗口后会自动重新挂载，无需重复复制配置；不需要外部访问时可随时在面板点击「**暂停本地 MCP**」（再点「**恢复本地 MCP**」重新开放）。
   - *说明：本地 MCP 仅限受信任的本机环境使用；若将 Web 版部署到公网 HTTPS（配置 `VOXEL_PUBLIC_ORIGIN`），则仍自动启用 OAuth 授权与确认流程。*
3. 连接后先让 Agent 调用 `scene_state` 读出当前工程名称、尺寸和方块数，确认链路连通。
4. 在工作台框选一面墙，点击「锁定选区为写入范围」，然后发出委托。看到预览后再决定是否应用，已提交的改动均可在工程历史中随时撤销。

> 只修改我选中的这面墙。请先看正面，在墙中央预览一扇两格高的窗，告诉我会改动多少格。等我确认后再提交。

`/mcp` 面向 Agent 提供精简的 13 项顶层入口，并通过 `domain_describe` / `domain_call` 按需展开 9 个能力域（含工作流、程序化几何原语、实测色彩渐变与材质族、动线检查、漫游与红石试跑等）。关键人工审批与锁区保护始终保留在工作台内完成。

**自带模型 API**：也可在 **Agent → 模型 API → 模型设置** 填入兼容 Chat Completions 的服务地址、模型标识和 API Key，直接在工作台内发起选区换材或局部预览。桌面端按服务地址将密钥保存在系统凭据库中；复杂完整建筑推荐通过外部 Agent 接入本地 MCP 完成。

---

## 核心特性

- **三维剖切与部件隔离**：无需启动游戏，直接在三维视图沿 X/Y/Z 轴实时剖切，检查楼梯净高、门洞净空与室内动线；支持隔离命名部件并定向局部返修。
- **模组方块与亚体素支持**：在「材料 → 本地材质库」导入你已有的 Java 1.20.1 原版资源和受支持模组 JAR（如 Create、Copycats+ 等），Agent 可查询准确方块状态、朝向与亚体素模板（`create:copycat_panel`、`create:copycat_step`、`copycats:copycat_byte`）再选料施工。进游戏查看模组细节时请在对应游戏实例安装匹配模组。
- **模块化建筑工作流**：内置「整栋自由建」「外壳再室内」「导入建筑精装」「照片复刻」四个模板，并支持在画布上自由编排节点、挂载文本 Skill、按部件局部返修与历史回滚。
- **多格式无损导出**：
  - `.voxelproj`（v5 便携工程包，保留方块状态、方块实体、命名部件、历史与参考素材）；
  - **Minecraft Java 1.20.1 平地世界（`.zip`）**，解压至游戏 `saves` 目录即可直接进入游览；
  - WorldEdit `.schem`、Litematica `.litematic`、Java/Create `.nbt`、`.mcfunction` 与 Bedrock 导出格式。

---

## 从源码构建与运行

需要 Node.js 24+ 和 pnpm 11+。测试和复杂度检查会调用 Git，请保留克隆生成的 `.git` 目录。

```bash
git clone https://github.com/ariamather/Archivox.git && cd Archivox
pnpm install --frozen-lockfile
pnpm build        # 构建 Studio 生产产物
pnpm typecheck    # TypeScript 类型检查
pnpm check:complexity
pnpm test         # 运行单测与架构测试
```

运行 `pnpm dev` 可启动持续运行的 Studio 开发服务器。请在另一终端执行其他命令，或按 Ctrl+C 停止服务。

CLI 渲染和浏览器测试可单独安装与 CI 一致的 Playwright 1.65.1。以下命令适用于 macOS 和 Linux，在仓库根目录运行：

```bash
browser_dir="$(mktemp -d)"
npm install --prefix "$browser_dir" --no-save --no-package-lock playwright@1.65.1
export PLAYWRIGHT_PATH="$browser_dir/node_modules/playwright"
node "$PLAYWRIGHT_PATH/cli.js" install chromium
export CHROME_PATH="$(node -p 'require(process.env.PLAYWRIGHT_PATH).chromium.executablePath()')"
```

在同一终端重新运行 `pnpm test` 即可执行渲染器测试。若 macOS 上 Chromium 退出时报错，可将 `CHROME_PATH` 改为上述安装输出中同版本 Chrome Headless Shell 目录下的 `chrome-headless-shell` 可执行文件的绝对路径。

桌面端还需要 Rust 1.90+，以及 macOS 的 Xcode 命令行工具或 Windows 的 MSVC C++ 生成工具和 WebView2。构建脚本位于 `apps/desktop/build-macos.sh`（Apple Silicon macOS）与 `apps/desktop/build-windows.ps1`（Windows x64），Rust 单元测试可通过 `cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml` 运行。

---

## 费用、许可与声明

- **Archivox 工作台本身免费下载使用**；接入外部 Agent 或模型 API 产生的调用费用由用户所用模型服务商决定。
- 本仓库源码采用 [Apache License 2.0](LICENSE) 许可，第三方开源组件与版权声明见 [NOTICE.md](NOTICE.md)。
- Archivox 是独立开发的第三方工具，未经 Mojang 或 Microsoft 认可，亦无隶属关系。
