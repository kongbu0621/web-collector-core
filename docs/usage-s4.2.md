# S4.2 本地清理执行与来源留存

开发版 `0.1.0-s4.2`。增加来源留存规则、SDK `executeCleanup()` 和显式 CLI `cleanup --apply`。实际删除目前仅对 Linux 启用，本轮验证平台为 Linux x64；其他平台仍可使用只读预览。其他采集行为见 [S4.1](usage-s4.1.md) 和 [S4.0](usage-s4.md)。

## 命令与调用

先预览，再对确认的任务执行：

```bash
node dist/cli/index.js cleanup --data-dir /absolute/collector-data --dry-run
node dist/cli/index.js cleanup --data-dir /absolute/collector-data --apply --run-id RUN_UUID
```

将 `RUN_UUID` 替换为实际 UUID。省略 `--run-id` 会处理该数据目录内所有符合条件的任务，以及尚未完成的清理。`--dry-run` 和 `--apply` 必须且只能选一个；没有隐式定时删除。预览不创建锁、不修复文件、不写收据；预览只是当时的判断，执行会重新检查并取得写锁。

```ts
import {planCleanup, executeCleanup} from 'web-collector-core';
const options = {data_dir: '/absolute/collector-data', run_ids: [runId]};
const preview = await planCleanup(options);
// 调用方展示 preview 并取得自己的删除授权后：
const result = await executeCleanup(options);
```

SDK 还支持 `retain_days`、`max_entries` 和 `AbortSignal`。CLI 对应 `--retain-days`、`--max-entries`，单次 CLI 只接受一个 `--run-id`；SDK 可以指定多个。默认扫描上限为 10,000 条，最高 100,000 条；扫描不完整时整次执行不删除。清理命令的 Ctrl+C / SIGTERM 都中止后续处理，已经完成的删除不会撤销。

运行 `npm run demo:cleanup` 可以在新建临时目录中完成“本地 HTTP 采集 → 导出 → 预览 → 删除 → 收据读回 → 重复执行”示例。示例只清理自己创建的那次任务，并检查会话示例文件和普通文件保持原样，不接受已有数据目录作为参数。

## 来源配置与到期计算

来源 JSON 增加可选字段：

```json
{
  "retention": {
    "retain_days": 7,
    "source_max_days": 3
  }
}
```

这是来源配置的片段，其他必填字段仍需提供。两项都只接受 0–36500 的整数天；省略整个字段时沿用 7 天本地留存，省略 `source_max_days` 表示没有配置来源硬上限，不能解读为来源授予永久保存权。配置冻结在每次任务的 SQLite 日志中。

| 配置 | 语义 |
| --- | --- |
| `retention.retain_days` | 来源的本地默认留存期，默认 7 天 |
| 命令 / SDK `retain_days` | 覆盖本地默认留存期，可延长或缩短本地期限 |
| `retention.source_max_days` | 来源明确给出的最长保存期限；上述覆盖值不能延长它 |
| `--run-id` / `run_ids` | 限定本次处理范围，不改变到期规则 |

本地期限从终态完成时间与任务内容、导出文件最后修改时间中的较晚者起算。仅目录或写锁时间变化不延长留存。来源最长保存期限从日志中第一条 `run_started` 的时间起算，采用比每条记录分别计时更保守的任务级期限。**实际到期时间取两种期限的较早值**；例如来源上限为 3 天，十天前启动的任务刚导出新文件，仍属于过期任务，即使命令设置本地保留 100 天。

来源配置不会自动检测网站条款或替调用方认定期限。修改来源配置只作用于新任务，不能改写旧任务的冻结期限。已进入清理的任务按原收据继续执行，新的留存参数不会撤销已有删除决定。

运行中、暂停中和仍可恢复的任务始终受保护，即使设为 0 天也不删除。需要严格按来源期限销毁时，调用方应先结束任务并显式执行清理；当前没有后台到期调度，不能保证无人执行时仍按时删除。

## 删除范围与恢复

一个清理单元包含 `runs/<run_id>` 及其全部 `exports/<run_id>`。状态必须是 completed、failed 或 cancelled，且不可恢复。只接受已识别的任务文件、内部 Crawlee 目录及规范命名的导出文件；未知文件、符号链接、硬链接、无效日志和无主导出目录会受到保护。浏览器缓存、`sessions/`、其他用户文件及原始页面/截图留存不在本轮删除范围内。

执行取得数据目录的维护锁，再取得任务写锁。已在运行的采集不会被强停；同任务有采集或导出写入时跳过。新的任务打开、恢复、导出及另一次清理在维护锁占用期间会报告忙，调用方稍后重试。写锁数据库不保存业务数据，其事务日志位于内存；业务 SQLite 日志继续采用完整同步和磁盘事务日志。

执行先将收据原子发布到 `cleanup/<run_id>/receipt.json`，再依次移动任务目录和导出目录到收据旁。收据存在即禁止该 run_id 再被写入或复用。随后按固定清单检查设备号、inode、文件大小、纳秒修改时间和链接数，逐文件删除，最后删除空目录。不会递归删除未知目录。

| 收据状态 | 下一次 `--apply` 的处理 |
| --- | --- |
| `staging` | 校验原目录或已移动目录，补完尚未完成的移动 |
| `deleting` | 校验剩余内容，继续未完成的删除 |
| `completed` | 不重复删除；保留紧凑收据作为 run_id 墓碑 |

这是可恢复的删除过程，不是回收站。中断后只能继续，不能保证恢复已经删除的数据。收据包含任务 / 操作 ID、来源 ID、序号、时间和计数；完成后清空逐文件清单，不保留页面内容、URL 或凭据。成功报告的字节数是原清单中的逻辑文件字节总数，不是文件系统实际释放空间，也不是仅本次续跑删除的字节数。

原子发布之前的存储故障可能留下 `cleanup/prepare-<operation_id>`；它没有激活该 run_id 的清理，原任务仍完整。未知准备目录和收据临时文件会保留，不自动猜测删除。文件系统必须支持同目录树内的原子重命名、SQLite 文件锁和目录 fsync。已实测进程强杀恢复，没有模拟整机断电；同权限进程恶意并发修改目录的防护不属于安全沙箱承诺。

## 输出与兼容

预览沿用 v4 `cleanup.schema.json`，`execution_supported` 在 Linux 为 true。每个任务增加来源 ID、最终本地天数和来源上限；顶层 `retain_days` 只是命令覆盖值或默认 7 天，各任务实际值以条目为准。

执行输出见 `cleanup-result.schema.json`：包含 deleted / protected / pending / failed 条目、收据位置、删除计数。`completed` 表示本轮可执行工作完成，仍可包含受保护条目；不能据此认为整个数据目录已清空。`partial` 表示未完整扫描、有待继续的删除或执行失败；`cancelled` 表示接收取消。CLI 对应退出码 0 / 3 / 130；参数错误为 2，启动清理前的锁或存储错误为 4。

记录与日志格式保持 v4，运行绑定升级为 s4.2。旧版终态 v4 日志可读取、导出和清理；旧版未完成任务仍需对应旧运行时续跑。对旧日志省略的新配置字段不补写。实际旧日志兼容证据见 [本轮验证报告](validation-s4.2.md)。

真实网站反反爬、Windows / ARM64 / macOS 和两小时 / 200 页长时验收仍未完成；完整 v0.1 尚未发布。采集、清理和恢复均在本机执行，没有增加云服务器或付费服务依赖。
