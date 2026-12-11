# PR #1 第六轮复查与修复：S4.3.6

审查基线：`4a368204a2a1fc53e2b19a673338d4bab27e7523`。日期：2026-12-11（Asia/Shanghai）。本轮重点检查失败页面的持久化与恢复、浏览器采集取消时的异常收尾，并复核既有停止语义、清理流程、输入与输出合同。

**复现并修复 2 类问题。最终 215 项核心测试 + 71 项真实浏览器测试全部通过，共 286 项，零失败、零跳过。编译、11 类 Schema、独立安装包 23 项和旧版本兼容 10 项检查通过。** 完整 v0.1 仍为 IN_PROGRESS。

## 问题与修复

| 编号 | 旧版可复现的问题 | 修复后的行为 |
| --- | --- | --- |
| R23 | 普通页面失败后，保存该页失败结果或确认页面事件时发生存储错误；这条 catch 分支没有保留错误，Crawlee 会将其转成普通调度失败，随后任务可能进入不可恢复的终态。若同时暂停或取消，还可能掩盖存储错误 | 在失败页面写入与事件确认边界保留原始错误类型，再中止调度。STORAGE_ERROR 对调用方抛出，不生成终态或暂停事件；保留已提交记录、页面结果和尝试计数，后续可以恢复 |
| R24 | BrowserBackend.fetch 的解绑异常会跳过页面关闭和后续清理；发生在 abort 回调时，清理 Promise 没有及时接住拒绝，会产生 unhandledRejection，拒绝下载时的 download.cancel 也有同类遗漏，在默认 Node 策略下可能使宿主进程退出 | 所有收尾操作逐项尝试；取消回调立即观察拒绝，随后由 fetch 的 await 正常报告同一错误；拒绝下载时的 cancel 异常也被处理，保留 POLICY_DENIED 结果。解绑失败仍关闭页面 / 浏览器、清空页面请求归属并执行后续收尾 |

主要实现：[失败页面写入与调度](../src/core/collect.ts)、[浏览器采集与收尾](../src/backends/browser.ts)。沿用 [资源收尾工具](../src/core/finalize.ts)。没有增加采集引擎、云服务、网络访问范围或检测规避能力。

## 验证与证据

先核对本地 266 个文件的 Git blob 与基线一致，独立编译该基线，再运行同一组新测试；测试后再次核对独立旧版的 266 个原有文件未变，仅额外加入两个新测试文件，见 [基线身份核验](evidence/review-s436-baseline-identity.json)。新增测试文件共 17 项：**16 项在旧版失败、修复后通过；1 项普通 HTTP 失败对照在两版均通过。** 全部已计入完整回归，不重复累计。

| 检查 | 结果与证据 |
| --- | --- |
| TypeScript 编译 / Schema 生成 | [通过](evidence/review-s436-build.txt) |
| 独立编译旧版 | [通过](evidence/review-s436-baseline-build.txt) |
| 旧版失败恢复对照 | [10 项预期失败、1 项通过](evidence/review-s436-baseline-core.txt) |
| 旧版实际浏览器清理对照 | [6 项预期失败](evidence/review-s436-baseline-browser.txt) |
| 核心聚焦回归 | [48 项通过](evidence/review-s436-focused.txt)：11 项失败恢复 + 20 项生命周期 + 17 项既有收尾检查 |
| 浏览器聚焦回归 | [6 项通过](evidence/review-s436-focused-browser.txt) |
| 核心完整回归 | [215 项通过](evidence/review-s436-core.txt) |
| 真实 Chromium / Camoufox 完整回归 | [71 项通过](evidence/review-s436-browser.txt) |
| Schema 一致性 | [11 类通过](evidence/review-s436-schema.txt) |
| 独立 tarball 安装 | [23 项通过](evidence/review-s436-package.txt) |
| S4.3.5 数据与会话兼容 | [10 项通过](evidence/review-s436-compatibility.json) |
| 源码及证据哈希 | [验证索引](evidence/review-s436-validation.json) |

[失败恢复测试](../tests/review-failure-recovery.test.mjs) 将失败页面写入、页面事件提交前、提交后三个窗口，分别与无停止、暂停、取消组合，形成 9 项用例。另有 1 项在实际 events.jsonl 文件句柄的写入路径注入 EIO，确认 SQLite 已提交而派生 JSONL 未追加时，能够从权威日志恢复。核对恢复前后记录、尝试数、唯一页面结果、连续事件序号、inspect 结果和导出；恢复无需重复发起已完成的成功或失败请求。

普通 HTTP 404 仍按正常业务结果生成 partial 终态，只有持久化失败中断本次运行并保留恢复能力，避免把所有页面失败都误当作存储故障。

[浏览器清理测试](../tests/browser/review-fetch-cleanup.test.mjs) 在六个隔离子进程中，分别用实际 Chromium / Camoufox 覆盖正常采集后收尾、取消收尾及下载取消异常。下载用例使用本地 HTTP 附件响应，实际 download 事件触发后注入 cancel 拒绝，要求仍返回 POLICY_DENIED。解绑异常注入后，检查页面已关闭、请求归属已清空；取消路径还检查浏览器已断开。所有状态均在测试应急清理前采样。

子进程仅为测量旧版问题安装 unhandledRejection 观察器，避免旧版直接退出而失去清理机会；修复后要求观测值为零。取消收尾的 Promise 会立即附加拒绝处理，最终 await 仍将该收尾错误传给调用方。下载取消操作的拒绝不会覆盖已产生的 POLICY_DENIED，浏览器仍由停止收尾路径关闭。测试子进程自然退出，没有 process.exit 强制通过。

追加下载取消修复后重新固定源码并运行完整回归，上表只统计最终源码上的完整执行。此前启动的回归未计入最终通过结果。

## 兼容与限制

版本与运行绑定升级为 `0.1.0-s4.3.6` / `s4.3.6`，记录及日志格式维持 v4。有效旧终态数据可读、导出和清理；旧 HTTP 会话可复用；旧暂停任务仍需匹配旧运行时，新版拒绝恢复后原数据哈希不变。[兼容脚本](evidence/review-s436-compatibility-harness.mjs) 仅对副本执行清理。此前错误进入终态的数据不自动迁移。

仍不保证操作系统拒绝关闭时强行成功，也未增加永不结束的 close 的超时或强杀机制。[S4.3.5](review-pr1-s4.3.5.md#提交边界与限制) 的终态提交、累计时长预算和事件交付边界保持不变。暂停 / 取消与持久化错误同时发生时，调用方必须处理 STORAGE_ERROR，再按实际持久状态决定是否恢复。

环境：Node 24.24.0、Linux x64。依赖及固定浏览器构建未改；历史 60 次独立启动未重跑。安装包哈希对应加入本轮最终报告和证据前的测试 tarball；未发布 npm，PR 未合并。

真实来源、Windows x64 / Linux ARM64 / macOS，以及两小时、至少 200 页验收仍未完成。本轮全部网络测试只使用自有本地 fixture 与内部探针。完整功能缺口继续按 [第一轮需求核对](review-pr1-s4.3.1.md#需求核对与未完成验收) 跟踪。
