# S3.2 RSS/Atom 与清理预览

2026-12-11（Asia/Shanghai），开发版 `0.1.0-s3.2`。本阶段新增 RSS 2.0、Atom 1.0 适配器和只读清理预览，仍全部本地运行。HTML/JSON 分页、会话、暂停恢复和导出见 [S3.1 说明](usage-s3.1.md)。完整 v0.1 尚未完成。

## 快速验证

需要 Node 24，当前实测 Linux x64 / Node 24.24.0。依赖安装到项目 node_modules，构建写 dist，无需 Python venv，不修改系统服务。以下演示不安装浏览器，不访问外部网站。

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm run demo:feed
```

演示在本机启动 RSS/Atom 测试源，采集两条记录、导出 JSON，再预览数据留存情况。事件走 stdout，数据目录、导出和预览报告走 stderr。默认临时目录，也可明确给出项目外的绝对路径：

```bash
node examples/local-feed-demo.mjs /absolute/collector-data
```

## 订阅源配置

```json
{
  "schema_version": "4",
  "source_id": "public-feed",
  "allowed_hosts": ["example.com"],
  "mode": "http",
  "extraction": {"adapter": "feed"}
}
```

使用常规 collect 请求，把 RSS 或 Atom 的 URL 作为 seed_urls。组件识别 RSS 2.0 的 rss/channel 和 Atom 1.0 的命名空间；支持前缀别名、相对链接和继承的 xml:base。同一来源可采集多个 feed 种子。

当前 feed 只走 HTTP；不接 discovery，不自动抓取文章链接、附件或 Atom content src。它们只是条目元数据。若要采集文章正文，应由调用方按来源访问配置建立 HTML 采集任务。

接受 application/rss+xml、application/atom+xml、application/xml、text/xml；沿用 HTTP 后端按 Content-Type charset 解码，缺省 UTF-8，不额外根据 XML 声明重新解码。RSS 1.0/RDF、Atom 0.3、独立 Atom entry 文档、完整扩展模块和 feed 翻页暂未支持。这里是通用条目提取器，不是完整标准合规校验器。

默认输出以下 payload 字段，也可以通过 fields 重命名或仅选部分字段：

| 字段 | 含义 |
| --- | --- |
| id | RSS guid 或链接回退；Atom id |
| link | RSS 条目链接或 permalink；Atom alternate 链接，优先 text/html |
| title / summary | 标题与摘要 |
| content / content_type | RSS content:encoded 优先于 description；Atom 内联正文及类型 |
| content_url | Atom 外部正文地址，仅保留为元数据 |
| published / updated | 来源的时间文本；缺失为 null，不推测时区或补日期 |
| authors / categories | 作者名称和分类数组 |

```json
{
  "adapter": "feed",
  "fields": {"heading": "title", "body": "content", "source_time": "published"},
  "required_fields": ["heading"]
}
```

不指定 required_fields 时仍校验订阅源和条目的必要结构。RSS 条目必须具有标题或描述；Atom feed/entry 检查 ID、title 元素和 updated 值；有效且没有条目的 feed 是 valid_empty，不视为失败。来源时间保留原文，不验证或纠正其日历语义；通用记录顶层 published_at 仍保持 v4 的 null。

自动身份优先使用 RSS guid / Atom id；RSS 无 guid 时使用链接，再无链接则使用已有的来源 URL + 条目位置回退。也可配置 id_field 选取映射字段。相同身份、不同内容保留新哈希；同页重复身份明确失败。通用记录 url 指采集到的 feed 页面，文章地址在 payload.link。

RSS 的 CDATA/转义 HTML 作为正文字符串保留；Atom XHTML 会序列化为带命名空间的 XML 字符串，不承诺与原始字节相同。这些正文未经 HTML 安全净化，展示方应按不可信数据处理。

## XML 与资源边界

使用固定版本 sax 严格解析，禁止 DTD 与实体声明，不读取外部文件或外部实体，不隐式发网络请求。错误 XML、错误根元素/媒体类型、无效身份等不会提交部分业务记录。

沿用响应体和条目数上限；另外限制 XML 深度 64、元素数量 100000、每元素属性 128 和文本片段 100000。XHTML 转换后的正文也受大小限制，防止命名空间补入造成输出膨胀。字段映射和所有输出继续通过现有记录校验、内容哈希、SQLite 提交、恢复和导出流程。

## 清理预览

```bash
node dist/cli/index.js cleanup --dry-run --data-dir /absolute/collector-data
node dist/cli/index.js cleanup --dry-run --retain-days 14 --max-entries 20000 --data-dir /absolute/collector-data
```

```ts
import { planCleanup } from 'web-collector-core';
const report = await planCleanup({ data_dir, retain_days: 7, max_entries: 10000, signal });
```

这是预览功能，不执行删除，也不创建数据目录或写锁文件。CLI 必须显式给出 --dry-run；没有该标志会返回 CAPABILITY_UNAVAILABLE。默认保留 7 天、最多检查 10000 个目录项。retain_days 可设 0–36500，max_entries 为 1–100000。

每个运行日志目录与同 run_id 的 exports 目录成组判断。只有可读的当前格式终态任务，且没有活动写入、未知文件类型或符号链接等问题，才可能成为 candidate。留存起点取 finished_at 和组内文件/目录最新 mtime 中较晚者，因此旧任务产生新导出后会继续保留；锁操作刷新目录时间也可能延后候选时间。

以下内容保持 protected：运行中、暂停中、崩溃后仍可恢复、正在导出、未知/损坏/不兼容日志、孤立导出、符号链接/硬链接、sessions 以及范围外目录。不会递归扫描 sessions、未知顶层目录或浏览器缓存，也不会跟随链接到数据目录外。

报告包含相对路径、candidate/protected、原因、文件数、字节数、eligible_after、任务状态与快照 seq。estimated_reclaimable_bytes 是候选文件逻辑字节数的估算，不等于文件系统实际能释放的磁盘块。无法可靠计算时使用 null，不填 0 冒充已测量。

报告始终带 dry_run=true、execution_supported=false、advisory=true。它是观察时的建议，不是删除授权或持久执行令牌；未来真正删除仍须重新检查身份、锁和状态。遇到扫描上限或目录读取失败会报告 scan_complete=false，CLI 退出码为 3；完整预览退出 0，配置/缺失能力退出 2，取消退出 130。

## 兼容与阶段边界

事件、记录、汇总和日志继续使用 v4，新增 cleanup Schema，适配器版本为 s3.2。当前 Schema 接受历史 s3.1 的 run_started 元数据。由于冻结的适配器/依赖绑定发生变化，旧版未完成任务须用对应旧版本续跑；不自动迁移或放宽绑定校验。当前 v4 记录布局未改变，读取/导出与清理预览仍基于现有日志格式；v3 日志继续明确拒绝。

清理实际执行、来源级留存政策、适配插件合同、自动无限滚动、凭据导入、严格 HTTPS 浏览器逐跳检查、真实来源反反爬、跨平台与长时验收仍待完成。通用采集组件不加入外包评分或 AI 模型调用。

规范和依赖参考：[RSS 2.0](https://www.rssboard.org/rss-specification)、[Atom RFC 4287](https://www.rfc-editor.org/rfc/rfc4287)、[sax-js](https://github.com/isaacs/sax-js)。本轮固定 sax 1.6.1 为直接依赖，其 BlueOak-1.0.0 许可证见 [官方文本](https://blueoakcouncil.org/license/1.0.0)；构建类型 @types/sax 1.2.7 为 MIT。其余锁定版本和浏览器构建未改变。
