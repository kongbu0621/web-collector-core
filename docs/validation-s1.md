# S1 HTTP 里程碑验证

> S1 历史快照（提交 da4d76d）。当前实现、合同版本与命令见 [S2 使用说明](usage-s2.md) 和 [S2 验证报告](validation-s2.md)。

日期：2026-12-11（Asia/Shanghai）。当前执行环境为 Linux x64，Node 24.24.0，npm 11.21.3，Python 3.12.16。验证在开发工作区完成，没有在用户设备上安装或部署。

**结论：HTTP 子集可运行，30 项自动化测试通过；完整 v0.1 和 S1 全阶段均未宣布完成。**

## 已执行

| 检查 | 实际结果 |
| --- | --- |
| TypeScript 编译与声明生成 | PASS |
| npm run check | 30 PASS、0 FAIL、0 SKIP；6 类 Schema 一致性通过 |
| 本地 demo | 真实 Impit 请求、JSON 提取、一条记录保存和 success 终态 |
| npm run verify:package | 本地打包、新目录安装、公开包导入、移动后的 CLI、真实 HTTP 与文件读回全部 PASS |
| JS/TS 接口与 Python 子进程 | 同 fixture 的 payload、record_key、content_hash 一致，退出码和终态一致 |
| native doctor | Impit 与 Crawlee 本地存储可加载；Chromium/Camoufox 明确不可用 |

运行记录见 [测试输出](evidence/s1-check.txt)、[包验证输出](evidence/s1-package-check.txt)、[机器可读证据](evidence/s1-validation.json)。后者记录测试源文件哈希和锁文件哈希，用于与所在 Git 提交核对；不把一个尚未生成的提交号填入文件。包验证中的 tarball 哈希对应该次临时安装检查快照，不是发布包承诺。

所有网络 fixture 均为本机测试站，HTTP 使用真实 Impit，调度与队列使用真实 Crawlee/本地原生存储。DNS 分类的混合地址场景使用注入的 DNS 答案；磁盘失败通过注入写入错误验证处理顺序。这两项不宣称执行了真实 DNS 攻击或填满物理磁盘。

## 已覆盖的失败路径

测试覆盖：200 挑战页、普通 CAPTCHA 文章、缺字段、有效空结果、错误 JSON、字符编码、解压后超限、请求头/流式正文超时、跳转上限、越界/含密钥跳转、robots 拒绝、401/403/429/500、429 停止剩余工作、查询参数去重、页数和总时间截断、取消与关闭消费者、慢消费背压、单域间隔、存储拒绝/写入失败、路径穿越及 symlink、自签名 TLS 拒绝、CLI 退出码和 Python 调用。

记录确认前检查文件内容；持久化错误不产生 record_committed 或 success 终态。TLS 测试证书和私钥是公开生成的测试材料，不对应真实服务，也不被加入信任库。

## 完整 v0.1 验收矩阵

NOT_RUN 表示完整条目尚未执行；备注中的子集测试不计为整条通过。A03/A08 的 PASS 仅指该条定义的本地 fixture 场景，不外推真实反自动化效果。

| 编号 | 状态 | 当前证据或缺口 |
| --- | --- | --- |
| A01 | NOT_RUN | HTTP 独立包安装已测，三后端完整安装未测 |
| A02 | NOT_RUN | 当前能力检查真实；浏览器版本/路径待 S2 |
| A03 | PASS | 真实 HTTP 状态、编码、大小及跳转限制 |
| A04 | NOT_RUN | 浏览器 UA 已观察，TLS/HTTP 指纹抓包未完成 |
| A05 | NOT_RUN | Chromium 动态页待实现 |
| A06 | NOT_RUN | Camoufox 二进制/指纹待实现 |
| A07 | NOT_RUN | 无真实反自动化对照试验 |
| A08 | PASS | 本地挑战、有效空结果、缺字段分别处理 |
| A09 | NOT_RUN | 状态分类与429停止已测；完整重试/等待策略待 S3 |
| A10 | NOT_RUN | auto 后端切换未实现 |
| A11 | NOT_RUN | 会话未实现 |
| A12 | NOT_RUN | seed 页数上限已测；发现/循环分页待实现 |
| A13 | NOT_RUN | HTML/JSON 已测，RSS/Atom 待实现 |
| A14 | NOT_RUN | GET 去重/查询参数/哈希已测，完整请求合同未测 |
| A15 | NOT_RUN | 单并发间隔已测，多来源调度/浏览器池未测 |
| A16 | NOT_RUN | SIGINT 当前取消，不是可恢复暂停 |
| A17 | NOT_RUN | 未完成强制终止后的恢复 |
| A18 | NOT_RUN | UUID 新目录及路径检查已测，双进程恢复未测 |
| A19 | NOT_RUN | 成功/部分/失败/取消已测，人工暂停未实现 |
| A20 | NOT_RUN | JSONL 与哈希已测，JSON/CSV 导出未实现 |
| A21 | NOT_RUN | 注入写入失败已测，真实磁盘满/只读恢复未测 |
| A22 | NOT_RUN | HTTP 包/Python 等价已测，完整三后端未测 |
| A23 | NOT_RUN | NDJSON/退出/慢消费/取消已测，恢复进程合同未测 |
| A24 | NOT_RUN | 密钥 URL/异常输出已测，认证和会话路径未实现 |
| A25 | NOT_RUN | HTTP 地址/跳转/TLS 已测，浏览器子资源未测 |
| A26 | NOT_RUN | 数据目录与写探测已测，浏览器缓存和清理未实现 |
| A27 | NOT_RUN | 仅内置 HTML/JSON，注册插件接口未完成 |
| A28 | NOT_RUN | HTTP 无云依赖可运行；三后端网络记录未完成 |
| A29 | NOT_RUN | 未运行2小时/200页长时验收 |
| A30 | NOT_RUN | 有源码、锁、报告与本机隔离安装；跨平台复查未完成 |

Linux ARM64、Windows x64、macOS 全部 NOT_RUN。未安装浏览器，未采集真实网站，未配置厂商 Key，未执行浏览器或反反爬验收。当前测试数不能替代上表的 30 项整版验收。

## 复查命令

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm run verify:package
npm run demo
```

verify:package 会在系统临时目录构建和安装测试包，可能访问 npm 注册表，完成后删除临时安装；没有发布或部署动作。测试记录中的耗时、临时目录名和 run UUID 每次可变。
