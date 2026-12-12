# RF2f 资源归属收尾

从 PR #9 合并树开始。沿用 [RF0 编号](rf0-baseline.md)，[逐项执行结果与哈希](evidence/rf2f-validation.json) 记录 Linux x64 下的 469 项核心测试、11 份 Schema、23 项独立包验证、10 项兼容检查、3 个预算探针及静态依赖检查。包验证包含真实 Chromium 和 Camoufox。完整浏览器套件在 RF4 复验。未改变依赖版本、根接口或 SQLite v4，事件仅追加 rf2f 运行绑定。旧暂停运行应以原版本继续。

## 入口与复核路径

下表列出主要测试文件名（省略 tests/ 和 .test.mjs）。正常、部分取得、异常及停止行为与各阶段的逐项注入记录合读。相同资源通过公共所有者验证重复关闭、晚到、同步抛出与异步拒绝，具体入口验证真实释放结果。纯同步句柄没有异步 close，未取得的资源没有释放动作，同步快照中途无 await，不人为增加取消点。

| RF0 | 所有者与回归定位 |
| --- | --- |
| R01–04 | [RF2e](rf2e-database-lock-ownership.md) 的运行接管、短期维护锁和 LocalLock。storage-ownership、recovery、rf2-ownership 验证部分初始化、交接和复用 |
| R05–07 | [RF2a](rf2a-resource-ownership.md) 的通道先唤醒再等生产者，调度先停再回收，预算先清时钟再结算。resource-scope、rf2-ownership、review-io、rf2f-ownership 覆盖双关、外部监听部分注册、tick 创建失败和提前退出 |
| R08–10 | [RF2c](rf2c-http-worker-ownership.md) 的 HTTP 请求、读取和等待，RF2e 的会话锁。http-ownership、review-io、recovery。原生 client 没有显式释放 API |
| R11–16 | [RF2b](rf2b-backend-ownership.md) 的启动、页面、回调、gate、代理及子进程。rf2b-*、request-gate、tls 和 browser 目录分别验证中断、迟到、任务收尾和真实运行 |
| R17、20、21 | [RF2d](rf2d-file-doctor-ownership.md) 的单轮诊断、原子文件、目录和限长读取。doctor-ownership、file-ownership、bounded-file、review-finalization |
| R18 | RF2e 的 inspect 和 retention 同步关库后才归还控制，storage-ownership 验证排队写入 |
| R19 | export 的 StorageOwner 分别登记句柄、目标回滚、临时路径和读库，依次释放。export、rf2f-ownership 验证碰撞、关闭、两次目录同步、unlink、替换及回滚失败 |
| R22 | 预览同步关库，目录显式逐项读取，apply 独占维护锁和每次运行锁。cleanup、cleanup-execute、rf2f-ownership 验证预览保护、凭据及恢复 |
| R23 | RF2c 的 Worker 请求拥有监听和计时器，worker-ownership、plugins 验证终止等待和迟到错误 |
| R24 | CLI 只移除自己安装的监听，正常路径等待已接收写入。cli、review-io、rf2f-ownership 验证宿主监听、断管和停止中断背压。信号与结束事务交叉组合归 G09 |

## 故障对照与限制

[新增 18 项](../tests/rf2f-ownership.test.mjs) 在 RF2e 分组对照中有 11 项失败，包括文件关闭和回滚归属、凭据发布前失败、目录读错叠加关闭失败、监听和计时器泄漏。当前版全部通过，未替换旧用例。

- 导出在 link 前最后检查取消。link 之后继续同步目录、删除临时路径并核验目标。发布失败时尽力撤回本次目标，回滚失败可留文件。dev/ino 核验能发现已发生的替换，不能排除核验到 unlink 间的恶意并发替换。身份无法确认时保留路径并报告失败。
- 清理凭据 rename 前取消只撤回本次临时文件和空目录，发布后即使同步失败也保留恢复依据。读目录和关闭同时失败时两者都进入错误处理。预览拿不到可靠锁状态时保护运行。
- 审查沿着创建、登记、转移、失败释放逐项反查。清理失败不能改写已提交的生命周期。被停止信号中断的 stdout 背压保留原有退出 130 合同。系统拒绝释放、永久挂起和进程外消费者提交不在可保证范围内。
