# RF2c：HTTP 请求与插件 Worker 资源所有权

日期：2026-12-12（Asia/Shanghai）\
状态：READY_FOR_REVIEW，本阶段实现及验收完成、待审查合并；RF2 整体仍为 IN_PROGRESS。\
基线：RF2b / PR #6 已合并，提交 `72a55a9a48b5bd10465346fe306b8242eda6f8bb`，树 `ce0e70984df1b86da21aac5e745de23b3588e37c`。本阶段运行时 `0.1.0-rf2c`，事件 adapter_version `rf2c`，SQLite 日志仍为 v4。

继续实施 [PR #2 方案](runtime-refactor-plan.md)。本阶段只迁移 HTTP 后端启动、请求/响应流、限速等待和插件 Worker；doctor、文件/锁内部及 CLI 自有监听继续留在 RF2，未开始 RF3。保持来源授权、网络范围、TLS、robots、请求预算、后端参数及插件输出合同，不增加采集功能或云服务。

## 所有权与释放顺序

| 单元 | 持有资源与关闭顺序 |
| --- | --- |
| `ImpitBackend` | 启动共享一次 Promise；登记启动、fetch、robots、pace 操作。关闭先停止准入并发停止信号，然后关闭本地代理，等待已登记操作，最后清除 Impit 引用。重复关闭返回同一 Promise，失败也保留 |
| 单次 fetch | 持有明确可清除的 deadline 计时器；所有成功/失败出口清除计时器。调用方停止、运行超时和代理错误仍由统一错误决策选择 |
| `HttpExchange` | 一个重定向跳对应一个作用域。原生请求开始前预留响应所有权；响应到达后立即归属，再做 Cookie、状态写入和头处理。持有流 reader 以及当前 read Promise |
| HTTP 中断与 join | 停止读准入；尚未收到响应时先中断原生请求。响应到达后先启动流取消并中断原生操作，等待取消和活动 read，最后释放 reader lock。EOF 已消费完毕不重复取消流。每跳关闭完成才进入下一跳 |
| 插件 Worker | 创建后立即登记终止动作；计时器、停止信号监听、消息/错误/退出及 stdout/stderr 监听均登记。先移除计时器及停止监听，等待 `terminate()`，再移除 Worker/流监听；等待期间保留 error 处理器 |

HTTP 的操作组仅由后端外层关闭等待；请求不会等待包含自己的操作组。流作用域只登记逐次 `reader.read()`，不把负责最终关闭的整个消费函数登记为自己的任务。异步创建的响应/reader 使用预留所有权，即使返回时已开始关闭，也先释放后拒绝交付给调用方。

Worker 的消息、退出、错误、输出超限、超时和停止竞争只选择一次结果。选定结果后仍必须等待终止，迟到消息不再改变结果；资源清理失败通过 `decideCleanup` 报告。插件仍为显式注册的受信任代码，不是安全沙箱；Worker 代码、运行参数和输出校验规则保持不变。

## 行为修正与旧版对照

| 情形 | RF2b 基线 | RF2c 行为 |
| --- | --- | --- |
| 收到响应后 Cookie 写入抛出 STORAGE_ERROR | 未取消响应体 | 取消响应体，保留 STORAGE_ERROR |
| 响应超限且释放 reader lock 抛错 | 原内容超限被替换为 NETWORK_ERROR | 保留 CONTENT_TOO_LARGE，分类后的清理失败附于内部 cause |
| Cookie 存储失败与取消同时发生 | 返回 CANCELLED，未取消响应体 | STORAGE_ERROR 优先，响应体释放 |
| Worker 已取消，terminate 拒绝 | 原取消被替换为 PARSE_ERROR | 保留 CANCELLED，记录终止失败 |

这四项由 [独立基线探针](evidence/rf2c-failure-probe.mjs) 分别执行于未改动 RF2b 和本阶段编译目录，不只是新代码上的断言。新测试进一步覆盖启动/关闭重入、停止后的准入、迟到响应、阻塞读取、清理失败后继续释放、Worker 部分初始化及真实原生终止。

补充错误规则：HTTP 流取消、释放锁等清理若单独失败，以已分类清理错误返回，普通未知异常为 INTERNAL_ERROR，不发布成功；带主错误时保留主错误，同时存在已识别 STORAGE_ERROR 时以存储错误优先。Worker 成功结果后的终止失败仍为 PARSE_ERROR。对外错误不回显原生异常文本；内部 cause 也只携带分类结果。清理失败不会通过第二次 close 被抹掉。

## RF0 清单当前进度

APPLIED 只针对本行范围，不表示 RF2 全部完成。历史条目详情保留在 [RF2b 报告](rf2b-backend-ownership.md)。

| 编号 | 状态 | 本轮后的范围与剩余工作 |
| --- | --- | --- |
| R01 collect store | PARTIAL | 外层已迁移；DB/初始化文件与锁内部未迁移 |
| R02 resume store | PARTIAL | 外层已迁移；reopen 部分失败内部未迁移 |
| R03 maintenance admission | NOT_MIGRATED | 后续文件/锁阶段 |
| R04 LocalLock | NOT_MIGRATED | 后续文件/锁阶段 |
| R05 stream | APPLIED | RF2a 通道中断、producer join、监听及入口 store |
| R06 TimeBudget | APPLIED | 后端关闭后结算，最终交付区间不变；本轮复验 |
| R07 Crawlee / storage | APPLIED | scheduler 作用域与借用关系不变 |
| R08 HTTP / policy | APPLIED（组件可控部分） | 启动、操作、代理与 client 引用归属已迁移；Impit 没有公开 dispose，原生池不计为已验证释放，见边界 |
| R09 HTTP reader / pace | APPLIED | deadline、每跳响应、reader、读等待、限速等待与停止监听已迁移 |
| R10 HTTP session | PARTIAL | 外层已迁移；SessionStore 临时文件/锁内部未迁移 |
| R11 browser startup | APPLIED | RF2b 启动实例归属；本轮复验 |
| R12 browser fetch | APPLIED | RF2a 页面归属及 RF2b 中断顺序；本轮复验 |
| R13 callbacks | APPLIED | 浏览器/代理后台回调登记和 join 保持 |
| R14 request gate | APPLIED | 页面与浏览器 CDP、晚到绑定与临时目录保持 |
| R15 guard proxy | APPLIED | listen、socket、转发任务及授权/DNS 等待保持 |
| R16 browser launch | APPLIED | 浏览器移交与辅助进程归属保持 |
| R17 doctor | NOT_MIGRATED | helper 已受保护，不据此把 doctor 入口标为完成 |
| R18 read snapshots | NOT_MIGRATED | 同步释放入口待迁移 |
| R19 export | NOT_MIGRATED | 临时路径与最终发布归属待迁移 |
| R20 atomic files | NOT_MIGRATED | rename/link/unlink、目录 fsync 待迁移 |
| R21 bounded readers | NOT_MIGRATED | 本地文件句柄待迁移 |
| R22 persistent cleanup | NOT_MIGRATED | receipt、staging、锁待迁移 |
| R23 plugin workers | APPLIED | 创建、终止、结果竞争、监听及计时器归属已迁移 |
| R24 CLI | PARTIAL | 借用 stream 已迁移；CLI 自有信号/输出监听待迁移 |

下一步继续 RF2 的诊断、文件与锁、CLI 入口；完成全部清单及依赖边界审查后才进入 RF3 统一结果提交。不增加组件仓库，不更换 Crawlee。

## 验证及适用边界

最终验收全部通过。60 项源码/配置及 118 项验收输入在各检查前后与最终哈希一致；原 TLS fixture 保持不变。见 [机器可读验收](evidence/rf2c-validation.json)。

| 验证 | 结果 |
| --- | --- |
| 编译、核心测试与 Schema | 381/381，无跳过；11 份 Schema 一致 |
| 真实 Chromium / Camoufox | 87/87，无跳过 |
| 独立安装包、CLI / SDK / Python | 23 项检查通过 |
| RF2b 数据与会话兼容 | 10 项检查通过 |
| 预算/交付计时边界 | 3 个探针通过 |
| 结构与公开合同 | 45 个编译模块静态依赖无环；公开声明保持，Schema 仅追加 rf2c，依赖及浏览器固定版本不变 |
| 旧/新版故障对照 | 四类问题均复现旧行为并验证修正 |

- HTTP 新增用例覆盖：启动共享、关闭中启动、停止后调用、限速中断、迟到响应、Cookie/代理/状态写入失败、读失败/大小限制/解码失败、body/getReader 失败、重定向与越界、清理失败、阻塞读的取消与 join、计时器和监听移除。实际本地 HTTP 慢响应验证超时及直接关闭。
- Worker 新增用例覆盖：等待终止、迟到消息、取消/暂停/超时/提取错误/记录预算/存储原因与终止失败、部分初始化、构造失败、输出限制、监听清理失败继续收尾。真实 Worker 验证终止完成后 `threadId === -1`，终止包装层随后报错不覆盖取消原因。
- 继续完整核心、双浏览器、独立安装包 CLI/SDK/Python、RF2b 终态与 HTTP 会话兼容、预算/交付边界、公开声明/Schema/依赖及静态模块依赖检查。
- 运行时绑定已更新：旧 RF2b 暂停任务需原运行时恢复；新运行时按已有规则拒绝跨版本恢复。旧终态 inspect/export/cleanup 和有效 HTTP 会话需通过兼容验证；不改写原数据。

依赖边界：固定 Impit 0.14.10 的公开接口只有创建和 fetch，没有 close/dispose。本组件中断请求、取消已交付的响应体、等待已登记操作并关闭本地代理；完成后清除 client 引用。不能据此宣称原生连接池/堆内存已确定释放。原生库内部先返回中止、后出现但未向公共 fetch 交付的响应仍属于依赖内部边界；不调用不稳定私有 abort API，不伪造原生池销毁保证。

仅验证 Linux x64、固定依赖和 Chromium 151.0.7922.34 / Camoufox 152.0.4-beta.30、本地 fixture。未执行外部真实来源、其他系统或长时验收。第三方清理、DNS、Cookie/状态回调永远不返回时，没有新增硬截止保证；本轮不使用超时竞争来假装已经释放。RF2 剩余入口和依赖边界未完成最终审查，不将本阶段测试通过等同于 RF2 或 v0.1 完成。
