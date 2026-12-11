# web-collector-core

独立、可复用的本地网页采集组件，面向静态页面、动态页面和结构化接口。

**开发中：已实现 S1 的 HTTP 采集闭环，完整 v0.1 尚未交付。** Chromium、Camoufox、auto、会话与暂停恢复仍是第一版必做项；当前不会用普通 HTTP 冒充这些能力。

## 本地快速验证

需要 Node.js 24，当前实测版本为 `.nvmrc` 中的 24.24.0。依赖进入项目 `node_modules`，编译写 `dist`；不安装浏览器，不需要 Python venv，不修改系统级服务。

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm run demo
```

demo 启动临时本地测试站，通过真实 Impit 请求提取记录，保存到独立的临时数据目录；路径打印到 stderr。Python 调用测试需要 Python 3，缺少时明确标为跳过。

当前支持 HTML/CSS 和 JSON 字段提取、校验、本地 JSONL、NDJSON 事件、请求去重、内容哈希、限速、robots、重定向检查及取消。S1 固定单并发、GET、显式种子、单次尝试；429 停止本次运行并报告 Retry-After。详细边界见[运行说明](docs/usage-s1.md)。

## 第一版方向

| 职责 | 技术与范围 |
| --- | --- |
| 主框架 | TypeScript / Node.js + Crawlee |
| HTTP | Impit，请求控制及浏览器 HTTP/TLS 特征处理 |
| 动态页面 | Playwright + Chromium |
| 本地反反爬 | Camoufox、会话隔离、拦截识别、有限策略切换；第一版必做 |
| 持续运行 | 队列、去重、限速、预算、取消、暂停和恢复 |
| 对外调用 | npm 包 + CLI，版本化 JSON/NDJSON，JS/TS 与 Python 示例 |

采集进程、浏览器、队列、解析、会话、日志和结果均在本机运行。运行不依赖厂商采集云、远程浏览器、云端验证码服务或 AI 模型，不自动回退到收费服务。

组件负责获取并验证来源内容。业务评分、个性化排序、AI 分析、周期计划和通知由调用方负责。

## 文档

- [完整需求规格](docs/requirements-v0.1.md)：20 项功能、30 项验收标准、配置与接口语义。
- [第一版开发计划](docs/implementation-plan-v0.1.md)：S1–S5 的实施顺序、交付物与状态。
- [S1 使用说明](docs/usage-s1.md)：可运行命令、目录、接口与退出码。
- [S1 架构与版本](docs/architecture-s1.md)：调度、网络、提交语义和兼容性。
- [S1 验证报告](docs/validation-s1.md)：实际结果及未验收项。
- [第三方依赖](docs/dependencies-s1.md)：固定版本及许可证。

## 当前状态

| 项目 | 状态 |
| --- | --- |
| 需求和组件边界 | 已整理入库 |
| 开发计划 | 已整理入库 |
| 源码、包配置、CLI、Schema | 已实现 S1 子集 |
| HTTP | 已实现并通过本地 fixture 验证 |
| Chromium / Camoufox / auto | S2 待实现 |
| 暂停恢复、会话、完整重试与导出 | 后续阶段待实现 |
| 编译、单元与集成测试 | Linux x64 已运行，见验证报告 |
| Windows / ARM64 / macOS | NOT_RUN |
| 真实来源、反反爬与长时验收 | NOT_RUN |
| npm 发布 | 未发布 |

需求文档描述完整目标；当前命令以 S1 使用说明为准。中断后已提交记录保留，但 `resumable:false`，不伪装成已完成恢复。反反爬在 S2 实现，仍是完整 v0.1 的必需验收内容。package.json 的 private 用于阻止误发布 npm，不改变本仓库 Public 属性。

## 运行数据与许可证

运行数据存放在显式配置的数据目录，源码仓库只保存代码、文档和脱敏测试材料。不要提交密钥、Cookie、个人浏览器配置、采集结果或真实页面截图。

自有代码采用 [MIT License](LICENSE)。第三方软件保留各自许可证；发布前核对锁定版本与必要声明。
