# RF2e：数据库、锁与读快照的资源所有权

日期：2026-12-12（Asia/Shanghai）\
状态：READY_FOR_REVIEW，本阶段实现及验收完成、待审查合并；RF2 整体仍为 IN_PROGRESS。\
基线：RF2d / PR #8 合并提交 `f58195c7f97d687108902e132eb126fc2f6bb175`，树 `8b66bd557637bb3d78cef162ef2a7f0ec0dfc290`。本轮运行时 `0.1.0-rf2e`，adapter_version `rf2e`；SQLite 权威日志仍为 v4。

## 范围与共同约束

按 [PR #2 方案](runtime-refactor-plan.md) 迁移 R01/R02 内部存储资源、R03/R04、R10 的会话锁窗口和 R18。保留现有事务、恢复、快照及事件提交顺序；本轮没有进入 RF3 结果提交重构。

新增内部 `storage-owner.ts`，组合现有 ResourceScope、OperationGroup 与 cleanup-decision：

- 获取资源时登记；数据库构造后立即登记同步关闭，文件在异步 open 前预留所有权；数据库路径是持久数据，不因获取或关闭失败而删除。
- close 先停止接收新操作，等待已接收的获取/写入，再释放文件、数据库和锁；共享同一个关闭结果。关闭期间晚到的操作结果拒绝交付，但其资源仍须释放。已完成事务或 rename 不因拒绝交付而回滚。
- **没有在途操作时，资源释放立即开始。** read/retentionInfo 的 SQLite 数据库在第一个 await 让出前同步关闭；不能在关闭读事务之前无条件等待一个已兑现的 Promise。
- 所有独立清理均尝试，STORAGE_ERROR 优先；主错误和全部清理错误以已分类的内部 cause 保留，不把底层路径和异常原文送入公开事件。
- 主操作错误交给其调用方；close 报告资源释放错误，不能用一次成功 close 把先前主操作错误抹掉，也不能把第二次 close 当作第一次失败已解决。
- 一个 LocalLock/SessionStore 可以在**前一代资源已成功释放**后开始新一代，保留失败抢锁后重试、浏览器会话重启行为；活动代不能被第二次 open/acquire 覆盖。关闭失败不授权同一对象换代。
- RunStore 一次实例只允许一个打开入口和一代输出句柄；恢复使用新的 RunStore。repairOutputs 重复/并发调用在替换句柄前拒绝。同步业务读写仍由现有编排串行调用，不引入并发事务能力。

`initialize/reopen/openForExport` 共用维护锁短作用域；维护锁关闭失败也算打开失败，由外层存储所有者关闭已打开的日志、输出和运行锁。`SessionStore.save` 的原子文件规则沿用 RF2d，关闭等待保存完成；内存会话状态继续跨合法重启保留。cleanup-execute 的两个 LocalLock 调用点改为等待关闭；清理暂存目录和导出发布流程仍留待后续迁移。

## 已复现的行为修正

同一 [故障探针](evidence/rf2e-failure-probe.mjs) 在分别构建的 RF2d 与 RF2e 上运行；最终证据包含两次实际输出。探针只操作本地临时文件和 SQLite。

| 场景 | RF2d 基线 | RF2e 预期与聚焦验证 |
| --- | --- | --- |
| 同一 LocalLock 获取第二条路径 | 覆盖第一条数据库引用；close 后第一条路径仍被锁住 | 第二次获取拒绝，第一次所有权保留至 close，随后可重新获取 |
| lstat 等待期间 close | close 提前完成；晚到的获取成功且锁仍被占用 | close 等待获取；晚到成功不交付，关闭后可重新获取 |
| 第一次 RunStore.close 报错后再 close | 第二次返回成功 | 共享同一失败；底层句柄只关闭一次 |
| 初始化完成后维护锁关闭报错 | 打开方法拒绝，但运行数据库仍然打开 | 打开方法报告 STORAGE_ERROR，数据库/文件/运行锁均收尾 |
| 初始锁文件 close 抛出 EEXIST | 被误当作 open 的路径碰撞，继续获取锁 | 报告 STORAGE_ERROR，不继续创建锁事务 |

以上是故障注入下的确定复现，不能据此声称正常运行必然泄漏。原生 close 故障注入在实际关闭之后抛错；真实 OS close 抛错时不能承诺句柄已释放。旧版重复获取探针在测量锁仍占用之后才直接关闭记录的句柄，旧版晚到/维护锁探针亦在记录结果后才调用应急清理；这些应急动作不计为产品成功收尾。

## 验证与覆盖

最终验收全部通过。63 项源码/配置及 130 项验收输入在各检查前后与最终哈希一致，原 TLS fixture 保持不变。见 [机器可读证据](evidence/rf2e-validation.json)。

| 验证 | 结果 |
| --- | --- |
| 编译、核心测试与 Schema | 451/451，无跳过；11 份 Schema 一致；保留原 415 项，新增 36 项 |
| 真实 Chromium / Camoufox | 87/87，无跳过 |
| 独立安装包、CLI / SDK / Python | 23 项检查通过 |
| RF2d 数据与会话兼容 | 10 项检查通过 |
| 预算/交付边界 | 3 个探针通过 |
| 结构与公开合同 | 48 个编译模块静态依赖无环；公开声明保持，Schema 仅追加 rf2e，依赖与浏览器版本不变 |
| 旧/新版故障对照 | 五项差异分别复现并验证修正 |

[新增存储所有权测试](../tests/storage-ownership.test.mjs) 按入口/故障组合验证，而非按文件行数验收：

| 入口/窗口 | 检查内容 |
| --- | --- |
| LocalLock 获取/关闭 | 同路径与异路径重复获取、竞争重试、晚到获取、同步释放、重入关闭、原生初始化与关闭双故障、初始文件关闭失败、缺失/符号链接/硬链接/目录 |
| RunStore 初始化 | 持久 DB 文件关闭、DB schema 初始化、两个输出文件 open 的部分失败；已获句柄均释放，锁可再次获取 |
| 三个维护锁入口 | initialize/reopen/openForExport 成功打开后维护锁关闭故障；初始化主错误叠加维护锁关闭故障 |
| RunStore 工作与收尾 | 晚到输出文件、原子快照写入和 close 竞争、文件/DB/锁多重关闭失败、重复打开、关闭后/立即关闭时拒绝新初始化 |
| repairOutputs | 重复/并发调用；第二输出文件失败或收尾时第一句柄仍被等待 |
| read 与 retentionInfo | 同线程排队写入必须成功；版本/主读取错误叠加数据库关闭故障 |
| SessionStore | 打开/读取与关闭交错、保存与关闭交错、重复打开、主读取与锁关闭双故障、正常换代与保存状态复用 |

原有恢复、SIGKILL、事务/派生文件错误、预算/停止顺序、CLI/SDK/浏览器和清理/导出测试保留不改。公开根接口、collect/capabilities 声明、依赖和浏览器版本固定；事件 Schema 仅追加 rf2e。旧终态读取/导出/清理、旧 HTTP 会话复用，以及旧暂停任务被新运行时拒绝后仍能由旧版恢复，单独使用 [兼容性脚本](evidence/rf2e-compatibility-harness.mjs) 验证。

## RF2 资源清单进度

此表接续 RF2d 的逐项状态，历史报告不回写；APPLIED 仅表示对应入口本轮已迁移并纳入验收，RF2/RF4 尚未完成。

| RF0 资源 ID | 当前状态 | 剩余边界 |
| --- | --- | --- |
| R01 collect / RunStore | APPLIED | 运行接管承接 RF2a；本轮接管 DB、records/events 与 writer lock，原子快照承接 RF2d |
| R02 resume / RunStore | APPLIED | reopen、repairOutputs 与共享 close；输出重建不等于事件历史重播 |
| R03 maintenance admission | APPLIED | 三个打开入口的短作用域；cleanup 执行整体另列 R22 |
| R04 LocalLock | APPLIED | 本地文件及 SQLite OS 锁；不删除持久锁文件、不强行接管其他进程 |
| R05–R07 | APPLIED | 沿用 RF2a/b/c |
| R08 Impit 本地可控资源 | APPLIED（受控部分） | 无公开 native pool dispose，未暴露资源仍属依赖边界 |
| R09 | APPLIED | 沿用 RF2b |
| R10 SessionStore | APPLIED | 本轮补齐锁窗口；save 原子文件沿用 RF2d |
| R11–R17 | APPLIED | 沿用 RF2a/b/c/d |
| R18 read/retentionInfo | APPLIED | 同步 SQLite 快照释放及两入口竞争验证 |
| R19 export | PARTIAL | RunStore 读 DB/锁已迁移；导出临时文件、硬链接发布及回滚仍待迁移 |
| R20 / R21 | APPLIED | 沿用 RF2d |
| R22 cleanup | PARTIAL | receipt 原子文件与 LocalLock 内部已迁移；预览读库、目录枚举、执行锁作用域及暂存生命周期仍待统一 |
| R23 | APPLIED | 沿用前轮 |
| R24 CLI | PARTIAL | 读取/借用输出流承接前轮；自有 signal/error/drain 监听器仍待统一 |

## 限制与下一步

RF2e 不宣称穷举无限时序。未新增任意回调、原生文件关闭或 SQLite 操作的硬终止期限；底层永不返回时不能伪造清理成功。同步代码不抢占已经执行中的同步事务；close 与异步操作竞争时可能已有持久结果，调用方必须读回权威状态。

下一阶段继续 R19/R22 的导出与清理资源归属，然后完成 R24 CLI，收敛 RF2 清单后再进入 RF3。真实来源、非 Linux x64 平台、长时运行仍未验收，不据本轮通过状态宣称完整 v0.1 可交付。没有新增云服务、网络权限、浏览器规避或来源接入能力。
