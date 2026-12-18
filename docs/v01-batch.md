# 多来源批量采集

每个来源保留独立 run_id、公开事件序列、SQLite 写者及恢复预算。一个批次可包含 1 至 16 个不同 source_id 的完整来源和请求。所有参数在首个运行前做结构校验，凭据和浏览器仍由各运行检查。SDK 返回有界异步流，每个来源最多有一个已读未交付事件。CLI 输出相同的 source_id 和 event 包装对象。单来源 collect 接口及输出不变。

每个任务只接受 `source` 和 `request`。SDK 按数组长度和索引读取 1 至 16 个任务，拒绝缺项，不调用数组自定义的迭代器。批次预算写在 `collectMany` 的 `options.limits` 或 CLI 批次文件顶层的 `limits`。单来源预算写在 `source.limits`。把 `limits` 直接放在某个任务上、把 `max_total_attempts` 放在 SDK 选项顶层或传入未知选项，都会使整个批次在首个请求前返回 `CONFIG_INVALID`。

SDK 的任务数组索引、任务的 `source` 和 `request`、批次选项、批次预算和 `source.limits` 中的字段都须是对象自身可枚举的数据属性。首次迭代时，SDK 先复制所有来源的预算和[留存设置](v01-retention.md#sdk-参数)，再逐项解析来源和请求。即使多项任务共用一个 `limits` 或 `evidence` 对象，解析第一项时发生的修改也不会让后续任务多发请求或额外保存正文。

使用 SDK 时，请把来自原型、不可枚举属性或 getter 的来源预算改为普通对象字段。例如，直接传入 `limits: { max_total_attempts: 1 }`。公开的 `sourceSchema` 和 `validateConfig` 同样检查这些字段。省略字段仍使用原有默认值，JSON 文件格式不变。

```js
import { collectMany } from 'web-collector-core';
const jobs = [{ source: sourceA, request: requestA }, { source: sourceB, request: requestB }];
for await (const { source_id, event } of collectMany(jobs, {
  data_dir, browser_manifest,
  limits: { concurrency: 4, per_origin_concurrency: 1, max_browsers: 2, max_total_attempts: 300 },
})) {
  console.log(source_id, event.run_id, event.seq, event.type);
}
```

CLI 用 `node dist/cli/index.js batch --jobs /absolute/batch.json --data-dir /absolute/data --browser-manifest /absolute/manifest.json`。批次文件格式为 `{"jobs":[{"source":{},"request":{}}],"limits":{"concurrency":4}}`，两个空对象分别替换成完整来源和请求。纯 HTTP 可省略浏览器清单。CLI 对多项退出码按 130、4、5、3、0 的优先级汇总。处理异常仍按单来源错误规则退出。

## 预算与恢复

- 每个来源一次执行一个页面请求。批次默认同时执行最多 4 个逻辑尝试，每次重试或更换后端重新排队。先到的合格请求先执行，退避阶段释放尝试名额。为覆盖重定向与页面资源，在整个尝试期间按声明的主机名并集预留，端口不同也会保守串行。单次浏览器尝试内部的子资源另受单页预算限制。
- 同一 origin 的调度间隔取重叠配置中的较长值，单来源仍执行自己的 robots 策略和持久化节流。即使 `per_origin_concurrency` 大于 1，批次内的 HTTP 请求也要在交给客户端前复查间隔。若准备 Cookie 或连接期间有同源请求发出，会等到间隔满足并重新读取 Cookie。等待计入运行总时限，不消耗 HTTP 传输时限。调度间隔约束的是客户端发送时间，服务端到达时间还受网络影响。
- HTTP 后端收到 429 响应头时立即共享冷却期限。同一批次内主机范围重叠的来源会在发送前复查期限。已开始尝试、仍在等待发送的来源也会暂停，此时该次尝试计入预算，未发送的请求不增加 `network_requests`。已经发出的请求不能撤回。
- 限流会唤醒同批次内主机范围重叠、仍在等待执行名额、最小间隔或重试时间的任务。多个重叠期限取最晚值。即使最后一次允许的尝试收到 429，处于冷却期的待派发来源也会暂停，按各自的 run_id 恢复。不同来源的初始化完成顺序可能与输入顺序不同。
- 准备暂停时，来源在写完快照后和 SQLite 提交前复查共享冷却期限。例如，两个同主机请求分别收到 0 秒和 90 秒的 `Retry-After`，若较长期限在第一次暂停提交前到达，两个任务都要等到较晚的 `not_before`。提前恢复只会再次暂停。提交后到达的响应不会改写已提交的摘要。
- 浏览器名额按实际可能使用的引擎实例数预留到整个运行关闭，操作系统渲染及辅助子进程另行统计。auto 含两个浏览器后端时需预留 2 个名额。HTTP 来源不占浏览器名额。资源预算不足以启动某个来源时拒绝该批。
- 批次总尝试上限是该次调用内的共享限制，单来源的 max_total_attempts、时间、页数、大小等仍分别生效。不同进程和独立批次之间不共享内存队列。各来源暂停或崩溃后按 run_id 分别 resume，保留来源预算。批次本身没有持久化 ID。
- 取得并发名额时先预留一次额度。写入 `attempt_started` 前会复查停止信号、运行时间和共享冷却期限，SQLite 提交该事件后才正式扣次。若在提交前超时、暂停、取消或回滚，预留额度释放。例如，来源 A 等待写入时，同主机的 B 收到 429。若此时仍在冷却，A 会暂停，其他主机的来源 C 可以使用释放的额度。若 A 已提交 `attempt_started`，即使还没发出网络请求，也保留这次计数。派生日志写入失败同样不会撤销已提交的计数。
- Python 示例按整个批次统计 `attempt_started`。批次 `max_total_attempts` 默认为 300。超出额度时立即报错。不同来源的事件可能交错，示例会等所有来源结束后再核对批次额度是否确实耗尽。单个来源可以先达到自己的上限。
- 当来源的 `max_total_attempts` 正好用完，已完成的页照常计数。尚未开始的页仍计入 `pending_pages`，不会产生尝试次数为零的失败页。若此时还有待执行页面，运行通常以 `coverage=capped`、`stop_reason=max_total_attempts` 结束。暂停、取消和优先级更高的限制仍按既有规则处理。队列已清空时，恰好用完额度不会单独造成失败。
- 批次共享额度拒绝下一次尝试时，该来源保留待执行页面，在运行级别报告 `BUDGET_EXCEEDED`。此前已经发生的尝试和错误仍可从事件中查看。终态中 `pending_pages` 表示未覆盖页数，是否允许恢复请看 `resumable`。已有成功页的来源返回 `partial`，没有成功页的来源返回 `failed`。
- 等待批次名额计入来源的 `run_timeout_ms`。某页在首次尝试前用完运行时间时，该页仍计入 `pending_pages`，不会产生 `page_result`，也不增加 `failed_pages`。运行以 `stop_reason=run_timeout`、`coverage=capped` 结束，错误在运行级别报告。已开始的尝试仍按实际结果计数。
- 要暂停整个批次，请触发 `pause_signal` 并继续读取各来源的结束事件。若此时直接退出迭代，批次会取消仍在运行的来源。已经提交的结束状态保持不变。
- 当消费者退出、内部异常或中断时，统一取消并等待活动流释放。提前退出迭代时也需处理清理错误。普通释放异常可能返回 `INTERNAL_ERROR`，存储失败优先返回 `STORAGE_ERROR`。按各来源的 `run_id` 检查是否已结束或可恢复，详见[运行说明](v01-operations.md)。
- 普通页面失败按来源汇总。通过 `run_id` 和 `seq` 核对各来源，不能把多个运行的 `seq` 拼成一条流水号。版本 0.1.0-s54.2 仍保留 v4 终态读回，旧暂停任务使用原版本恢复。

## 同一进程内多次运行

每次采集或恢复都使用独立的调度器存储缓存。结束时，SDK 销毁采集器，注销本次请求队列的 `migrating` 回调，关闭存储后再清空本次缓存。进程内的其他队列仍能接收迁移事件。请保留进程共享的监听器和缓存。

在 GX10 上同时启动 16 个来源时，Node 仍可能提示 `SIGINT` 监听器超过默认数量。三批测试中，该计数在每批结束后都回到了初始值。单进程串行运行 160 次后，未观察到遗留的队列或迁移监听器，仍能观察到第一次运行的一个键值存储对象。详见[复核记录](review-pr3-pr20.md)。

需要隔离各批次的进程内状态时，可让每批使用独立的 CLI 子进程，等待退出后再启动下一批。保存数据目录和各来源的运行 ID，后续仍可按来源恢复。
