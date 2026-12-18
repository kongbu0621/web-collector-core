# RF4 整体验收与架构收敛

[PR #2](https://github.com/kongbu0621/web-collector-core/pull/2) 约定的 Linux x64 本地范围通过。运行实现沿用 [PR #11 的合并树](https://github.com/kongbu0621/web-collector-core/commit/621e578fca1db72adb086ac68af8088866d689fa)，未改变版本、运行绑定或依赖。新增 12 项跨阶段验收及架构检查。见[机器可读证据](evidence/rf4-validation.json)，其中列出每项测试名称、退出码、耗时、输入清单和日志 SHA-256。

## 判定与证据

核心 607/607，真实浏览器 87/87，失败、取消、跳过和待办均为 0。全部 11 份 Schema 校验一致。独立安装包通过 23 项检查，包含 Python、SDK、CLI、真实浏览器和 HTTPS 策略。下表沿用 [RF0 缺口编号](rf0-baseline.md)，各用例对应证据中的 core、browsers 或具名检查。G01–G11 是本次验收范围。

| 项目 | 入口、时序与观察结果 | 用例或证据定位 |
| --- | --- | --- |
| G01 PASS | collect 和 resume 在页面报告后或结束提交后遇到派生写故障，同时同步和异步释放均失败。主错误仍是 STORAGE_ERROR，两项释放失败都保留，锁可再取得。结束前可恢复，结束后只导出 | [RF4 G01](../tests/rf4-acceptance.test.mjs)、[D01](../tests/rf2-ownership.test.mjs) |
| G02 PASS | 预先双信号、两种先后次序、暂停和预算后取消、冷却期间再次恢复。提交前重新观察，提交后延迟取消不改写。预算和请求计数不回退 | [RF1](../tests/rf1-integration.test.mjs)、[状态表](../tests/run-decision.test.mjs)、RF4 G02/G08 |
| G03 PASS | 成功双记录和失败页，交叉无信号、暂停、取消。事务内回滚、文件同步前后和通道接收两侧逐项核对 SQLite、事件、两个 JSONL、导出和恢复。P0 已记录尝试成功、P1 尚未提交时，恢复可按剩余额度重新获取该页。P1 提交后不再请求该页，只补未确认的记录和页面事件 | [RF3 窗口矩阵](../tests/result-commit.test.mjs)、[提交协议](rf3-result-commit.md) |
| G04 PASS | 逐类核对 R01–R24 归属、部分取得、关闭共享、迟到任务、异常时其余释放继续。实际浏览器故障检查在测试兜底之前记录页面、进程与回调状态 | [资源入口表](rf2f-ownership.md)、[作用域](../tests/resource-scope.test.mjs)、[页面](../tests/browser/rf2-page-ownership.test.mjs)、[后端](../tests/browser/rf2b-generation.test.mjs) |
| G05 PASS | link 后目录同步、临时路径删除、目标撤回及替换均单独验证。撤回失败可留下本次文件。rename 之后保留已发布的清理凭据 | [RF2f](../tests/rf2f-ownership.test.mjs)、[原子文件](../tests/file-ownership.test.mjs) |
| G06 PASS | inspect 和 retention 的读快照同步释放，排队写入可完成。SDK 消费者退出先唤醒通道再等生产者，插件、端口、数据库和会话锁分别验证 | [存储](../tests/storage-ownership.test.mjs)、[Worker](../tests/worker-ownership.test.mjs)、[运行](../tests/rf2-ownership.test.mjs) |
| G07 PASS | 子进程在记录文件写入前、首条记录事件写入前、结束事件写入前、最终通道交付前崩溃。重启读取 seq 分别为 3、4、7、7。前两种只补 2 或 1 条未确认记录，后两种拒绝恢复。四种均导出两条记录并校验哈希，来源只收到一次请求 | [RF4 G07](../tests/rf4-acceptance.test.mjs)、RF3 missing run_started 及 ending |
| G08 PASS | 启动和恢复确认发生在预算生效前，活动事件等待消耗预算，最终快照与结束交付延迟不再计入。比较实际墙钟与 elapsed_ms | [三探针](evidence/pr2-r2-budget-probe.mjs)、RF1 resume、RF4 G02/G08 |
| G09 PASS | 24 种 CLI 组合验证正常输出、堵塞、断管，SIGINT 和 SIGTERM、结束事务前后、关闭成功或失败。核对持久状态、退出码、清理顺序、stderr、导出和恢复。仅背压中断路径主动退出 130 | [CLI 矩阵](../tests/rf3-cli.test.mjs)、[实际管道](../tests/review-io.test.mjs)、[CLI](../tests/cli.test.mjs) |
| G10 PASS | 分别以 PR #1 与 PR #10 的合并提交生成 v4 终态、暂停与 HTTP 会话。终态读、导出、在副本清理、会话复用、旧暂停拒绝后原内容不变、旧运行时仍可继续。每个基线 10 项 | [兼容脚本](evidence/refactor-compatibility.mjs)，证据中的 compat436、compat |
| G11 PASS | 核心、真实 Chromium 和 Camoufox、搬移安装包与消费端全部执行。结构检查对比公开声明、锁、Schema 和依赖图 | [结构检查](evidence/refactor-structure.py)、[跨版本架构检查](evidence/rf4-architecture.mjs)、core、browsers、package |

失败页没有记录载荷，单条记录同步窗口仅对有记录的页适用。同步资源不产生异步关闭，未成功取得资源时检查未越权释放，详见 RF2 各阶段。CLI 矩阵使用真实系统信号和可控的最终写入故障，真实管道另有子进程测试。G07 的 SIGKILL 只用于指定崩溃实验，超时和错误中断点均判失败，不能作为资源自然释放证据。

## 结构复核

1. 决策模块统一处理清理前、停止观察、结束前的判断，存储所有者和 CLI 不自行推算运行终态。结束前 admission 紧邻同步事务，不在异步排队之前锁死决定。
2. 运行、调度、后端、页面和独立操作按依赖次序释放。同步快照释放不等待下一轮事件循环。SDK 提前结束和 CLI 异常输出都先解除生产者等待。
3. 只有 ResultCommit 调用页面提交、事件提交和两个待确认查询。页面数据只在 P1 写入，P2 只标记已有结果。恢复从 SQLite 读取，应用自己的事件游标与记录快照分开。
4. 49 个编译模块的静态及字面量动态导入无环。把纯类型边也算入源码图时，plugin-contract 与 schemas 存在 PR #1 已有的双向引用，反向 import type 编译后消失。未增加循环边。检查不覆盖任意计算生成的模块路径和第三方内部实现。
5. 与 PR #1 比较，根导出和公开声明保留，事件 Schema 只追加各阶段运行标识，锁文件仅自身版本变化。RF4 与 RF3 的生产输入及原有测试逐文件一致。旧暂停任务需在匹配版本继续。

## 复验方法

### 当前版本

检查当前版本时，先分别构建当前源码和干净的 `972bdee`。在当前仓库运行 `node scripts/verify-architecture.mjs "$RF4"`，其中 `RF4` 指向后者。再运行 `node --test tests/rf4-acceptance.test.mjs tests/review-rf4-*.test.mjs`，核对架构反例及首次采集、恢复两条路径的中断窗口。参见[合并后复核](review-pr3-pr20.md)。

### PR #12 历史版本

下列命令用于复验 PR #12 的历史结果，请在合并提交 `972bdee` 的独立构建目录执行。归档脚本和测试的摘要保存在 [RF4 原始报告](evidence/rf4-validation.json) 中。

用锁定的 Node 24、依赖和两种本地浏览器。分别检出并构建 PR #1 的 5176513b5a813606da77c14eca0d930b35dc6dd2 和 PR #10 的 5b4883c666666d86c9436e2ff5722a6987ebde1a。以下环境变量分别指向浏览器安装清单和两个独立构建目录的绝对路径。

```bash
export COLLECTOR_TEST_BROWSER_MANIFEST="$BROWSER_MANIFEST"
npm run check
npm run test:browsers
npm run verify:package
python docs/evidence/refactor-structure.py "$RF2F"
node docs/evidence/refactor-compatibility.mjs "$RF2F"
node docs/evidence/refactor-compatibility.mjs "$S436"
node docs/evidence/pr2-r2-budget-probe.mjs
node docs/evidence/rf4-architecture.mjs "$S436"
```

报告内归档的包哈希对应写入报告前的验证包。最终 Git 提交与包含报告的安装包以该阶段 PR 的复验记录为准。重复运行不累计用例数。运行时保持全本地，无新增采集能力和外部服务。

## 未纳入本次通过结论的事项

G12 继续沿用[产品实施计划](implementation-plan-v0.1.md)。真实来源验收仍为 BLOCKED，Windows、ARM64、macOS 和至少两小时且 200 页的稳定性验收仍为 NOT_RUN。未承诺原生关闭永久挂起时的强制回收、任意损坏数据库迁移、外部业务恰好一次提交或任意历史事件重播。若首事件丢失且宿主没有 run_id，保留待核对记录，勿自动创建重复任务。
