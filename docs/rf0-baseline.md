# RF0：运行时基线、职责清单与验收入口

日期：2026-12-12（Asia/Shanghai）。阶段：RF0 已形成交付，待本 PR 审查合并；RF1–RF4 尚未开始。本文落实 [PR2 重构方案](runtime-refactor-plan.md)，不修改生产代码、依赖、版本绑定或公开合同。

## 1. 固定对象与证据口径

| 对象 | 固定值 |
| --- | --- |
| 基线 | `f5fb034fa68582d0508e84108374483fa299990e`（PR2 合并后的 main） |
| Git tree | `e3a314e72ee5a28ce50403e3e22505004a548f1a`；293 个文件逐一核对 Git blob |
| 运行时 | `0.1.0-s4.3.6`；实现与 PR1 合并基线相同 |
| 本次环境 | Linux x64；Node v24.24.0；依赖及浏览器锁不变 |
| 本次新增 | 11 项行为刻画测试；决策表、资源清单、提交图、覆盖矩阵和缺口登记 |
| 证据入口 | [RF0 验证清单](evidence/rf0-validation.json)、[测试原始输出](evidence/rf0/)、[新增测试](../tests/rf0-baseline.test.mjs) |

本次已有核心 215 项与新增 11 项分别执行；不把重复执行次数累加为独立用例数。编译、Schema、真实浏览器的执行结果以证据 JSON 为准。测试名级别通过只覆盖该测试的断言，不意味着某一入口的全部交错都验证过。

**D01 的测试通过只代表缺陷成功复现；D01 的目标合同状态是 FAIL，尚未修复。** 全部其他未跑组合明确列为 NOT_RUN。本阶段验收的是可追溯的基线与后续任务边界，不是 RF4 稳定性验收。历史报告、旧包验证及 PR2 预算探针都保留原结论，不冒充本次重跑。

RF4 范围固定为 Linux x64、锁定运行时/依赖、HTTP 和实际锁定 Chromium/Camoufox、SDK/CLI/Python。其他平台、真实来源、至少两小时且 200 页的产品验收仍待完成。任何改动影响平台机制时须重估范围。

## 2. 现有状态决策表

来源：[collect/run/refreshStop](../src/core/collect.ts)、[TimeBudget](../src/core/time-budget.ts)、[CLI](../src/cli/index.ts)。表中默认同一运行、结束事务尚未提交、清理成功；异常条件单列，不能当作一个全局错误优先级排序。

| ID | 条件/顺序 | 基线实际结果 | 后续决策 |
| --- | --- | --- | --- |
| S01 | 全部页面成功，无 pending/上限/错误 | completed / success / complete；queue_exhausted | RF1 保持 |
| S02 | 页面失败但其他页成功；或全部失败 | partial 或 failed；coverage unknown；page_failures；不可恢复终态 | 保持；普通 HTTP 错误不是存储错误 |
| S03 | 显式取消先到，再暂停；或暂停后取消 | cancelled / cancelled；caller_cancelled | 结束事务前显式 cancel 覆盖 pause；预先同时设置也优先 cancel |
| S04 | 只有暂停 | paused / null；caller_paused；允许兼容 resume | 保持；成功页不重新提交 |
| S05 | pause 先到，随后运行预算耗尽 | 合并信号保留 PAUSED；paused/null；caller_paused；测试场景 coverage unknown，elapsed 已到上限 | 保留先到信号语义；不把已耗尽预算重置。下一次 resume 仍受剩余预算约束 |
| S06 | 运行预算先耗尽，随后 pause | 合并信号保留 BUDGET_EXCEEDED；有成功页时 partial/capped，run_timeout | RF1 保持，与 S05 区分 |
| S07 | RATE_LIMITED 后收尾期间预算耗尽 | paused/null，rate_limited，capped；保留 pending 与 not_before | 保持暂停原因独立于 coverage；冷却不是成功终态 |
| S08 | S07 后 pause；或显式 cancel | 预算先于 pause 时仍为 S07；cancel 则 cancelled/caller_cancelled，测试场景 coverage unknown | 保持顺序；cancel 不抹去已有页面预算错误，不能推广为所有 cancel 均 unknown |
| S09 | 普通 INTERNAL_ERROR 已记为 fatal，随后 pause/cancel，清理成功 | 当前停止信号覆盖该 fatal；paused 或 cancelled；本次测试中 INTERNAL_ERROR 不进入摘要 errors | RF1 保持公开行为，但内部保留原错误事实；不同于必须优先报告的 STORAGE_ERROR |
| S10 | 页面提交/事件持久化 STORAGE_ERROR 与 pause/cancel | 无 run_finished/run_paused；向调用方抛 STORAGE_ERROR；按 SQLite 实际进度恢复 | 必须保持；失败页与成功页都适用 |
| S11 | 后端关闭、调度 teardown 或预算结算抛错 | 绕过正常摘要提交；仍执行外层清理；公开错误与当前持久状态分开 | RF1 不伪造终态；RF2 统一汇集清理结果 |
| S12 | 主 STORAGE_ERROR + 非存储清理错误 | **D01：后来的 finally 错误覆盖前者，公开 INTERNAL_ERROR；SQLite 仍 running** | **缺陷；RF2 显式修复，RF4 前必须关闭** |
| S13 | state.json 已写，结束事务前信号改变 | 重判并重写快照；页面/尝试/记录不重做 | RF1 保持 |
| S14 | run_finished/run_paused 已提交 SQLite，交付前后出现信号或故障 | 本次决定不改写；交付失败和资源错误另报 | 保持；paused 后可在新 epoch 合法 resume |
| S15 | 多个清理步骤同步抛错/异步拒绝 | finalize 尝试所有动作但仅抛第一个；原主错误未被统一保存 | RF2 收集全部结果；存储错误不能被普通清理错误覆盖 |
| S16 | 恢复仍处冷却 | 不抓取；可再次产生 run_paused，不开启新 TimeBudget | 保持累计 seq、预算、not_before；不得把空执行当成功 |

S05–S09 用真实本地运行新增刻画；S12、S15 为故障注入，明确证明目前缺口。S03 的相反顺序和预先双信号仍需补定向断言，现有取消覆盖暂停测试不能代替这些组合。具体未覆盖见第 6 节。

状态字段分别计算：lifecycle 描述运行阶段；status 描述结果；coverage 描述覆盖完整性；stop_reason 是按规则选出的一个原因；errors/counts 保存可观察计数；resumable 不证明目前没有活动写者。暂停和取消也可能有 capped coverage；不能由 status 推断所有其他字段。

CLI 正常摘要映射：success=0、partial=3、failed=4、paused=5、cancelled=130。抛错映射独立处理，配置/能力/策略通常为 2，其余通常为 4；断管/取消为 130。stdout 背压被 SIGINT/SIGTERM 打断时，完成迭代器收尾后主动退出 130；**130 不能证明 SQLite 为 cancelled**。

### 关键语义决策已明确，缺陷没有被批准为合同

RF1 保留 S05–S09 的现有外部行为，新增决策输入须区分停止先后、错误类别、错误所在阶段、当前持久决定；不能用 enum 的简单数值优先级替换。未提交的普通内部错误可由有效停止请求决定本次公开状态，原内部错误事实仍留在决策输入/内部结果中。

D01 与 PR2 的既定存储错误规则冲突，按缺陷处理。RF1 先表达主错误与清理错误的分类规则；RF2 在迁移所有权和收尾调用路径时真正接入，替换 D01 的“观察旧错误”断言为“公开 STORAGE_ERROR 且全部可释放动作完成”。若 RF1 提取时需要先修复，应独立提交并记录行为差异；不得悄悄改测试掩盖它。

目标选择规则：结束事务前有存储故障时公开 STORAGE_ERROR；没有存储故障时保留主操作错误；无主错误时以稳定的清理登记顺序选择首错，同时保留全部清理结果。已提交结束决定一律保留，即便后续公开报错。是否存在已提交决定与“错误报告哪个”是两项独立判断。

### 预算区间

- 创建 TimeBudget 之前：预检、初始化、run_started，以及 resume 的 run_resumed/既有结果确认，不增加本次耗时。
- 创建后至首次 finish：请求、解析、提交、活动页面事件交付及背压、调度与后端收尾均计时。
- 首次 finish 之后：末尾 warning、快照、结束事件交付不继续增加 elapsed_ms；仍观察停止并遵守提交边界。

`run_timeout_ms` 不等于整个调用的墙钟硬截止。崩溃保留预留预算；优雅结束结算实际耗时。PR2 已有 3 个事件延迟探针；恢复旧事件确认的延迟组合本轮未补跑，仍列 NOT_RUN。没有待处理工作时不得凭空创建计时器。

## 3. 资源创建、所有者与释放清单

这是 **现有所有权** 与 **RF2 迁移目标** 的对照。列出函数而非只列文件；这些资源尚未全部由统一作用域管理。生命周期中的持久数据不是应在退出时删除的临时资源。

| ID | 创建点与资源 | 当前所有者/释放路径 | RF2 必须落实的边界；现有证据入口 |
| --- | --- | --- | --- |
| R01 | collect 的 new RunStore；initialize 的 writer lock、DB、records/events 句柄 | run finally → store.close；initialize 失败也 close | run 接管；部分初始化只释放已得资源；review-finalization / recovery |
| R02 | resume 的 new RunStore、reopen、repairOutputs | resume finally 与 run finally 均 close | 接管前入口负责，接管后唯一运行所有者；共享关闭 Promise；recovery / review-lifecycle |
| R03 | initialize/reopen/openForExport 的 maintenanceLock | 各方法 finally | 独立短作用域，保留锁顺序；cleanup-execute |
| R04 | LocalLock.acquire：独占初始文件、DatabaseSync/EXCLUSIVE 事务 | acquire 的局部句柄；catch/close 释放 DB | 文件创建 close 失败与 DB 初始化失败各验；不得删除他人锁文件；recovery |
| R05 | stream：Channel、run Promise、两个外部信号监听 | generator finally 先 cancel/close 通道，再 await work，最后移除监听 | 保持解除等待在前；禁止 work 等待包含自身的 scope；collector / cli / review-io |
| R06 | TimeBudget：deadline、tick、control | run finally/正常收尾 finish | 一次结算、先清计时器，再写预算；store/锁仍存活；review-lifecycle / recovery |
| R07 | BasicCrawler、FileSystemStorageBackend、abort stop listener | run 内层 finally 移除监听，destroy + teardown | 调度作用域，任一失败仍释放其他；review-finalization |
| R08 | ImpitBackend 的 proxy/client、policy backend | closeBackends → proxy.close | run 所有；原生 client 无显式 dispose API 的边界如实记录；不能虚构已验证句柄释放；collector / tls |
| R09 | Impit.fetch：超时信号、response body reader；pace 的等待 | body 读取失败时 cancel，reader finally releaseLock；超时信号由 Node 管理 | 请求作用域；慢 body、超限、abort；collector |
| R10 | HTTP SessionStore.open 的锁、CookieJar；save 临时文件 | run closeBackends → session.close；save finally | 会话锁与一次文件操作分开所有；不得退出即删有效会话；recovery / review-io |
| R11 | BrowserBackend.start：gate、proxy、session、browser/context | backend.close 的分步 finalize；重新 start 也清旧对象 | 后端作用域；每个 await 的部分成功、晚到 browser、并发 close；browser/integration / review-finalization |
| R12 | BrowserBackend.fetch：页面、超时、abort监听、page回调、context routes | fetch finally 先 unbind/close，再 gate.idle、dispatchChain、unroute；abort 共用 closing | 页面作用域与任务登记；正常/abort/download 现有真实测试；browser/review-fetch-cleanup |
| R13 | 页面 response/download/dialog/额外 page 回调中的 Promise | 分别捕获、fire-and-forget 或排队；不是统一任务登记 | RF2 登记开始到完成，捕获拒绝不等于等待完成；需补迟到回调测试 |
| R14 | BrowserRequestGate.prepare/attach/bind：扩展临时目录、CDP session、owner session、监听、pending请求、tasks、绑定 timer/listener | unbind 共享 Promise；idle 等 tasks；close 清扩展；绑定 finally 清 timer/listener | CDP 借用关系、先中断后等待；不新增网络能力；request-gate / browser/guard-binding / review-doctor |
| R15 | GuardProxy.start：server、入站/上游 sockets、HTTP请求、超时及监听、回调任务 | close 标 stopped、destroy tracked sockets、close server；回调自行 catch | 跟踪 DNS/连接晚到任务，server 关闭不等于所有回调已等完；tls / browser/https-policy；迟到组合未验 |
| R16 | launchBrowser：Camoufox 配置子进程/stdio/timer/abort监听；Playwright launch | 子进程 error/close 清监听；启动后校验失败 close browser | 在途启动先登记；晚到资源要纳入收尾；实际浏览器正常启动已验，完整失败矩阵未验 |
| R17 | capabilities/doctor 每轮 gate、guard、browser/context/page；目录 probe | 每后端局部 try/finally；失败继续下一后端 | 每轮独立操作所有者；不要复用 run 终态流程；browser/review-doctor |
| R18 | readRun/retentionInfo：只读 DatabaseSync、BEGIN快照 | static read/retentionInfo finally → store.close | 读取完先同步关 DB，不能 await 后让同线程写者阻塞；review-finalization；retention 同类竞态待验 |
| R19 | exportRun：独立 writer lock、只读 DB、临时句柄/路径、目标 link | export finally → discardTemporaryFile + store.close；catch 尽力撤回目标 | 临时路径与目标分别所有；link 不解除临时归属；review-finalization / export；link后故障矩阵未完整 |
| R20 | snapshot/rebuild/session.save/probe/writeReceipt：wx 临时文件；syncDirectory目录句柄 | discardTemporaryFile；rename 后移交路径；目录句柄 finally close | EEXIST 不删他人文件；close失败仍尝试unlink；review-finalization / review-io；receipt/目录的组合缺口保留 |
| R21 | readBoundedFile：普通文件句柄；registry/browserFiles/binding/CLI 输入借用 | helper finally close；上层不重复close | 非普通文件/超限/UTF-8失败；bounded-file / review-io；close本身失败的全部调用点未验 |
| R22 | planCleanup/candidate：只读快照；executeCleanup：全局 admission、每run lock、receipt、staging路径 | 读快照立即释放；apply finally 释放两类锁；receipt保留恢复依据 | 清理持久数据必须显式apply；中断不删receipt；cleanup / cleanup-execute |
| R23 | parsePlugin：Worker、stdout/stderr/message/error/exit回调、timer、abort监听 | finish guard；清timer/listener；await terminate 再完成Promise | 工作任务与所有监听归属同一操作；终止失败不遗失主错误；plugins，重复/晚到终止待验 |
| R24 | CLI：process信号/stdout error监听、drain等待、异步迭代器 | 进程拥有全局监听；once drain 有outputSignal；迭代退出进入stream finally | CLI是进程入口，不能误删宿主SDK监听；断管/背压/SIGINT/SIGTERM；cli / review-io |

具体代码位于 [core](../src/core/)、[backends](../src/backends/)、[storage](../src/storage/)、[adapters](../src/adapters/)、[CLI](../src/cli/index.ts)。registry、validate、versions、hash/Schema 的纯对象没有独立关闭动作；涉及读文件时归 R21，不能用此 N/A 排除其输入 I/O。

RF2 顺序约束：停止生产并解除通道/底层等待 → 处理在途任务和后端 → 结算预算 → 使用仍存活的 store/锁/信号作最后决策与提交 → 交付结束或失败 → 最终释放。运行不能以一次无差别 close 提前丢弃持久化能力。SQLite 只读同步释放是特例约束，不应为统一 async API 引入让出点。

此表未声称每个资源的全部失败点已验证。特别是 R13/R15 的异步回调和 R02 的接管关系，仍是 RF2 必须用共同机制约束的内容；不得仅把旧清理数组换一个函数名就关闭任务。

## 4. 提交阶段与反向推演

```mermaid
flowchart TD
  A[页面事务前] --> B[SQLite 页面事务提交]
  B --> C[记录派生文件追加]
  C --> D[SQLite 事件事务提交]
  D --> E[事件派生文件追加]
  E --> F[SDK 或 CLI 交付]
  B -->|后续故障| G[读取权威日志恢复]
  D -->|后续故障| G
  G --> H[重建派生文件及继续未提交事件]
```

| 窗口 | 持久事实 | 失败后做什么；不能推断什么 |
| --- | --- | --- |
| P0 页面事务之前 | 尝试可能已计数，页面未完成 | 合法 resume 消耗剩余预算；不免费重置尝试 |
| P1 页面事务之后 | 页面、所有记录、发现任务一起提交 | 派生失败不能重抓已提交页；队列加载失败也是持久化链路错误 |
| P2 某条事件事务之后 | seq 及该记录 acknowledged/页面 reported 已提交 | 派生追加或交付失败不回滚；多记录页面逐条区分 |
| P3 SDK/CLI 已交付 | 只说明组件输出过 | 不等于业务数据库已入库；消费者自行幂等和保存进度 |
| E0 最终 state.json 写入 | 仅派生快照 | 提交前信号可重判重写；不能由文件外观判断已结束 |
| E1 结束/暂停 SQLite 事务之后 | 当前 epoch 决定已提交 | 后续信号或交付失败不改写；暂停可开启下一 epoch |

新增多记录测试覆盖：两条记录在一页事务入库；第一条事件已提交但交付前失败；resume 只输出第二条未确认事件，不重抓页面；导出仍得到两条记录，seq 连续。这证明 resume 不是历史事件重播接口。`repairOutputs` 重建文件也不等于再次交付；`snapshot_seq` 是记录导出快照的序号，不是业务事件消费确认游标。

未收到 run_started 时可能不知道 run_id，应标待核对，不能据此自动重建一份任务。终态缺少输出应 inspect + export；不可 resume 已完成终态。

导出另有发布窗口：wx临时文件 → 写/sync/close → 最后可保证取消点 → link目标 → sync目录 → unlink临时路径 → sync目录 → 成功返回。link后失败会尽力撤回目标，撤回失败可能留文件。目标出现不代表成功，错误返回也不保证目标不存在。该窗口的完整故障矩阵见 G05。

## 5. 入口到已执行测试的映射

以下 PASS 只指列出的现有断言。本次日志的完整测试名和计数见 [验证证据](evidence/rf0-validation.json)。同一测试可验证多个不变量，但只计数一次。

| 入口/阶段 | 信号、故障与窗口 | 已核对的公开/日志/资源/恢复行为 | 测试文件及定位名称 |
| --- | --- | --- | --- |
| collect / 请求与解析 | 无/停止、普通失败、边界预算 | 成败记录、错误分类、累计计数；部分路径可恢复 | collector、review-boundaries、review-consistency；`attempt-cap reporting preserves complete, partial, paused and cancelled outcomes` |
| resume / 初始化与既有结果 | 暂停、SIGKILL、配置绑定漂移、冷却 | run_id/seq/预算不回退，锁归还；已提交页不重抓 | recovery；`crash window after page commit and before output acknowledgement recovers without a new attempt` |
| 成功/失败页提交 | 存储错误 × none/pause/cancel；事件前/后 | 无假终态；按事务进度恢复；失败页保持错误类型 | review-failure-recovery 的 `failed-page ...` 九项；recovery 的 snapshot/page-commit；未声称成功页同维度全覆盖 |
| collect/resume / 后端收尾、最终快照 | pause/cancel、暂停后取消、同步/异步超时、预算存储故障 | 状态和 inspect/导出一致；提交前可改，提交后不改 | review-lifecycle 全部 20 项 |
| 多重停止和冷却 | pause→deadline / deadline→pause；429+deadline+none/pause/cancel | S05–S08 的不同原因、coverage、累计预算 | rf0-baseline：`RF0 order-sensitive ...`、`RF0 cooldown ...` |
| 主内部错误/清理错误 | INTERNAL+none/pause/cancel；主存储+清理失败；多项清理失败 | S09 行为；D01 缺陷复现；finalize继续执行 | rf0-baseline：`RF0 page INTERNAL_ERROR ...`、`RF0 D01 ...`、`RF0 multiple cleanup ...` |
| 多记录页 / P1–P3 | 第一事件提交后交付前失败 | 不重抓、只交付未确认记录；导出补全；seq连续 | rf0-baseline：`RF0 multi-record event commit is not historical event replay on resume` |
| SDK 提前退出、CLI 输出 | 正常/缓慢/断管；stdout堵塞 × SIGINT/SIGTERM | 迭代器收尾；持久记录可读；130与durable状态分离 | cli：`CLI handles slow consumers and a closed output pipe`；review-io两项 blocked stdout；collector提前停止 |
| CLI / Python | SIGINT/SIGTERM正常输出、非零seq恢复 | 正常退出码、NDJSON合同、Python同记录与摘要 | cli；review-lifecycle 两项 `CLI ... during backend close ...` |
| inspect / 读事务 | 写者活动；同线程排队写入 | 只读不破坏写事务，同步释放不死锁 | review-finalization：`a short read transaction ...`、`inspection releases its snapshot ...` |
| export | 文件sync时取消、close失败、独占创建冲突 | 不发布半文件、不删他人文件、临时清理、释放writer锁 | export；review-finalization 的 export 项；link后全部窗口未覆盖 |
| cleanup预览/apply | 预取消、unlink失败、rename间强杀、receipt前后 | 原数据保护、可继续同一清理、锁/历史不误删 | cleanup、cleanup-execute；review-io receipt 项 |
| 插件 | 同步死循环、停止、输出/载入异常 | Worker结束、输出有界、冻结绑定、无污染NDJSON | plugins；`worker deadlines terminate synchronous loops; pause and cancellation terminate active workers` |
| 文件/会话/预检 | 非普通文件、坏UTF-8、wx冲突、close错误 | 不覆盖有效状态；不删非己文件；释放锁/临时文件 | bounded-file、review-io、review-finalization |
| 实际浏览器 / doctor | 每后端 unbind/gate-close 失败 | 实际浏览器和端口回收，报告不可用，继续诊断 | browser/review-doctor 两项 |
| 实际浏览器 / fetch | 两后端 × normal/abort/download，清理失败 | 页面释放，无未观察拒绝；策略错误不伪装成功 | browser/review-fetch-cleanup 六项 |
| 实际浏览器 / 一般集成 | 启动、恢复、会话、策略、分页、插件 | 现有 71 项的具体断言；不代表全部资源竞态 | browser/integration、discovery、plugins、guard-binding、https-policy 及上述 review 文件 |

测试文件均在 [tests](../tests/) 和 [tests/browser](../tests/browser/)；定位词不构造不存在的用例。回归通过与资源每项实测释放是不同证据，后续矩阵需补对应断言。

## 6. 未覆盖矩阵与明确接续任务

每行是后续阶段的验收项；不能用现有套件总体 PASS 关闭。G01 是已知 FAIL；其余 NOT_RUN 表示没有完成该组合的定向验收，不表示完全没有相关测试。

| ID / 阶段 | 入口/阶段/信号/故障/提交窗口 | 期望日志与公开结果 | 资源与恢复验收 | 当前状态 |
| --- | --- | --- | --- | --- |
| G01 / RF2 | collect/resume；主存储错误 + 同步/异步清理失败；E1前/后 | 前：报告STORAGE_ERROR，不假终态；后：不改已提交决定 | 所有清理结果保留，可释放动作均尝试；日志读回；替换D01测试 | **FAIL：D01已复现一个分支**；其余分支NOT_RUN |
| G02 / RF1 | 预先双信号、cancel→pause；pause→budget→cancel；冷却→pause→budget；重复resume冷却 | 按S03–S08与S16逐项比对summary/seq | 累计预算/冷却保留，无多余请求，锁释放 | NOT_RUN |
| G03 / RF3 | 成功/失败页 × 页面事务/事件事务前后、派生追加失败 × none/pause/cancel | STORAGE_ERROR不被Crawlee改写；逐窗口标明已提交事实 | inspect、resume、导出；请求/记录/尝试/seq不重复或回退 | NOT_RUN：现有失败页九项只覆盖子集 |
| G04 / RF2 | R01–R24资源创建点 × 正常/部分初始化失败/异常/取消 × close同步抛错/异步拒绝 | 不用清理异常改写既有终态 | 每资源独立观察释放；双close共享Promise；晚到资源纳入收尾；无自等待环 | NOT_RUN：必须逐类扩展，不能整体标PASS |
| G05 / RF2 | export link后 sync/unlink/回滚unlink失败；临时文件rename后目录sync失败 | 区分取消、发布中错误、成功；不承诺错误时目标不存在 | 临时与目标归属单独断言；不误删他人路径；锁释放 | NOT_RUN |
| G06 / RF2 | 读事务、retention、queued writer；清理第一步失败；消费者离开且生产阻塞 | 不死锁，不假成功；存储错误按分类保留 | 产品自然退出后观测端口/页面/锁/worker；不能靠fixture兜底算通过 | NOT_RUN：已有同线程inspect子集 |
| G07 / RF3 | 多记录，任一事件事务前后/派生前后/交付前后；终态未送达并重启 | 不把resume当历史重播；有效终态只inspect/export | 页面不重抓，记录全、序号连续；缺run_id明确待核对 | NOT_RUN：新增两记录单窗口已PASS |
| G08 / RF1 | 预算前的resume旧事件确认延迟；预算期间背压；结束后交付延迟 | 分别计时；墙钟与elapsed分开，不给整调用虚假截止保证 | 不重置已用预算；消费者退出唤醒生产者 | NOT_RUN：PR2三探针是历史证据，resume延迟未验 |
| G09 / RF1–RF3 | CLI正常/堵塞/断管 × 两信号 × E1前/后 × cleanup错误 | 退出码、事件交付、持久生命周期分别验证 | 收尾顺序与锁释放；只有既定背压路径允许主动exit130 | NOT_RUN：已有CLI子集 |
| G10 / RF4 | 最终统一源码的旧有效终态读/导出/清理、有效HTTP会话、新旧绑定 | 不兼容暂停任务拒绝且数据不变；有效旧终态可消费 | 版本与旧输入固定；无自动损坏数据迁移 | NOT_RUN；历史兼容证据不可代替最终源码 |
| G11 / RF4 | 最终源码 core/browser/package + Python/SDK/CLI | 所有适用项PASS，无skip；无接口/Schema语义漂移 | 锁定实际浏览器与依赖；独立包安装/搬移后验证 | NOT_RUN：RF4尚未开始 |
| G12 / 产品S2–S5 | Windows/ARM64/macOS、真实来源、2h且200页 | 按产品范围真实报告 | 未运行不得从Linux结果外推 | NOT_RUN；保留产品缺口 |

G04 要由 RF2 将每个 R 行展开为可执行用例及不适用理由；本次不制造一个没有实测支撑的笛卡尔积全绿表。G03/G07 的事务前/后必须实际注入，不能用“方法抛错”推断事务回滚；D01 使用方法注入，仅证明跨层错误覆盖，不声称模拟真实磁盘损坏。

## 7. RF0 交付门槛与下一步

| 门槛 | 本次交付 |
| --- | --- |
| 精确源码、依赖、浏览器与环境 | 基线commit/tree、文件哈希、版本和本次日志已记录 |
| 实际状态与关键歧义 | S01–S16；顺序敏感与多错处理明确；D01保留缺陷身份 |
| 所有适用入口及资源所有者 | R01–R24，纯函数N/A有理由；未统一接管/未等待任务明确指出 |
| 提交阶段与恢复语义 | P0–P3、E0/E1、导出发布窗口；新增多记录复现 |
| 实测和缺口分开 | 第5节只认测试断言；G01 FAIL，其余缺口NOT_RUN；不宣称RF4通过 |

本 PR 合并后，从该合并提交开始 RF1：提取纯运行决策，接收停止/预算/持久提交/主错误/清理结果事实，collect 和 resume 共用；以本表及补齐 G02/G08/相关 G09 做前后行为对照。RF2 接着统一资源所有权并关闭 D01；RF3 统一成功/失败结果提交；RF4 再执行最终完整验证。每步独立 PR，不扩展采集功能，不更换后端或新增仓库。
