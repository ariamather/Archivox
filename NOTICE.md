# Archivox 许可与第三方声明

Copyright 2026 ariamather

Archivox 是独立的 Minecraft 建筑工作台。Minecraft 属于 Mojang 和 Microsoft。本产品未经 Mojang 或 Microsoft 认可，与其无隶属关系。原版游戏与模组由用户从原作者渠道自行获取。[Minecraft 使用指南](https://www.minecraft.net/en-us/usage-guidelines) · [Minecraft EULA](https://www.minecraft.net/en-us/eula)

自 v2.0.1 起，Archivox 源码采用 [Apache License 2.0](LICENSE)（Apache-2.0）。此许可也适用于明确以 Apache-2.0 分发的程序发行包（macOS / Windows 安装包与便携包、Web 服务包）。

以下非源码素材、示例与附加展示作品**不适用 Apache-2.0**，版权归 `ariamather` 及各自权利人保留，沿用[v2.0.0 原有条款](https://github.com/ariamather/Archivox/blob/v2.0.0/LICENSE)供观看、个人游玩、学习与评估使用（未经许可不得用于商业再分发）：

- 此前发布的 v2.0.0 发行包；
- 仓库内示例工程（`examples/`，含 v2.0.0 既有示例与新增示例）与宣传图片、动图及演示视频（`assets/`，含 v2.0.0 与 v2.1.0 全部媒体文件）；
- GitHub Releases 中的 v2.1.0 附加展示作品：`Archivox-Story-96s.mp4`（发版片）、`LostVeins-v8-Studio.voxelsite`（可编辑总装工程包）以及 `Brook-Play.zip`（含内层 Java 1.20.1 世界存档与可选光影补丁脚本）。

发行包内包含的第三方开源组件按其各自许可分发：

| 内容 | 许可与来源 |
| --- | --- |
| React、React DOM、Scheduler、Three.js、QuickJS、Mediabunny、fflate、NBTify、mutf-8、@noble/hashes | [前端组件清单、版本与许可文本](licenses/Frontend.txt)。Mediabunny 使用 MPL-2.0，可从清单所列版本的 npm 包获取对应源文件。 |
| Geist 字体 | [SIL Open Font License](licenses/Geist-OFL.txt) |
| 桌面原生组件（Tauri / Rust crates） | [Rust 依赖清单与许可文本](licenses/Rust-dependencies.txt)（含 SQLite / libsqlite3-sys 等随包构建的组件）。 |
| Node.js 运行时 | 桌面安装包内置校验后的官方 Node.js 运行时，完整许可文本位于安装目录或 app 资源目录的 `licenses/node-LICENSE.txt`。 |
| 跨版本方块映射 | [Geyser MIT 许可](licenses/Geyser-MIT.txt)。旧版数字 ID 映射参考了 PrismarineJS/minecraft-data（MIT，[版本说明](https://github.com/PrismarineJS/minecraft-data/blob/11fed0c9126d8a4f9a72ee4809f66d996f503688/README.md#license)）。 |
| Java 原版、Create 与 Copycats+ 兼容性 | 方块状态、标识符及测量生成的颜色仅用于文件互操作；发行包不含原版游戏或模组 JAR 与美术贴图。用户自行导入的贴图、模型与 JAR 归属各自权利人。 |

桌面安装包内的 `licenses/` 目录和 Web 发行包的 `/licenses/Frontend.txt`、`/licenses/Geist-OFL.txt` 同样包含上述声明文件。
