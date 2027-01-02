# v0.1 发布记录与接入指南

2027 年 1 月 2 日在 [GitHub Releases](https://github.com/kongbu0621/web-collector-core/releases/tag/v0.1) 发布。下载[安装包](https://github.com/kongbu0621/web-collector-core/releases/download/v0.1/web-collector-core-0.1.0-s54.2.tgz)和 [SHA256SUMS](https://github.com/kongbu0621/web-collector-core/releases/download/v0.1/SHA256SUMS)。GitHub 自动生成的 Source code 归档需要自行构建。

| 标识 | 含义 |
| --- | --- |
| Git 标签 `v0.1` | 固定提交 [`7f5b8f62b795e9b2b90c140df96833731cdb0ecc`](https://github.com/kongbu0621/web-collector-core/commit/7f5b8f62b795e9b2b90c140df96833731cdb0ecc) |
| 包内版本 `0.1.0-s54.2` | 严格验收时的原始版本。保留 `private: true` 防止误发 npm，安装时使用本地文件 |
| 文件 SHA-256 | `ea1cbacbfb27a609af3b0b8b49b94db701f4b253ff10d63afdfde144e6901dd2` |
| 事件和结果 `schema_version` | `4`，独立于发布标签和包内版本 |

原包的 README、包描述和 `doctor` 输出保留冻结时的开发标记。原包显示 `milestone: "v0.1 development"`，后续源码显示 `"v0.1"`。该字段只标识开发里程碑，核验原包请使用上表的 SHA-256。从主干重新打包，即使文件名和包内版本相同，字节也可能不同。

## 安装原包

以下命令使用 Linux Bash、Node.js 24、npm、Python 3 和本机原生模块构建环境。将两个附件放入一个空目录，在该目录执行。校验失败时停止，重新核实下载来源和版本。

```bash
(
  set -eu
  pkg=web-collector-core-0.1.0-s54.2.tgz
  sha=ea1cbacbfb27a609af3b0b8b49b94db701f4b253ff10d63afdfde144e6901dd2
  printf '%s  %s\n' "$sha" "$pkg" | cmp - SHA256SUMS
  sha256sum -c SHA256SUMS
  npm install --ignore-scripts "./$pkg"
  npm rebuild better-sqlite3
  ./node_modules/.bin/web-collector doctor --data-dir "$PWD/collector-data"
)
```

检查诊断中的 `node_supported`、`storage_available` 和 `backends.impit.available`。只用 HTTP 时可跳过浏览器。浏览器使用包内的 `node_modules/web-collector-core/scripts/install-browsers.mjs` 单独安装，参数见[操作说明](v01-operations.md#从干净检出安装)。诊断含本地路径，对外分享前请脱敏。

| 入口 | 使用方法 |
| --- | --- |
| JavaScript | 在 ES 模块中通过 `import { collect } from 'web-collector-core'` 调用，完整读取异步事件流 |
| TypeScript | 使用 `NodeNext` 和 Node 24 类型声明，见[严格编译示例](../tests/release-v01/collect.mts) |
| CLI | 使用 `./node_modules/.bin/web-collector collect --source SOURCE --request REQUEST --data-dir DIR`，逐行解析标准输出的 JSON 事件 |
| Python | 使用 `python3 node_modules/web-collector-core/examples/python-consumer.py --source SOURCE --request REQUEST --data-dir DIR`。示例通过本机 Node 调用 CLI，需要 Python 标准库 sqlite3 |

将 `SOURCE`、`REQUEST` 替换为对应的 JSON 文件路径，`DIR` 替换为数据目录绝对路径。Python 示例在标准输出交付记录，标准错误含诊断和最终摘要。进程调用方需核对退出码和终态。仅收到部分记录时不要标记整次任务成功。详见[调用与升级](v01-operations.md#调用与升级)。

## 在独立项目复验四个入口

使用包含[接入示例](../tests/release-v01)的维护分支源码。先在仓库外准备两个原始附件。下例从仓库根目录执行，默认读取 `$HOME/Downloads`，可设置 `WCC_ASSETS` 指定目录。只复制示例文件和附件，项目自行安装依赖。首次安装需要 npm 源，采集只访问临时回环站点。

```bash
(
  set -eu
  assets=${WCC_ASSETS:-"$HOME/Downloads"}
  dir=$(mktemp -d /tmp/web-collector-v01.XXXXXXXX)
  printf '独立项目目录 %s\n' "$dir"
  cp tests/release-v01/{package.json,collect.mts,check.mjs} "$dir/"
  cp "$assets/web-collector-core-0.1.0-s54.2.tgz" "$assets/SHA256SUMS" "$dir/"
  cd "$dir"
  printf '%s  %s\n' ea1cbacbfb27a609af3b0b8b49b94db701f4b253ff10d63afdfde144e6901dd2 web-collector-core-0.1.0-s54.2.tgz | cmp - SHA256SUMS
  sha256sum -c SHA256SUMS
  npm install --include=dev --ignore-scripts
  npm rebuild better-sqlite3
  npm test
)
```

成功时依次出现 `JS OK`、`TS OK`、`CLI OK`、`Python OK`，命令退出码为 0。每个入口独立采集两条记录，检查长编号、中文、换行、记录键、内容摘要、任务回读及 JSONL 导出。来源编号不匹配时应在发送请求前失败。项目目录保留本次安装和锁文件，重复验证可在该目录执行 `npm test`。测试会清理自己创建的临时采集数据。

## 验收范围

[严格运行 53274539761，第 1 次尝试](https://github.com/kongbu0621/web-collector-core/actions/runs/53274539761)通过 F01–F20、A01–A30，完成 G12。Linux x64 和 Windows x64 通过原生验收。GX10 Linux ARM64 有独立实机结果，公共 CI 可选 P1 项仍为 `NOT_RUN`。macOS 为 `NOT_RUN`。

- A07 在获准范围内完成 9 次采集，取得 36 条记录，通过独立复核。结论仅适用于当次样本。
- A29 在 Linux x64 连续执行本地混合负载 7,254.053 秒，完成 47 轮、564 页。

## 升级、回退与后续发布

1. 保留原始附件、应用自己的 `package.json` 和 `package-lock.json`、运行环境及浏览器锁与缓存。间接依赖可能随安装时间变化，详见[分发说明](v01-distribution.md)。同一应用重装时保留本地包相对路径，使用 `npm ci --ignore-scripts` 后重建原生模块。
2. 停止写入并备份完整数据目录。旧暂停任务使用原运行环境完成。新版本在独立目录安装，先验证 `doctor`、采集、`inspect` 和导出。回退时切回旧安装和匹配的数据备份，保留新数据以便核对，避免直接覆盖或手改 SQLite。
3. 已发布的标签和附件保持不变。需要更新交付内容时使用新版本和新标签，冻结前确定包内版本，保留提交、严格运行和原包摘要的对应关系。遵循[候选复核流程](v01-candidate.md)，新候选独立完成 A07、A29 和 G12。正式发布另行确认。
