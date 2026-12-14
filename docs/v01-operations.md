# v0.1 本地安装与复验

## 从干净检出安装

使用 Node 24、npm、Python 3 和适用于本机的原生依赖。以下命令只在当前项目目录安装 npm 包。浏览器安装需要 unzip、对应系统库和用户单独指定的缓存。选择具有足够空间的本地目录，避开源码及公共仓库。可先阅读 [README](../README.md) 和 [依赖清单](evidence/s55-dependencies.json)。

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm rebuild better-sqlite3
npm run build
node scripts/install-browsers.mjs --cache-dir /absolute/browsers
export COLLECTOR_TEST_BROWSER_MANIFEST=/absolute/browsers/manifest.json
node dist/cli/index.js doctor --browser-manifest "$COLLECTOR_TEST_BROWSER_MANIFEST" --data-dir /absolute/data
```

安装器支持显式传入 `--archive-dir /absolute/archives` 使用已下载且摘要匹配的归档。仅在安装步骤下载，运行时不自动下载或退回云服务。缓存目录及其父目录应由可信用户控制。不能把浏览器可执行文件改名冒充已校验版本。目前浏览器锁为 Linux x64。Windows、ARM64 和 macOS 还需实际构建清单、平台原生模块和实机验证。

### GX10 ARM64 核心复验

进入本机的项目独立环境，在仓库根目录核对 Node.js 与 `.nvmrc` 一致，确认 `python3` 可用。在干净检出上运行以下命令，已有锁定依赖时可省略第一行。

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm run check
env -u COLLECTOR_TEST_BROWSER_MANIFEST node scripts/verify-package.mjs
node scripts/verify-readonly.mjs
node scripts/verify-dependencies.mjs
```

测试需要在本机回环地址监听临时端口。独立安装会在临时目录安装受测包及依赖。此处明确只验证非浏览器路径，统计时分开记录核心用例、Schema 和独立安装结果。浏览器仍需对应平台的构建锁和实际启动验证。

## 调用与升级

同一个 JSON 对象内的字段名必须唯一。比如 `"id"` 和 `"\u0069d"` 解码后同名，即使值相同也会被拒绝。不同对象可以各自使用 `"id"`。CLI 读取来源、请求、批次或清理目标时发现重复字段，会在执行前报告 `CONFIG_INVALID`。内置 JSON 提取器和分页规则遇到这种响应会报告 `PARSE_ERROR`，该页不会提交记录或派发下一页。SDK 收到已解析的对象时无法找回调用方解析时覆盖的值，请在读取原始文本时检查。

如果本地会话文件中有重复字段或过期时间会因数字转换而改变，打开会话和 `prune` 都会报错并保留文件。恢复、导出或清理遇到含有歧义的运行日志也会停止处理该任务。请保留原文件并核对备份，避免用只保留最后一个字段的工具覆盖原始数据。

内置 JSON 提取器将超出安全整数范围或经 JavaScript 数字往返后改变十进制数值的有限数字按原文保存为字符串。比如 `9007199254740993`、`0.10000000000000001`、`1e-999`，包括嵌套字段和分页游标。`0.1200e1` 仍是数值 `1.2`，溢出为无穷大的数字会触发 `PARSE_ERROR`。历史记录中已经丢失的位数只能通过原始数据恢复。

`json_cursor` 只更新指定的查询参数，保留其他字段的顺序、重复项和编码。参数有多个同名值时，将它们合并到首次出现的位置。当前地址只有一个游标且解码后与返回值相同，采集器会报告 `pagination_loop` 并停止这条分页链。含未配对 UTF-16 代理项的游标会触发 `CONTENT_INVALID`。

如果 A 和 B 都已入队，A 的下一页指向 B，采集器会记一次 `duplicates` 并保留这条分页关系。若 B 的下一页指回 A，闭环的一步只计入 `pagination_loops`。两页均有效且没有其他限制时，记录照常保留，结果为 `partial`、`capped`、`pagination_loop`，CLI 退出码为 3。不同分页链汇入同一页、普通详情链接互相引用都不会单独触发该结果。

分页关系随页面结果在同一个 SQLite 事务中提交。恢复时会用已入队页面的请求键和重定向后的地址重建分页链。旧版 v4 日志仍可读取，但过去只计入重复次数、未保存目标的关系无法还原。若要重新判断这类历史任务的分页覆盖情况，请保留原日志并重新采集。

RSS 条目中的 `guid` 和 `link` 各最多一个。Atom 订阅源及条目各自只接受一个 Atom `id`，条目只能有一个 `content`。指定 `src` 的正文不能同时带有内联内容。上述歧义会导致整页返回 `CONTENT_INVALID`。Atom 的多个候选链接仍按原规则选择，多个作者和分类仍可保留。重复 XML 属性、大小写错误的实体引用或根元素外的 CDATA 会导致 `PARSE_ERROR`。同页在错误之前出现的条目也不会提交。

嵌套文本只在完整字段的首尾去除空白。若此前子元素边界的空格被丢弃，重新采集时该字段的内容摘要可能改变。使用自动身份时，恢复、导出及终态清理会逐一核对映射出的 `id` 与 `source_record_id`，包括字段改名、同一字段映射多次及空值。未映射 `id` 时无法从正文还原该值。显式配置 `id_field` 时以所选字段为准。

CLI 配置文件中有损的数值会导致 `CONFIG_INVALID`，防止保留天数下溢为零或发错请求。SDK 和 CLI 均拒绝 POST 参数和插件选项中的不安全整数。SDK 收到的普通 JavaScript 数字可能在调用前就已舍入，需精确表示的编号请从源头使用字符串。插件自行解析时也应直接传递原始字符串。

旧版插件若遗漏了与对象原型方法同名的必填字段（例如 `toString`），旧摘要可能仍显示成功。新版读取摘要会保留原状态，导出时逐条核验会返回 `STORAGE_ERROR`，清理预览会保护该任务。请保留原始数据，核查必填映射并由插件显式返回字段，再启动新任务。详见[插件输入校验](usage-s4.md#当前开发版的输入校验)。

`collect` 和 `resume` 拒绝未知选项。单来源预算应写入 `source.limits`，恢复时继续使用已冻结的预算。批量调用的共享预算仍使用 `collectMany` 的 `options.limits`。

`collect`、`resume` 和 `collectMany` 的 `signal`、`pause_signal` 可省略。显式传入时请使用 `AbortController.signal`，传入 `null`、布尔值或普通对象会在启动前返回 `CONFIG_INVALID`。

CLI 采集期间，`SIGINT` 请求暂停，`SIGTERM` 请求取消。运行结果一旦提交，后到的信号不会改写它。正常交付暂停摘要时退出码为 5。输出断管时退出码为 130，即使丢失的只有最后一行。遇到 130 时，请用 `inspect --run-id ID --data-dir DIR` 查看已保存的状态，确认可以恢复后再调用 `resume`。

接收端读取较慢时，CLI 会等待已接受的写入完成。收到停止信号后，如果收尾时仍有小量输出等待写入，CLI 最多再等 1 秒。期间恢复读取会保留原退出码，持续堵塞则退出 130。已经在等待 `drain` 的写入被停止信号打断时，CLI 仍会在迭代器收尾后直接退出 130。

从 `0.1.0-s54.1` 起，CLI 拒绝重复或空白选项值，数值选项只接受十进制整数。完整清理时省略 `--run-id` 会检查所有运行。按单个运行清理前先核对 ID，保留天数为 0 时要显式写出 `--retain-days 0`。

SDK 用 `planCleanup({ data_dir, run_ids: [runId] })` 预览，用 `executeCleanup` 执行。两者只接受 `data_dir`、`run_ids`、`retain_days`、`max_entries` 和 `signal`。省略 `run_ids` 会检查全部运行。误写为 `run_id`、传空数组或混入 `dry_run` 等未知字段会返回 `CONFIG_INVALID`。每次调用各自读取一份参数，预览和执行之间仍需传入相同的选择范围。运行期间修改原数组不会扩大本次删除范围。

读取、恢复、导出、清理和按运行 ID 删除过期材料时，请原样传入程序返回的小写 UUID。格式不合法的选择参数会返回 `CONFIG_INVALID`。扫描目录时遇到不合法的运行 ID，会保护对应目录，继续检查其他任务。

`exportRun(runId, { data_dir, format, max_bytes, signal })` 必须指定数据目录和格式。格式为 `json`、`jsonl` 或 `csv`。`max_bytes` 可省略，默认 512 MiB。显式传入时必须是 1 至 1,099,511,627,776 的整数字节数。可选的 `signal` 必须是 `AbortSignal`。传入 `maxBytes`、`output_dir` 等未知字段或将上限设为 `null` 会在写文件前返回 `CONFIG_INVALID`。实际输出超出有效上限时返回 `BUDGET_EXCEEDED`。

导出在同步临时文件后，通过原句柄按最多 128 KiB 一块回读，核对长度及 SHA-256，再发布正式文件。大文件会多读一遍。校验阶段收到取消时停止发布，校验或读盘失败时报告 `STORAGE_ERROR`。创建正式硬链接后继续完成发布或故障回滚。收到报告后如需长期保存，请记录其摘要，后续移动或复制后可再次核对。

不要通过硬链接共享可写的 `run.sqlite`。任务锁只约束单个目录，新版发现日志有多个硬链接时拒绝恢复。请先停止所有写入，核对日志和备份，使用独立副本。写入快照、会话及清理回执时，若检测到临时路径被替换或目标文件已被其他写入者改动，程序停止发布。请保留异常文件并核查并发写入来源。

会话和导出使用运行日志打开时确定的数据根目录。导出开始后再修改格式或切换目录别名不会改变本次导出的去向。若首次初始化已提交且尚未产生事件或采集进度，恢复会先写入序号 1 的 `run_started`。已暂停的日志若丢失首条事件或其配置摘要不符，恢复会停止，请先保留现场并核对备份。

恢复、导出及完整清理会逐行核对 SQLite 事件与记录，并检查任务顺序、请求键、发现范围、深度、分页链、入队总数、尝试次数、页面结果、交付确认以及暂停或终态摘要。核对范围也包括尚未交付的记录、SQLite 写入序号、响应地址、来源 ID 与记录键。页面计数包含跨页重复项，同一记录键下的新内容会另存一条。已提交但尚未确认的记录可在恢复时补交。发现队列或记录缺失、确认标记与事件冲突或已用时间不一致时，恢复和导出返回 `STORAGE_ERROR`，清理保留该运行。请保留原目录并核对备份。检查耗时随日志大小增加，`inspect` 只读摘要，不能代替这项检查。

程序还会按事件顺序核对历次暂停。即使最后一份摘要正确，只要更早的页面计数、记录数、错误汇总、链接发现统计或输出位置与当时的进度矛盾，恢复和导出就会返回 `STORAGE_ERROR`，清理会保留该任务。若一整页已提交但只确认了部分记录，恢复会补交这一页尚未确认的内容，不会重新请求已提交的页面。

解读摘要时，先看事件类型、`status` 和 `resumable`，再看 `coverage` 和 `stop_reason`。例如，最后一页已经成功时，用户暂停与同批次的限流可能同时发生。在冷却期内恢复，任务可以报告 `coverage=complete`，仍会发出 `run_paused`，退出码为 5。若还有待处理页面，报告完整覆盖就与计数矛盾。即使事件和 SQLite 元数据写入了同一份错误摘要，恢复和导出也会拒绝。Python 示例只根据事件流中可见的计数、错误和停止原因检查这些关系。

若限流后只来得及提交运行警告，冷却期内提前恢复仍沿用这条警告。反复暂停不会增加计数，警告提交前中断也不会补写。出现 `run_resumed` 后，程序重新判断本轮运行警告，保留已提交的页面错误。批次总尝试次数用尽的警告带有 `stage=batch`，不能把这次停止误记为单页预算耗尽。若旧日志已经写入相互矛盾的警告和摘要，程序会保护原件，不会自动改写历史。

成功页必须有通过校验的尝试、2xx 响应和对应的最终地址。单个来源先交付该页的新记录，再报告页面结果。正常结束时，已提交的页面与记录都应有对应的交付事件。进程中断、暂停或取消时可能仍有未交付的数据。只有可恢复任务能在下次运行时补交。

Python 示例要求使用完整选项名，每项只能传一次。它从单来源配置或批次文件读取预期来源，按来源核对运行 ID、事件序号、尝试和页面结果、记录归属、覆盖范围与退出码。新任务的尝试、成功页、失败页、记录和链接发现计数须与事件一致。跨页重复的记录可能只交付一次，因此不能直接把各页的记录数相加作为总数。

恢复时不要传入 `--request`，该任务使用原先冻结的请求。恢复只交付增量事件，终态累计数可以大于本次交付数。恢复事件后可能先收到上次已提交页面的记录或页面结果，无需再次请求该页面。

单来源 SDK 在补交记录或页面结果时，直接 `break` 或调用 `return()` 会取消运行。若先发出暂停信号再退出，运行会暂停。显式取消在结束事务提交前可以覆盖暂停。退出 `collectMany` 时，批次会取消仍在运行的来源，包括已写入预算警告但还没交付警告的来源。已提交的终态不会改变。

若运行时间先耗尽，随后才请求暂停并退出，超时仍然生效。对于已提交的页面，程序会先补齐该页的记录事件和页面结果，再写入适用的警告和终态。此时事件日志可能包含调用方未收到的整段记录。请等待迭代器关闭并处理可能的 `STORAGE_ERROR`，再用原 `run_id` 检查实际状态。

每轮建立时间预算时开始计时。预算初始化期间读取历史耗时和写入预留时间也计入本轮耗时。若这两步已用完剩余时间，采集器会在打开 HTTP 会话前停止。请求发送前的预留写入若跨过截止时间，也会阻止该次请求。此时可能已经记入一次尝试，`network_requests` 只统计已获准发送的请求。清理和写入结果仍需时间，`run_timeout_ms` 不保证整个调用在该时刻返回。

结算耗时时，程序在同一笔 SQLite 事务中记录先于暂停生效的运行超时。即使最后一页已经提交，写警告或结束事件前中断，恢复后也会保留超时结果。页数超过上限时，结束原因仍优先显示 `max_pages`。显式取消在结束事务提交前依然有效。若单页错误已经计入 `BUDGET_EXCEEDED`，程序不会再发同名警告。

SQLite 一旦记下超时标记，即使进程在写入警告前中断，恢复时也能识别这次超时。若已写入的警告与超时标记冲突，恢复和导出会报告 `STORAGE_ERROR`。已提交的非取消超时终态必须包含预算错误计数，即使同名的单页错误已让程序省略重复警告。Python 示例在收到运行阶段的预算警告后，也会核对结束原因，保留暂停、显式取消和页数上限的优先级。

旧日志没有超时标记时，恢复会核对运行阶段（`stage=runtime`）的预算警告和累计耗时。若队列已空且缺少这条警告，仅凭耗时达到上限无法区分超时、预留时间和向上取整。此时程序沿用旧日志的页面结果。若还有可执行的页面，耗时已达上限就不会再发起请求。

若要暂停并保留整段输出，请在请求暂停后继续读取，直到收到 `run_paused` 并且迭代结束。提前退出时，SQLite 可能已确认调用方还没读到的记录。在一页 1,000 条记录的测试中，调用方收到 137 条后请求暂停并退出，SQLite 已确认 138 条，恢复时从第 139 条起补交 862 条。另一次在 SQLite 刚确认 137 条时强制终止进程，恢复时补交了 863 条。若在第 137 条请求暂停并继续读到结束，当次就能收到全部 1,000 条。需要完整结果时，请用原 `run_id` 执行 `export` 并核对导出条数。

Python 示例每收到一条已验证的记录就写出一行 JSON，非 ASCII 字符使用 JSON 转义，解析后保留原文。正常结束时标准错误的最后一行是经核对的摘要。发现较晚的事件缺失时，程序无法撤回已输出的记录。调用方应在进程结束后检查退出码并核对摘要，再决定是否接受整批结果。

在 POSIX 系统上，可以向 Python 进程发送 `SIGINT` 请求暂停，或发送 `SIGTERM` 请求取消。Python 会把信号转交给采集进程并继续读取结果。暂停成功时退出 5，使用摘要中的 `run_id` 续跑。取消时退出 130。已提交的任务结果不会被后到的信号改写。

在 POSIX 系统上，写入循环每次最多等待 100 毫秒就会再次检查停止请求。检测到停止请求后，当前记录有 1 秒的写入时限。正常慢读没有这个时限。接收端关闭或写入超时会导致 Python 退出 130，其他写入错误返回 4。写出失败后，Python 会给采集进程 5 秒收尾，超时后终止仍未退出的子进程。此时不会打印成功摘要，最后一行可能不完整，请检查本地任务并从导出文件核对记录。

使用 [HTTP 方法和凭据](v01-http.md)、[批量采集](v01-batch.md)、[会话与留存](v01-retention.md)、[适配器与版本](usage-s4.md)。Python 消费器通过本地子进程读取 CLI，无需安装 Python 包。以下两种模式分别按一个运行和一组来源核对事件序列与退出码。带授权的单一接口按需添加 `--credentials /absolute/grant.json`。含浏览器的批次还需提供 `--browser-manifest`。

```bash
python3 examples/python-consumer.py --source /absolute/source.json --request /absolute/request.json --data-dir /absolute/data
python3 examples/python-consumer.py --jobs /absolute/jobs.json --data-dir /absolute/data
```

升级时保留旧程序、锁文件和对应浏览器目录。先停止写入，备份完整数据根目录，用副本验证 inspect、export 和恢复。旧版已暂停任务仍用原版本完成，不能手改 SQLite 绑定。新的安装和数据目录分开，用 doctor 检查新版本，再开始新任务。卸载时只移除明确属于本项目的程序副本与独占缓存。不要默认删除数据根目录。先使用 prune 或 [cleanup](usage-s4.2.md) 预览，再确认执行。npm 包为私有开发状态，仅本地打包。

## 完整复验

```bash
npm run check
npm run test:browsers
npm run verify:package
node scripts/verify-readonly.mjs
node scripts/verify-dependencies.mjs
node scripts/verify-architecture.mjs /absolute/built-rf4
node docs/evidence/refactor-compatibility.mjs /absolute/built-rf4
```

verify-readonly 使用普通 Linux 用户在独立临时目录验证真实的写入拒绝。先要求系统返回 EACCES，再核对 doctor、采集错误、原文件及请求计数。特权用户若仍能写入，检查失败。另在核心回归中注入 EROFS 与写入一个字节后的 ENOSPC，验证第二页存储故障前后的恢复。无需填满实际磁盘。

应使用同一份浏览器清单，核实独立包报告实际包含两个真实浏览器分支。架构对照为已构建的 RF4 主干提交 972bdee2e6651ae9901317528ec282e23beeb612。其他旧版本可分别作为兼容脚本参数。许可证检查记录锁定版本声明、可见许可和 NOTICE 文件摘要、未安装可选依赖及外部浏览器归档摘要。ua-parser-js 2.0.11 由 camoufox-js 引入，声明为 AGPL-3.0-or-later。另列 MPL 和 CC-BY 条目。清单仅核对本地材料，未做再分发授权结论，未捆绑浏览器或依赖副本，未公开发布。

架构脚本逐字节比较 50 个未修订的 RF4 测试文件。另对两份时序测试 `collector.test.mjs`、`review-finalization.test.mjs` 和两份清理测试 `cleanup.test.mjs`、`cleanup-execute.test.mjs` 分别核对 RF4 与当前版本的 SHA-256。清理测试模拟过期时同步调整两份完成时间。任何一侧的文件内容与登记值不符都会失败。

## 联网观察与长时测试

下面两项需要 Python 3 和 psutil，可用独立测试虚拟环境。项目运行时不依赖 psutil。两者均在本机启动回环测试站，需先导出浏览器清单。脚本只写标准输出，报告另存到仓库外。

```bash
python3 scripts/network-audit.py
python3 scripts/observe-stability.py --smoke
python3 scripts/observe-stability.py > /absolute/stability.ndjson
node scripts/verify-stability.mjs /absolute/stability.ndjson
node tests/diagnostics/stability.mjs /absolute/stability.ndjson
```

联网观察清空厂商凭据及代理环境，抽样采集本次进程树的已连接套接字目的地，不记录报文。区分已退出进程与仍存活但不可检查的进程。抽查无法排除采样间隙的短连接与未连接 UDP。长时验收必须去掉 --smoke 并核对完成记录、退出码、测试输入摘要、每轮各后端结果、资源曲线与释放。每 0.5 秒抽样，CPU 按单个逻辑核 100% 计，峰值 RSS 为同一采样时刻进程树 RSS 之和，可能重复计入共享页。每轮 12 页，各模式 4 页，达到两小时且至少 200 页后结束当前完整轮。每轮核验事件序列、页面数量、正文、内容哈希、磁盘记录与读回摘要。

最后两条命令从仓库根目录执行。第一条用当前编译结果复算原始输入摘要，检查观测窗口、各轮数据、时长和进程回收，再输出资源趋势。第二条先验证同一真机记录，再逐项破坏内存副本，确认错误报告会被拒绝。也可以将参数改为 `docs/evidence/s57-stability.ndjson` 来复核归档。使用记录对应的提交和全新编译目录，避免把遗留的 JS 文件算入输入摘要。结构核对通过后仍需审查资源趋势、环境和运行来源。

若联网观察出现 denied_live，保留该次结果并检查是否有短时子进程退出或平台权限限制。不能把无法读取的样本记为零外连。独立重测时保留每轮退出码与原报告，观察进程之外可补充本机网卡收发计数。详见[本次失败与复验](evidence/s57-network.json)。

## 真实来源

仅在确认练习站持续允许测试、所在地及使用范围获准时运行，保留 robots、TLS、预算和来源边界。报告路径必须是未使用的私有文件路径。完整报告留在本机，入库前只摘录脱敏统计。脚本任何样本未通过都会返回非零，须同时查看传输、权限和内容判定。真实场景按照[需求第 6.4 节](requirements-v0.1.md)单独核对。

```bash
node scripts/verify-real-sources.mjs --data-dir /absolute/real-data --browser-manifest "$COLLECTOR_TEST_BROWSER_MANIFEST" --report /absolute/new-report.json
```

### 本机代理对照诊断

若上述命令在 dns 阶段失败，可从已编译的 Linux x64 源码检出目录做独立对照。仅在练习站仍明确允许测试且本机代理受信任时使用。诊断脚本只认显式开关和环境中的 HTTPS_PROXY，接受无凭据的 `http://127.0.0.1:端口`。没有通用目标参数。不会修改系统证书库或复用个人浏览器配置。

```bash
node scripts/diagnose-practice-proxy.mjs --use-https-proxy \
  --browser-manifest "$COLLECTOR_TEST_BROWSER_MANIFEST" --report /absolute/new-probe.json
```

若受信任的本机代理需要额外 CA，且 Node 已通过 NODE_EXTRA_CA_CERTS 加载单个经过核实的根证书，可追加 `--use-node-extra-ca`。需要本机 certutil。它将该公开证书导入测试专用的临时 NSS 数据库，退出时清除临时配置。Impit 使用自身的证书信任设置。不要关闭 TLS 校验，勿在命令行传入代理凭据。

脚本校验 robots.txt、首页标题和练习链接，检查动态页 JSON 与实际渲染的名称。挑战页只观察首次响应，按引擎交替做三组对照，不与验证控件交互。退出 1 表示有样本缺少有效内容，退出 2 表示配置、预检或写入失败。使用新的私有输出路径。报告只包含状态、版本、耗时等统计。即使网络诊断退出 0，仍须单独执行正式验收。

采集器的内部代理用于来源与地址范围校验。运行 collect 时设置 HTTPS_PROXY 不会自动接入上游代理。若本机无法解析目标地址，独立诊断成功也不能改变采集器的 DNS 结果。详见[本次对照](v01-validation.md#本机代理对照)。
