# 多来源批量采集

每个来源保留独立 run_id、公开事件序列、SQLite 写者及恢复预算。一个批次可包含 1 至 16 个不同 source_id 的完整来源和请求。所有参数在首个运行前做结构校验，凭据和浏览器仍由各运行检查。SDK 返回有界异步流，每个来源最多有一个已读未交付事件。CLI 输出相同的 source_id 和 event 包装对象。单来源 collect 接口及输出不变。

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
- 同一 origin 的调度间隔取重叠配置中的较长值，单来源仍执行自己的 robots 策略和持久化节流。收到 429 后同批次尚未派发、主机范围重叠的来源也会暂停，保存冷却期限。已经派发的请求不能撤回。
- 浏览器名额按实际可能使用的引擎实例数预留到整个运行关闭，操作系统渲染及辅助子进程另行统计。auto 含两个浏览器后端时需预留 2 个名额。HTTP 来源不占浏览器名额。资源预算不足以启动某个来源时拒绝该批。
- 批次总尝试上限是该次调用内的共享限制，单来源的 max_total_attempts、时间、页数、大小等仍分别生效。不同进程和独立批次之间不共享内存队列。各来源暂停或崩溃后按 run_id 分别 resume，保留来源预算。批次本身没有持久化 ID。
- 当消费者退出、内部异常或中断时，统一取消并等待活动流释放。普通页面失败按来源汇总。通过 run_id 和 seq 核对各来源，不能把多个运行的 seq 拼成一条流水号。版本 0.1.0-s54 仍保留 v4 终态读回，旧暂停任务使用原版本恢复。
