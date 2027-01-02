# v0.1 安装包与第三方材料核对

## 适用范围

本说明适用于从当前源码生成的本地 npm 压缩包。项目自己的封装采用 [MIT](../LICENSE)。安装包不含 node_modules、浏览器压缩包或浏览器缓存。第三方包由安装端 npm 解析，浏览器由使用者另行安装。请保留原包、来源和声明。独立包和源码安装可能解析出不同的间接依赖，应分别查看同次验收的 `consumer.json` 与 `dependencies.json`。

## 原始 npm 归档

按 [源码锁](../package-lock.json) 的安装路径、版本、下载地址和 SHA-512 核对 145 个原始包，包括本机不安装的可选平台包。重新解析各包的 package.json，核对名称、版本和许可证字段。对匹配命名规则的许可、归属和第三方声明逐文件计算 SHA-256，保留嵌套路径。共 131 份，见[逐包摘要](evidence/v01-npm-notices.json)。摘要中的空数组表示在该归档内未找到单列的此类文件，不能解释为免除许可条件。CI 将安装目录里实际发现的声明与上述摘要逐一比较。

下面的复核命令只读取本地缓存与指定目录。显式追加 `--download-missing` 时才会向锁定的 npm 官方地址补取原包，写入新文件前先验证 SHA-512。脚本不会解包到文件系统，也不运行其中的代码。依赖锁确有变更时可用 `--output` 写到另一个新文件，复核差异后再更新清单。

```bash
python3 scripts/review-archives.py --cache "$(npm config get cache)" --archives /absolute/package-archives
node scripts/verify-dependencies.mjs
```

22 个包未单列许可文件，分为两组。

- `@crawlee/fs-storage-native` 0.2.2 与 `impit` 0.14.10 各含一个装载包和八个可选系统包。两组声明 Apache-2.0。涉及原生库再分发时，需逐构建核对所链接的第三方组件，保留适用的许可、修改说明与 NOTICE。参阅 [Apache 2.0 第四节](https://www.apache.org/licenses/LICENSE-2.0)、[Crawlee Storage](https://github.com/apify/crawlee-storage)及 [Impit](https://github.com/apify/impit)。
- `@sapphire/async-queue` 1.5.5 和 `@tokenizer/token` 0.3.0 声明 MIT，`boolbase` 1.0.0 声明 ISC，`language-subtag-registry` 0.3.23 声明 CC0-1.0。后续若捆绑这些包，须同时检查随包 README 与对应上游版本。token 的 README 含许可正文，语言注册表的 README 标明了数据许可。

## 干净安装时的间接依赖

独立 npm 包声明 12 个精确版本的直接依赖。间接依赖范围由安装时的 npm 解析。复核时源码锁有 145 项，消费端锁有 144 项，源码专用的 TypeScript 未随包安装。在 Linux x64、Windows x64 与 GX10 的预期清单中，各有 15 个其他平台可选包被省略。不能用 Linux 的二进制清单证明 Windows 验收。

[消费端差异及许可文件](evidence/v01-consumer-notices.json)列出发生变化的 24 个包，包括版本、许可、SHA-512 和共 24 个许可文件的 SHA-256。复核时用实际归档里的 consumer.json 重建安装清单摘要，先核对源码锁全部原包，再复核差异项。下面命令不下载依赖，本地缺少原包时可显式使用前述补取选项。

```bash
python3 scripts/review-archives.py --cache "$(npm config get cache)" --archives /absolute/package-archives --consumer /absolute/consumer.json --platform linux-x64
```

Linux 和 Windows 均在初装、卸载前和离线重装后读取实际安装文件。项目本身按 `package.json` 和其中 `files` 列出的具体文件及目录，与本次源码和编译输出按相对路径逐文件核对字节，包括 LICENSE、使用说明、第三方材料和示例。缺少文件、出现额外文件、以链接代替文件或内容不同都会导致检查失败。项目根目录下的 node_modules 单独按消费端锁核对。

安装验收使用初始没有其他依赖的一次性应用。应用声明、公开锁的根条目和安装包条目必须指向同一份本地压缩包。隐藏锁 `node_modules/.package-lock.json` 必须与公开锁中的实装条目一致。Linux 核对命令链接、目标和执行权限，Windows 核对 npm 生成的批处理、PowerShell 和 Shell 三种入口的相对目标、参数转发及文件内容是否保持一致。卸载后应用声明应恢复原样，公开锁和仍存在的隐藏锁都不能有残留依赖。允许 npm 留下空的作用域目录和空的 `.bin`。有其他依赖的业务项目不适用这项清空检查。

Linux 安装包验收逐条比对分页任务的原始交付和 JSONL、JSON、CSV 导出结果。核对记录顺序、完整字段、导出报告中的任务快照及文件摘要。CSV 由 Python 标准库读取，同时核对列名、展示列和每行的 `record_json`。分页样例的 `source_record_id` 为空，带显示转义的 ID 由专门的导出测试覆盖。每次导出后复核原任务目录未变。

Linux 安装包验收另行核对由 CLI 和 SDK 各自清理的一个任务。预览前逐个核对导出文件的 SHA-256，并记录全部四个任务的来源、末次事件序号、文件数和字节数。核对预览报告中的保护范围和统计，确认预览、查询以及被拒绝的导出都未改变测试数据。每次删除后立即校验其他任务和导出目录的文件名、类型、权限与内容，避免后一次删除掩盖前一次的误改。每次清理后核对执行报告、保护项和完成回执，确认原任务、导出和暂存内容都已移除。离线重装后再次核对两份回执的原始字节及清理目录。

所有写入进程退出后，验收程序对整个测试数据目录的相对路径、文件类型、权限和文件内容计算摘要，卸载后复核。离线重装后还要核对原锁和数据摘要。Linux 通过重装生成的 `web-collector` 命令逐一读回 18 个保留任务，双浏览器安装另有 4 个任务。任务清单来自采集时的实际输出，包括恢复、重试和失败任务，排除已由清理用例删除的两个任务。每项核对记录、状态、事件序列、SQLite 和命令输出。Python 示例仅交付记录和摘要，其事件按落盘文件与 SQLite 交叉核对。读回后重新验证安装树并再次卸载，检查两份锁、残留目录和数据摘要。Windows 原生作业在初装和重装后分别用 `web-collector.cmd`、`web-collector.ps1` 和 Git for Windows 的 Shell 入口读取全部 18 个任务，按场景核对原始事件、记录、SQLite、任务状态与命令输出。两平台均在读取后再次确认数据未变。该检查不执行离线浏览器采集。

安装验收核对第三方包的 npm 官方原包地址。逐个比较磁盘上的包声明与消费端锁中的系统、处理器、运行库、必需和可选依赖声明。按 SHA-512 匹配已复核的原包时，还要核对这五项，覆盖安装位置变动和未安装的可选包。各次安装树和单列声明须一致。安装结果的 `consumerNotices.platform` 标明实际平台，`consumerNotices.packages` 按包的安装路径保存文件相对路径和 SHA-256。嵌套的依赖单独计入其所属包。当前每个平台安装 129 个第三方包，共 130 份声明。目录没有单列声明时保留空数组。归档复核会合并源码锁和消费端差异的原包清单，排除源码专用及本平台省略的依赖，再逐项比对。缺少该字段的旧报告只能用原提交的程序复核。

离线程序按原包的系统、处理器和运行库要求重算省略项，核对直接依赖的版本与原包完整性，从每个引用方就近解析必需依赖并复核精确版本。生成和读取共用清单时，还会分别检查 Linux x64、Linux ARM64 和 Windows x64 的依赖关系。例如，Linux x64 安装时可以省略 Windows 专用二进制包，但共用清单必须让 Windows 加载器能找到对应版本。这项静态检查不能替代各平台的实际安装验收。当前 24 个差异包均无平台限制。

原生加载器随间接依赖升级时，程序按源码锁中已核对的平台包确定目标平台需要的依赖，再从消费端加载器的实际安装位置查找最近的副本，按当前加载器声明的版本或范围核对。即使安装位置变化，缺少目标平台的依赖声明、找不到适用的二进制包或被不兼容的内层版本遮蔽，复核都会失败。

源码锁中有多个同名加载器时，优先按原包 SHA-512 匹配。升级后若没有相同原包，则从项目根目录沿两棵依赖树共同的引用关系查找来源。多个引用方共享一个升级后的副本时，逐一核对各来源要求。找不到共同引用方时，保留所有同名候选的要求，避免安装位置或锁文件顺序影响结论。

同一 SHA-512 对应的原包出现在多个位置时，先核对每个副本的包名、版本、许可证、依赖声明和平台条件，再计算各平台的省略项。源码锁、差异清单和消费端锁中的声明发生冲突时，复核失败。各路径的安装标记可以不同，普通依赖被同名可选依赖覆盖时按 npm 的覆盖规则比较。

读取共用清单和回放安装回执时，程序根据源码锁和还原出的依赖树重新生成差异，逐项核对原版本、变更内容和路径顺序。源码专用路径必须存在于源码锁中，不能重复或同时列为变更项。共用清单只保存跨平台信息，各平台的安装数量和省略项保留在对应回执中。

公共工作流分别核对 Linux 两次干净安装和 Windows 原生安装。间接版本、完整性值、声明或来源专用路径变化时保留实际结果，消费端复核项标为 BLOCKED。应重新检查新增和移除的依赖、原包和许可，再更新差异清单。清点完成不代表已获准重打包或再分发。

清单的 `manifests` 按差异包路径保存原包声明的依赖、可选依赖、同伴依赖及其可选标记和平台条件。无相关声明的包也保留空对象。当前 24 份清单包含 20 条普通必需依赖和 1 条必需同伴依赖。例如，消费端的 `minimatch@11.0.33` 要求 `@isaacs/nonrecursive-glob-match@^1.1.15` 和 `brace-expansion@^5.1.6`，仅符合源码锁旧版的范围仍可能导致验收失败。

使用 `--consumer` 时须安装项目指定版本的 Node。默认平台为 Linux x64，与 CI 独立安装任务一致。复核其他平台的消费端记录时，按记录来源显式指定 `--platform win32-x64` 或 `--platform linux-arm64`。脚本在比较清单或用 `--output` 写出新清单前，根据原包声明、实际省略路径和目标平台复查安装树，不执行原包代码。清单本身仍可跨平台使用。

原包复核和 CI 按实际安装位置检查已知原包的依赖关系，覆盖当前使用的精确版本、插入符、波浪号、通配符 `*`、最低版本、严格小于某一版本的上限和带上界的区间。回放遇到尚未支持的范围语法会失败。新解析仍由 npm 安装，未复核原包的完整依赖声明只能在实装时检查，A30 保持阻塞。更新清单后须重新核对候选中的清单摘要。历史运行应在原提交上回放。

[主干严格验收 52031850581](https://github.com/kongbu0621/web-collector-core/actions/runs/52031850581) 中，同一安装包在 Linux 汇总任务解析到 `minimatch@11.0.28`，早先的双浏览器和 Windows 任务仍解析到 `11.0.27`。该次 A30 保留 BLOCKED。按汇总归档的 `consumer.json` 复核两版原包，运行依赖和 BlueOak-1.0.0 的 `LICENSE.md` 摘要不变。

[PR #34 验收 52393768170](https://github.com/kongbu0621/web-collector-core/actions/runs/52393768170) 的 Linux 和 Windows 安装均解析到 `minimatch@11.0.29`。核对两版原包，源码及构建文件有变化，运行依赖、Node 版本要求和许可文件摘要一致。同轮较早的 Windows 和双浏览器安装解析到 `@isaacs/nonrecursive-glob-match@1.1.13`，Linux 汇总安装解析到 `1.1.14`。两版原包均无运行依赖，代码有变化，BlueOak-1.0.0 的许可文件摘要一致。该次 A30 保留 BLOCKED。

GX10 重新解析并安装后，从原包重建的清单与该次 Linux 汇总记录对应的清单一致。

[PR #34 验收 52405071161](https://github.com/kongbu0621/web-collector-core/actions/runs/52405071161) 的 Windows 原生安装解析到 `minimatch@11.0.30`，与原清单不符。GX10 独立安装复现了这项变化。对照两个版本的原包，变动限于包声明、两种模块格式的压缩文件及其源映射。新版本将 `@isaacs/nonrecursive-glob-match` 的依赖范围从 `^1.1.13` 改为 `^1.1.14`，实装仍为 `1.1.14`。Node 版本要求与 BlueOak-1.0.0 许可文件摘要不变。原运行的 A30 阻塞记录保留。

[PR #40 验收 52571664794](https://github.com/kongbu0621/web-collector-core/actions/runs/52571664794) 中，Linux 和 Windows 安装均解析到 `minimatch@11.0.31`，与前一版本的运行依赖、Node 版本要求和许可文件摘要一致。

当前消费端清单只接受 `minimatch@11.0.33` 和 `@isaacs/nonrecursive-glob-match@1.1.15` 及其对应的 SHA-512，源码锁仍分别为 `11.0.12` 和 `1.1.0`。本清单用于验收，不能固定将来安装的间接版本。消费方需要重复构建时，应保留自己首次验证通过的锁文件，之后用 `npm ci` 复装。

[PR #42 验收 52287538096](https://github.com/kongbu0621/web-collector-core/actions/runs/52287538096) 中，Linux 两次干净安装和 Windows 原生安装均解析到 `adm-zip@0.6.2`，触发 A30 阻塞。按三份安装记录核对源码锁与消费端差异，新增差异只有该包。两个版本的原包均未声明运行依赖，MIT 的 `LICENSE` 内容一致，包内代码有变动。消费端清单已更新，源码锁仍使用 `0.6.1`。原运行的阻塞结论保留。

[PR #42 验收 52295627696](https://github.com/kongbu0621/web-collector-core/actions/runs/52295627696) 中，Windows 安装仍解析到 `adm-zip@0.6.2`，两次 Linux 安装解析到 `0.6.3`，该次 A30 保留 BLOCKED。复核两版原包后确认 MIT 许可文件内容一致，均无运行依赖，代码和类型声明有变化。当前消费端清单只接受 `0.6.3` 及其对应的 SHA-512，源码锁仍为 `0.6.1`。

[PR #45 验收 52678771874](https://github.com/kongbu0621/web-collector-core/actions/runs/52678771874) 和[主干验收 52680426073](https://github.com/kongbu0621/web-collector-core/actions/runs/52680426073) 的 6 份 Linux 与 Windows 安装记录均解析到 `electron-to-chromium@1.5.516`。对照 `1.5.515` 原包，变化仅涉及版本号及 Electron `45.8.3` 与 Chromium `156.0.8078.159` 的双向映射。两版均无运行依赖，入口代码和 ISC 许可文件一致。6 份记录重建的清单逐字节一致。消费端清单已更新至 `1.5.516`，源码锁仍为 `1.5.506`。两次验收的 A30 阻塞结论保留。

在 GX10 上干净安装[主干验收 52767812648](https://github.com/kongbu0621/web-collector-core/actions/runs/52767812648) 的原包时，重新解析的 3 个间接依赖与原归档不同。原归档的 A30 结论仅适用于当时的安装树。更新前的清单对这次新安装返回 BLOCKED。

| 间接依赖 | 原归档版本 | 本次安装版本 | 原包差异 |
| --- | --- | --- | --- |
| `@isaacs/nonrecursive-glob-match` | 1.1.14 | 1.1.15 | 模块代码、类型声明和源映射 |
| `electron-to-chromium` | 1.5.516 | 1.5.517 | Electron 与 Chromium 的完整版本映射 |
| `node-releases` | 2.0.71 | 2.0.72 | Node.js 发布数据 |

逐对核对原包后，三个包的 package.json 均只有版本号变化。对应的 BlueOak-1.0.0、ISC 和 MIT 许可文件逐字节一致。消费端清单更新这三组版本和 SHA-512，源码锁不变。各平台仍须按实际安装结果独立复核。

[PR #48 验收 53136682651](https://github.com/kongbu0621/web-collector-core/actions/runs/53136682651) 的两份 Linux x64 和一份 Windows x64 安装记录均出现以下 3 项变化。按平台分别复核原包和安装树，重建的消费端清单逐字节一致。该次运行的 A30 和 F20 保留 BLOCKED。

| 间接依赖 | 原清单版本 | 实装版本 | 原包差异 |
| --- | --- | --- | --- |
| `electron-to-chromium` | 1.5.517 | 1.5.518 | Electron 与 Chromium 的完整版本映射 |
| `lru-cache` | 11.6.8 | 11.6.9 | 源码、构建产物、类型声明和源映射 |
| `minimatch` | 11.0.31 | 11.0.33 | 源码、构建产物、源映射和依赖范围 |

三组新旧原包的许可文件及 Node 版本要求均未改变。仅 `minimatch` 调整了运行依赖，将 `@isaacs/nonrecursive-glob-match` 的范围从 `^1.1.14` 提至 `^1.1.15`，实装仍为 `1.1.15`。消费端清单同步更新三个版本、SHA-512 和上述依赖范围，源码锁保持不变。

[主干严格验收 53163157695](https://github.com/kongbu0621/web-collector-core/actions/runs/53163157695) 中，双浏览器和 Windows 作业安装了 `domhandler@6.0.1`，长测结束后的 Linux 汇总作业安装了 `6.0.2`。三份安装记录对应同一原包，各自使用独立的消费端锁。该次 A30、F20 和 G12 保留 BLOCKED。

按三份安装记录分别重建差异清单，唯一新增项为 `node_modules/domhandler`。`@crawlee/utils` 允许 `^6.0.1`。两版原包的 BSD-2-Clause 许可文件逐字节一致，Node 要求仍为 `>=20.19.0`，运行依赖仍为 `domelementtype@^3.0.0`。新版调整了节点克隆与位置记录、类型声明和构建配置，移除了两个声明映射文件。消费端清单仅收录本次复核的 `6.0.2` 原包及其声明，源码锁保持不变。新候选仍需逐平台核对实际安装树。

[主干严格验收 53228152741](https://github.com/kongbu0621/web-collector-core/actions/runs/53228152741) 的 Linux 双浏览器和 Windows 原生安装各有两项变化。两个平台按各自的省略项和安装树复核，重建的差异清单逐字节一致。

| 间接依赖 | 原清单版本 | 实装版本 | 原包差异 |
| --- | --- | --- | --- |
| `baseline-browser-mapping` | 2.11.46 | 2.11.47 | 更新两种模块格式的浏览器数据，包声明仅变更版本号 |
| `browserslist` | 4.30.0 | 4.30.1 | 更新查询解析、命令行和 Node.js 实现，调整四项依赖范围 |

两版原包的 Apache-2.0 和 MIT 许可文件分别保持一致。`browserslist` 新声明要求 `baseline-browser-mapping@^2.11.46`、`electron-to-chromium@^1.5.517`、`node-releases@^2.0.72` 和 `update-browserslist-db@^1.4.1`。实装版本分别为 2.11.47、1.5.518、2.0.72 和 1.4.1。源码锁不变。冻结后至实站预检前，建议再用候选原包干净安装并对照已复核清单，发现新解析时先复核依赖。严格运行仍按每个作业实际安装的结果判定。

在提交 `32c6052` 的实站预检前，GX10 重新解析并干净安装了冻结原包。`camoufox-js` 允许 `maxmind@^5.0.0`，本次解析从源码锁的 5.1.1 变为 5.1.2。新版 `maxmind` 将 `mmdb-lib` 从 3.0.5 调整为 3.0.7，仍要求 `tiny-lru@13.1.1`。原清单对该安装结果判为 BLOCKED。

逐对核对 npm 原包，`maxmind` 仅变更包声明，`mmdb-lib` 变更包声明和 `lib/ip.js`。两个包各自的 MIT 许可文件均与旧版逐字节一致。消费端清单记录这两个新版本、原包完整性及依赖声明。源码锁保持不变。各平台仍须用实际安装结果复核。

## 需要单独复核的依赖

| 组件 | 本次核对的边界 |
| --- | --- |
| camoufox-js 0.14.0 | 声明 MPL-2.0。改动或分发受覆盖文件时核对源文件及获取方式，参阅 [Mozilla 的 MPL 说明](https://www.mozilla.org/en-US/MPL/2.0/FAQ/)。 |
| ua-parser-js 2.0.11 | 经 camoufox-js 引入，声明 AGPL-3.0-or-later。两个图标目录还有各自的许可。项目的 MIT 文件没有覆盖这些材料。涉及集成分发或对外提供网络服务时，须按实际组合、修改和部署方式另行评估源码提供及许可兼容性。参阅 [上游版本说明](https://docs.uaparser.dev/intro/whats-new/)。 |
| caniuse-lite（源码锁 1.0.30001832，消费端 1.0.30001835） | 间接依赖，数据声明 CC-BY-4.0。复用数据时检查署名、许可链接和变更说明，见 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)。 |

## 浏览器与再分发

浏览器可执行文件及其附带组件不在 npm 安装包内。三个平台各有完整 Chromium 或 Chrome、无界面构建和 Camoufox 的锁定条目。下载时验证归档摘要，运行前验证所选文件。完整构建、无界面构建和不同平台的条款与随附文件应分别检查。参阅 [Chrome 附加条款](https://www.google.com/chrome/terms/)、[Camoufox 上游](https://github.com/daijro/camoufox)和 [Mozilla 软件分发政策](https://www.mozilla.org/en-US/foundation/trademarks/distribution-policy/)。

[九个原始归档的复核摘要](evidence/v01-browser-notices.json)记录各自的平台、构建名、对应平台的完整锁文件摘要、ZIP 摘要和按文件名找到的单列声明。Linux 与 Windows x64 的无界面构建各有 LICENSE.headless_shell，Linux x64 完整 Chrome 还提供 WidevineCdm/LICENSE。其他六个包未匹配单列名称。该检查没有遍历二进制中的内置声明或每一份嵌套资源包。

在对应源码根目录运行 `python3 scripts/review-browser-archives.py --archives /absolute/browser-archives`，目录内按 SHA-256 小写十六进制摘要加 .zip 命名。程序只读取本地归档，按安装器使用的目录核对 9 份 ZIP 中全部 111 个锁定文件的路径和摘要，并复核完整归档与单列声明。锁定文件缺失、重名、类型或内容不符时均会失败。即使 ZIP 没变，修改版本、下载地址或文件清单也须重新复核平台锁，更新清单和候选检查中的清单摘要。参见[候选包复核](v01-candidate.md)。

工程清点覆盖本仓库的依赖解析和实际包边界。报告保留 `redistribution_clearance = NOT_ASSESSED`。本次没有批准或实施第三方二进制再分发。若交付范围扩大至离线镜像、浏览器缓存、原生模块合集或对外服务，先按具体用途核对许可、源代码、声明、商标及相关组件。
