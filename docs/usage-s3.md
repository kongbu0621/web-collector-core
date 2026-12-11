# S3 本地暂停、恢复与持久预算

> 历史快照：本文对应 0.1.0-s3.0 / v3 合同。当前分页、导出与 v4 合同见 [S3.1](usage-s3.1.md)。

2026-12-11（Asia/Shanghai），开发版 `0.1.0-s3.0`。当前说明以本文为准；[S2](usage-s2.md) 保留当时的浏览器配置、安装细节和验证记录。完整 v0.1 尚未完成。

## 安装与命令

运行需要 Node 24，当前实测 Linux x64 / Node 24.24.0。依赖安装在项目 `node_modules`，编译在 `dist`，不需要 Python venv，不安装系统服务。数据目录和浏览器缓存使用项目外的独立绝对路径。

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm rebuild better-sqlite3
npm run check
node scripts/install-browsers.mjs --cache-dir /absolute/collector-browsers
node dist/cli/index.js doctor --data-dir /absolute/collector-data --browser-manifest /absolute/collector-browsers/manifest.json
node dist/cli/index.js collect --source /absolute/source.json --request /absolute/request.json --data-dir /absolute/collector-data --browser-manifest /absolute/collector-browsers/manifest.json
```

将 `/absolute/...` 替换为自己的目录。HTTP 模式可以省略浏览器安装和 manifest；显式 browser/stealth 模式缺少锁定浏览器会直接失败。安装步骤显式下载锁定归档；运行不自动下载、不调用采集云、远程浏览器、模型或验证码服务。

按 Ctrl+C（SIGINT）暂停。记录输出中的 `run_id`，后续执行：

```bash
node dist/cli/index.js inspect --run-id RUN_ID --data-dir /absolute/collector-data
node dist/cli/index.js resume --run-id RUN_ID --data-dir /absolute/collector-data --browser-manifest /absolute/collector-browsers/manifest.json
```

`resume` 从日志读取冻结的来源和种子。可选 `--source FILE` 仅核对配置完全一致，不能扩大范围或增加旧任务预算。成功、失败、取消的终态任务不能恢复；须显式创建新任务。SIGTERM 取消，退出 130。只有运行中异常中断或已暂停的 v3 任务可以恢复。

## 来源与任务示例

以下是结构示意，实际主机和选择器须替换：

```json
{
  "schema_version": "3",
  "source_id": "example-source",
  "allowed_hosts": ["example.com"],
  "mode": "auto",
  "allowed_backends": ["impit", "chromium", "camoufox"],
  "respect_robots_txt": true,
  "browser": {"wait_selector": "main h1"},
  "limits": {
    "max_pages": 20,
    "max_attempts_per_request": 3,
    "max_total_attempts": 60,
    "run_timeout_ms": 900000,
    "min_interval_ms": 1000,
    "retry_transient_errors": false
  },
  "extraction": {
    "adapter": "html",
    "fields": {"title": {"selector": "main h1"}},
    "required_fields": ["title"]
  }
}
```

```json
{"schema_version":"3","source_id":"example-source","seed_urls":["https://example.com/"]}
```

固定单并发、显式种子，HTML/JSON 提取。auto 仅对 BLOCKED、CONTENT_INVALID、CAPABILITY_UNAVAILABLE 尝试下一个指定后端；401、权限/robots 拒绝、TLS 错误不升级。Camoufox 仍在挑战页时返回 HUMAN_REQUIRED，不把挑战页当作有效内容。

`retry_transient_errors` 默认 false。显式启用后，仅对可重试的网络、超时和服务端错误使用同后端指数退避；`retry_base_ms` 默认 1000，`max_retry_delay_ms` 默认 30000。退避时间和每来源的上次分派时间写入日志，暂停恢复不能重置间隔；重试与后端切换共用单页和全运行尝试预算。POST 仍只允许显式声明的只读端点；没有自动提交表单、购买或发消息。

429 会保留当前页面为 pending，并暂停整个单来源任务。`not_before` 来自 Retry-After，缺失时保守等待 60 秒；冷却期内恢复只返回 `run_paused`，不发送请求、不消耗新的尝试。冷却结束后仍需显式恢复，且必须有剩余预算。此阶段没有多来源调度器或定时自动唤醒。

S3 接受 v1/v2/v3 输入并规范化为 v3；事件、记录和汇总均输出 `schema_version:"3"`。新增 attempt_started、run_resumed、run_paused，消费者必须更新 Schema。

## SDK 和 Python

```ts
import { collect, resume } from 'web-collector-core';
const pause = new AbortController();
for await (const event of collect(request, {
  source, data_dir, browser_manifest,
  pause_signal: pause.signal,
  signal: cancel.signal,
})) {
  // 保存 run_id；按需 pause.abort() 或 cancel.abort()。
  consume(event);
}
for await (const event of resume(run_id, { data_dir, browser_manifest })) {
  consume(event);
}
```

示意中的变量由调用方提供。事件流断开或消费方提前退出不保证收到了最后一个确认；应 inspect 并检查持久事件，再决定恢复。

```bash
python3 examples/python-consumer.py --source /absolute/source.json --request /absolute/request.json --data-dir /absolute/collector-data
python3 examples/python-consumer.py --run-id RUN_ID --data-dir /absolute/collector-data
```

Python 示例支持 `--browser-manifest` 和 `--cli`，验证 v3 事件、run_id、连续 seq 及退出码。恢复流的第一个 seq 接续旧日志，不要求从 1 开始。

| 结果 | 退出码 | status | 可恢复 |
| --- | --- | --- | --- |
| 成功 | 0 | success | 否 |
| 配置/能力前置错误 | 2 | 无终态 | 无新运行或拒绝恢复 |
| 部分完成 | 3 | partial | 否 |
| 失败 | 4 | failed | 否；存储失败可能保留中断状态 |
| 暂停 / 429 冷却 | 5 | null | 是 |
| 取消 | 130 | cancelled | 否 |

暂停使用 `run_paused`，`lifecycle_state:"paused"`、`status:null`、`finished_at:null`；不能当成成功或失败。终态使用 `run_finished`。`inspect` 对运行中任务也可返回 `status:null`。明确拒绝恢复时只输出错误，不创建新的 run_id。

## 持久化与崩溃语义

- `runs/<run_id>/run.sqlite` 是权威日志，保存冻结配置、逻辑队列、尝试计数、结果、事件和运行时间。使用 Node 内置 SQLite、FULL 同步和回滚日志。
- `writer.sqlite` 的独占事务持有操作系统文件锁。日志数据库可以独立提交；进程死亡自动释放锁，不猜 PID、不删除活动锁。该保证只在本地文件系统验证，不能把数据目录直接放到未验证的网络共享盘。
- 一页的有效记录和页面完成状态同事务提交。记录/事件 JSONL 在公开确认前 fsync。恢复时从 SQLite 原子重建派生 JSONL，修复尾部截断，再补发尚未记入事件日志的记录/页面确认。
- **确认与外部调用方接收之间仍有崩溃窗口。** 已写入日志但消费方没收到的事件不会全部自动重发。调用方应保存 seq，并重读 `events.jsonl` 中缺失的事件；用 `(record_key, content_hash)` 幂等入库。没有宣称端到端 exactly-once。
- 只重放未提交完成的页面；每次实际尝试前提交 `attempt_started`。被强杀的在途尝试仍消耗次数，剩余预算允许时才重放。不能以重启取得免费尝试。
- 每次恢复创建独立 Crawlee 调度 epoch，只调度权威日志中的 pending 工作。旧队列目录保留，恢复不会默认清空队列。Crawlee 是唯一活动调度器；SQLite 负责恢复事实。
- `elapsed_ms` 是累计活动运行时间，包含等待/退避和清理，暂停期间不计入；`paused_ms` 独立记录。执行前预留至多约 1 秒运行额度，正常停止退回未用额度，强杀保守保留，防止反复重启重置期限。硬中断后的停机时间无法精确归入 paused_ms，不作精确墙钟计费承诺。
- 网络计数持久化于 HTTP 分派/浏览器请求观测处，包含 robots、重定向与失败请求尝试；不能把它等同于服务端已收到的请求数。
- 校验冻结配置哈希、适配器版本、依赖/Node 版本和浏览器锁。改变上述绑定拒绝恢复；没有自动迁移旧 v1/v2 运行数据库。S1/S2 历史数据使用对应旧版本读取。

配置/状态 JSON 快照是便于查看的派生文件，不能编辑它们来改变任务。SQLite 日志损坏不能靠修改 JSONL 修复。运行目录 0700，状态文件 0600；记录和会话可能含私人内容，只保留在明确指定的本地数据目录。

设置 `session_ref` 后，HTTP Cookie、浏览器 Cookie/localStorage 和 Camoufox 指纹按来源/后端/ref 隔离保存。S3 会话也使用自动随进程释放的 SQLite 锁。旧版遗留 `writer.lock` 不会被静默删除；先停止旧进程并明确迁移，或使用新的 ref。

## 重定向和网络边界

Impit 自行处理每跳重定向。浏览器普通 HTTP 转发现已在 GuardProxy 内逐次检查目标路径、robots、限速和文档/资源主机范围，之后才发送。缺少 Fetch Metadata 时使用较窄的文档主机范围，可能拒绝旧来源的跨域资源。

HTTPS CONNECT 保持浏览器端到端 TLS，不解密流量。**HTTPS 隧道内重定向的路径/robots 尚不能保证发送前逐跳阻止。** Playwright route 只拦截重定向链的首个 URL；后续请求的观测检查不能撤回已发送流量。`doctor.features.https_redirect_policy_before_send` 明确为 false；需严格逐跳保证的来源使用 Impit HTTP 模式。未通过改用 Node HTTP 代发浏览器请求来伪装浏览器网络特征。

参考：[Playwright Route](https://playwright.dev/docs/api/class-route)、[SQLite locking](https://www.sqlite.org/lockingv3.html)。GuardProxy 是本机临时代理，校验 DNS/IP 并连接数字地址；当前不是经过完整审计的操作系统网络沙箱。

本地反反爬后端真实运行，但本地 fixture 不能证明某个真实网站可采集。上轮外网验证在 robots 请求阶段遇到网络连接失败，尚无有效的外网普通浏览器/Camoufox 对照样本。

## 当前未完成

S3 已实现恢复核心，阶段仍为 IN_PROGRESS：JSON/CSV 导出、清理预览、分页/发现等尚未实现。RSS/Atom、严格 HTTPS 逐跳策略、真实来源验收、Windows/ARM64/macOS、2 小时稳定性验收仍待完成。SDK、CLI 和 Schema 的实际范围以源码及本说明为准。
