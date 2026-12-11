# PR #2 方案复查与修正

日期：2026-12-11（Asia/Shanghai）。审查 PR #2 原提交 `4ab80f2cd23bc587b33b469d70bb4694205fc170`，实现基线为已合并的 `5176513b5a813606da77c14eca0d930b35dc6dd2` / S4.3.6。

**修正 5 类方案问题；未修改运行代码，也未实施 RF0–RF4。** 本轮检查对象是重构方案与现有实现/合同的一致性，不把文档缺口说成新复现的运行时缺陷。原有职责收敛方向保留。

## 发现与修正

| 编号 | 原方案的问题 | 修正及依据 |
| --- | --- | --- |
| DR01 | 要求所有 CLI/SDK 子进程自然结束，与已确认的 stdout 背压中断例外冲突；实施时可能删除必要的退出路径 | 保留正常路径自然结束；仅在输出堵塞被信号打断、完成 main/迭代器收尾后允许既有退出 130。单独验收清理、退出与持久状态，不把 130 当作 cancelled 证明。[CLI](../src/cli/index.ts)、[R12](review-pr1-s4.3.3.md#输入退出与兼容语义) |
| DR02 | 把原子发布视为临时文件所有权立即转移，并要求不撤回；没有区分 rename 与导出硬链接 | link 后临时路径仍属当前操作；目录同步/临时路径删除失败时，当前导出会尽力撤回目标，回滚失败也可能残留。区分发布开始、I/O 完成、成功报告与取消边界。[导出](../src/storage/export.ts)、[临时文件](../src/storage/temporary-file.ts) |
| DR03 | “子作用域先完成”没有说明谁先解除等待；把生产任务、预算和存储放进一个运行作用域，缺少必要的分阶段关闭约束 | 补齐停止生产/关闭通道、调度与后端收尾、保留存储结算预算及提交、最终释放的顺序；禁止自等待或父子等待环，异步创建从开始就登记，并定义 resume 的 RunStore 接管点。这是设计约束补齐，不是声称已复现新死锁。[运行编排](../src/core/collect.ts)、[通道](../src/core/channel.ts)、[预算](../src/core/time-budget.ts) |
| DR04 | 容易把 P0–P4 当作全局进度；“恢复/重放”没有说明已记账事件不会自动重新交付，也没有处理缺少 run_id 的窗口 | 明确每页/每事件进度与运行结束决定独立。resume 继续运行，repairOutputs 重建文件；记录补齐用 export，事件位置不等于 snapshot_seq。终态不恢复、运行锁不绕过、首次事件丢失时不得假定可自动 inspect。[日志与确认标志](../src/storage/run-store.ts)、[恢复入口](../src/core/collect.ts) |
| DR05 | RF4 的“关键组合有结果、阻塞项明确”不足以阻止带未验收项通过；验证命令缺少决定浏览器包验证分支的环境变量 | 明确范围内适用必测项必须 PASS，FAIL/BLOCKED/NOT_RUN/skip 均阻止通过；N/A 要有不适用理由。固定最低平台/后端范围，补充 COLLECTOR_TEST_BROWSER_MANIFEST，并核查实际执行项。[浏览器套件](../tests/browser/integration.test.mjs)、[包验证分支](../scripts/verify-package.mjs) |

消费侧接入合同同步这些边界，并修正关联核对发现的输入/输出描述：request 与 source 配置分开；运行事件与命令报告/顶层错误信封分开；HUMAN_REQUIRED 页面错误不等于运行已暂停；事件位置、记录快照位置及业务入库确认分开。消费侧引用固定方案提交，不依赖浮动 main；本报告不包含消费侧私有数据。

## 核对与验证

先逐文件核对 PR #2 的 284 个 Git blob 与本地一致；相关消费侧分支的 6 个 blob 也一致。检查运行控制、存储事务与确认标志、退出处理、导出发布/回滚、资源等待关系、验证脚本分支，再修正文档。

| 检查 | 本轮结果 |
| --- | --- |
| TypeScript 编译 | PASS；[日志](evidence/pr2-plan-build.txt) |
| Schema 一致性 | 11 类 PASS；[日志](evidence/pr2-plan-schemas.txt) |
| 相关既有边界回归 | 59/59 PASS，零失败、零跳过、零取消；[日志](evidence/pr2-plan-boundaries.txt) |
| 源码与证据摘要 | [机器可读验证索引](evidence/pr2-plan-validation.json)；被测源码与原 PR #2 一致 |
| 文档一致性 | 主方案、README/开发计划入口、相对文件链接与锚点核对；消费侧固定引用在同步提交后读回验证 |

本轮回归命令：

```bash
npm run build
node scripts/generate-schemas.mjs --check
node --test --test-concurrency=1 tests/review-io.test.mjs tests/review-finalization.test.mjs tests/review-lifecycle.test.mjs tests/review-failure-recovery.test.mjs
```

这 59 项是未变更实现的相关行为复核，用于核对方案所保留的退出、收尾、持久化、停止竞争和恢复语义，不是 RF 重构验收，也不是新增 59 项测试。本轮没有重跑完整 286 项、真实浏览器套件、独立包安装或跨版本兼容套件；不重复引用历史结果作为当前运行结果。导出发布后回滚、所有权作用域和细粒度消费位置等新增方案约束的完整矩阵仍需后续 RF 阶段实现并验收，不能把静态核对等同于这些组合已通过。

环境：Linux x64、Node 24.24.0。构建日志含现有 npm `http-proxy` 配置弃用提示，编译退出码为 0；没有因此修改环境配置。依赖、浏览器构建、公开接口、记录/日志版本和六轮历史报告均未改。

## 结论与后续

方案已纠正与现有行为冲突的要求，并补足会影响实现的关键边界。RF0–RF4 仍为 NOT_STARTED；下一步按修订后的方案建立决策表、资源归属和完整入口覆盖清单，再分步实施。PR #2 保持文档与验证证据范围，不夹带采集功能或运行时代码重构；完整 v0.1 的真实来源、跨平台、长时与其他缺口仍待验收。

## 第二轮复查：预算生效区间（2026-12-12）

审查基线：`b53b7e017592ff4570d79fa34f692923e5f6c31e`。逐一核对该提交的 289 个 blob 与本地一致，复核两仓引用、此前修正的退出/导出/等待/恢复/验收规则；这次确认并修正 1 处新的方案语义错误。

**DR06：方案将“事件交付 I/O 不计入预算”写得过宽。** 当前实现仅在首次 TimeBudget.finish 之后排除末尾事件交付；正常采集期间的页面/记录事件背压仍在计时区间内。按原表述实施，会误改慢消费者导致运行预算耗尽的行为。修订为预算创建前、生效期间、结算后三个区间，并明确 run_timeout_ms 不是整个调用的硬性墙钟截止时间。恢复确认发生在预算创建前的特殊情况也按调用位置说明，不按事件名称一刀切。

代码依据：[TimeBudget 创建与 finish](../src/core/time-budget.ts)、[运行编排中的事件与预算顺序](../src/core/collect.ts)、[事件通道](../src/core/channel.ts)。除静态核对，还运行 [可复现探针](evidence/pr2-r2-budget-probe.mjs)，仅使用自有回环 fixture，在 Channel.put 入口注入等待，比较公开结束结果与 inspect。没有修改运行代码，也没有用墙钟耗时冒充累计预算。

预算设为 2000 ms，每个独立运行只在指定事件的交付处延迟 2300 ms，结果如下：

| 延迟位置 | 整体耗时 ms | 持久 elapsed_ms | 公开结果及 inspect |
| --- | --- | --- | --- |
| run_started | 2618 | 159 | success / complete |
| record_committed | 2369 | 2000 | partial / capped，stop_reason 为 run_timeout |
| run_finished | 2361 | 37 | success / complete |

三种情况均保存 1 条记录；结束事件与 SQLite 读回的状态、累计时间一致。数字是本次环境观察值，不是性能承诺；断言检查的是计时区间与结果。探针是对既有行为的核对，在文档修订前即可通过，不是运行时缺陷修复的旧版失败/新版成功对照。未实测的恢复确认窗口仍列入 RF 验收矩阵，不将静态核对算成已测试。

本轮验证：TypeScript 编译 PASS、11 类 Schema PASS、3 个计时窗口探针 PASS、既有生命周期测试 20/20 PASS（零失败/跳过/取消）。[原始命令输出](evidence/pr2-r2-checks.txt)、[探针结果](evidence/pr2-r2-budget-probe.json)、[验证索引](evidence/pr2-r2-validation.json)。源码及上轮证据的 SHA-256 均未变化；上轮 59 项没有整组重跑，本次 20 项与其重叠，不累加为 79 项。

复现命令（已编译的源代码检出目录，包含 tests fixture）：

```bash
node docs/evidence/pr2-r2-budget-probe.mjs
node --test --test-concurrency=1 tests/review-lifecycle.test.mjs
```

未重跑完整核心/浏览器、独立安装或兼容套件；RF0–RF4 仍未实施。本轮不重复修订已核对一致的规则，也不新增架构层次或扩大产品范围。消费侧固定引用随本轮方案更新，并说明累计运行预算与子进程整体耗时的区别。
