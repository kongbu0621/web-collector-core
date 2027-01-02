# v0.1 需求与验收追踪

**v0.1 的 50 项检查均通过，见[发布记录](v01-release.md)。** 新提交的结论见对应的 [CI 报告](v01-ci.md#按功能和验收项复核)和[候选包复核说明](v01-candidate.md)。 [历史验收报告](v01-validation.md)保留阶段边界。 以下两表记录 RF4 当时的缺口和追踪入口。

## 起点与判据

基线为 [RF4](rf4-validation.md) 合并提交 972bdee2e6651ae9901317528ec282e23beeb612。表格保存起点，后续差异以本页末尾各阶段的记录为准。测试列为定位入口，缺口行只列相邻回归。既有证据来自 [RF4 执行记录](evidence/rf4-validation.json)，真实来源历史见 [S2](validation-s2.md)。既有覆盖不预判最终版通过。

## 功能与验收依赖

| 需求 | 主要实现 | 关联验收 | 基线复核重点 |
| --- | --- | --- | --- |
| F01 独立安装与能力检查 | [core/capabilities](../src/core/capabilities.ts) | A01、A02、A26、A28 | 诊断路径 |
| F02 来源配置 | [config/index](../src/config/index.ts) | A25 | 来源策略与请求配置 |
| F03 HTTP 采集 | [backends/impit](../src/backends/impit.ts) | A03、A04 | 独立 HEAD 与只读 POST |
| F04 浏览器采集 | [backends/browser](../src/backends/browser.ts) | A05 | 复核分页与交互上限 |
| F05 本地反反爬 | [backends/browser-launch](../src/backends/browser-launch.ts) | A02、A04、A06、A07、A10、A28 | 真实授权对照和独立验证 |
| F06 拦截识别 | [backends/impit](../src/backends/impit.ts) | A07、A08、A09 | 403 分类与证据 |
| F07 会话管理 | [storage/session-store](../src/storage/session-store.ts) | A11 | 过期清理 |
| F08 抓取范围与发现 | [adapters/discover](../src/adapters/discover.ts) | A12 | 分页与查询边界 |
| F09 来源适配与解析 | [adapters/extract](../src/adapters/extract.ts) | A13 | 已覆盖三类 |
| F10 内容有效性校验 | [adapters/extract](../src/adapters/extract.ts) | A08、A13 | 挑战与空结果 |
| F11 队列与去重 | [storage/run-store](../src/storage/run-store.ts) | A14 | 请求方法及正文区分 |
| F12 并发、限速与重试 | [core/collect](../src/core/collect.ts) | A09、A10、A15、A29 | 跨来源公平及资源上限 |
| F13 暂停、取消、恢复 | [core/collect](../src/core/collect.ts) | A16、A17、A18、A29 | 复核新请求及新配置恢复 |
| F14 统一结果与错误 | [core/result-commit](../src/core/result-commit.ts) | A19 | 复核新入口状态 |
| F15 本地输出与证据 | [storage/export](../src/storage/export.ts) | A17、A20、A21、A26 | 原始内容与截图 |
| F16 包接口与 CLI | [cli/index](../src/cli/index.ts) | A22、A23 | 复核新接口调用 |
| F17 可观测与排错 | [contracts/errors](../src/contracts/errors.ts) | A23、A24、A29 | 脱敏诊断 |
| F18 凭据与配置隔离 | [config/index](../src/config/index.ts) | A11、A18、A24、A25 | 受控凭据引用 |
| F19 扩展接口 | [adapters/registry](../src/adapters/registry.ts) | A27 | 验证新增来源 |
| F20 独立验收与示例 | [index](../src/index.ts) | A28、A30 | 跨平台及发布材料 |

## 验收入口

| 编号 | 功能 | 判据 | 回归入口 | 已有证据或缺口 |
| --- | --- | --- | --- | --- |
| A01 | F01 | 独立环境安装，不安装外包应用、模型或云服务仍可运行 | [cli](../tests/cli.test.mjs) | 独立安装 Linux |
| A02 | F01,F05 | doctor 准确报告 Impit、Chromium、Camoufox 版本和路径；缺失 Camoufox 时 stealth 明确失败 | [doctor-ownership](../tests/doctor-ownership.test.mjs) | 路径未报告 |
| A03 | F03 | 本地 HTTP 测试服务验证状态码、编码、响应大小和跳转上限 | [collector](../tests/collector.test.mjs) | HTTP 既有回归 |
| A04 | F03,F05 | 核实 HTTP 特征配置实际作用于锁定版本，并保存观测方法与结果 | [tls](../tests/tls.test.mjs) | 缺独立观测 |
| A05 | F04 | 动态 fixture 必须执行 JS 后才能取得必需字段，正确输出完整内容 | [browser/integration](../tests/browser/integration.test.mjs) | JS 动态内容 |
| A06 | F05 | 实际 Camoufox 执行本地检测页；记录二进制版本、指纹配置和结果 | [browser/integration](../tests/browser/integration.test.mjs) | 本地浏览器诊断 |
| A07 | F05,F06 | 至少一个真实反自动化场景按第 6.4 节取得有效目标内容，并有对照与重复测试证据 | [browser/integration](../tests/browser/integration.test.mjs) | 真实样本缺失 |
| A08 | F06,F10 | HTTP 200 挑战页被标 BLOCKED；真实空结果成功；缺失必需字段明确失败 | [collector](../tests/collector.test.mjs) | 校验及空结果 |
| A09 | F06,F12 | 429/Retry-After、401、403分类正确，限流不会触发无界升级或重试 | [collector](../tests/collector.test.mjs) | 状态与重试 |
| A10 | F05,F12 | auto 的模式切换计入同一预算；总次数不超过配置 | [recovery](../tests/recovery.test.mjs) | 后端共用预算 |
| A11 | F07,F18 | 同来源会话可复用/恢复，不同来源和后端不意外共享 Cookie 或认证头 | [recovery](../tests/recovery.test.mjs) | 会话隔离与续跑 |
| A12 | F08 | 循环分页、重复游标、深度/域名/页数限制能停止，coverage 与 stop_reason 正确 | [discovery](../tests/discovery.test.mjs) | 发现与分页上限 |
| A13 | F09,F10 | HTML、JSON、RSS/Atom 各一条完整路径；缺字段与 malformed 输入有明确错误 | [feed](../tests/feed.test.mjs) | 三类解析 |
| A14 | F11 | 同 URL 不同业务查询不误合并；重复请求去重；内容更新产生新 hash | [discovery](../tests/discovery.test.mjs) | 记录键与变更 |
| A15 | F12 | 单域限速、全局并发和浏览器数实测不超配置，单域退避不饿死其他来源 | [collector](../tests/collector.test.mjs) | 缺多来源实测 |
| A16 | F13 | SIGINT 暂停后续跑准确恢复，无默认清空队列和输出 | [recovery](../tests/recovery.test.mjs) | 暂停续跑 |
| A17 | F13,F15 | 强制终止进程后重启，已确认提交结果可读；在途工作重放且可幂等消费 | [recovery](../tests/recovery.test.mjs) | 进程中断恢复 |
| A18 | F13,F18 | 同 run 双进程被阻止；配置/适配器版本不兼容时拒绝静默恢复 | [recovery](../tests/recovery.test.mjs) | 互斥与绑定 |
| A19 | F14 | 部分失败、预算截断、有效空结果、人工暂停和取消的汇总语义符合第 9 节 | [review-lifecycle](../tests/review-lifecycle.test.mjs) | 摘要与覆盖范围 |
| A20 | F15 | JSONL/JSON/CSV 导出一致；哈希可复算；导出不含凭据 | [export](../tests/export.test.mjs) | 三种格式 |
| A21 | F15 | 磁盘满/只读目录不推进成功标记，已有结果不被覆盖；返回 STORAGE_ERROR | [结束状态](../tests/review-finalization.test.mjs)、[目录权限和材料写入](../tests/review-s56-release.test.mjs)、[恢复前目录同步与事件交付](../tests/review-s56-admission.test.mjs)、[中断后导出](../tests/review-s56-export.test.mjs)、[导出回滚](../tests/review-s56-export-rollback.test.mjs)、[临时文件清理与报告交付](../tests/review-s56-file-release.test.mjs)、[会话续跑和清理回执](../tests/review-s56-input.test.mjs) | 故障不误报成功 |
| A22 | F16 | JS/TS 直接调用与 Python 子进程示例得到等价记录和错误语义 | [plugins](../tests/plugins.test.mjs) | 跨语言等价 |
| A23 | F16,F17 | stdout 严格 NDJSON，stderr 日志，退出码正确；慢消费和中断可处理 | [cli](../tests/cli.test.mjs) | 背压与退出码 |
| A24 | F17,F18 | 日志、快照、事件和公开样例不含 token、密码、认证头、会话内容 | [review-io](../tests/review-io.test.mjs) | 新增凭据仍需复验 |
| A25 | F02,F18 | 跳转、子资源、内网目标和无效 TLS 按配置处理，无入口检查遗漏 | [证书检查](../tests/tls.test.mjs)、[HTTPS 握手与重试](../tests/review-s56-handshake.test.mjs)、[浏览器错误分类](../tests/review-s56-browser-errors.test.mjs) | 请求策略 |
| A26 | F01,F15 | 数据与浏览器缓存位置可配置；清理预览正确，不删除活动/暂停任务必需状态 | [cleanup-execute](../tests/cleanup-execute.test.mjs) | 清理与数据目录 |
| A27 | F19 | 新增一个来源适配器，不修改核心调度及外包业务代码 | [plugins](../tests/plugins.test.mjs) | 本地插件 |
| A28 | F01,F05,F20 | 没有任何厂商 Key 时三条采集路径可运行；网络记录没有云端回退和内容上传 | [browser/integration](../tests/browser/integration.test.mjs) | [A28 隔离运行和独立复核](v01-ci.md#a28-无云依赖)，以本次 CI 报告为准 |
| A29 | F12,F13,F17 | 混合任务持续运行至少 2 小时且处理至少 200 个 fixture 页面；无遗留浏览器进程、失控增长或未解释丢失 | [collector](../tests/collector.test.mjs) | 缺两小时混合负载 |
| A30 | F20 | 文档、依赖锁、来源配置、版本清单和验收证据可由另一环境复查 | [cli](../tests/cli.test.mjs) | 发布材料待齐 |

## 实施顺序

诊断和基线 → HTTP 合同与凭据 → 会话和材料生命周期 → 来源调度与限额 → 安装、平台、网络和长时验收。按功能分支交付。跨平台、真实来源和长时验证单列，阻塞不计通过。

## 阶段记录

### S5.1 追踪矩阵与本地诊断

F01、A02 在 Linux x64 上补充 doctor 路径与版本，SDK 与 CLI 共用同一入口，浏览器仅在本地校验、启动及守卫探针成功后给出路径。未改运行绑定、会话、提交、清理顺序。npm run schemas 编译生成 11 份合同且无漂移。包含真实浏览器、探针故障注入、HTTP、CLI、暂停与 Python 在内的 50 项回归全通过。Windows x64、ARM64 尚无已验证锁，未计为支持。

[执行记录](evidence/s51.json)。输入摘要按 src、schemas、tests、scripts、examples 下的文件，根目录 tsconfig.json、package.json、package-lock.json、browsers.lock.json 及 docs/evidence 下的 mjs、py 文件计算。使用相对路径到 SHA-256 的有序紧凑 JSON 再取 SHA-256。

### S5.2 HTTP 方法与受控授权

F02、F03、F11、F18 和 A03、A04、A09、A11、A14、A16–A18、A24、A25 的相关链路经编译与 244 项回归复核。A04 在回环 HTTP 服务独立观察 Impit 0.14.10 的两种配置，robots 与正文请求所报浏览器族均与选择一致。此观测不推断 TLS 等价或真实来源通过。核对种子和发现两处入队以及最终地址去重，保留 GET 旧键。对 POST 503 重试、重定向拒绝、授权缺失及过宽文件权限、回显、429 恢复、泄漏、故障与进程中断注入验证。保留 RF4 的 HTTP 交换所有权、状态优先级和单写者提交。见[使用与兼容](v01-http.md)。

[执行记录](evidence/s52.json)。输入摘要按 src、schemas、tests、scripts、examples 下的文件，根目录 tsconfig.json、package.json、package-lock.json、browsers.lock.json 及 docs/evidence 下的 mjs、py 文件计算。使用相对路径到 SHA-256 的有序紧凑 JSON 再取 SHA-256。

### S5.3 会话和证据生命周期

F07、F15、F18 与 A05、A11、A16–A18、A21、A24、A26 相关实现见[留存规则](v01-retention.md)。初轮 180 项通过后复查发现只清 Cookie 仍可能留下域存储。改为在页面所有者释放后中断该浏览器实例。编译及修复后 79 项相关回归通过，含两种真实浏览器同一运行中写入会话、触发登录失效、回读无旧状态，以及截图哈希、容量、过期、符号链接、并发写锁和 RF4 中断测试。材料先私有落盘，SQLite 仍是确认索引的唯一权威。临时文件和孤立材料保守计入上限。清理重新核对写锁与文件身份，不修改已提交记录。

[执行记录](evidence/s53b.json)。输入摘要按 src、schemas、tests、scripts、examples 下的文件，根目录 tsconfig.json、package.json、package-lock.json、browsers.lock.json 及 docs/evidence 下的 mjs、py 文件计算。使用相对路径到 SHA-256 的有序紧凑 JSON 再取 SHA-256。

### S5.4 多来源调度与传输超时隔离

F12、F13、F16、A09、A15–A19、A23、A25 经共享限额、并发计数、抢占取消、429 后同主机暂停与异主机继续、真实浏览器实例计数、崩溃和复用验证。首次混合负载约 212 秒返回 partial，复现得到 Camoufox 传输超时。旧代码以长连接空闲超时污染下一页。独立回归修复前失败，修复后通过。保留活动请求与页面自身期限。完整编译、核心 633 项、双浏览器 94 项和独立包 23 项通过。四个旧运行时各 10 项兼容检查通过，54 个 RF4 测试目录文件逐字节不变，54 个编译模块无环。见[故障、架构及兼容证据](evidence/s54-review.json)与[批次说明](v01-batch.md)。A29 重新从零计时，单独验收。

[执行记录](evidence/s54b.json)。输入摘要按 src、schemas、tests、scripts、examples 下的文件，根目录 tsconfig.json、package.json、package-lock.json、browsers.lock.json 及 docs/evidence 下的 mjs、py 文件计算。使用相对路径到 SHA-256 的有序紧凑 JSON 再取 SHA-256。

### S5.5 安装与跨语言验收

[PR #17 合并后复核](evidence/pr17-s55-review.json)补查失败安装重试、缓存复用、锁文件变动、包内必需文件和 Python 输出前的记录校验。当前 ARM64 环境使用离线归档夹具和本机 HTTP 服务。下文保留原阶段的验收范围和结果。

F01、F16、F17、F19、F20 的[使用与复验](v01-operations.md)。保留原 23 项独立包检查并新增 5 项，真实独立安装包 JS、编译后 TS、CLI、Python 的批量记录键、内容哈希、载荷和失败码校验通过。48 项相关回归通过。安装器拒绝缓存目录别名、被替换的构建目录，使用私有临时目录发布清单。145 个锁定依赖逐项核对，见[清单](evidence/s55-dependencies.json)。[架构与联网记录](evidence/s55-acceptance.json)包含无厂商密钥的 12 页回环抽样和真实来源 9 次 DNS 失败。A07 仍阻塞。A28 为已连接套接字抽样，未宣称完整抓包。上述工具及示例变更没有改变 S5.4 运行时。

[执行记录](evidence/s55.json)。输入摘要按 src、schemas、tests、scripts、examples 下的文件，根目录 tsconfig.json、package.json、package-lock.json、browsers.lock.json 及 docs/evidence 下的 mjs、py 文件计算。使用相对路径到 SHA-256 的有序紧凑 JSON 再取 SHA-256。

### S5.6 证书和存储失败交叉检查

主干 2703282 干净重装后核心 635 项、双浏览器 94 项、独立包 28 项通过。补入[八项回归](../tests/release-policy.test.mjs)，两种 HTTP 配置与 GET、HEAD、只读 POST 交叉覆盖了无效证书。六例均到达本机 TLS 服务，未向应用发送 HTTP 请求。另两例在第二页材料打开和部分写入后注入故障，确认旧材料、记录内容和恢复计数。[真实只读目录](../scripts/verify-readonly.mjs)另行以普通用户实测。核心 643 项、双浏览器 94 项和独立包 28 项全部通过，旧回归按名称与重复次数完整保留。仅新增测试、复验程序和文档。架构复查与 RF4 对照无新增环，未改调度、提交、依赖或运行绑定。A07 和跨平台不计入该阶段结论。

[执行记录](evidence/s56a.json)。输入摘要按 src、schemas、tests、scripts、examples 下的文件，根目录 tsconfig.json、package.json、package-lock.json、browsers.lock.json 及 docs/evidence 下的 mjs、py 文件计算。使用相对路径到 SHA-256 的有序紧凑 JSON 再取 SHA-256。

合并后在 ARM64 上[复核 PR #18](evidence/pr18-s56-review.json)，补测已有运行的数据根目录转为只读、第二页材料写入中断和开启重试时的无效证书。[事务回归](../tests/review-s56-transactions.test.mjs)覆盖请求计数提交前后、页面提交、交付确认和运行状态转换期间失去写权限的情形。[材料回归](../tests/review-s56-artifacts.test.mjs)核对上级目录同步、改名后的正式文件内容和失败后的恢复配额。[恢复回归](../tests/review-s56-recovery.test.mjs)核对磁盘写满后重建的记录、事件和结束快照，并检查重复恢复时的请求、交付和导出。

### S5.7 发布条件复核

基线 c4d3118 干净检出重装后，编译、核心 643 项、11 份 Schema、双浏览器 94 项、独立包 28 项、跨代兼容 40 项通过。见[本地复核与真实来源脱敏记录](evidence/s57-review.json)。来源测试退出 1，9 次均为 DNS 阶段网络错误。Windows x86_64 和 GX10 仍无本仓实机验证，macOS 未运行。A29 在同一运行时持续 7,359.909 秒，420 页和进程释放验收通过。见[原始采样](evidence/s57-stability.ndjson)、[趋势核对](evidence/s57-stability.json)与[平台和分项结论](v01-validation.md)。

[执行记录](evidence/s57.json)。输入摘要按 src、schemas、tests、scripts、examples 下的文件，根目录 tsconfig.json、package.json、package-lock.json、browsers.lock.json 及 docs/evidence 下的 mjs、py 文件计算。使用相对路径到 SHA-256 的有序紧凑 JSON 再取 SHA-256。

PR #21 增加了 [A28 本机观察回归](../tests/review-s57-network.test.mjs)，覆盖完整短测输出、采样中断、拒绝访问和子进程回收。模拟浏览器的对照不能替代真实进程树抽样。

A28 报告测试分别核对通过、外连和子进程失败三种结果下的编码、换行与分次写入。还覆盖写入无进展、刷新失败、日志无法读取、JSON 嵌套过深，以及带额外参数时未启动子进程。

进程在读取期间退出时，[A28](../tests/review-s57-network.test.mjs)检查有效 PID、回环及外连的计数，[A29](../tests/review-s57-observer.test.mjs)检查 CPU、RSS、存活进程峰值和退出后的残留。覆盖僵尸、PID 复用、进程消失、读取被拒和零 RSS 的正常进程。

[A28、A29 共同回归](../tests/review-s57-stability.test.mjs)向两个短测命令输入相同的平台、版本和子进程时长记录，核对两者判定。模拟长测同样检查完整毫秒的边界，确保结束记录不超过观测时间。[工作负载回归](../tests/review-s57-observer.test.mjs)检查两小时门槛前后各一纳秒、页数不足、无效参数和采集与清理同时失败的情形。

两项共用的[本机工作负载](../scripts/stability.mjs)还会核对测试站实际收到的请求方法、各来源配置摘要、逐页字段和结束状态。[采样对照](../tests/review-s57-observer.test.mjs)覆盖短测未读到存活进程内存、仅看到僵尸进程，以及只有主进程或 CPU 增量为零的情形。

[运行版本与计时回归](../tests/review-s57-observer.test.mjs)核对三个来源的运行时标记、每次尝试和任务耗时、轮次间的时间差及毫秒取整。覆盖任务并行而请求串行、首次成功后才出现异常，以及任务恰好报满预算的情况。

PR #21 的 [A29 归档回归](../tests/review-s57-stability.test.mjs)和[观测器与工作负载回归](../tests/review-s57-observer.test.mjs)覆盖输入解析、版本与平台、跨窗口进度、漏采后的 CPU 增量、进程回收、停止条件、服务器收到的页面请求、逐页核对、日志读回和尾部样本。复核历史构建时请按[长测说明](v01-operations.md#联网观察与长时测试)选定工作目录。当前版本须另做实机长测。

A29 还会核对归档和报告中的整数写法，以及同一窗口的进程数、CPU 和 RSS 是否相容。回归包括首、中、末窗口，保留零进程零读数、存活进程零 RSS 和带小数的中位数等合法情况。

[A29 进度和输出回归](../tests/review-s57-observer.test.mjs)覆盖跨窗口的半行、JSON 空格和转义、已读内容变化、标准输出编码与换行转换、分次写入和写入失败。成功长测还要比对送检文件和实际输出的字节。

[A29 归档字节检查](../tests/review-s57-stability.test.mjs)覆盖末行缺少 LF、换行混用、行内裸回车、BOM 和字符串转义。复核与诊断命令都先检查原始字节，并按观测器版本识别旧文本输出。

长测报告还要与送检记录中的页数、时长、资源和趋势一致。回归包括报告缺项、布尔值与数值混用、精度丢失、送检文件变化，以及复核期间输入文件被修改或移除的情形。

### S5.8 代理与采集器的独立对照

F05、F06 和 A07 仍为 BLOCKED。在同一 Linux x64 环境下，采集器 9 次均停在本机 DNS。显式启用本机代理后，独立诊断取得 1 份静态内容和 2 份动态结果。两种浏览器的 6 个挑战样本均为 HTTP 403。两组分别退出 1，详见[逐次记录](evidence/s58-network.json)和[范围说明](v01-validation.md#本机代理对照)。未改变运行时、目标地址策略、SDK、数据库、构建锁与验收条件。来自上阶段的 184 个输入文件逐字节一致，新增代理诊断与 4 项测试。核心 647 项、11 份 Schema、真实浏览器 94 项、独立安装 28 项、跨版本 40 项通过。A29 使用相同运行时重验已有观测及 15 类损坏输入。

[执行记录](evidence/s58.json)。输入摘要按 src、schemas、tests、scripts、examples 下的文件，根目录 tsconfig.json、package.json、package-lock.json、browsers.lock.json 及 docs/evidence 下的 mjs、py 文件计算。使用相对路径到 SHA-256 的有序紧凑 JSON 再取 SHA-256。

PR #21 的 [S5.8 离线命令行回归](../tests/review-s58-proxy.test.mjs)覆盖请求间隔、robots 预检、商品 JSON 和关闭期间才返回的拒绝或限流。保留原始归档，两份历史动态样本均无法追溯确认 JSON 正文。此处的模拟结果不计入 A07。

后续回归还覆盖单个首页标题、相对链接与文档基址、首页正文读取失败、关闭期间的新请求、清理异常和报告写入中断。双进程同时发布同名报告时，只有一个进程能成功，详见[独立复核记录](evidence/pr20-s58-review.json)。

首页链接另测路径两端的空白与控制字符、字符引用、片段和编码后的后缀。将 HTML、SVG、MathML 中的基址与锚点交叉组合，单独检查嵌入的 HTML、同名属性冲突和多个候选链接。按首页结论核对后续请求、浏览器上下文关闭次数、报告行数和退出码。

浏览器时序回归覆盖重复文档导航、导航请求与响应不匹配、读取名称前后到达的商品响应、共享截止时间和排队请求取消。名称或标题读取挂起时核对超时、报告和清理。收到拒绝时分别核对等待元素出现、读取文本、等待响应头和读取正文四个阶段的终止行为。

响应分类回归在 robots、首页和商品接口分别注入重复标记、冲突媒体类型和带引号的参数。将导航状态、挑战标记和清理结果组合，核对样本判定、停止原因和下一轮是否启动。异常属性不可读取时仍须保留报告。

HTTP 等待回归核对响应头和正文的合计耗时、取消信号、robots 正文中的标记行及首页挑战判定。模拟浏览器关闭不返回和报告发布未完成，核对退出码、临时目录和后续采样。未完成发布的命令不能退出 0。

浏览器准备阶段分别验证复用或创建页面、注册两种路由、准备期间收到请求及导航的剩余时限。准备操作超时后检查后续步骤、导航次数、报告和临时目录。另核对导航在截止时刻返回错误、拒绝或限流时的最终判定。

在 robots.txt 解析长度上限附近放置允许、禁止与延迟规则，核对是否继续请求首页。对照毫秒取整、定时器唤醒后阻塞、请求启动耗时和正文耗时，逐次检查首页、文档、商品和脚本请求的放行间隔。

对 1,500 至 10,000 毫秒间的每个整数分别检查原值、减去和加上 10⁻¹⁸ 秒的结果。命令行另测重复等待指令、专属组与通配组的优先级、注释、换行、无效值和路径禁止规则。有效时对照 `min_interval_ms` 与模拟时钟上全部 13 个间隔。预检失败时只允许发出 robots.txt 请求，核对退出码 2、未启动浏览器且无报告残留。

商品请求的响应头、传输完成和正文解析分开验证。分别在读取页面名称前后模拟传输失败、缺少完成事件、收到其他请求的事件和两条商品请求结果不同，核对正文读取次数、样本判定、耗时和退出码。

名称与标题分别覆盖隐藏首项、隐藏尾项、容器可见但子节点隐藏、空白占位和多个匹配项。等待后再隐藏或替换节点，核对读取时的记录数。将页面变化与商品正文、完成事件、截止时间、关闭时的限流和清理错误组合，分别核对 `records`、`json_received`、结果及退出码。

导航未完成时分别注入主文档和子请求的拒绝、限流及错误，检查是否继续放行请求、保留主文档状态并停止相应采样。对照驱动无响应、导航迟到报错、关闭期间收到 429 和清理失败，核对报告、退出码及临时目录。

将导航回复和响应事件分开交付，覆盖只有返回值、两个渠道交付同一对象、仅在关闭期间取得状态和关闭等待结束后才收到回调。对照请求对象或地址不匹配、首个拒绝、后续 429 和已有传输错误，分别核对 `http`、`observed_http`、`stop_http`、结果和下一次采样。

分别检查启动 20 秒、导航 35 秒和采样 45 秒的边界。让启动无应答、迟到成功或迟到报错，核对关闭次数及是否继续采样。模拟导航返回早于计时器回调但已经超时，检查排队请求是否停止。另测按时导航后的请求、只能读取一次的错误详情以及关闭阶段的 429。

核对两个后端是否共用一次读取的清单和版本锁。分别在预检、启动、路由注册、内容读取、关闭和临时目录清理时改变任一后端的安装文件，检查首次请求、导航、后续采样、退出码及 `browser_check_failed`。与限流、超时或清理失败重合时，分别核对原判定和文件检查结果。

### 公开练习的客户端标识与 A07 复核

F05、F06 的 A07 使用[固定的获准来源](v01-operations.md#真实来源)和[离线复核器](../scripts/verify-real-sources.mjs)。分别核对[HTTP、会话与资源释放](../tests/client-identification.test.mjs)、[双浏览器的客户端标识](../tests/browser/client-identification.test.mjs)及[内容与对照判定](../.github/ci/practice.test.mjs)。A11 另验证启用标识后的会话隔离。真实来源的每轮结果须独立复核，不能由上述回归推定。
