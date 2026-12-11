# S4.3 Camoufox 页面绑定确认

开发版 `0.1.0-s4.3`。修复本地请求检查扩展启动时的一处时序问题：此前启动探针返回后，页面绑定探针可能尚未被扩展监听器接收，随后的首次导航因没有所属页面被取消，最终报告 NETWORK_ERROR / NS_ERROR_ABORT。

## 新行为

每次绑定页面生成新的随机绑定 ID。扩展实际收到页面的本地绑定探针后，向本地控制端提交该 ID 与标签页 ID；采集端收到匹配确认、且页面探针完成后，才允许执行目标导航。扩展启动探针成功只代表存活，不能代替页面绑定确认。

未确认时，仅在本地控制端重复绑定探针，间隔至少 25 毫秒。启动就绪和绑定共用 10 秒上限；调用方取消、任务期限或页面期限可以提前结束等待。10 秒内未确认则返回 `CAPABILITY_UNAVAILABLE`，阶段为 `browser_guard`。不会因此重复目标导航，也不会跳过请求检查。

| 情况 | 行为 |
| --- | --- |
| 扩展启动稍慢，前几个探针没有被观察到 | 继续本地探针，收到当前页面确认后导航 |
| 探针 HTTP 返回成功，但没有扩展确认 | 仍未取得绑定；不能导航 |
| 等待期间取消 | 结束绑定；本次页面没有目标请求 |
| 绑定一直未获确认 | 在有限期限内明确失败 |
| 旧页面的确认或请求检查迟到 | 拒绝；不消耗新页面预算，也不作为新页面失败 |
| 当前 ID 对应了不同标签页，或确认格式非法 | 拒绝确认 |

绑定 ID 只存在于临时控制通信中，不写入采集事件、结果或会话。控制端仍使用每次运行的随机地址，只接受精确端点；旧绑定地址、额外查询参数和任意代理目标不能通过控制端入口。请求预算、来源范围、robots、重定向和 TLS 规则继续生效。

## 调用与诊断

SDK、CLI、来源 JSON 的使用方式不变。`doctor` 的 `features.camoufox_page_binding_ack` 表示该运行时实现了此机制；它不等于当前机器已经安装浏览器。实际可用性仍以 `backends.camoufox.available`、`launch_verified` 和 `request_guard_verified` 为准。

```bash
npm run build
node dist/cli/index.js doctor --browser-manifest /absolute/collector-browsers/manifest.json
COLLECTOR_TEST_BROWSER_MANIFEST=/absolute/collector-browsers/manifest.json npm run test:browsers
COLLECTOR_TEST_BROWSER_MANIFEST=/absolute/collector-browsers/manifest.json node tests/diagnostics/camoufox-session.mjs 60
```

将清单路径替换为显式安装的真实浏览器清单。最后一条是独立诊断：每轮启动新的采集和浏览器、恢复来源会话，访问临时本地 HTTPS 页面，首次失败立即停止；不是失败后自动重试。有限次数的成功不能替代完整长时或真实来源验收。

## 兼容与范围

Node、npm 依赖和浏览器构建没有升级；仍全部本机运行，无云服务依赖。记录与日志格式保持 v4，`run_started.adapter_version` 与运行绑定升级为 s4.3。旧版终态 v4 日志继续按既有读取 / 导出 / 清理合同处理，旧版未完成任务需对应旧运行时续跑；不要用新运行时强制改写旧任务绑定。

修复结论针对已捕获的“绑定未被扩展观察到”竞态，不把所有 NETWORK_ERROR 都归因于它。取消、无网络、证书错误、来源拒绝或其他浏览器故障仍有各自结果。本地控制扩展不构成操作系统安全沙箱。

实际证据和剩余验收见 [S4.3 验证报告](validation-s4.3.md)。清理功能见 [S4.2](usage-s4.2.md)，HTTPS 请求策略见 [S4.1](usage-s4.1.md)，插件调用见 [S4.0](usage-s4.md)。
