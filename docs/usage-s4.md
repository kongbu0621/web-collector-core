# S4.0 本地来源适配插件

开发版 `0.1.0-s4.0`，2026-12-11（Asia/Shanghai）。新增来源现在可以只添加本地适配模块和注册清单，复用核心的采集、分页、预算、提交、恢复和导出。全部本地运行，没有新增收费服务、云端执行或 AI 依赖。完整 v0.1 仍在开发。

## 可运行示例

```bash
npm run check
npm run demo:adapter
```

需要 Node 24；依赖位于项目 node_modules，构建进入 dist，无需 Python venv。本示例不安装浏览器、不访问外网：临时启动本地来源，JSON 列表发现下一页与 HTML 详情，产出两条记录，再导出 JSON。可用 `node examples/local-adapter-demo.mjs /absolute/collector-data` 指定独立数据目录。

源码是 [mixed-pages.mjs](../examples/adapters/mixed-pages.mjs)，完整调用在 [local-adapter-demo.mjs](../examples/local-adapter-demo.mjs)。演示打印的临时端口随服务关闭失效，不能将其作为长期来源入口。

## 显式注册

清单为 schema_version=1 的 JSON；CLI `--adapters` 或 SDK `loadAdapterRegistry()` 必须收到绝对路径。模块名相对于清单所在目录，必须是目录内的 `.mjs` 文件；不接受目录外路径、越界符号链接、错误 SHA-256 或重复 id/version。清单与每个模块各不超过 1 MiB，最多注册 32 项，每项最多 1000 个默认入口。

```json
{
  "schema_version": "1",
  "adapters": [{
    "id": "mixed-pages",
    "version": "1.0.0",
    "module": "mixed-pages.mjs",
    "sha256": "替换为该文件原始字节的64位小写SHA-256",
    "seed_urls": ["https://example.com/list"]
  }]
}
```

以上哈希是占位说明，必须替换。可在文件目录运行：

```bash
node --input-type=module -e "import {readFileSync} from 'node:fs'; import {createHash} from 'node:crypto'; console.log(createHash('sha256').update(readFileSync('mixed-pages.mjs')).digest('hex'));"
```

加载清单只读取和校验，不执行模块。代码快照在注册时固定；之后修改磁盘文件不影响已加载注册表，新加载会重新验证。哈希用于固定内容，不能证明代码来自可信作者。

来源配置只引用插件，不包含代码路径或脚本字符串：

```json
{
  "schema_version": "4",
  "source_id": "my-source",
  "allowed_hosts": ["example.com"],
  "mode": "http",
  "extraction": {
    "adapter": "plugin",
    "id": "mixed-pages",
    "version": "1.0.0",
    "options": {"title_prefix": ""},
    "required_fields": ["title"]
  },
  "discovery": {"include_path_prefixes": ["/list", "/detail/"]},
  "limits": {"adapter_timeout_ms": 5000, "max_adapter_output_bytes": 4194304}
}
```

`options` 为有界纯 JSON，最大 1 MiB 的结构计数预算、48 层深度、200000 个值节点；不接受循环、getter、函数、非有限数或自定义原型。CLI 整份输入文件另有 1 MiB 限制。不要把密钥放在 options 中，它随冻结配置保存在本地。

## 适配合同

模块默认导出 `api_version:'1'`、id、version 和 `parse(context)`。元数据必须与注册项一致；parse 可同步或返回 Promise。模块须自包含，不引用相对文件、npm 包、Node 内置模块或远程模块；普通静态/动态 import 均受加载钩子限制。可提前将纯解析代码打包成一个 .mjs，整份文件纳入哈希。

| 输入 | 内容 |
| --- | --- |
| context.page | 已获取/渲染的 url、status、media_type、text；没有浏览器句柄、Cookie 或请求头 |
| context.options | 来源配置中的只读 JSON 参数 |
| context.limits | max_records_per_page、max_links_per_page |
| context.extract(rule) | 复用 HTML、JSON 或 RSS/Atom 内置提取；不能递归调用插件 |

```js
export default {
  api_version: '1', id: 'my-adapter', version: '1',
  parse({extract}) {
    const records = extract({
      adapter: 'html', fields: {title: {selector: 'h1'}},
      required_fields: ['title']
    });
    return {api_version:'1', validation:'valid', records, links:[]};
  }
};
```

结果的 `records` 是 `{id: string | finite number | null, payload: object}` 数组；`links` 是 `{url:string, kind:'next'|'link'}` 数组。非空结果必须声明 valid；空记录必须显式声明 valid_empty，可以继续提供列表分页链接。错误声明、额外顶层字段或不可序列化值使整页失败。模块抛出的错误不原样进入事件。

内置 helper 返回来源身份；没有来源身份时提供由核心原有 URL/位置规则生成的稳定键。自行输出 id=null 时，核心按最终页面 URL + 记录位置回退。超出 JavaScript 安全整数范围的数字 ID 会被拒绝，长编号应由插件以字符串提供。id=0 保留为 "0"；同页重复身份（包括 1 与 "1"）失败。稳定身份应由来源数据决定，不用随机数或当前时间。

核心生成 run_id、record_key、content_hash、collected_at 等统一字段；插件不能伪造这些顶层元数据。`required_fields` 和每页记录预算仍由核心检查，整页所有记录及发现链接在同一日志事务中提交。payload 内的业务文本仍是不可信内容，展示方须正确转义。

发现链接相对于最终 page.url 解析；插件若需要 HTML base 语义，应自行返回解析后的候选 URL。核心检查协议、主机、凭据参数、fragment 和 include_path_prefixes，并执行深度、页数、队列、每页链接与循环限制。未配置 discovery 时默认允许来源范围内的所有路径。插件来源不能同时配置内置 link_selectors、next_selector 或 JSON 游标规则。

下一页候选优先消费链接预算，多个不同下一页候选使整页失败。被拒绝/截断的分页会留下计数并报告不完整覆盖，不伪装完成。插件接收页面前，核心已经检查 HTTP 状态和挑战页，插件不能将 401、429 或已识别挑战页改判为有效记录。

### 当前开发版的输入校验

- `required_fields` 要求字段存在于记录自身。比如要求 `toString` 时，空对象不合格，显式提供的 `0` 或 `false` 有效。
- 自行构造的插件记录中，嵌套对象或数组中的不安全整数也会使整页返回 `CONTENT_INVALID`。需要原始位数时请直接提取字符串，或者使用 `context.extract` 的内置 JSON 提取器。
- `context.extract` 负责解析已有页面。启用截图留存后也可以调用它。实际留存仍由原运行的证据策略控制。auto 选择 HTTP 且没有截图时，`png` 标记为 `not_applicable`，可按配置留存正文。
- 同一页多次返回完全相同的 `next` 地址只占一个链接名额。多个不同的 `next` 地址仍会使整页失败。普通链接继续按输入顺序计入检查预算。

## 调用与恢复

```bash
node dist/cli/index.js validate --source /absolute/source.json --adapters /absolute/adapters.json
node dist/cli/index.js collect --source /absolute/source.json --adapters /absolute/adapters.json --data-dir /absolute/collector-data
node dist/cli/index.js resume --run-id RUN_ID --adapters /absolute/adapters.json --data-dir /absolute/collector-data
python3 examples/python-consumer.py --source /absolute/source.json --adapters /absolute/adapters.json --data-dir /absolute/collector-data
```

可另加 `--request /absolute/request.json` 覆盖默认入口；不提供 request 时，所选注册项必须有 seed_urls。所有入口仍通过普通来源范围和种子预算校验。validate 检查配置、注册及提供的入口，不执行插件、不访问站点，不能证明 parse 一定成功。

```ts
import {collect, loadAdapterRegistry} from 'web-collector-core';
const adapter_registry = await loadAdapterRegistry('/absolute/adapters.json');
for await (const event of collect(undefined, {source, data_dir, adapter_registry})) {
  // 消费与内置适配器相同的 v4 事件。
}
```

插件适用于 http、browser、stealth 和 auto。浏览器安装、browser 配置与既有会话策略不变；受控点击/滚动仍在来源 browser.actions 中配置，parse 不直接控制浏览器。内置 helper 的 CONTENT_INVALID 可触发既有 auto 升级，BUDGET_EXCEEDED 保留；其他模块/合同错误为 PARSE_ERROR，插件超时为不可重试 TIMEOUT。

冻结配置包含所选插件的 API、id、版本、代码哈希、默认入口哈希。resume 要求再次显式提供注册表，且上述内容完全一致；拒绝发生在网络请求和事件追加之前。清单位置不参与绑定，相同文件可迁移目录；不自动从运行目录执行代码。inspect、export 和 cleanup 预览无需加载插件。

## 执行边界

每页创建一个可终止的本地 Worker，避免同步死循环阻塞主线程；成功/失败后销毁，没有跨页可变模块状态。默认 5 秒超时（10–60000ms），同时服从整次运行剩余时间和暂停/取消信号。每页有模块启动开销，当前没有常驻插件池。

`adapter_timeout_ms` 从创建 Worker 前开始计算，包含启动、执行、消息交付和主线程对结果的校验。到达截止时间才收到或校验完的结果会被丢弃，返回不可重试的 `TIMEOUT`。创建 Worker 或注册监听器时若发生普通异常且时限已到，也按当前页超时处理。时限内的初始化异常仍按内部错误处理。主线程会等待已创建的 Worker 终止，终止耗时不会改变已选定的结果。

Worker 不继承环境变量或主进程 execArgv。标准输出与标准错误的内容都会丢弃，两条流合计最多 65,536 字节（64 KiB），包括换行符。超出限额时，本页返回不可重试的 `PARSE_ERROR`，不提交记录或链接。

Worker 在发送结果前等待两条流的排队写入完成，包括当前轮次的 `process.nextTick`、微任务、写入回调和 `drain` 回调追加的输出。即使第一次写入为空，回调写到另一条流的字节也计入总量。等待时间计入 `adapter_timeout_ms`。

在 `parse` 中使用 `cork()` 批量写入时，插件仍应自行调用 `uncork()`，尤其要在等待写入回调前解除缓存。`parse` 结束后，Worker 会解除剩余的缓存。若写入回调再次调用 `cork()`，Worker 会在下一轮事件循环继续排空该流。这也适用于另一条流调用了 `end(chunk)`、最后一段数据仍在排队的情况。日志工具若在 `stdout` 和 `stderr` 之间复用 `write` 或 `cork` 方法，Worker 会按实际接收调用的流排空队列，包括空写入触发的回调。

插件通常只需写入日志，仍打开的标准流由 Worker 退出时回收。框架不会在发送结果前主动调用 `end()`，插件应在 `parse` 返回前等待自身的异步任务完成，不能依赖框架触发 `finish` 回调或等待将来的定时器。如果插件主动调用 `end()`，Worker 会等待写入完成，回调追加到另一条流的字节同样计入总量。任一条流在写完前被 `destroy()` 中断，本页返回不可重试的 `PARSE_ERROR`，不提交记录或链接。正常 `finish` 后的销毁不影响结果。

结果 JSON 的大小单独计算，默认最多 4 MiB（可配 1B–16MiB），数组上限各 10000，另受来源每页记录和链接预算限制。结果 JSON 也执行上述深度、节点和纯数据检查。

**Worker 是故障隔离机制，不是恶意代码安全沙箱。** 使用者必须审核并信任模块。Node Worker 仍具有进程权限；导入钩子、环境清空和内存配置都不能阻止恶意作者绕过约束。插件合同禁止自行联网、读写文件、启动进程或探测宿主；这不是 OS 权限强制隔离。不加载网页提供的代码或未知第三方插件。资源限制为 V8 old generation 128 MiB、young generation 16 MiB、stack 4 MiB，不等于整个进程/浏览器的内存上限。参见 [Node Worker 文档](https://nodejs.org/docs/latest-v24.x/api/worker_threads.html)。

## 兼容及剩余范围

保留记录/日志 v4，新增 adapter-manifest、adapter-result 两类 Schema，run_started 新增可选 source_adapter（内置适配器为 null）；旧 s3.1/s3.2 元数据仍可读取。运行绑定升级 s4.0；旧版未完成任务须使用对应旧版续跑，不自动迁移。已有采集配置仍接受版本 1–4。

HTML/JSON 分页和导出见 [S3.1](usage-s3.1.md)，RSS/Atom 与只读清理预览见 [S3.2](usage-s3.2.md)。本页为 S4.0 阶段记录；后续 [S4.1](usage-s4.1.md) 已补齐本地 HTTPS 浏览器逐跳检查。实际清理、来源级留存、真实来源反反爬、Windows/ARM/macOS 和两小时/200 页稳定性验收仍未完成。独立的后端扩展接口与按页面动态动作合同也未新增；本轮完成的是来源解析/发现插件。
