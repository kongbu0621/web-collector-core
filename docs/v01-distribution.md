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

公共工作流分别核对 Linux 两次干净安装和 Windows 原生安装。间接版本、完整性值、声明或来源专用路径变化时保留实际结果，消费端复核项标为 BLOCKED。应重新检查新增和移除的依赖、原包和许可，再更新差异清单。清点完成不代表已获准重打包或再分发。

[主干严格验收 52031850581](https://github.com/kongbu0621/web-collector-core/actions/runs/52031850581) 中，同一安装包在 Linux 汇总任务解析到 `minimatch@11.0.28`，早先的双浏览器和 Windows 任务仍解析到 `11.0.27`。该次 A30 保留 BLOCKED。按汇总归档的 `consumer.json` 复核两版原包，运行依赖和 BlueOak-1.0.0 的 `LICENSE.md` 摘要不变。

[PR #34 验收 52393768170](https://github.com/kongbu0621/web-collector-core/actions/runs/52393768170) 的 Linux 和 Windows 安装均解析到 `minimatch@11.0.29`。核对两版原包，源码及构建文件有变化，运行依赖、Node 版本要求和许可文件摘要一致。同轮较早的 Windows 和双浏览器安装解析到 `@isaacs/nonrecursive-glob-match@1.1.13`，Linux 汇总安装解析到 `1.1.14`。两版原包均无运行依赖，代码有变化，BlueOak-1.0.0 的许可文件摘要一致。该次 A30 保留 BLOCKED。

GX10 重新解析并安装后，从原包重建的清单与该次 Linux 汇总记录对应的清单一致。

[PR #34 验收 52405071161](https://github.com/kongbu0621/web-collector-core/actions/runs/52405071161) 的 Windows 原生安装解析到 `minimatch@11.0.30`，与原清单不符。GX10 独立安装复现了这项变化。对照两个版本的原包，变动限于包声明、两种模块格式的压缩文件及其源映射。新版本将 `@isaacs/nonrecursive-glob-match` 的依赖范围从 `^1.1.13` 改为 `^1.1.14`，实装仍为 `1.1.14`。Node 版本要求与 BlueOak-1.0.0 许可文件摘要不变。原运行的 A30 阻塞记录保留。

当前消费端清单只接受 `minimatch@11.0.30` 和 `@isaacs/nonrecursive-glob-match@1.1.14` 及其对应的 SHA-512，源码锁仍分别为 `11.0.12` 和 `1.1.0`。本清单用于验收，不能固定将来安装的间接版本。消费方需要重复构建时，应保留自己首次验证通过的锁文件，之后用 `npm ci` 复装。

[PR #42 验收 52287538096](https://github.com/kongbu0621/web-collector-core/actions/runs/52287538096) 中，Linux 两次干净安装和 Windows 原生安装均解析到 `adm-zip@0.6.2`，触发 A30 阻塞。按三份安装记录核对源码锁与消费端差异，新增差异只有该包。两个版本的原包均未声明运行依赖，MIT 的 `LICENSE` 内容一致，包内代码有变动。消费端清单已更新，源码锁仍使用 `0.6.1`。原运行的阻塞结论保留。

[PR #42 验收 52295627696](https://github.com/kongbu0621/web-collector-core/actions/runs/52295627696) 中，Windows 安装仍解析到 `adm-zip@0.6.2`，两次 Linux 安装解析到 `0.6.3`，该次 A30 保留 BLOCKED。复核两版原包后确认 MIT 许可文件内容一致，均无运行依赖，代码和类型声明有变化。当前消费端清单只接受 `0.6.3` 及其对应的 SHA-512，源码锁仍为 `0.6.1`。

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
