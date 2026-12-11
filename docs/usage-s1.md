# S1 本地使用说明

> S1 历史快照（提交 da4d76d）。当前实现、合同版本与命令见 [S2 使用说明](usage-s2.md) 和 [S2 验证报告](validation-s2.md)。

日期：2026-12-11。适用于 `0.1.0-s1.0`，不是完整 v0.1 发布版。

## 安装和数据位置

使用 `.nvmrc` 对应的 Node 24.24.0，在当前实现分支的项目目录执行：

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm run build
node dist/cli/index.js doctor
```

依赖写项目 `node_modules`、编译写 `dist`；npm 下载缓存使用本机既有配置。无 Python venv、浏览器下载或系统服务。安装访问 npm 包源，测试和 demo 使用本地 fixture。原生模块使用 npm 的平台预编译依赖，安装脚本保持禁用。

卸载项目副本不删除独立的数据目录。S1 没有自动清理和留存执行器；后续阶段补齐。当前只有 Linux x64 实测，Windows 示例路径可写为 `D:\collector-data`，但不表示 Windows 已验证。

## CLI

```bash
node dist/cli/index.js validate --source examples/source.json --request examples/request.json
node dist/cli/index.js doctor --data-dir /absolute/path/collector-data
node dist/cli/index.js collect --source examples/source.json --request examples/request.json --data-dir /absolute/path/collector-data
node dist/cli/index.js inspect --run-id RUN_UUID --data-dir /absolute/path/collector-data
```

example.com 配置仅为示例，不保证该站当前可访问或 robots 允许。可复现本地流程运行 `npm run demo`，数据目录打印到 stderr。机器接入直接运行 `node dist/cli/index.js`，避免 npm 自己的提示文字混入 stdout。

doctor 提供目录时会创建缺失的数据根目录并写入/删除探测文件；不提供时报告 `checked:false`。doctor/validate/inspect 输出单个 JSON，collect 输出 NDJSON 事件，日志走 stderr。

| 退出码 | S1 含义 |
| --- | --- |
| 0 | 成功；collect 还必须有 success 终态事件 |
| 2 | 配置、前置范围错误或缺少能力 |
| 3 | 部分完成，包括仍有未处理工作的页数截断 |
| 4 | 运行/存储失败或未取得终态 |
| 130 | 调用方取消或输出消费者关闭 |

前置失败或无法保存终态时输出 `type:error`，run_id/seq 为 null，不冒充持久化运行事件。没有 run_finished 不能判成功。inspect 遇到中断/损坏状态返回 RESUME_INCOMPATIBLE；S1 不续跑。

SIGINT/SIGTERM 当前都取消。可恢复的 SIGINT 暂停和退出码 5 属于 S3；resume/export/cleanup 明确返回缺失能力。

## 配置和提取

机器合同：[source.schema.json](../schemas/source.schema.json)、[request.schema.json](../schemas/request.schema.json)。validateConfig 额外检查主机、IP 例外、字段引用及 CSS 语法；未知字段拒绝，不静默忽略。

- source/request 的 schema_version 为 `1`，source_id 必须一致。仅 `mode:http` 可执行；其他模式的 validate 返回 executable_in_s1:false，collect 返回 CAPABILITY_UNAVAILABLE。
- allowed_hosts 是精确规范化主机名、不含端口，不支持通配符。每次跳转与实际连接检查范围。
- 非公网地址默认拒绝。本地测试使用 allowed_private_addresses 中的具体 IP，不能关闭全部检查。
- HTML 字段使用 CSS；attribute:text 返回归一化文本，其他值读取属性。列表中的 `:scope` 指条目本身。空列表须匹配明确的 empty_selector 才是成功空结果。
- JSON 使用字符串数组路径，如 records_path:["items"]、fields:{"title":["name"]}，不执行表达式。有效空数组成功，缺路径失败。
- required_fields 至少一项且必须在 fields 中定义。可选缺失值为 null，数值 0 保持为已知值。
- 优先配置 id_field 为来源稳定 ID；否则键依赖最终 URL 与条目位置，条目排序变化可能改变键。页内重复 ID 或任一必需字段缺失，整页不提交。
- 相同 record_key/content_hash 在同 run 只提交一次。HTTP 请求键保留查询参数及顺序，不丢弃 fragment；hash 路由明确拒绝，留待浏览器处理。

S1 不开放认证头、Cookie、凭据、POST、HEAD、外部代理或会话。常见密钥参数 URL 被拒绝；不要将秘密放入 URL 路径或要持久化的 payload。来源用途、字段和留存要求由调用方决定。

## 请求控制

单并发，每种子一次逻辑尝试，默认每 origin 间隔 1000 ms；robots/重定向同样执行间隔。已读取 robots 的 Crawl-delay 生效。429 停止整个 run 并报告 Retry-After；跨新 run 的持久冷却尚未实现。

单页超时覆盖 robots、重定向、正文下载；总超时也包含消费等待。network_requests 包括 robots/跳转，attempts 表示逻辑种子尝试。max_response_bytes 按解压后字节计算；超限时可能已收到一个额外传输块，不保证 TCP 层零超量。

每 run 启动随机凭据保护的回环代理，将已检查的 DNS 地址固定为实际连接 IP。HTTPS CONNECT 透传加密流，TLS 仍由 Impit 验证。它不是远程服务或公网入口，结束即关闭。S1 无 HTTP/3、自动下载或云端回退。挑战页识别仅覆盖有限明确特征，不保证识别全部网站。

## JS/TS 与 Python

```javascript
import { collect, readRun } from './dist/index.js';

for await (const event of collect(request, {
  source,
  data_dir: '/absolute/path/collector-data',
  signal: controller.signal,
})) {
  await consume(event);
}
const summary = await readRun(runId, { data_dir: '/absolute/path/collector-data' });
```

变量由调用方提供；完整可运行示例见 [local-demo.mjs](../examples/local-demo.mjs)。消费端应 await 处理，或显式关闭迭代器，避免自行创建无界并发。

```bash
python3 examples/python-consumer.py --source examples/source.json --request examples/request.json --data-dir /absolute/path/collector-data
```

Python 示例仅依赖标准库，用参数数组启动 Node，不通过 shell 拼接；检查事件顺序、终态和退出码。当前 npm 未发布，可在构建后用 npm pack 生成本地包。

## 提交和诊断

每 run 使用新的 `runs/RUN_UUID/`，包含 config.json、state.json、records.jsonl、events.jsonl 和 Crawlee 本地队列。配置冻结并计算 config_hash，公开输出路径相对于 data_dir。data_dir 必须是源码/安装目录之外的绝对目录。

record_committed 发出前先写入记录并同步文件，页面状态写入后才完成 Crawlee 工作。存储失败不确认成功。没有跨文件事务，不承诺 exactly-once；中断可能发生在记录保存后、事件确认前。宿主先提交业务数据，再保存自己的消费位置。

S1 可以读回已完成汇总与 JSONL，不能恢复中断任务。Linux 同步目录项，Windows 目录同步语义未验证。断电、强制退出恢复、双写及长时测试属于后续验收。
