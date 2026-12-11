# S4.1 本地 HTTPS 浏览器请求检查

开发版 `0.1.0-s4.1`。本轮补齐浏览器 HTTPS 重定向及子资源在发送前的策略检查，沿用原有 CLI / SDK 和来源配置。采集、浏览器、检查、会话和存储全部本地运行，无收费服务依赖。完整 v0.1 尚未交付。

## 使用与诊断

原有 collect / resume 参数不变，不需要另外启用安全开关。安装浏览器和来源配置见 [S2](usage-s2.md)，来源插件见 [S4.0](usage-s4.md)。

```bash
npm run build
node dist/cli/index.js doctor --browser-manifest /absolute/collector-browsers/manifest.json
node dist/cli/index.js collect --source /absolute/source.json --request /absolute/request.json --data-dir /absolute/collector-data --browser-manifest /absolute/collector-browsers/manifest.json
```

doctor 对 Chromium 和 Camoufox 分别报告 `launch_verified` 和 `request_guard_verified`。后者实际让页面请求一个本地诊断用的 `.invalid` 地址，必须由浏览器发送前的检查点拒绝；代理也不允许该地址转发，因此诊断不访问外部站点。浏览器或检查组件不可用时明确报告 unavailable，不关闭检查或替换引擎。

`features.https_redirect_policy_before_send=true` 表示版本实现了该功能；本机是否可执行仍须同时看两种引擎的 `available`、`launch_verified`、`request_guard_verified`。不要仅看静态功能位。

## 每个逻辑请求的检查

| 对象 | 行为 |
| --- | --- |
| 文档、iframe、重定向目标 | 使用 allowed_hosts，不借用更宽的 resource_hosts |
| 脚本、fetch、Worker 请求 | 使用显式资源范围；重定向后的 URL 同样检查 |
| URL | 检查协议、主机、凭据参数、用户信息、fragment |
| HTTP 方法与请求体 | GET / HEAD；POST 需明确列为只读接口，能够确定大小且不超过 64 KiB |
| robots | respect_robots_txt 开启时，发送前验证目标路径；显式关闭仍按配置执行 |
| 速度与预算 | 每个 HTTPS 跳转遵守来源限速；逐链重定向、页面请求数和运行时间预算在放行前检查 |
| 取消、暂停、超时 | 停止尚未放行的请求，再关闭页面/浏览器；恢复建立新的检查状态 |
| DNS / 地址 | 代理解析并绑定经校验的地址；私网需精确地址例外，策略与既有版本相同 |

`network_requests` 是逻辑请求计数，包含既有 robots 等策略请求，不是 TCP 包数、TLS 握手数或代理认证重试次数。页面预算 `max_browser_requests` 也按逻辑请求/重定向跳计算。该版本没有独立可配置的“总网络请求次数”参数；累计后端尝试数与运行时间仍由既有预算控制。

未能确定请求体大小的上传/表单会拒绝。复杂跨域预检、上传、任意写入接口与动态动作合同没有因此增加支持。来源仍须配置合适的 wait_selector / 动作，检查组件不会自动推断业务页面何时加载完整。

## 本地实现

Chromium 使用浏览器级 CDP Fetch 请求暂停点，覆盖重定向链及实际测试的 Worker / iframe。Camoufox 加载项目随包生成的本地 WebExtension，通过阻塞式 onBeforeRequest 等待核心检查结果；onBeforeRedirect 维护跳数，同一逻辑跳的代理认证重复事件共享检查结果。使用的仍是锁定构建的真正 Camoufox。

Camoufox 扩展写入权限为 0700 的临时目录，文件 0600，正常关闭后删除。它通过回环代理的随机 256 位能力 URL 通知核心；只有该实例精确匹配的本地控制地址免代理认证且绝不转发，其他代理请求仍需认证。控制消息只接受有界、严格结构的 URL/方法/类型/跳数/体积元数据，不传 Cookie 或 Authorization 内容。临时路径和 nonce 不保存到会话指纹、事件或目标站 Referer。

会话保存直接读取当前页面和 iframe 的 localStorage 及上下文 Cookie，并保留会话先前访问的来源状态，不为保存状态新开辅助页面或导航。沙箱 iframe 无权读取 localStorage 时跳过其存储，已离开的 iframe 不再保存；其他读取错误明确报错。没有新增 IndexedDB 保存支持。

HTTP 明文路径检查仍由本地代理处理。HTTPS 连接由原浏览器通过 CONNECT 建立并校验证书；没有 TLS 中间人、重签证书、替代 HTTP 客户端重取响应或关闭证书验证。浏览器缓存关闭以确保可重复检查；service worker 和 WebSocket 继续按既有策略禁用。独立临时配置和页面所有权限制不等于恶意网页的 OS 安全沙箱。

进程被强杀时临时扩展目录可能残留在操作系统临时目录，恢复会生成全新实例和 nonce，不复用残留目录。当前清理命令仍仅提供预览，不能宣称自动清除了所有残留文件。

## 兼容与验证

记录/日志继续为 v4，采集配置接受 1–4，运行绑定升级为 s4.1。旧版已完成的 v4 记录仍可读取、导出和清理预览；旧版未完成任务应使用对应版本恢复，不自动跨运行绑定续跑。

完整验证和已知限制见 [S4.1 报告](validation-s4.1.md)。HTTPS 测试使用每次新生成的临时 CA：Chromium 仅在子测试进程的独立 XDG NSS 目录信任，Camoufox 仅在测试会话中信任，Impit 仅使用测试进程的 SSL_CERT_FILE。测试不修改系统/用户信任库，也不提供生产跳过证书验证开关。运行此套 Linux HTTPS 测试另需 `openssl` 和 NSS 的 `certutil` 命令；普通采集不需要这两个测试工具。

实现依据：[Playwright 路由与重定向说明](https://playwright.dev/docs/network)、[CDP Fetch](https://chromedevtools.github.io/devtools-protocol/tot/Fetch/)、[Firefox 阻塞式 onBeforeRequest](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/webRequest/onBeforeRequest)、[Camoufox 本地扩展](https://camoufox.com/fingerprint/addons/)。同时核对了本仓锁定版本的实际实现。
