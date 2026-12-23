# -*- coding: utf-8 -*-
"""Package a built Studio and its dependency-free web service for distribution."""
from pathlib import Path
from tempfile import NamedTemporaryFile
from zipfile import ZIP_DEFLATED, ZipFile
import argparse

WEB_README_MD = """\
# 网页工作台与 MCP 服务

Archivox Web 包包含构建好的工作台和 Node.js 中继。解压发行包后在顶层目录用 Node.js 24 运行下列命令。源码开发者可在仓库根目录执行 `pnpm install --frozen-lockfile` 和 `pnpm build` 后运行同一命令。

```sh
node apps/web/server.mjs
```

浏览器打开 `http://127.0.0.1:4194/`。保持 `VOXEL_PUBLIC_ORIGIN` 未设置，服务默认使用本机模式。打开工程并等「本机 MCP 已就绪」后，复制 `http://127.0.0.1:4194/mcp` 填入同机客户端，移除旧静态 `Authorization` 请求头。网页与 MCP 共用端口。单独的 Vite 开发页（4175 或 5173）可配合 4189 的独立中继。浏览器按来源分别保存工程库，可用便携工程包在不同来源间导入独立副本。保持本机模式仅监听回环，避免通过局域网、代理、隧道或容器转发。

发布包中，第三方库授权和对应版本源码地址在 `apps/studio/dist/licenses/`，蓝图交换的方块数据来源说明在 `sources/block-data.md`，HTTPS 部署和冒烟步骤在解包根目录的 `web-deployment.md`。从源码生成 Web ZIP 时，在仓库根目录完成生产构建后运行 `python3 apps/web/package.py Archivox-Web.zip`。

## 让 Agent 使用 Create 方块

在「材料 → 本地材质库 → 导入 JAR 或资源包」中选择 Minecraft Java 1.20.1 对应的 Forge 版 Create 6.0.8 原始发行 JAR。导入后在 Agent 面板选择「模型 API」，在建筑任务中输入「用机械动力的切制安山岩楼梯，在指定格放一块朝东的上半楼梯」。模型可以查询中英文名称、完整方块 ID 和默认属性。查看预览后点「应用改动」。[已适配的 Create 发行版](https://modrinth.com/mod/create/version/8amzvn9x)

工作台在本机核对 JAR 的内容指纹，并缓存最近载入的方块目录。其他发行版或改包的资源仍可浏览，Agent 的查询结果会标明能否用于施工。换包会使待确认的旧施工预览失效。已建好的工程保留原方块 ID 和状态。要带到安装了相同模组的游戏，可在「更多导出选项」中选 Java 结构 `.nbt`。

## 使用自己的域名

将解压后的目录放到带 HTTPS 反向代理的服务器。下面以 `studio.example.org` 为示例，换成实际域名。在反向代理所在机器上启动一份进程。

```sh
VOXEL_PUBLIC_ORIGIN=https://studio.example.org VOXEL_WEB_PORT=4194 node apps/web/server.mjs
```

让代理把该域名下的所有路径转发到 `127.0.0.1:4194`，并保留原始 `Host`。TLS 证书由反向代理提供。举例来说，使用已有的 Caddy 时可采用如下站点配置。

```caddyfile
studio.example.org {
    reverse_proxy 127.0.0.1:4194
}
```

显式设置完整 HTTPS 来源会启用 Web OAuth。工作台的 Agent 面板显示网站同源的 `/mcp`。用浏览器访问实际的 HTTPS 地址，并让普通 HTTP 入口重定向到 HTTPS。授权发现、回调和窗口配对都使用配置的公开地址。中继在进程内维护短期会话，单实例运行，重启后重新授权即可。本地工程和资产保存在访问者的浏览器中。一次配对可查看工程概况、请求视图、编辑选区和推进工作流，人工审批在工作台处理。用户自带模型 API 从浏览器直连用户指定的服务，需模型端允许该网页来源跨域请求。

## 基本自检

先检查 `/health` 返回协议 2、`surface: "web"` 和 `accepting: true`。本机 Web 应为 `mode: "local"`。打开工程，使用纯 URL 读 `scene_state` 并核对 ID 和标题，然后在测试工程内预览、提交及撤销一次。暂停时项目调用和回执返回 `studio_unavailable`，恢复后可核对持久回执。显式 HTTPS 托管应为 `mode: "oauth"`。从两个独立浏览器资料分别配对并核对工程隔离。手动换工程时本机自动重新接入，托管需为新工程配对；工具成功切换工程时连接跟随到已打开的新工程。
"""

WEB_DEPLOYMENT_MD = """\
# Archivox Web 版部署资源准备清单

**选择部署方式**　若需要在网站内复制提示语并配对 Agent，用一台 VPS 运行发行包里的 Node 服务，再用 Caddy 提供 HTTPS。若只提供浏览、剖切、导入导出，上传静态目录即可。两种方案都在访问者的浏览器运行三维渲染和工程库。

| 使用方式 | 需准备 | 用户的数据流 |
| --- | --- | --- |
| 公开静态体验 | 一套静态托管、HTTPS、构建好的 `apps/studio/dist/` | 工程留在该来源的 IndexedDB。静态站没有可用的同源 MCP 服务 |
| 公开站点配对 Agent | 一台持续运行 Node 24 的服务器、稳定域名、TLS 反向代理 | `apps/web/server.mjs` 在 HTML 注入同源配置。工作台和用户的 Agent 均连接站点，配对后的工具参数、工程视图和返回数据经过服务器 |
| 本机 MCP，工程数据留在本机 | 桌面发行包，或解压 Web 服务包并运行 Node 24 | 桌面与独立中继使用 4189。未配置公开来源的 Web 包在本机 4194 提供同源页面和 MCP，客户端只填面板地址 |
| 自带模型 Key | 支持 Chat Completions 的 HTTPS 服务、兼容模型、可用额度 | Web 直接向用户指定的提供商发请求。模型服务需允许站点来源、POST 及 Authorization 和 Content-Type 预检。服务商可见发送的提示与工程上下文 |

### 部署准备

- [ ] 先确定一个长期使用的来源，例如 `studio.example.org`。迁移来源前让用户导出便携工程和总装归档。
- [ ] 展示站可用静态托管。用 Pages 时将仓库访问授权限制到所需仓库，或直接上传本地构建产物。按托管限制将超大视频放到对象存储。[Pages 限额](https://developers.cloudflare.com/pages/platform/limits/)
- [ ] 全功能站上线前按并发配对、长轮询和最大视图响应压测，记录内存峰值与 429。三维渲染由访问者的浏览器承担。
- [ ] 准备 DNS 管理权限、自动续签证书和到期监控。入口开放 80/443，4194 仅监听 loopback。CDN 可缓存带哈希的 assets，OAuth、MCP、studio、health 和 HTML 走源站。静态站可使用托管提供的 TLS。
- [ ] 为预览图、视频和游览存档准备独立对象桶与下载域名。发布账户获写权限，浏览用户仅读。按实际文件大小、版本保留周期、读写次数和下载流量估算费用。
- [ ] 指定运维联系人、预算告警、故障回滚版本和签名/校验和发布渠道。示例使用版本化路径、清单、尺寸和 SHA-256。预览先加载缩略图，世界按需下载。

### 从源码构建

在 Archivox 源码仓库根目录使用 Node.js 24 和 pnpm 安装并构建。

```sh
pnpm install --frozen-lockfile
pnpm build
```

静态站将 `apps/studio/dist/` 的内容部署到域名根目录，保留 `assets/`、`licenses/`、图标和 HTML，并将 `.wasm` 的 MIME 类型设为 `application/wasm`。要打包带 MCP 的 Web 服务，在源码仓库根目录运行 `python3 apps/web/package.py Archivox-Web.zip`。从 GitHub Releases 下载官方预编译 Web 包时，请使用同批次的 `SHA256SUMS` 核对文件。

在 HTTPS 上核对 OAuth 根发现与 `/mcp` 的路径发现均指向同一个公开 `/mcp` 地址。授权页应同时列出工程编辑、工作流推进、候选图与人工断点。配对后验证固定顺序的 13 项工具和十个域，用 `scene_state` 核对工程后通过 `domain_describe` 检查动作与示例。发布时同步更新工作台和中继并重新配对已有客户端。

### 部署 Web ZIP 与冒烟

1. 将 ZIP 解压到服务器上的只读版本目录。用无特权服务账号在解压目录运行以下命令。可用 systemd 或等价的守护程序设置失败时重启。解包根目录的 `README.md` 有本机启动和托管配对步骤。

   ```sh
   VOXEL_PUBLIC_ORIGIN=https://studio.example.org VOXEL_WEB_PORT=4194 node apps/web/server.mjs
   ```

2. 配置 DNS A/AAAA 指向实际入口。Caddy 配置见下。保留 Host，允许长轮询。按路由对注册、授权尝试及并发窗口限流，对已配对工具流量单独设限。日志去掉 URL 查询参数、配对码、请求体与授权头，短期保留。单实例持有短期会话，滚动升级后提示重新配对。

   ```caddyfile
   studio.example.org {
       reverse_proxy 127.0.0.1:4194
   }
   ```

3. 从公网访问首页和 `/health`，核对协议 2、`oauth/web` 和 `accepting: true`，检查 `/.well-known/oauth-authorization-server` 中 issuer 为实际 HTTPS 域名。确认无凭据 POST 到 `/mcp` 返回 401。开两套独立浏览器资料，分别配对，读出各自工程名、预览、提交、撤销并重新打开工程。拒绝配对、配对过期、服务重启也应可重新生成配对码。
4. 保留上一版只读目录及其 ZIP 哈希。回滚时切换工作目录并重启服务。浏览器工程请用户另存 `.voxelproj` 备份，服务器备份覆盖配置、示例和部署包。

### HTTPS 页面与本机中继的边界

纯静态 HTTPS 站点可浏览工作台和使用兼容的模型 API。MCP 需要显式配置的同源托管服务，公网网页不会访问本机 4189。对外代理只接入已配置 HTTPS 来源的 OAuth 实例。未设置公开来源时，服务只用于受信任的同机进程，请避免 LAN、代理、隧道和容器转发。
"""

WEB_BLOCK_DATA_MD = """\
# Building exchange block data

- `java-1.20.1.json` records the 1,003 block IDs, property values and defaults from the Java 1.20.1 server's `net.minecraft.data.Main --reports` output. Its per-state indexes connect Java states with the Bedrock conversion table.
- `bedrock-1.20.0.json` pairs all 24,135 Java 1.20.1 states with the 8,169 corresponding target states used in Bedrock 1.20.0. The MIT-licensed [Geyser mapping](https://github.com/GeyserMC/mappings/tree/bff5fad3284864fdfad4e7f66aea45cdb20cf401) supplies the cross-edition correspondence. Every output tuple was independently checked against the [versioned Bedrock palette](https://github.com/GeyserMC/Geyser/blob/b344e21f7f729998eb4b1b7d948bc184594b8864/core/src/main/resources/bedrock/block_palette.1_20_0.nbt), including the state value types and palette version. The unit of the mapping is a block state. Block entities, world ticks, inventories, banners, flower pots, double chests, and other state that depends on world context may need additional conversion. The Geyser license is included as [Geyser-MIT.txt](Geyser-MIT.txt).
- `legacy-java-1.12.json` records 1,691 supported numeric ID and metadata pairs. The mapping combines the vanilla Java 1.20.1 flattening and data fixers with the [legacy ID reference](https://github.com/PrismarineJS/minecraft-data/blob/11fed0c9126d8a4f9a72ee4809f66d996f503688/data/pc/common/legacy.json) to distinguish known entries from implicit defaults. A final Java 1.20.1 registry check verifies each resulting block name and property. Numeric IDs and layout are read using the same published convention as [WorldEdit's Alpha reader](https://github.com/EngineHub/WorldEdit/blob/7.3.19/worldedit-core/src/main/java/com/sk89q/worldedit/extent/clipboard/io/MCEditSchematicReader.java).
- `genmc-java.json` records IDs and state value sets accepted by the deployed [genMC export and import](https://genmc.app/docs/build-export) client, measured from its public block catalogue. It is used only to validate generator JSON and omits textures, block models, viewer code, and user data. It captures the catalog at the time of the interoperability test.

The Minecraft block and state identifiers in these tables describe the corresponding games. Archivox uses no game binaries, textures or models for the conversions.
"""

root = Path(__file__).resolve().parents[2]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("output", type=Path)
destination = parser.parse_args().output.resolve()
build = root / "apps/studio/dist"
if not (build / "index.html").is_file():
    parser.error("Build apps/studio before packaging.")

destination.parent.mkdir(parents=True, exist_ok=True)
with NamedTemporaryFile(dir=destination.parent, delete=False) as temporary:
    staged = Path(temporary.name)
try:
    with ZipFile(staged, "w", ZIP_DEFLATED) as package:
        for file in sorted(build.rglob("*")):
            if file.is_file() and not file.name.startswith("."):
                package.write(file, str(file.relative_to(root)))
        for name in ("apps/web/server.mjs", "apps/relay/server.mjs", "apps/relay/oauth.mjs", "apps/relay/tools.mjs",
                     "apps/relay/deployment.mjs", "apps/relay/local.mjs", "apps/relay/windows.mjs", "apps/relay/mcp.mjs",
                     "apps/relay/schema.mjs", "apps/relay/catalog.mjs", "apps/relay/image-result.mjs",
                     "apps/relay/sceneDiagnostics.mjs", "apps/relay/generated/catalog.runtime.json"):
            package.write(root / name, name)
        package.writestr("README.md", WEB_README_MD.encode("utf-8"))
        package.writestr("web-deployment.md", WEB_DEPLOYMENT_MD.encode("utf-8"))
        package.writestr("sources/block-data.md", WEB_BLOCK_DATA_MD.encode("utf-8"))
        package.write(root / "packages/schematic/src/data/Geyser-MIT.txt", "sources/Geyser-MIT.txt")
    staged.replace(destination)
finally:
    staged.unlink(missing_ok=True)
