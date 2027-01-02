# web-collector-core

独立、可复用的本地网页采集组件，面向静态页面、动态页面和结构化接口。

**[v0.1 已正式发布](https://github.com/kongbu0621/web-collector-core/releases/tag/v0.1)** · [下载安装包](https://github.com/kongbu0621/web-collector-core/releases/download/v0.1/web-collector-core-0.1.0-s54.2.tgz) · [SHA256SUMS](https://github.com/kongbu0621/web-collector-core/releases/download/v0.1/SHA256SUMS)

使用 Node.js 24。请从 GitHub Release 下载并校验原包，按[安装与接入指南](docs/v01-release.md)接入 JS、TS、CLI 或 Python。包内版本为 `0.1.0-s54.2`，未发布至 npm。标签指向 `7f5b8f6`，[严格验收](https://github.com/kongbu0621/web-collector-core/actions/runs/53274539761)覆盖全部 20 项功能和 30 项验收标准。

[安装、升级、跨语言调用与验收命令](docs/v01-operations.md) · [自动化 CI 与发布条件](docs/v01-ci.md) · [依赖、声明与再分发边界](docs/v01-distribution.md) · [候选包复核](docs/v01-candidate.md)

**升级提示**　[PR #3 至 #20 复核](docs/review-pr3-pr20.md)修复了清理范围意外扩大、会话或导出目录错位、首条事件缺失及批量限流恢复等问题。旧暂停任务请保留原运行时完成。执行完整清理前先用 `--dry-run` 核对范围。未知调度文件会使整个任务及其导出受到保护。SDK 的[留存与清理参数](docs/v01-retention.md#sdk-参数)请使用对象自身可枚举的数据字段，使用 `sourceSchema` 预先解析来源时也一样。SDK 导出会拒绝拼错的参数，具体见[调用与升级](docs/v01-operations.md#调用与升级)。

内置 JSON 提取器把超出安全整数范围或转成 JavaScript 数字再写回时会变值的有限数字保留为字符串，包括编号和游标。POST 参数中的长编号请显式使用字符串。已发生舍入的历史编号需要从原始数据重新获取。

需求、实现和回归入口见 [F01–F20 与 A01–A30 对照表](docs/v01-matrix.md)。doctor 的 path 表示 Impit 模块入口或校验并启动成功的浏览器可执行文件。诊断含本机绝对路径，对外分享前请脱敏。

**RF0 至 RF4 本地重构验收通过。** Linux x64 核心 607 项、真实浏览器 87 项、独立包 23 项全部通过。详见 [RF4 验收矩阵](docs/rf4-validation.md) 和[逐项执行记录](docs/evidence/rf4-validation.json)。保留本地 v4 日志，旧暂停任务须在原运行时继续。

## 从源码快速验证

需要 Node.js 24，当前实测版本为 `.nvmrc` 中的 24.24.0。依赖进入项目 `node_modules`，编译写 `dist`；下面的 HTTP 检查不安装浏览器，不需要 Python venv，不修改系统级服务。

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm run demo
npm run demo:adapter
npm run demo:cleanup
```

demo 启动临时本地测试站，通过真实 Impit 请求提取记录，保存到独立的临时数据目录，路径打印到 stderr。Python 消费示例及其测试需要包含标准库 `sqlite3` 模块的 Python 3。可运行 `python3 -c "import sqlite3"` 确认。

[会话过期、正文及截图留存与清理](docs/v01-retention.md) 需显式配置。HTTP 支持 GET、HEAD 和显式声明的只读幂等 POST。[请求、授权文件及升级说明](docs/v01-http.md)。

当前支持 HTML/CSS、JSON 字段提取和 RSS 2.0 / Atom 1.0 条目解析、校验、本地 JSONL、NDJSON 事件、请求去重、内容哈希、限速、robots、重定向检查及暂停、取消、恢复。单来源保持单写者，新增 [collectMany 与 batch](docs/v01-batch.md) 实现跨来源有界并发和共享限速。支持种子、受控链接发现、HTML 下一页和 JSON 游标，后端切换与可选退避重试共用持久预算；429 暂停并保留冷却期限。浏览器支持明确配置的只读 POST 接口、点击/滚动、会话和指纹复用。Camoufox 页面绑定确认见 [S4.3](docs/usage-s4.3.md)。HTTPS 浏览器逐跳策略与诊断见 [S4.1 运行说明](docs/usage-s4.1.md)。来源插件、调用和兼容变更见 [S4.0 运行说明](docs/usage-s4.md)，实际清理与来源留存见 [S4.2](docs/usage-s4.2.md)，订阅源见 [S3.2](docs/usage-s3.2.md)。

浏览器安装为显式步骤：

```bash
npm rebuild better-sqlite3
node scripts/install-browsers.mjs --cache-dir /absolute/collector-browsers
node dist/cli/index.js doctor --browser-manifest /absolute/collector-browsers/manifest.json
node examples/local-browser-demo.mjs /absolute/collector-browsers/manifest.json
```

将 `/absolute/...` 替换为自己的独立缓存目录。默认安装锁定的官方 Headless Shell 和 Camoufox；不静默调用云服务或换用普通浏览器。

## v0.1 组件能力

| 职责 | 技术与范围 |
| --- | --- |
| 主框架 | TypeScript / Node.js + Crawlee |
| HTTP | Impit，请求控制及浏览器 HTTP/TLS 特征处理 |
| 动态页面 | Playwright + Chromium |
| 本地反反爬 | Camoufox、会话隔离、拦截识别、有限策略切换 |
| 持续运行 | 队列、去重、限速、预算、取消、暂停和恢复 |
| 对外调用 | npm 包 + CLI，版本化 JSON/NDJSON，JS/TS 与 Python 示例 |

采集进程、浏览器、队列、解析、会话、日志和结果均在本机运行。运行不依赖厂商采集云、远程浏览器、云端验证码服务或 AI 模型，不自动回退到收费服务。

组件负责获取并验证来源内容。业务评分、个性化排序、AI 分析、周期计划和通知由调用方负责。

## 文档

- [完整需求规格](docs/requirements-v0.1.md)：20 项功能、30 项验收标准、配置与接口语义。
- [第一版开发计划](docs/implementation-plan-v0.1.md)：S1–S5 的实施顺序、交付物与状态。
- [内部职责重构方案](docs/runtime-refactor-plan.md) 记录状态决策、资源归属、提交阶段和验收矩阵。
- [RF3 统一结果提交](docs/rf3-result-commit.md) 说明 SQLite 提交、文件同步、SDK 交付和主机消费的区别。
- [RF2f 导出、清理和 CLI 资源归属](docs/rf2f-ownership.md) 汇总 R01–R24。
- [RF2e 实施与验证](docs/rf2e-database-lock-ownership.md)：数据库与锁归属、同步快照释放、故障对照及剩余入口。
- [RF2d 实施与验证](docs/rf2d-file-doctor-ownership.md)：诊断与基础文件归属、发布边界、故障对照及剩余入口。
- [RF2c 实施与验证](docs/rf2c-http-worker-ownership.md)：HTTP 请求、响应流及插件 Worker 归属、错误修正与剩余入口。
- [PR #2 方案复查](docs/review-pr2-runtime-plan.md) 保留实施前的边界讨论。
- [PR #1 第六轮复查与修复](docs/review-pr1-s4.3.6.md)：2 类问题、286 项回归与失败恢复边界。
- [PR #1 第五轮复查与修复](docs/review-pr1-s4.3.5.md)：3 类问题、269 项回归与终态提交边界。
- [PR #1 第四轮复查与修复](docs/review-pr1-s4.3.4.md)：6 类新问题、247 项回归与资源收尾边界。
- [PR #1 第三轮复查与修复](docs/review-pr1-s4.3.3.md)：4 类新问题、228 项回归与 I/O 异常语义。
- [PR #1 第二轮复查与修复](docs/review-pr1-s4.3.2.md)：4 类新问题、215 项回归与兼容边界。
- [PR #1 审查与修复](docs/review-pr1-s4.3.1.md)：5 类问题、基线失败对照、208 项回归与未完成验收。
- [S4.3 使用说明](docs/usage-s4.3.md)：Camoufox 绑定确认、有限等待、取消与兼容。
- [S4.3 验证报告](docs/validation-s4.3.md)：根因记录、确定性回归、完整测试与连续启动。
- [S4.2 使用说明](docs/usage-s4.2.md)：显式本地删除、来源期限、清理收据与中断恢复。
- [S4.2 验证报告](docs/validation-s4.2.md)：删除故障、强杀恢复、完整回归与独立安装。
- [S4.1 使用说明](docs/usage-s4.1.md)：浏览器 HTTPS 发送前检查、原生 TLS、预算与诊断。
- [S4.1 验证报告](docs/validation-s4.1.md)：可信 HTTPS 重定向、子资源、暂停恢复、独立安装。
- [S4.0 使用说明](docs/usage-s4.md)：显式插件注册、Worker 执行边界、混合页面示例与恢复绑定。
- [S4.0 验证报告](docs/validation-s4.md)：插件边界、实际浏览器、独立安装、SDK/CLI/Python 一致性。
- [S3.2 使用说明](docs/usage-s3.2.md)：RSS/Atom、清理预览、示例及兼容规则。
- [S3.2 验证报告](docs/validation-s3.2.md)：XML 边界、预览不写入、完整回归与独立安装。
- [S3.1 使用说明](docs/usage-s3.1.md)：当前分页、恢复、导出及 v4 合同。
- [S3.1 验证报告](docs/validation-s3.1.md)：分页边界、导出一致性、真实浏览器与独立安装。
- [S3 使用说明](docs/usage-s3.md)：恢复核心阶段的安装、命令及限制。
- [S3 验证报告](docs/validation-s3.md)：暂停、强杀恢复、双写拒绝和真实浏览器回归。
- [S2 使用说明](docs/usage-s2.md)：浏览器实现阶段的历史说明。
- [S2 验证报告](docs/validation-s2.md)：真实浏览器、独立安装和外网阻塞记录。
- [S2 依赖记录](docs/dependencies-s2.md)：三后端版本及浏览器构建锁。
- [S1 使用说明](docs/usage-s1.md)：可运行命令、目录、接口与退出码。
- [S1 架构与版本](docs/architecture-s1.md)：调度、网络、提交语义和兼容性。
- [S1 验证报告](docs/validation-s1.md)：实际结果及未验收项。
- [第三方依赖](docs/dependencies-s1.md)：固定版本及许可证。

## v0.1 发布范围

| 项目 | 状态 |
| --- | --- |
| 发布与版本管理 | [原包校验、接入验证、升级与回退](docs/v01-release.md) |
| 内部职责重构 RF0–RF4 | [重构验收通过](docs/rf4-validation.md)，产品 G12 在发布提交通过 |
| 源码、包配置、CLI、Schema | 原包 `0.1.0-s54.2`，保留 SQLite v4 及运行绑定检查 |
| HTTP | [GET、HEAD、显式只读 POST 与凭据引用](docs/v01-http.md) 通过本地验证 |
| 多来源调度 | [collectMany 与 batch](docs/v01-batch.md) 支持来源间共享并发、限速、浏览器和尝试预算 |
| Chromium / Camoufox / auto / 本地会话 | 已通过[双浏览器复验](docs/v01-ci.md#linux-x64-双浏览器复验)，浏览器需另行安装 |
| 暂停恢复、持久预算、可选退避重试 | 已实现；本地 SQLite 日志和进程锁 |
| HTML/JSON 分页、JSONL/JSON/CSV 导出 | 已实现并验证 |
| RSS 2.0 / Atom 1.0 | 已实现；HTTP 条目解析，文章链接仅为元数据 |
| 来源适配插件 | 显式本地注册、代码哈希固定、可终止 Worker；受信任代码，不是安全沙箱 |
| HTTPS 浏览器逐跳检查 | 已实现；原生 TLS，文档/资源范围、robots、预算、限速在发送前检查 |
| 清理与来源留存 | [正文、截图、容量和过期清理](docs/v01-retention.md)。Linux 支持终态任务清理和中断续删 |
| 编译、单元与集成测试 | [严格运行](https://github.com/kongbu0621/web-collector-core/actions/runs/53274539761)通过。核心 10,211 项、双浏览器 109 项、Schema 11 份 |
| Linux x64、Windows x64 | [双平台原生验收](docs/v01-ci.md)通过 |
| GX10 Linux ARM64、macOS | [GX10 独立实机](docs/v01-operations.md#gx10-arm64-浏览器复验)通过。公共 CI 的 GX10 可选项、macOS 均为 `NOT_RUN` |
| A07 获准来源 | 9 次采集、36 条记录，通过独立复核及[签名回执验证](docs/v01-ci.md#a07-私有验收与签名回执)。结论仅限本次样本 |
| A29 稳定性 | Linux x64 本地混合负载持续 7,254.053 秒，共 47 轮、564 页 |
| npm 发布 | 未发布 |

需求文档描述完整目标；当前命令见 [v0.1 使用说明](docs/v01-operations.md) 及 S4.3 / S4.2 / S4.1 / S4.0 使用说明；JSON 结构上限见 S4.3.1 报告，状态语义见 S4.3.2 报告，输入边界和输出堵塞退出见 S4.3.3 报告；资源收尾和导出取消见 S4.3.4 报告；停止优先级、终态提交和 doctor 行为见 S4.3.5 复查报告；历史失败页面恢复和浏览器采集清理见 S4.3.6 复查报告；资源所有权见 RF2a 至 RF2f 报告；RF2a 错误优先级修正继续保留。正常输出下 Ctrl+C 暂停并保留 run_id，resume 接续事件序号、队列、预算和输出；终态任务不恢复。输出堵塞时收到停止信号则清理后退出 130，需 inspect 确认持久状态。新候选须独立完成[发布验收](docs/v01-candidate.md)，不能沿用 v0.1 的实测回执或长测结果。package.json 的 private 用于阻止误发布 npm，不改变本仓库 Public 属性。

## 运行数据与许可证

运行数据存放在显式配置的数据目录，源码仓库只保存代码、文档和脱敏测试材料。不要提交密钥、Cookie、个人浏览器配置、采集结果或真实页面截图。

自有代码采用 [MIT License](LICENSE)。第三方软件保留各自许可证；发布前核对锁定版本与必要声明。
