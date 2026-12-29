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

[消费端差异及许可文件](evidence/v01-consumer-notices.json)列出发生变化的 21 个包，包括版本、许可、SHA-512 和共 21 个许可文件的 SHA-256。复核时用实际归档里的 consumer.json 重建安装清单摘要，先核对源码锁全部原包，再复核差异项。下面命令不下载依赖，本地缺少原包时可显式使用前述补取选项。

```bash
python3 scripts/review-archives.py --cache "$(npm config get cache)" --archives /absolute/package-archives --consumer /absolute/consumer.json
```

Linux 和 Windows 均在初装、卸载前和离线重装后读取实际安装文件。项目本身按 `package.json` 和其中 `files` 列出的具体文件及目录，与本次源码和编译输出按相对路径逐文件核对字节，包括 LICENSE、使用说明、第三方材料和示例。缺少文件、出现额外文件、以链接代替文件或内容不同都会导致检查失败。项目根目录下的 node_modules 单独按消费端锁核对。

安装验收使用初始没有其他依赖的一次性应用。应用声明、公开锁的根条目和安装包条目必须指向同一份本地压缩包。隐藏锁 `node_modules/.package-lock.json` 必须与公开锁中的实装条目一致。Linux 核对命令链接、目标和执行权限，Windows 核对 npm 生成的批处理、PowerShell 和 Shell 三种入口的相对目标、参数转发及文件内容是否保持一致。卸载后应用声明应恢复原样，公开锁和仍存在的隐藏锁都不能有残留依赖。允许 npm 留下空的作用域目录和空的 `.bin`。有其他依赖的业务项目不适用这项清空检查。

Linux 安装包验收逐条比对分页任务的原始交付和 JSONL、JSON、CSV 导出结果。核对记录顺序、完整字段、导出报告中的任务快照及文件摘要。CSV 由 Python 标准库读取，同时核对列名、展示列和每行的 `record_json`。分页样例的 `source_record_id` 为空，带显示转义的 ID 由专门的导出测试覆盖。每次导出后复核原任务目录未变。

Linux 安装包验收另行核对由 CLI 和 SDK 各自清理的一个任务。预览前逐个核对导出文件的 SHA-256，并记录全部四个任务的来源、末次事件序号、文件数和字节数。核对预览报告中的保护范围和统计，确认预览、查询以及被拒绝的导出都未改变测试数据。每次删除后立即校验其他任务和导出目录的文件名、类型、权限与内容，避免后一次删除掩盖前一次的误改。每次清理后核对执行报告、保护项和完成回执，确认原任务、导出和暂存内容都已移除。离线重装后再次核对两份回执的原始字节及清理目录。

所有写入进程退出后，验收程序对整个测试数据目录的相对路径、文件类型、权限和文件内容计算摘要，卸载后复核。离线重装后还要核对原锁和数据摘要。Linux 通过重装生成的 `web-collector` 命令逐一读回 18 个保留任务，双浏览器安装另有 4 个任务。任务清单来自采集时的实际输出，包括恢复、重试和失败任务，排除已由清理用例删除的两个任务。每项核对记录、状态、事件序列、SQLite 和命令输出。Python 示例仅交付记录和摘要，其事件按落盘文件与 SQLite 交叉核对。读回后重新验证安装树并再次卸载，检查两份锁、残留目录和数据摘要。Windows 原生作业在初装和重装后分别用 `web-collector.cmd`、`web-collector.ps1` 和 Git for Windows 的 Shell 入口读取全部 18 个任务，按场景核对原始事件、记录、SQLite、任务状态与命令输出。两平台均在读取后再次确认数据未变。该检查不执行离线浏览器采集。

安装验收核对第三方包的 npm 官方原包地址。逐个比较磁盘上的包声明与消费端锁中的系统、处理器、运行库、必需和可选依赖声明。按 SHA-512 匹配源码锁中的原包时，还要核对这五项。对消费端清单收录的差异包，复核其平台限制。安装位置变动和未安装的可选包也要核对锁中的声明。各次安装树和单列声明须一致。安装结果的 `consumerNotices.platform` 标明实际平台，`consumerNotices.packages` 按包的安装路径保存文件相对路径和 SHA-256。嵌套的依赖单独计入其所属包。当前每个平台安装 129 个第三方包，共 130 份声明。目录没有单列声明时保留空数组。归档复核会合并源码锁和消费端差异的原包清单，排除源码专用及本平台省略的依赖，再逐项比对。缺少该字段的旧报告只能用原提交的程序复核。

离线程序按原包的系统、处理器和运行库要求重算省略项，核对直接依赖的版本与原包完整性，从每个引用方就近解析必需依赖并复核精确版本。生成新清单时也要通过这些检查。如果差异包有平台限制，清单中的 `selectors` 按安装路径保存相应的 `os`、`cpu`、`libc` 字段。当前 21 个差异包均无平台限制。

公共工作流分别核对 Linux 两次干净安装和 Windows 原生安装。间接版本、完整性值、声明或来源专用路径变化时保留实际结果，消费端复核项标为 BLOCKED。应重新检查新增和移除的依赖、原包和许可，再更新差异清单。清点完成不代表已获准重打包或再分发。

[主干严格验收 52031850581](https://github.com/kongbu0621/web-collector-core/actions/runs/52031850581) 中，同一安装包在 Linux 汇总任务解析到 `minimatch@11.0.28`，早先的双浏览器和 Windows 任务仍解析到 `11.0.27`。该次 A30 保留 BLOCKED。按汇总归档的 `consumer.json` 复核两版原包，运行依赖和 BlueOak-1.0.0 的 `LICENSE.md` 摘要不变。当时源码锁中的版本为 `11.0.12`。

本次重新安装后，`minimatch` 从 `11.0.28` 变为 `11.0.30`，`@isaacs/nonrecursive-glob-match` 从 `1.1.13` 变为 `1.1.14`，`adm-zip` 从与源码锁一致的 `0.6.1` 变为 `0.6.3`。消费端清单已按原包重建，仅接受本次复核的解析结果和完整性值。本清单用于验收，不能固定将来安装的间接版本。消费方需要重复构建时，应保留自己首次验证通过的锁文件，之后用 `npm ci` 复装。

## 需要单独复核的依赖

| 组件 | 本次核对的边界 |
| --- | --- |
| camoufox-js 0.14.0 | 声明 MPL-2.0。改动或分发受覆盖文件时核对源文件及获取方式，参阅 [Mozilla 的 MPL 说明](https://www.mozilla.org/en-US/MPL/2.0/FAQ/)。 |
| ua-parser-js 2.0.11 | 经 camoufox-js 引入，声明 AGPL-3.0-or-later。两个图标目录还有各自的许可。项目的 MIT 文件没有覆盖这些材料。涉及集成分发或对外提供网络服务时，须按实际组合、修改和部署方式另行评估源码提供及许可兼容性。参阅 [上游版本说明](https://docs.uaparser.dev/intro/whats-new/)。 |
| caniuse-lite 1.0.30001832 | 间接依赖，数据声明 CC-BY-4.0。复用数据时检查署名、许可链接和变更说明，见 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)。 |

## 浏览器与再分发

浏览器可执行文件及其附带组件不在 npm 安装包内。三个平台各有完整 Chromium 或 Chrome、无界面构建和 Camoufox 的锁定条目。下载时验证归档摘要，运行前验证所选文件。完整构建、无界面构建和不同平台的条款与随附文件应分别检查。参阅 [Chrome 附加条款](https://www.google.com/chrome/terms/)、[Camoufox 上游](https://github.com/daijro/camoufox)和 [Mozilla 软件分发政策](https://www.mozilla.org/en-US/foundation/trademarks/distribution-policy/)。

[九个原始归档的复核摘要](evidence/v01-browser-notices.json)记录各自的平台、构建名、ZIP 摘要和按文件名找到的单列声明。Linux 与 Windows x64 的无界面构建各有 LICENSE.headless_shell，Linux x64 完整 Chrome 还提供 WidevineCdm/LICENSE。其他六个包未匹配单列名称。该检查没有遍历二进制中的内置声明或每一份嵌套资源包。

在对应源码根目录运行 `python3 scripts/review-browser-archives.py --archives /absolute/browser-archives`，目录内按 SHA-256 小写十六进制摘要加 .zip 命名。程序只读取本地归档，复核完整摘要和单列声明，缺失或不一致即失败。参见[候选包复核](v01-candidate.md)。

工程清点覆盖本仓库的依赖解析和实际包边界。报告保留 `redistribution_clearance = NOT_ASSESSED`。本次没有批准或实施第三方二进制再分发。若交付范围扩大至离线镜像、浏览器缓存、原生模块合集或对外服务，先按具体用途核对许可、源代码、声明、商标及相关组件。
