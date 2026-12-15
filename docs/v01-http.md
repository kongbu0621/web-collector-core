# 本地 HTTP 使用说明

在已有来源配置的顶层增加 http_request，省略时保持 GET。HTTP 方法只适用于 mode 为 http 的来源。robots 检查单独使用 GET，不带调用方的 Bearer。状态、字节上限、超时、限速、尝试预算、暂停恢复以及提交路径与既有 HTTP 采集共用。

HTTP 后端的 `http_timeout_ms` 覆盖一次获取中的重定向链和正文传输。各跳共享剩余时间。首次获取 robots 规则有独立的 HTTP 时限。等待最小发送间隔、同批次共享间隔或 robots 指定的抓取延迟时，HTTP 计时暂停，整次运行的 `run_timeout_ms` 继续计时。暂停、取消和共享冷却仍能中断等待。需要为限速等待预留足够的运行时间。

即使定时器回调迟到，后端也会在响应头处理完成、取得读取器和每次读取返回时核对实际耗时。正文到达截止时间才读完，或请求、取得读取器、读取正文时发生尚未分类的传输错误且时限已到，都会返回 HTTP 阶段的 `TIMEOUT`。是否重试由请求策略和剩余额度决定。

如果按时到达的数据块已触发 `CONTENT_TOO_LARGE`，错误传回时超过时限也不会改判为超时。代理已作出的拒绝决定同样保留。正文按时读完后，解码或释放读取锁所花的时间不会触发传输重试。

HTTP 后端按 `Content-Type` 中独立的 `charset` 参数解码正文，缺省使用 UTF-8。例如，`text/html; x-charset=latin1; charset=UTF-8` 仍按 UTF-8 解码。其他参数的引号内即使含有 `charset=`，也不会影响正文、分页链接和导出的记录。实际指定的字符集不受支持或正文编码损坏时，仍报告 `PARSE_ERROR`。204、205 和 304 响应在正文为零字节时跳过字符集解码。若 205 实际携带正文，仍严格解码。空的 200 响应仍校验字符集。

对明文 HTTP 请求，本地代理收到上游响应头后立即转发。即使正文一个字节也没到，采集器也能处理 401、429、重定向和适用的 Cookie 更新。需要正文的响应仍须在剩余时限内读完。例如，收到 200 后正文一直没有结束，仍会报告 `TIMEOUT`。HTTPS 的 CONNECT 隧道继续透传加密数据。

HTTP 后端通过本地代理请求明文 HTTP 地址时，如果上游拒绝连接或在发出完整响应头前断开，采集器报告可重试的 `NETWORK_ERROR`。已判定的超时仍报告 `TIMEOUT`。这次尝试若最终失败，页面结果中的 `http_status` 和 `final_url` 均为 `null`。如果站点实际返回了完整的普通 502 响应，页面会保留 502 和最终网址，并报告 `HTTP_ERROR`。是否重试仍取决于配置和剩余额度。

HTTP 后端只对 301、302、303、307、308 执行重定向检查。其他 3xx 响应是本次请求的最终响应，即使带有 `Location` 也不会继续跳转。例如，普通 300 响应会报告不可重试的 `HTTP_ERROR`，正文中断也不会因此重新请求。

如果最终响应的状态码为 3xx、4xx 或 5xx，且读取正文时遇到未分类的网络中断，HTTP 后端会丢弃残缺正文，按已收到的状态处理。403 报告 `POLICY_DENIED`，404、410 报告不可重试的 `HTTP_ERROR`，503 仍可按配置重试。页面最终失败时保留状态码和最终网址。200 的正文中断仍报告网络错误，明确的超时、取消、存储错误和正文超限继续按原规则处理。获取 robots 规则时，只有完整的 404 或 410 才能作为规则不存在的依据。

获取 robots 规则时，初始请求及其后续重定向均不带会话 Cookie，响应也不会改写目标会话。目标返回 401 或 429 时会处理适用的 Cookie 更新，直接按状态码判定并释放未读正文。即使正文超限或无法解码，认证失效与冷却仍生效。缺少或无法识别的 Retry-After 默认冷却 60 秒。超出 v4 日期范围的期限以 UTC 9999 年末为上界。

如果读取 `Retry-After`、读取 `Set-Cookie` 或释放未读正文时发生普通错误，目标的 401 仍报告 `AUTH_REQUIRED`，429 仍报告 `RATE_LIMITED` 并暂停。两个响应头独立处理。读取不到 `Retry-After` 时按默认冷却期处理，读取不到的 Cookie 更新无法应用。浏览器关闭页面时，已发出的 robots 请求返回 429 也会阻止本页提交。当 `Retry-After` 是 HTTP 日期时，`retry_after_ms` 按收到响应头的时间计算，恢复以已保存的 `not_before` 为准。

结束一跳 HTTP 请求时，释放读取锁或取消代理转发发生普通异常，仍保留已收到的 401、429 或原有的读取错误。如果已经读完并解码，按完整响应判定 HTTP 错误或挑战页。例如，普通 503 仍可按配置重试，检测到挑战页则报告 `BLOCKED`。只有清理失败、页面本身没有错误时，未分类的清理异常会报告 `INTERNAL_ERROR` 并停止本次运行。此时不会提交正常页面、继续重定向，或把 robots 的 404、410 缓存为空规则。

存储失败优先报告 `STORAGE_ERROR`。启用持久会话时，同一响应中后续 Cookie 写入失败，采集器仍会尝试保存已经生效的更新，包括过期指令。配置了 401 清除会话时，仍按配置清除。

HTTP 日期按 [RFC 9110 第 5.6.7 节](https://www.rfc-editor.org/rfc/rfc9110.html#section-5.6.7) 使用 UTC。两位年份随当前日期推算，非法日历日期按无法识别处理。收到 429 后，采集器先将冷却期限写入当前运行的 SQLite 日志，再保存会话和提交尝试结果。该期限写入成功后，即使后续步骤中断，提前恢复仍会暂停。

每个种子地址的原始输入与规范化后的 URL 都不得超过 8192 个字符。非 ASCII 字符可能因百分号编码而使地址超限，启动前会返回 `CONFIG_INVALID`。地址包含片段时返回 `POLICY_DENIED`，包括结尾的空片段 `#`。路径中的编码字符 `%23` 可以保留。

种子地址含未配对的 UTF-16 代理项时返回 `CONFIG_INVALID`，以免 URL 解析器将其改成替换字符后与其他地址合并。发现链接中的同类输入计入 `invalid_urls`，下一页地址还计入 `pagination_rejected`。合法的补充平面字符和原文中的 U+FFFD 均可使用。

## 只读请求

HEAD 只提取元数据，使用 JSON 适配器，禁止发现。下例可并入已有来源。

```json
{
  "http_request": { "method": "HEAD" },
  "extraction": {
    "adapter": "json",
    "fields": { "status": ["status"], "type": ["content_type"], "bytes": ["content_length"], "modified": ["last_modified"] },
    "required_fields": ["status"]
  }
}
```

status 为数字，其余值为响应头字符串或 null。Content-Length 表示服务器声明的大小。HEAD 不读取目标正文，不能据此证明正文完整或有效。

只有来源方确认接口只读且幂等时才能使用 POST。示例使用保留测试域名。endpoint 必须是规范化的完整地址，全部种子与之相同，禁止转发重定向和链接发现。调用者负责核实语义。使用内置提取器，重试须显式启用。公开 JSON 参数只允许扁平标量，编码后最多 64 KiB，禁止将敏感内容放入参数、URL 或提取字段。正文会随配置冻结。超出安全整数范围的编号必须由接口明确支持字符串格式，例如 `"id": "9007199254740993"`。CLI 配置中会改变数值的 JSON 数字和 SDK 中的不安全整数会在请求前被拒绝。浏览器既有只读接口规则仍单独生效。

```json
{
  "http_request": {
    "method": "POST", "read_only": true, "idempotent": true,
    "endpoint": "https://example.invalid/catalog/search",
    "json": { "category": "books", "page": 1 }
  }
}
```

SDK 的 POST 正文应使用普通对象，每个字段都须是对象自身可枚举的数据属性。访问器、隐藏字段、自定义原型和 `__proto__` 键会触发 `CONFIG_INVALID`。提取字段映射也会拒绝 `__proto__` 键。SDK 请直接传入 `http_request`、`json`、`extraction`、`fields` 和插件 `options` 的值，避免使用 getter 动态构造。

## 本地凭据授权

仅支持明确授权的单一 URL 的 HTTP 模式 GET 或 HEAD，使用 HTTPS，回环 fixture 例外。来源中只写 `"credential_ref": {"id":"catalog","version":"1"}`。可信调用方从仓库外提供独立授权文件，CLI collect 和 resume 用 `--credentials /absolute/grant.json`，SDK 用 credential_manifest。未提供匹配授权时，在发请求前失败。validate 仅校验来源结构。不得接受来源自行指定的授权文件。

```json
{
  "id": "catalog", "version": "1", "source_id": "demo",
  "method": "GET", "url": "https://example.invalid/catalog",
  "value_from": { "env": "LOCAL_CATALOG_TOKEN" }
}
```

value_from 也可使用 `{"file":"/absolute/private/token"}`，要求 POSIX 当前用户所有、无组或其他权限的单链接常规文件，末级符号链接被拒绝。令牌为单行 Bearer 值，8 至 4096 个有效字符，可带结尾填充。不要在命令行参数、日志或仓库中存储实际值。授权文件、父目录及进程环境必须由本机可信调用者控制。凭据轮换需更新引用版本并新建任务，续跑须提供同一版本。程序不会持久化密钥摘要来判断同版本密钥是否被替换。

不允许带凭据的请求使用插件、持久会话、发现、重定向、POST 或浏览器切换。拒绝直接回显令牌的正文和解析结果，无法识别来源任意变换后的敏感内容。只允许使用可信来源和非敏感的提取规则。

## 升级

0.1.0-s52 保留 v4 日志，GET 请求键不变。新方法的队列与默认记录键包含方法及适用的正文摘要。旧运行时已暂停的任务须用对应原版本完成，不能直接换运行时续跑。旧终态读回和导出保留。
