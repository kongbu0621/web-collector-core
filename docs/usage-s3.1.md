# S3.1 分页、链接发现与导出

本文为 S3.1 阶段记录；当前新增能力与兼容规则见 [S3.2 说明](usage-s3.2.md)。

2026-12-11（Asia/Shanghai），开发版 `0.1.0-s3.1`。本阶段增加可恢复的分页、链接发现和 JSONL/JSON/CSV 导出。运行仍全部在本机，不新增依赖、云服务或 AI 调用。完整 v0.1 未完成。

安装位置、浏览器固定构建、会话和暂停恢复的基本用法见 [S3 使用说明](usage-s3.md)。**当前合同为 v4**：输入接受 v1–v4 并规范化为 v4，输出事件/记录/汇总/导出报告均为 v4；适配器版本 s3.1。增加了页面深度、发现统计和导出报告，消费者应使用当前 Schema。旧 v3 任务不自动迁移，须保留匹配的旧版本处理。

## 快速验证

需要 Node 24，当前验证 Linux x64 / Node 24.24.0。依赖进入项目 `node_modules`，构建进入 `dist`；无需 Python venv，也不修改系统服务。

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm run demo:pagination
```

demo 启动本地三页测试站，真实 HTTP 采集后导出三种格式，打印独立临时数据目录和文件哈希。不访问外部网站，不安装浏览器。可明确传入项目外的绝对路径：

```bash
node examples/local-pagination-demo.mjs /absolute/collector-data
```

浏览器仍按既有步骤显式安装；验证真实后端前执行 `npm rebuild better-sqlite3` 并提供固定构建的 manifest。

## HTML 下一页与列表到详情

```json
{
  "schema_version": "4",
  "source_id": "public-jobs",
  "allowed_hosts": ["example.com"],
  "mode": "auto",
  "discovery": {
    "next_selector": "a[rel=next]",
    "link_selectors": ["a.job-detail"],
    "include_path_prefixes": ["/jobs/"]
  },
  "limits": {
    "max_pages": 100,
    "max_depth": 2,
    "max_links_per_page": 100,
    "max_queued_urls": 5000,
    "max_total_attempts": 300
  },
  "extraction": {
    "adapter": "html",
    "item_selector": "article.job",
    "empty_selector": "#job-list",
    "fields": {"title": {"selector": "h1"}},
    "required_fields": ["title"]
  }
}
```

这是结构示例，应替换来源主机和选择器。列表可以使用明确的 `empty_selector` 表示“此页没有待输出条目，但可继续发现链接”，详情页再按同一映射提取 `article.job`。这一版本在同一来源中使用同一提取映射，尚未提供按 URL 自动切换不同解析器的插件系统。

- 不配置 discovery 时，维持显式种子采集。
- `next_selector` 读取 href；没有下一页链接即结束，同一页出现多个不同下一页地址时失败，避免擅自选择。
- `link_selectors` 从匹配元素的 href 发现详情链接。`next_selector` 的候选优先处理，然后按配置顺序处理普通链接。
- 相对地址基于最终响应 URL 和 HTML 的第一个 base[href] 解析。浏览器使用实际渲染后的 DOM。
- 域名、协议、凭据查询参数和 fragment 先检查；不符合范围的链接不入队，统计中不记录敏感目标正文。
- `include_path_prefixes` 是发现阶段的 URL pathname 字面前缀过滤器，默认 `/`；应按需以 `/` 结束以表达目录。它不重新定义种子或浏览器资源请求的全局访问策略。
- URL 查询参数保留，不自动删跟踪参数。相同 URL 只入队一次；不同业务查询值保持独立。

所有内容先通过已有内容校验再发现链接。挑战页、缺必需字段或分页规则解析失败时，不提交业务记录或新队列。

## JSON 分页

来源使用 JSON extraction 时，可选完整下一页 URL：

```json
{"discovery":{"json_next_path":["pagination","next_url"]}}
```

或使用游标，组件保留当前 URL 的其他查询参数，只更新指定参数：

```json
{"discovery":{"json_cursor":{"path":["next_cursor"],"parameter":"cursor"}}}
```

两种分页方式不能同时设置。next URL 支持相对地址；游标支持有限长度字符串和有限数值，`0` 是有效游标。null、空字符串或路径缺失表示没有下一页；类型错误会失败。参数名不能使用 token/password 等凭据名称。

可同时通过 `json_links_path` 指向 URL 字符串数组发现普通链接。该字段一旦配置就必须解析到数组，错误数据不能伪装成空结果。

## 边界与恢复

| 限制 | 语义 |
| --- | --- |
| max_pages | 最多处理的唯一逻辑页面；超出部分留在持久 pending 队列，汇总 capped |
| max_depth | 普通链接跳转每次加 1；种子从 0 开始，下一页维持原深度 |
| max_links_per_page | 每页发现候选上限，包括下一页；默认 100，最多 1000 |
| max_queued_urls | 本运行累计已登记的唯一 URL 总数，包括完成和 pending；默认 5000，最多 10000 |
| max_total_attempts | 所有种子、发现页面、后端升级和重试共享 |

队列去重不是无限分页的唯一停止条件：分页链重复访问祖先 URL/游标时停止，报告 `pagination_loop`；不同且无限增长的地址仍受 max_pages、总尝试和累计时间限制。下一页地址被拒绝时报告 `pagination_target_rejected`。普通越界详情链接可作为范围过滤排除，但下一页被拒绝不能宣称分页完整。

记录、页面结果与新发现任务在同一 SQLite 事务中提交，再加入唯一活动调度器 Crawlee。即使进程死在提交和加入调度器之间，resume 也能从日志补齐待处理页，不重抓已完成页。没有新增并行调度器，当前仍为单并发、单来源运行。

page_result 增加 `depth` 和 `discovery`，汇总中的 discovery 对所有已提交页面统计求和：enqueued、duplicates、excluded_scope、invalid_urls、depth_limited、queue_limited、link_limited、pagination_loops、pagination_rejected。`counts.requested_pages` 指用户种子数量，`unique_pages` 包括后续登记的页面。达到深度/队列/链接上限时有效页仍保留，但 coverage 为 capped，不能算完整成功。

## 导出命令与 SDK

```bash
node dist/cli/index.js export --run-id RUN_ID --format jsonl --data-dir /absolute/collector-data
node dist/cli/index.js export --run-id RUN_ID --format json --data-dir /absolute/collector-data
node dist/cli/index.js export --run-id RUN_ID --format csv --data-dir /absolute/collector-data
```

```ts
import { exportRun } from 'web-collector-core';
const report = await exportRun(run_id, {
  data_dir, format: 'json', max_bytes: 536870912, signal,
});
// report.path 是 data_dir 下的相对路径；report.sha256 校验完整文件。
```

导出默认大小上限 512 MiB，可用 `--max-bytes` 或 SDK max_bytes 调整。超过上限、取消或存储失败时不发布半成品。输出位于 `exports/<run_id>/<export_id>.<format>`，文件 0600，每次生成独立路径，不覆盖旧导出。先写临时文件并同步，再通过排他硬链接发布；本地文件系统不支持所需操作时明确失败，不降级为覆盖写入。

导出从 SQLite 已提交记录读取，先验证记录 Schema 和 payload 内容哈希，不信任可能被截断的派生 JSONL。持有同一运行的排他锁期间建立读取快照；活动采集或同时恢复会明确拒绝，避免边写边导出造成不一致。可导出暂停、终态或已释放锁的中断任务；不会改变任务 seq、队列、预算和恢复能力。

导出命令的 stdout 是单个 v4 报告，包含 format、path、sha256、bytes、records、snapshot_seq、run_state、run_status、coverage。导出成功只说明文件完整：run_status 和 coverage 保留采集结果，部分采集不会因导出成功变成完整采集。导出报告不会附带来源配置、Cookie 或浏览器状态，只包含提取记录及必要元数据。

| 格式 | 内容 |
| --- | --- |
| JSONL | 每行一条完整 CollectedRecord |
| JSON | 同顺序的完整记录数组；流式写入 |
| CSV | 固定元数据列和 record_json 列；后者保留完整记录，供程序无损解析 |

CSV 以 CRLF 分行、双引号包裹单元格并转义引号。元数据中有公式前缀或前导控制字符时进行文本化处理；控制字符显示值可能变化，原值保存在 record_json。数字 0、null、嵌套对象和中文通过 record_json 无损读回，不依赖电子表格的自动类型转换。CSV 元数据列主要用于浏览，不应拿其显示值重新计算 payload 哈希。

该处理不承诺经过任意表格软件编辑、再保存后的普遍安全性；自动入库优先 JSON/JSONL。参考 [OWASP CSV Injection](https://owasp.org/www-community/attacks/CSV_Injection)。

## 本轮仍未完成

RSS/Atom、自动无限滚动、按页面类型切换解析器、清理预览、凭据导入、严格 HTTPS 浏览器逐跳路径检查、真实来源反反爬验收、跨平台和两小时稳定性验收仍待完成。HTML/JSON 分页和导出可独立使用；S3/S4 和完整 v0.1 均未宣称关闭。
