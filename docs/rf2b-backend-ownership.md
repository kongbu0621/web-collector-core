# RF2b：浏览器启动实例与传输资源所有权

日期：2026-12-12（Asia/Shanghai）\
状态：READY_FOR_REVIEW，本阶段实现及验收完成、待审查合并；RF2 整体仍为 IN_PROGRESS。\
基线：RF2a / PR #5 已合并，提交 `a8b3e4c02e5d20fec3ef836ae041feb8ef739a0e`，树 `e0175e2f6432b20db670a4ba652afa1bc95399bc`。本阶段运行时 `0.1.0-rf2b`，事件 adapter_version `rf2b`，SQLite 日志仍为 v4。

继续实施 [PR #2 方案](runtime-refactor-plan.md)。本阶段迁移浏览器启动/重启、额外页面、请求门控、代理和启动辅助进程；HTTP 响应读取、Worker、doctor 和文件/锁内部留在后续 RF2，未开始 RF3。

## 所有者与等待关系

| 单元 | 所有权与释放顺序 |
| --- | --- |
| `BrowserBackend` | 持有当前 `BrowserResources` 启动实例；先停止接受 fetch、发出停止信号并中断浏览器，再等待活动操作，最后关闭启动实例。重复 close 返回同一个 Promise，包括失败结果 |
| `BrowserResources` | 一次启动对应一个实例，持有浏览器、上下文、额外页面回调、gate/proxy 和会话锁；浏览器关闭先于可能等待它的绑定、上下文创建及清理；旧实例关闭完成后才创建下一实例 |
| `SessionStore` | 状态由后端跨启动实例持有；各实例管理本次打开的锁窗口。即使没有 session_ref，也保留重启前的内存会话状态；保存文件内部未迁移 |
| `BrowserRequestGate` | 持有浏览器级 CDP、页面绑定子作用域、在途初始化、待决回调及临时扩展目录；绑定/会话创建之前预留所有权；先停止再释放协议资源、等待初始化与回调，最后移除临时目录 |
| `GuardProxy` | 持有本地监听器、活动连接、HTTP 转发任务和授权/DNS 等待；停止时唤醒并销毁连接，等待初始化、关闭监听、等待回调和 socket close。晚到查询不会继续建连 |
| `launchBrowser` | 浏览器创建后立即登记，版本校验/停止检查成功才显式移交给调用者。Camoufox 配置辅助进程的计时器、信号监听、子进程和流监听统一收尾，错误后等待 close |
| `OperationGroup` / `onceAsync` | 内部生命周期工具：共享 Promise 在外部代码可重入前发布；停止操作准入并等待已登记操作。调用方操作错误返回原调用方；后台任务失败进入资源报告 |
| `ResourceScope` | 增加明确的 disown 移交；释放已开始后禁止移交。成功完成的后台任务不保留历史条目，活动任务与全部失败仍被等待和报告，避免长寿命代理随已完成请求无限累积登记 |

浏览器中断顺序为：关闭浏览器进程 → 完成绑定释放 → 关闭/等待上下文 → join 当前 fetch → 回调收尾 → proxy → gate → session。正常成功页面仍复用后端；它只关闭自己的页面并完成既有派发、回调和路由收尾。

页面收尾若已触发中断，必须先 join 同一中断 Promise，再执行共享绑定释放句柄，不能从另一入口提前调用 CDP detach。本轮完整回归曾捕获这一竞态：浏览器正在关闭时另一清理入口先发 detach，导致 HTTPS 拒绝后等待不结束；已用顺序断言、断开状态测试及原有真实 HTTPS 用例修复验收。中断/挂起的开发期测试不计入最终通过。

页面绑定内的 `Fetch.failRequest` 仍是最佳努力协议取消：请求 ID 可能已失效。浏览器已经断开或页面已经关闭时，不把原生 CDP 随所属对象消失当作新的清理失败；连接仍存活时的 detach 异常进入清理报告。网络授权、TLS、来源范围、请求预算、后端选项及扩展脚本保持原策略。

## 行为修正与证据

| 情形 | RF2a 对照 | RF2b 行为 |
| --- | --- | --- |
| 浏览器已创建，读取版本时抛错 | 分类为 CAPABILITY_UNAVAILABLE，但 close 次数为 0 | 保留分类，close 次数为 1 |
| 关闭代理时授权回调仍未完成 | close 在回调完成前返回 | 等待已登记回调；之后不建立目标连接 |
| 同时两次关闭同一后端 | 返回不同 Promise；对同一 proxy 调用 close 两次 | 返回同一 Promise；proxy 释放只执行一次 |
| 停止期间绑定/上下文创建等待浏览器响应 | 原释放顺序可能先等待绑定，再关闭其依赖的浏览器 | 先中断浏览器；定向依赖测试以及两个真实引擎的晚到上下文测试验证无此等待环 |
| 额外页面关闭或仍连接的 CDP detach 失败 | 原入口吞掉异常 | 后台回调被观察、等待并汇总；其他释放继续执行 |
| 启动辅助进程先发 error、稍后 close | 原启动 Promise 可先拒绝 | 子进程 close 后才结束；abort、stdin 同步失败及输出超限同样验收 |
| 启动原生错误在清理后分类 | 清理会改变连接状态 | 在清理前保存 NETWORK_ERROR / TLS_ERROR / TIMEOUT 分类；同时发生的 STORAGE_ERROR 仍优先于取消 |

前三项由 [基线对照探针](evidence/rf2b-failure-probe.mjs) 在独立编译的 RF2a 与 RF2b 目录执行并读回计数，不只是新实现上的模拟断言。其余行为通过对应故障注入和真实引擎测试覆盖；不宣称做过所有旧版故障的逐项对照。

释放失败仍采用 `decideCleanup`；已观察到的 STORAGE_ERROR 优先，其次主操作错误，最后按稳定顺序选择清理错误。原始错误留在内部报告，对外 cause 仅携带已分类错误。重复 close 重放同一成功或失败结果，不再重新尝试释放同一所有者。

## RF0 清单当前进度

APPLIED 仅针对本行限定的入口。PARTIAL / NOT_MIGRATED 不能用通过数量代替完成。

| 编号 | 状态 | 当前范围及剩余工作 |
| --- | --- | --- |
| R01 collect store | PARTIAL | RF2a 外层已迁移；DB/初始化文件与锁内部未迁移 |
| R02 resume store | PARTIAL | RF2a 外层已迁移；reopen 部分失败内部未迁移 |
| R03 maintenance admission | NOT_MIGRATED | 后续文件/锁阶段 |
| R04 LocalLock | NOT_MIGRATED | 后续文件/锁阶段 |
| R05 stream | APPLIED | RF2a 通道中断、producer join、监听及入口 store |
| R06 TimeBudget | APPLIED | RF2a 后端关闭后结算；本轮继续复验计时边界 |
| R07 Crawlee / storage | APPLIED | RF2a scheduler 作用域；保留借用关系 |
| R08 HTTP / policy | PARTIAL | 外层 backend 与本轮共享代理已迁移；Impit 实例启动、请求内部仍待迁移 |
| R09 HTTP reader / pace | NOT_MIGRATED | 响应流 reader、取消与等待未迁移 |
| R10 HTTP session | PARTIAL | 外层已迁移；临时文件/锁内部未迁移 |
| R11 browser startup | APPLIED | 当前启动实例所有者、共享 close、晚到 browser/context、关闭后重建；内存会话跨实例保留 |
| R12 browser fetch | APPLIED | RF2a 页面所有者；本轮调整中断顺序并复验既有清理故障 |
| R13 callbacks | APPLIED | download/dialog、额外页面、gate/proxy 回调已登记、观察并等待；按对象生命周期移除已登记监听 |
| R14 request gate | APPLIED | 浏览器/页面 CDP、绑定初始化、临时目录与后台回调 |
| R15 guard proxy | APPLIED | listen、socket、HTTP 上游、授权/DNS 晚到及重复关闭 |
| R16 browser launch | APPLIED | 原生浏览器启动成功后的归属与移交；辅助进程/流监听/计时器/停止信号及 close 等待 |
| R17 doctor | NOT_MIGRATED | 继续使用旧入口；调用的后端 helper 已受本轮保护，不据此标记诊断全部迁移 |
| R18 read snapshots | NOT_MIGRATED | 保留同步释放；后续迁移 |
| R19 export | NOT_MIGRATED | 临时路径与最终发布所有权后续迁移 |
| R20 atomic files | NOT_MIGRATED | rename/link/unlink、目录 fsync 后续迁移 |
| R21 bounded readers | NOT_MIGRATED | 文件句柄后续迁移 |
| R22 persistent cleanup | NOT_MIGRATED | receipt、staging、锁后续迁移 |
| R23 plugin workers | NOT_MIGRATED | Worker 终止、消息与计时器归属后续迁移 |
| R24 CLI | PARTIAL | 迭代器借用 RF2a stream；CLI 自有信号/输出监听后续迁移 |

下一步仍在 RF2：先完成 HTTP reader/启动和 Worker，再推进 doctor、存储文件/锁及 CLI 适用入口。全部清单验收完成后进入 RF3 统一结果提交；RF4 最终整体验收尚未执行。

## 验证与边界

最终验收全部通过，59 项源码/配置执行前后及最终哈希一致，记录了 112 项验收输入。完整浏览器回归曾有两项旧断言不符合共享失败 close 合同；修订时只改变一个浏览器测试文件，生产代码未变，随后重跑整套浏览器检查。该文件不参与核心、安装包及其他已通过检查，这些检查保留原证据；输入差异和各检查对应的清单在 JSON 中单列。见 [机器可读验收](evidence/rf2b-validation.json)。

| 验证 | 结果 |
| --- | --- |
| 编译、核心测试与 Schema | 352/352，无跳过；11 份 Schema 一致 |
| 真实 Chromium / Camoufox | 87/87，无跳过 |
| 独立安装包、CLI / SDK / Python | 23 项检查通过 |
| RF2a 数据与会话兼容 | 10 项检查通过 |
| 预算/交付计时边界 | 3 个探针通过 |
| 结构与公开合同 | 44 个本地编译模块静态依赖无环；公开声明保持，Schema 仅追加 rf2b，依赖及浏览器固定版本保持 |
| 旧/新版故障对照 | 3 类问题及 4 项结果断言通过 |

- 新增启动/传输故障测试：六个启动等待点；启动与取消/存储错误；重复与重入关闭；版本校验后失败；辅助进程 error/abort/输入失败/输出超限；晚到目录/CDP；授权与 DNS 等待；转发中断；停止后拒绝新采集；晚到已关闭 socket 不登记；失败清理继续；已完成任务登记不累积。
- 新增真实浏览器测试：Chromium / Camoufox 分别验证无 session_ref 的重启会话保留、采集中直接关闭、实际上下文创建后延迟返回。
- 原有核心、双浏览器、独立安装包、RF2a 终态数据及 HTTP 会话兼容、预算交付边界、公开声明/Schema/依赖及静态模块无环检查继续执行。
- 运行时绑定已更新；旧 RF2a 暂停任务按既有规则拒绝跨运行时恢复，原运行时仍可恢复。旧终态读回/导出/清理及有效 HTTP 会话保持兼容，数据不自动改写。

仅验证 Linux x64 与固定 Chromium 151.0.7922.34 / Camoufox 152.0.4-beta.30、本地 fixture。未运行真实来源、其他 OS/架构、长时间稳定性及未迁移入口的完整故障矩阵。第三方 close 永不返回、操作系统不释放资源、DNS 不结束或用户回调永远挂起仍没有新增硬截止保证；本轮等待真实完成，不用超时竞争伪装释放完成。原生启动在浏览器句柄返回前的内部资源由 Playwright 管理，本组件只能在 Promise 返回句柄后释放；不宣称改写了第三方运行库内部所有权。
