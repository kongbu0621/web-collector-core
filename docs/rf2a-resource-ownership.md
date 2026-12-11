# RF2a：运行及页面资源所有权

日期：2026-12-12（Asia/Shanghai）  
状态：READY_FOR_REVIEW，本阶段实现及验收完成、待审查合并；RF2 整体仍为 IN_PROGRESS。  
基线：RF1 / PR #4 合并提交 `8618b63675ad41b64fd2eb95f64ce6421e9716a4`，树 `a8c63b1bbafbd2e9cf83b1f2685cef2d32a0f0dd`。运行时 `0.1.0-rf2a`，事件 adapter_version `rf2a`，SQLite 日志仍为 v4。

按 [PR #2 方案](runtime-refactor-plan.md) 分步迁移。本 PR 交付轻量资源作用域、运行入口及页面操作的迁移，关闭 D01。**不把后端实例的关闭登记等同于其全部内部资源已经迁移，也不以回归通过代替 RF2 入口清单完成。**

## 实现与责任

| 单元 | 本次实现 |
| --- | --- |
| `core/resource-scope.ts` | 创建时登记资源；显式释放阶段及同阶段登记顺序；重复 close 返回同一 Promise；提前 release 句柄；子作用域汇总；异步创建开始前预留所有权；关闭等待晚到结果及释放；后台任务立即观察拒绝并等待完成 |
| `core/cleanup-decision.ts` | 纯错误选择：存储错误优先；否则保留主操作错误；没有主错误时选择稳定释放顺序的首个错误。所有原始错误留在内部作用域报告，异常 cause 只携带已分类错误，JSON/NDJSON 仍使用原错误合同 |
| `core/run-decision.ts` | 补充操作失败的纯判定，覆盖启动阶段与停止竞争；继续使用 RF1 的结束状态决策 |
| `collect` / `resume` | 入口持有 RunStore；运行和 stream 借用。入口等待生产任务结束后释放 store，消除 run 与 resume 各自拥有同一 store 的外层关闭路径；恢复校验失败也有所有者 |
| `stream` | 先取消生产并关闭通道，再等待生产 Promise，最后移除调用方信号监听；保持原有通道背压及提前结束语义 |
| `run` | 调度、后端实例、预算三个子作用域；实例构造后立即登记。调度退出后关闭后端，再结算预算，最后仍借用存活的 store 作快照、停止重判及结束日志提交 |
| `BrowserBackend.fetch` | 页面异步创建先预留所有权；绑定释放句柄供正常/中断路径共用；登记计时器、监听、页面、派发等待及路由清理。download cancel / dialog dismiss 立即登记任务，页面退出等待完成并处理失败 |

作用域只收集事实，不写日志、不决定运行成功、不重试页面。关闭阶段由调用方明确指定；不得注册一个等待本作用域 close 的子任务。现有生产关系是：stream 中断通道 → join producer → entry 关闭 store；页面先 unbind / 关闭页面或中断浏览器 → drain 派发 / 回调。作用域不提供任意用户回调等待环的自动检测。

同步释放动作之间不新增 await；只读 SQLite 原入口本次未迁移。`finalize()` 保留给尚未迁移的内部和文件入口。第三方 close 永不返回、操作系统拒绝释放等情况仍没有新的硬截止或强杀保证；释放失败只保证其他可执行释放被尝试，不保证故障资源事实上释放成功。

## 明确的行为修正

| 情形 | RF1 实际行为 | RF2a 行为与证据 |
| --- | --- | --- |
| D01：页面提交报 STORAGE_ERROR，后端清理又报普通异常 | SDK 收到 INTERNAL_ERROR，主错误被 finally 覆盖 | 保留 STORAGE_ERROR；尝试其他释放；无伪造结束事件；日志保持可恢复。原 RF0 D01 测试已改为正确断言，另增暂停/取消 × 同步/异步清理失败组合 |
| 启动阶段会话/后端失败与暂停或取消同时发生 | 可能记录暂停/取消，掩盖存储故障；对取消可导致任务不可恢复 | STORAGE_ERROR 优先，无结束日志；恢复继续成功。基线对照探针实际复现了旧版 cancelled 与新版 running/resumable 的差异 |
| 浏览器操作或已报告回调存储错误与取消竞争 | 取消判断可能覆盖已知存储错误 | 统一操作失败决策保留已知 STORAGE_ERROR；两种真实浏览器分别验证直接错误和已报告错误路径 |
| 下载取消/对话框关闭在页面结束后才失败 | catch 后未等待或丢失异常 | 等待任务；下载已有 POLICY_DENIED 时保留它；无主错误的对话框清理失败返回 INTERNAL_ERROR，禁止静默当成功 |
| 页面路由清理失败 | `unrouteAll` 的异常被吞掉 | 进入同一清理报告；主错误仍按统一优先级处理 |
| 结束日志提交后 store 释放失败 | 已有结束事实不可撤销 | 仍如此；SDK 报释放错误，inspect 精确读回已提交结束摘要，不补写或改写结束日志 |

仅已被上层观察到的失败进入判定。本 PR 不声称已解决所有后端内部异步回调晚到或错误传播问题；这些入口在下表保留 PARTIAL / NOT_MIGRATED。

## RF0 资源清单逐项对照

APPLIED 只表示本行注明的入口已迁移。PARTIAL 表示仅外层所有权迁移。NOT_MIGRATED 不等于已发现泄漏；表示该项还不能据此关闭 RF2 验收。

| RF0 编号 | 状态 | 当前所有者、证据和剩余工作 |
| --- | --- | --- |
| R01 collect store | PARTIAL | entry scope 持有 RunStore；初始化内部 DB/文件/锁仍沿用旧实现 |
| R02 resume store | PARTIAL | entry scope 跨 reopen/校验/repair/stream 持有；校验失败和正常结束的外层重复关闭已消除；reopen 内部部分失败保护待迁移 |
| R03 maintenance admission | NOT_MIGRATED | 留待文件/锁操作迁移 |
| R04 LocalLock | NOT_MIGRATED | 初始文件与 SQLite 部分失败路径保持旧实现 |
| R05 stream | APPLIED | 通道先解除等待，producer 后 join，最后监听与 entry store；提前退出、CLI 背压/信号回归 |
| R06 TimeBudget | APPLIED | timing scope 首次 finish 后结算；backend 关闭后、store 释放前；同步关闭超时及计时边界回归 |
| R07 Crawlee / storage | APPLIED | scheduler scope：监听 → crawler.destroy → storage.teardown；失败继续后续释放。Crawlee 自身可能调用借用 storage 的 teardown，不把它算作 collector 第二个所有者 |
| R08 HTTP / policy | PARTIAL | run 登记 backend 实例；原生 client、proxy/socket 内部尚未迁移，不宣称原生句柄已全面认证 |
| R09 HTTP reader / pace | NOT_MIGRATED | 请求内部释放保持旧实现 |
| R10 HTTP session | PARTIAL | backends scope 持有 SessionStore；保存临时文件和锁内部留待后续 |
| R11 browser startup | PARTIAL | run 持有 BrowserBackend 实例；start/restart、browser/context 的在途创建与共享关闭仍待完整迁移 |
| R12 browser fetch | APPLIED | page scope 及中断分支；真实两浏览器 normal/abort/download 清理故障及新增回调收尾测试 |
| R13 callbacks | PARTIAL | download/dialog 已登记并等待；额外页面、上下文级 popup 和所有 gate/proxy 内部回调仍待迁移 |
| R14 request gate | PARTIAL | fetch 使用共享绑定释放句柄并 drain；CDP/扩展目录/内部待决任务仍用旧实现 |
| R15 guard proxy | NOT_MIGRATED | DNS/连接晚到任务完整归属留待后续 |
| R16 browser launch | NOT_MIGRATED | 启动子进程及浏览器晚到的完整矩阵待实施；不能用作用域原语的晚到测试代替真实 launch 故障覆盖 |
| R17 doctor | NOT_MIGRATED | 每后端诊断操作仍用旧释放方式，旧回归保留 |
| R18 read snapshots | NOT_MIGRATED | 保留同步释放；现有同线程 writer 回归继续执行 |
| R19 export | NOT_MIGRATED | 目标 link/临时路径所有权待迁移 |
| R20 atomic files | NOT_MIGRATED | rename/link/unlink 与目录 fsync 故障矩阵待迁移 |
| R21 bounded readers | NOT_MIGRATED | 有界读取内部句柄待迁移 |
| R22 persistent cleanup | NOT_MIGRATED | 显式历史删除语义保持；receipt、锁及 staging 待迁移 |
| R23 plugin workers | NOT_MIGRATED | Worker/终止/晚到消息归属待迁移 |
| R24 CLI | PARTIAL | 迭代器进入新 stream 作用域；CLI 自有信号/输出监听仍是旧实现 |

后续仍在本仓推进：先完成后端内部启动/中断、额外页面、gate/proxy/worker 归属，再迁移 doctor、导出及各文件操作；按相同清单补齐适用故障窗口。RF2 清单全部关闭后才进入 RF3，RF4 最终整体验收未执行。

## 验证与兼容

本次固定代码验收全部通过，测试及运行时输入在执行前后哈希一致：

| 验证 | 结果 |
| --- | --- |
| 编译、核心测试、Schema 检查 | 310/310；11 份 Schema 一致 |
| 真实 Chromium / Camoufox | 81/81，无跳过 |
| 独立安装包与迁移后的 CLI/SDK/Python | 23 项检查通过 |
| RF1 数据兼容 | 10 项检查通过 |
| 事件交付计时边界 | 3 个延迟探针通过 |
| 结构和公开合同 | 41 个本地编译模块静态依赖无环；公开声明保持；无依赖升级 |
| RF1 / RF2a 故障对照 | D01、启动存储失败与取消两类差异均复现，新版均能恢复 |

最终结果见 [机器可读验收](evidence/rf2a-validation.json)。真实浏览器使用固定 Chromium 151.0.7922.34 与 Camoufox 152.0.4-beta.30，全部访问本地 fixture。

- 原语：重复/并发 close、同步释放时机、先中断后等待、同步/异步失败继续、部分初始化、晚到创建及释放、重入关闭、早释放时的重入 join、晚到资源遵守释放阶段、在途创建被已登记任务等待时无父作用域等待环、关闭期间出现回调、关闭后拒绝新工作、全部错误保留与公共错误脱敏。
- 运行链：D01 故障组合、启动失败与停止竞争、预算结算、resume 校验失败、提前结束、结束提交后释放失败、原有生命周期/IO/恢复回归。
- 页面链：实际双浏览器的故障清理、延迟 callback 完成、无未处理拒绝、存储错误优先；普通页面网络及权限行为沿用现有回归。
- 兼容：旧 RF1 终态 inspect/export/cleanup；原数据内容哈希不变；旧暂停运行按绑定拒绝，旧运行时仍能恢复；有效旧 HTTP 会话复用。
- 结构：公开根/collect/capabilities 声明保持；11 份 Schema 仅事件版本枚举追加 rf2a；依赖和 browser lock 不升级；静态本地模块依赖无环，资源作用域无运行时模块依赖。

旧报告与历史证据不改写。旧暂停运行不会自动迁移到本运行时；RF2a 也不自动修正旧错误终态。真实来源、其他操作系统、长时间稳定性及未迁移入口的 RF2 故障矩阵仍是 NOT_RUN。
