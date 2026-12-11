# RF2d：诊断与基础文件资源所有权

日期：2026-12-12（Asia/Shanghai）\
状态：READY_FOR_REVIEW，本阶段实现及验收完成、待审查合并；RF2 整体仍为 IN_PROGRESS。\
基线：RF2c / PR #7 已合并，提交 `bc96d63932a99b1aed6fec3353d95502637323c9`，树 `4c7825cb0ecfb29f249dfb99fcf46b8f7e9c1770`。运行时 `0.1.0-rf2d`，事件 adapter_version `rf2d`，SQLite 日志仍为 v4。

继续实施 [PR #2 方案](runtime-refactor-plan.md)。本阶段完成 R17 doctor、R20 原子文件/目录操作与 R21 限长文件读取。运行数据库、维护锁、只读事务、硬链接导出、清理事务及 CLI 自有监听仍有待迁移；RF3 尚未开始。依赖、浏览器版本、公开调用合同、来源授权及网络策略保持不变。

## 共同实现与所有权

| 单元 | 所有权与释放规则 |
| --- | --- |
| `file-resources.ts` | 提供文件句柄关闭、目录 fsync、独占临时文件写入、rename 发布与可写探针。句柄在异步 open 前预留归属，临时路径仅在 wx 成功后归属 |
| `writeAtomicFile` | 写入 → fsync 文件 → 共享一次 close → rename → 解除原临时路径归属 → fsync 目标目录。失败时仍依次尝试句柄关闭和临时路径 unlink；重复到达同一 close 使用同一 Promise，不抹掉第一次失败 |
| 使用共同写入实现的入口 | RunStore.snapshot、RunStore.rebuild、SessionStore.save、writeReceipt；probeDataDirectory 使用相同临时文件机制但成功后也删除探针，不发布持久目标 |
| `syncDirectory` | 目录句柄归独立 ResourceScope；同步失败仍关闭句柄。保留 Windows 不执行目录 fsync 的既有行为，未据此声明 Windows 验收通过 |
| `readBoundedFile` | 句柄归一次读取作用域；类型、字节上限、增长文件、非阻塞打开和 UTF-8 规则不变。读取或解码结果不会越过未完成的句柄关闭 |
| `doctor-probe.ts` | 每种浏览器独立作用域；创建即登记 gate/proxy，浏览器、上下文与页面使用预留获取。关闭顺序：清计时器 → 浏览器中断 → 页面 → 上下文 → gate/绑定 → proxy；任何释放失败不跳过独立资源 |
| `capabilities` | 校验固定浏览器文件并调用独立探针，将操作/清理事实映射为既有可用性结果；一项失败继续诊断下一后端。不增加 SDK 参数或返回字段 |

诊断先关闭浏览器再等待依赖它的协议/绑定释放，保持与 RF2b 已确立的中断规则一致。30 秒启动、15 秒绑定与 5 秒导航仍是原有分阶段边界；计时器显式登记和清除，不把它们扩大为整个 doctor 的硬截止时间。探针仍被请求门控拒绝，不会采集外部来源。

文件操作保留原生 open/stat/read/sync/rename 错误直到原有上层分类边界，特别是**尚未获得句柄时的 ENOENT**。句柄关闭或临时路径清理失败统一分类为 STORAGE_ERROR，并由 `decideCleanup` 保留主错误和分类后的全部清理结果；关闭阶段的 ENOENT 不再冒充“输入文件原本不存在”。

## 发布前后与行为差异

| 情形 | RF2c 对照行为 | RF2d 行为 |
| --- | --- | --- |
| 限长读取的存储主错与 close 原生异常并发 | helper 返回 close 原生异常，丢失主错误 | 返回 STORAGE_ERROR，内部 cause 保留两项分类错误 |
| 目录 sync 主错与 close 原生异常并发 | 同样被最后的 close 替换 | 主存储错误保留，关闭失败仍被记录 |
| 已有会话文件成功读取，但关闭抛出 ENOENT | 被 SessionStore 当成不存在而接受空状态 | 明确报 STORAGE_ERROR，释放会话锁，原文件不变 |
| 临时文件发布前 close 失败 | 正常路径与 finally 会调用 close 两次 | 共享一次 close，保留失败，仍尝试 unlink |
| doctor 绑定释放等待浏览器关闭 | 先 unbind，再 browser.close，形成相反等待顺序 | 先中断浏览器，再等待 gate/绑定释放 |

五项结果由 [独立基线探针](evidence/rf2d-failure-probe.mjs) 分别运行于未改动 RF2c 和本阶段编译目录。doctor 对照通过受控 mock 和 100ms 测试兜底解除旧版等待，只证明旧顺序与新顺序的差异；兜底不算产品已经正常完成清理。两个既有真实 doctor 故障用例同时验证实际浏览器和代理关闭、失败后继续诊断另一后端。

这里的原生异常对照针对内部文件 helper；多数原有公开入口另有脱敏，不将其扩大为“所有 SDK 入口泄漏原文”的结论。

| 故障所处边界 | 文件事实 |
| --- | --- |
| wx 碰撞 | 不取得路径所有权，不关闭/覆盖/删除他人文件 |
| write / fsync 文件 / close / rename 失败 | 尝试关闭自有句柄并删除自有临时文件；原目标保留 |
| rename 已成功，目录 fsync 或目录 close 失败 | 原临时路径归属已解除，新目标保留；操作仍报错，不能把失败理解为未发布 |
| unlink 失败 | 其余可执行清理继续，返回存储错误；临时路径可能残留，不能声称已清除 |

硬链接导出不同：link 成功不解除临时路径归属，且有其自身目标撤回规则。本轮保持 export 的原路径，不把 rename helper 套到硬链接发布上。SQLite 权威记录、快照更新时机、收据内容和清理恢复协议不变。

## RF0 清单当前进度

APPLIED 仅针对限定入口；历史详情见 [RF2c](rf2c-http-worker-ownership.md)。

| 编号 | 状态 | 本轮后的范围与剩余工作 |
| --- | --- | --- |
| R01 collect store | PARTIAL | 外层及 snapshot/rebuild 临时文件已迁移；初始化 DB、records/events 和锁内部仍待迁移 |
| R02 resume store | PARTIAL | 外层及派生文件重建已迁移；reopen/repairOutputs 的存储生命周期仍待迁移 |
| R03 maintenance admission | NOT_MIGRATED | 保留原锁顺序；后续独立迁移 |
| R04 LocalLock | NOT_MIGRATED | 初始文件、同步 DB 关闭与锁生命周期后续迁移 |
| R05 stream | APPLIED | 既有通道中断、producer join 及信号归属保持 |
| R06 TimeBudget | APPLIED | 后端关闭后结算，交付计时边界保持并复验 |
| R07 Crawlee / storage | APPLIED | scheduler 作用域和借用关系保持 |
| R08 HTTP / policy | APPLIED（组件可控部分） | RF2c 请求/操作/代理归属保持；Impit 无公开 dispose 的边界仍保留 |
| R09 HTTP reader / pace | APPLIED | RF2c 响应流、等待及 deadline 归属保持 |
| R10 HTTP session | PARTIAL | save 临时写入已迁移；open/close 会话锁窗口仍待迁移 |
| R11 browser startup | APPLIED | RF2b 启动实例归属保持 |
| R12 browser fetch | APPLIED | 页面作用域与中断顺序保持 |
| R13 callbacks | APPLIED | 浏览器、gate/proxy 回调登记与 join 保持 |
| R14 request gate | APPLIED | 协议绑定与临时目录归属保持 |
| R15 guard proxy | APPLIED | 本地监听、socket 和转发/授权等待保持 |
| R16 browser launch | APPLIED | 原生返回句柄后的移交与辅助进程归属保持 |
| R17 doctor | APPLIED | 每后端操作作用域、浏览器/context/page、gate/proxy、计时器和目录探针已迁移 |
| R18 read snapshots | NOT_MIGRATED | 同步只读 SQLite 释放保持原实现；后续不能引入让出点 |
| R19 export | NOT_MIGRATED | 独立 writer lock、DB、硬链接目标与临时路径的归属仍待迁移 |
| R20 atomic files | APPLIED | snapshot/rebuild/session.save/probe/writeReceipt、目录句柄和 rename 归属已迁移 |
| R21 bounded readers | APPLIED | 所有共享 helper 调用方统一受保护，覆盖配置、会话、注册表、浏览器清单及 CLI 输入 |
| R22 persistent cleanup | PARTIAL | receipt 原子写入已迁移；admission/每 run 锁、读取快照及 staging 生命周期待迁移 |
| R23 plugin workers | APPLIED | RF2c 结果选择、终止及监听归属保持 |
| R24 CLI | PARTIAL | 共享读取 helper 和 stream 已迁移；CLI 自有信号/输出监听待迁移 |

下一步继续 RF2 的数据库与锁、导出/清理及 CLI 自有资源，完成清单后再进入 RF3。没有增加仓库、更换 Crawlee 或扩展采集能力。

## 验证与限制

最终验收全部通过。62 项源码/配置及 125 项验收输入在各检查前后与最终哈希一致，原 TLS fixture 保持不变。见 [机器可读证据](evidence/rf2d-validation.json)。

| 验证 | 结果 |
| --- | --- |
| 编译、核心测试与 Schema | 415/415，无跳过；11 份 Schema 一致 |
| 真实 Chromium / Camoufox | 87/87，无跳过 |
| 独立安装包、CLI / SDK / Python | 23 项检查通过 |
| RF2c 数据与会话兼容 | 10 项检查通过 |
| 预算/交付边界 | 3 个探针通过 |
| 结构与公开合同 | 47 个编译模块静态依赖无环；公开声明保持，Schema 仅追加 rf2d，依赖与浏览器固定版本不变 |
| 旧/新版故障对照 | 五项差异分别复现并验证修正 |

- 新增 34 项定向测试：doctor 的九个获取/运行失败点、五个释放失败点、关闭等待顺序和延迟；文件读取与目录同步的双故障、缺失文件 errno、关闭等待、六个原子写入边界、碰撞、unlink 失败、会话误判与收据保留。
- 既有测试文件未修改；继续执行完整核心、真实双浏览器、独立包 CLI/SDK/Python、旧数据和会话兼容、预算边界及结构检查。
- 运行时绑定已更新；旧 RF2c 暂停任务需原运行时恢复，新运行时按既有规则拒绝跨版本恢复。旧终态与有效会话复用需实际复验，不自动改写旧数据。

仅验收 Linux x64、本地 fixture 和固定 Chromium 151.0.7922.34 / Camoufox 152.0.4-beta.30。其他系统、外部真实来源及长时验收未执行。操作系统拒绝关闭时只能报告失败并继续独立清理，不能保证句柄已释放；第三方 close、原生获取或用户回调永久挂起没有新增强杀/硬截止。Impit 原生连接池及第三方库未向调用方交付的隐藏资源仍是既有边界。通过本阶段不等同于 RF2 或 v0.1 完成。
