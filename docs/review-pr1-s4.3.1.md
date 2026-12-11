# PR #1 审查与修复：S4.3.1

审查基线：`45ccfa89062b00465705d1d8af2270b36235b66e`。日期：2026-12-11（Asia/Shanghai）。本轮检查配置、调度、浏览器请求检查、解析、哈希、持久恢复、导出、清理、调用接口及需求 / 证据的一致性。

**复现并修复 5 类问题。完整核心 147 项、真实浏览器 61 项全部通过，合计 208 项，0 失败、0 跳过；11 类 Schema 一致，独立安装包 23 项检查通过。** 这是一轮代码及本地回归审查，完整 v0.1 的真实来源、跨平台和长时验收仍未完成。

## 已修复的问题

| 编号 | 原行为与影响 | 修复和验证 |
| --- | --- | --- |
| R1 | SDK 显式传入可选字段 `undefined`，验证后该键仍参与配置哈希；写入 JSON 时被省略，暂停后同一运行时也会报 RESUME_INCOMPATIBLE | 在生成哈希前统一为可持久化的 JSON 表示，显式 undefined 与省略等价；插件 options 的 undefined 同样使用默认值。实际暂停 / 恢复得到两条记录，读回状态一致 |
| R2 | 极长 robots Crawl-delay 超出 Node 单次定时器范围，被截成约 1 毫秒，失去来源要求的等待 | 分段等待，不缩短原期限；80 毫秒取消测试结束等待且未记录请求时间，正常限速和重定向测试继续通过 |
| R3 | CLI 用宽松 UTF-8 解码，非法字节会被静默替换，错误配置也可能验证成功 | 使用严格解码；非法字节返回 CONFIG_INVALID / 退出码 2，中文选择器仍可正常验证 |
| R4 | JSON 数值溢出在解析时变成 Infinity，随后进入存储校验，误报 STORAGE_ERROR 并停止整个任务；内置 JSON 路径也缺少明确结构上限 | 在提取 / 发现前检查有限数值、最大深度 48、最多 200,000 个值节点；溢出为 PARSE_ERROR，结构超限为 BUDGET_EXCEEDED。坏页失败后好页仍完成，0 / false / null 和普通元数据键保持原样 |
| R5 | 插件 JSON 大小预检查把数组下标当成实际序列化的字段名，拒绝未超限结果 | 数组下标不计入该下界估算，最终序列化字节上限保持；实际 Worker 输出在精确上限通过，少 1 字节时拒绝 |

修复代码分别位于 [配置](../src/config/index.ts)、[限速](../src/backends/impit.ts)、[CLI](../src/cli/index.ts)、[JSON 响应解析](../src/adapters/response-json.ts) 与 [插件 JSON 检查](../src/adapters/plain-json.ts)。公共记录 / 日志仍为 v4；没有放宽来源范围、TLS、请求预算、插件普通 JSON 类型或实际字节上限。

## 验证链路

先在原版复现，再验证修复版本。将基线完整源码单独编译，执行覆盖 5 类问题的 8 项行为回归，全部按预期失败；修复后的 9 项全部通过。第 9 项验证新增 JSON 检查入口的精确深度和节点数边界。聚焦测试已包含在核心测试中，不重复累计。

| 验证 | 证据 |
| --- | --- |
| TypeScript 编译与 Schema 生成 | [构建记录](evidence/review-s431-build.txt) |
| 基线 8 项预期失败 | [失败记录](evidence/review-s431-baseline.txt) |
| 修复后 9 项聚焦回归 | [通过记录](evidence/review-s431-focused.txt) |
| 核心完整回归 147 项 | [通过记录](evidence/review-s431-core.txt) |
| 实际 Chromium / Camoufox 61 项 | [通过记录](evidence/review-s431-browser.txt) |
| Schema 11 类 | [一致性检查](evidence/review-s431-schema.txt) |
| 独立 tarball 安装 23 项 | [CLI / SDK / Python / 浏览器检查](evidence/review-s431-package.txt) |
| 旧 S4.3 数据与新运行时 | [10 项兼容检查](evidence/review-s431-compatibility.json) |
| 源码与证据哈希 | [验证索引](evidence/review-s431-validation.json) |

完整回归涵盖 SQLite 提交和确认顺序、进程强杀与暂停恢复、预算持久化、HTTP / HTTPS 重定向检查、实际页面绑定、来源插件、导出一致性、活动任务保护与可恢复清理。每套完整统计来自一次完整运行。Node 24.24.0、Linux x64，浏览器及依赖版本保持不变。

[当前回归文件](../tests/review-boundaries.test.mjs) 可直接由 `npm test` 执行。[基线回归文件](evidence/review-s431-baseline-tests.mjs) 需复制为单独 S4.3 检出中的 `tests/review-boundaries.test.mjs`，编译旧源码后运行；它不依赖新版新增的 JSON 检查模块。[兼容脚本](evidence/review-s431-compatibility-harness.mjs) 从本仓库执行，参数为已编译旧检出的绝对路径，只操作自己创建的临时数据。

## 兼容与限制

版本为 `0.1.0-s4.3.1`，运行绑定及 run_started 的 adapter_version 同步更新为 s4.3.1。普通旧终态数据可读取、导出和清理；兼容检查中的删除只在副本进行，原件记录、事件和 SQLite 日志哈希保持不变。普通旧暂停任务仍需匹配的旧运行时，新版拒绝后旧版仍可续跑。

**R1 修复作用于新建任务；已经因旧版 undefined / 哈希缺陷而无法恢复的任务没有被自动改写。** 这类旧任务的已提交记录仍可读取或导出，恢复其原队列需要单独的迁移方案，不能套用“换回旧运行时即可恢复”的普通兼容结论。

本轮没有重新执行 S4.3 的 60 次独立启动诊断，原记录作为历史证据保留；本轮 61 项实际浏览器测试包含页面绑定及取消回归。独立安装包哈希对应加入最终报告前的实际测试包，未发布 npm，PR 未合并。

## 需求核对与未完成验收

| 项目 | 当前边界 |
| --- | --- |
| F03 独立 HTTP 接口 | 当前采集请求使用 GET；通用 HEAD / 请求体接口未开放。显式只读 POST 是浏览器路径的现有能力 |
| F07 / F15 | 会话失效清理、原始内容 / 截图留存尚未实现；现有 Linux 清理覆盖终态任务和导出 |
| A02 诊断完整性 | 实际检查版本、启动和请求检查器；公共 doctor 输出尚未提供完整浏览器路径字段 |
| A07 真实来源对照 | BLOCKED：仍缺有效外网样本；本地 fixture 不能替代 |
| A15 多来源公平性 | 当前每次运行一个来源、单并发；完整多来源公平调度未验收 |
| A29 两小时 / 至少 200 页 | NOT_RUN；未测峰值资源及整段遗留进程情况 |
| Windows x64 / Linux ARM64 / macOS | NOT_RUN；浏览器构建锁仍仅验证 Linux x64 |
| F18 扩展认证输入 | 当前以本地来源会话引用为主，完整凭据引用接口未开放 |

上述功能缺口与未运行验收保持公开，不用 208 项本地测试通过替代整版完成。需求权威仍为 [v0.1 规格](requirements-v0.1.md)。
