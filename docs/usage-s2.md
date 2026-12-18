# S2 本地浏览器与反反爬基础实现

> 历史快照：本文描述 `0.1.0-s2.0`。当前版本的暂停恢复、429、锁与 Schema 语义见 [S3 使用说明](usage-s3.md)。

日期：2026-12-11。开发版本 `0.1.0-s2.0`，不是完整 v0.1 发布。当前实测平台为 Linux x64；Windows、Linux ARM64、macOS 尚未验证。S1 报告为历史快照，当前命令以本文为准。

## 安装位置与依赖

- Node 24；npm 依赖进入源码目录的 `node_modules`，编译产物进入 `dist`。
- 浏览器构建与运行数据分别放在明确指定的绝对路径，必须与源码/安装包分开。
- 不需要 Python venv。Camoufox 驱动使用 Node 原生依赖 `better-sqlite3`，显式重建它；没有可用预编译包时需要主机已有编译工具链。
- 安装脚本需要 Linux 的 `unzip`；不自动安装系统包、不修改系统服务。

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm rebuild better-sqlite3
npm run check

# 将下面 /absolute/... 替换为自己的目录。仅安装阶段下载固定构建。
node scripts/install-browsers.mjs --cache-dir /absolute/collector-browsers
node dist/cli/index.js doctor --browser-manifest /absolute/collector-browsers/manifest.json --data-dir /absolute/collector-data
node examples/local-browser-demo.mjs /absolute/collector-browsers/manifest.json
```

默认安装官方 Chromium Headless Shell。需要有界面诊断时，显式传 `--chromium full` 安装同版本完整 Chrome for Testing，并将来源 `browser.headless` 设为 `false`；主机还需可用图形会话。当前验证环境限制普通 Chrome 的单实例套接字，完整有界面构建未完成启动验收；Headless Shell 与 Camoufox 已实测。不会静默换成其他版本或后端。

离线安装时，先按 `browsers.lock.json` 的 URL 下载对应 ZIP，再传 `--archive-dir /absolute/archives`。文件名须与 URL 中的文件名一致。脚本校验整个归档的 SHA-256，解压后核对锁定文件和主程序执行权限，通过后才移入缓存。运行时再次校验文件摘要与实际启动版本。安装失败时请参阅[缓存与重试说明](v01-operations.md#从干净检出安装)。

安装/运行不调用厂商采集云、远程浏览器、模型或验证码服务。浏览器启动不触发自动下载、扩展下载、GeoIP 查询或版本升级。Camoufox 选项在独立的本地辅助进程生成，避免修改调用方环境和混用不同会话指纹。

## 来源与任务

```json
{
  "schema_version": "2",
  "source_id": "example-source",
  "allowed_hosts": ["example.com"],
  "resource_hosts": [],
  "mode": "auto",
  "allowed_backends": ["impit", "chromium", "camoufox"],
  "respect_robots_txt": true,
  "browser": {
    "headless": true,
    "wait_selector": "main article",
    "actions": []
  },
  "limits": {
    "max_pages": 20,
    "max_attempts_per_request": 3,
    "max_total_attempts": 60,
    "browser_timeout_ms": 30000,
    "challenge_wait_ms": 3000,
    "max_browser_requests": 200,
    "min_interval_ms": 1000
  },
  "extraction": {
    "adapter": "html",
    "item_selector": "main article",
    "fields": {"title": {"selector": "h2"}},
    "required_fields": ["title"]
  }
}
```

上例是结构示意，须替换为实际来源及选择器，不宣称 example.com 提供上述数据。

```json
{"schema_version":"2","source_id":"example-source","seed_urls":["https://example.com/"]}
```

```bash
node dist/cli/index.js validate --source /absolute/source.json --request /absolute/request.json
node dist/cli/index.js collect --source /absolute/source.json --request /absolute/request.json --data-dir /absolute/collector-data --browser-manifest /absolute/collector-browsers/manifest.json
```

`validate` 只检查配置。`doctor` 没有 manifest 时报告浏览器缺失；有 manifest 时实际启动两个后端并核对版本，不访问测试站。manifest 指定但任一后端未启动成功时退出码为 2。

| 模式 | 实际后端 | 切换规则 |
| --- | --- | --- |
| http | Impit | 不切换 |
| browser | Chromium | 不切换 |
| stealth | 真正的 Camoufox | 不切换、不用普通 Firefox 冒充 |
| auto | `allowed_backends` 的显式顺序 | 仅 BLOCKED、CONTENT_INVALID、CAPABILITY_UNAVAILABLE 可继续下一项 |

每次后端尝试只执行一次，切换共用单页/全运行尝试预算。尚未实现同后端退避重试。429 停止本次运行并返回 Retry-After；401、权限拒绝、robots 拒绝、TLS/网络错误不触发升级。auto 遇到已满足内容校验的 HTTP 结果即可结束，无需安装未使用的后端；真正进入缺失后端时会记录失败。

浏览器支持 CSS 选择器等待、最多 20 个显式 `click` / `scroll` 动作。点击对象须由来源配置作者确认为读取数据的操作。此阶段不自动发现详情页或无限分页。

默认只允许 GET/HEAD。对已确认只读的 POST 查询或挑战握手，可显式列出精确主机和路径前缀，例如：

```json
{"read_only_post_endpoints":[{"host":"example.com","path_prefix":"/api/search/"}]}
```

这只开放浏览器中匹配规则的请求，单个正文限 64 KiB；HTTP 后端当前仍从 GET 种子开始。规则不是对服务端语义的自动认证，不应把创建、购买、发消息等接口放入其中。

## 会话和指纹

不设置 `session_ref` 时，同一运行内复用内存状态，结束后不保存会话。设置如 `"session_ref":"source-profile-1"` 后，持久状态保存在 `data_dir/sessions/<source>/<backend>/<ref>/`，目录 0700、文件 0600，单写者锁阻止并发覆盖。

- Impit 保存 Cookie jar；浏览器保存 Cookie/localStorage；Camoufox 另存生成的指纹配置及偏好。
- 同一 ref 在不同来源、不同后端完全分开；不导入日常浏览器用户资料，不跨后端移植 Cookie。
- 来源版本、主机范围、访问规则或浏览器构建变化时拒绝重用，返回 RESUME_INCOMPATIBLE。显式改用新 ref。
- 进程被强杀后可能残留 writer.lock；确认原进程已退出后再人工清理。此阶段没有自动锁接管、会话导入、清理 CLI 或人工登录交接。
- 本地会话文件含敏感状态，不能提交 Git；日志与事件不包含 Cookie/header 正文。

## 网络与预算边界

GuardProxy 是同一主机上临时启动、带随机认证的转发代理，不是云代理。它验证配置中的主机/IP并连接已校验的数字地址，防止 DNS 换址；TLS 由实际客户端/浏览器验证，不关闭证书检查。资源主机须显式配置，私有网络测试还须列出精确 IP 例外。

浏览器上下文拦截请求、禁用 Service Worker，关闭 WebSocket；停用 WebRTC 的非代理 UDP/Firefox WebRTC，减少额外出网。当前不是经过 S5 审计的操作系统级网络沙箱。代理仅保证所经连接的目标域名/IP范围，不能声称已经证明浏览器没有任何其他后台流量。

初始导航和可拦截资源在发出前检查 robots、方法、URL。Playwright 对重定向链并不逐跳再次调用 route：重定向也计入观测预算并验证 URL，违反时立即关闭浏览器；HTTPS 隧道内的逐跳路径/robots 在发送前阻止仍未完成，不宣称具备严格逐跳隔离。需要此保证的来源当前使用 HTTP 模式。HTTP 转发的敏感 URL 仍在 GuardProxy 中预先拒绝。

`max_response_bytes` 对 HTTP 是解码后的正文限制；浏览器同时限制渲染 DOM 大小和代理接收的传输字节。浏览器字节计数包含头部/TLS开销，达到上限关闭连接；在途网络块可能少量超出。浏览器请求预算包含重定向，但不能撤回已经发送的在途请求。单页期限包括本地浏览器启动，启动器还有 20 秒超时；关闭/清理有少量额外耗时。

来源 robots 若返回拦截页或无法读取，不跳过它来强行进入浏览器。HTTP 指纹配置、普通动态渲染、Camoufox 的本地特征处理都是真实执行；没有承诺自动解决所有验证码。Camoufox 等待后仍处于挑战页时返回 HUMAN_REQUIRED，不生成业务成功记录。

## 合同、调用和兼容

SDK：`collect(request, {source, data_dir, browser_manifest, signal})` 返回异步事件流。Python 示例新增 `--browser-manifest`，通过本机子进程调用同一 CLI。

S2 接受 v1/v2 来源和请求输入，规范化为 v2；输出统一 `schema_version:"2"`，新增 `attempt_result`，其中有后端、尝试数、耗时、实际浏览器版本及错误。record/page/summary 的 JSON Schema 随源码生成。消费者必须更新版本检查，不能沿用 S1 固定后端的输出 Schema。历史 v1 运行结果可用 S1 版本读取，S2 不冒充完成格式迁移。

成功记录仍先落盘再确认。终态和退出码沿用 success=0、partial=3、failed=4、cancelled=130；前置配置/能力错误=2。`resumable:false`，取消不等于可恢复暂停。

## 验证、升级和卸载

```bash
npm run check
COLLECTOR_TEST_BROWSER_MANIFEST=/absolute/collector-browsers/manifest.json npm run test:browsers
COLLECTOR_TEST_BROWSER_MANIFEST=/absolute/collector-browsers/manifest.json npm run verify:package
node scripts/verify-real-sources.mjs --browser-manifest /absolute/collector-browsers/manifest.json --data-dir /absolute/real-source-data --report /absolute/real-source-report.json
```

浏览器专项缺少 manifest 会直接失败，不能静默跳过并算通过。真实来源脚本显式运行，按同一环境记录静态、动态及三组普通浏览器/Camoufox 对照。网络失败不计为反爬有效性样本。

升级依赖和浏览器锁后必须重跑这些检查；不要修改锁文件伪装旧会话兼容。卸载可删除项目依赖/构建目录和指定浏览器缓存；采集数据与会话单独保留，由用户明确决定何时删除。

当前未完成：严格浏览器逐跳 robots、访问凭据导入、暂停恢复、完整分页/发现、RSS/Atom、导出清理、外网反爬通过证据、跨平台和两小时稳定性验收。完整目标仍按[需求基线](requirements-v0.1.md)执行。
