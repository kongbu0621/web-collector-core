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

## 调用与升级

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
