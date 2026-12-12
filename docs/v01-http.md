# 本地 HTTP 使用说明

在已有来源配置的顶层增加 http_request，省略时保持 GET。HTTP 方法只适用于 mode 为 http 的来源。robots 检查单独使用 GET，不带调用方的 Bearer。状态、字节上限、超时、限速、尝试预算、暂停恢复以及提交路径与既有 HTTP 采集共用。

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

只有来源方确认接口只读且幂等时才能使用 POST。示例使用保留测试域名。endpoint 必须是规范化的完整地址，全部种子与之相同，禁止转发重定向和链接发现。调用者负责核实语义。使用内置提取器，重试须显式启用。公开 JSON 参数只允许扁平标量，编码后最多 64 KiB，禁止将敏感内容放入参数、URL 或提取字段。正文会随配置冻结。浏览器既有只读接口规则仍单独生效。

```json
{
  "http_request": {
    "method": "POST", "read_only": true, "idempotent": true,
    "endpoint": "https://example.invalid/catalog/search",
    "json": { "category": "books", "page": 1 }
  }
}
```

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
