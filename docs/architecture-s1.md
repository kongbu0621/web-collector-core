# S1 架构与版本边界

> S1 历史快照（提交 da4d76d）。当前实现、合同版本与命令见 [S2 使用说明](usage-s2.md) 和 [S2 验证报告](validation-s2.md)。

日期：2026-12-11。当前实现合同、包/CLI 与单机 HTTP 闭环。

| 模块 | 责任 |
| --- | --- |
| contracts/config | 类型、Zod、生成 Schema、稳定哈希、来源及字段校验 |
| core | Crawlee 编排、统一终态、事件背压、能力检查 |
| backends | Impit、robots、HTTP 限制、分类、本地连接守卫 |
| adapters | HTML/CSS 与 JSON 路径提取，无业务评分或模型 |
| storage | 独立目录、追加记录、同步确认、状态替换与读回 |
| cli | 参数、NDJSON、退出码与取消 |

Crawlee 是唯一队列和任务执行器；Impit 不创建第二套重试系统。S1 将自动重试设为 0，后续后端必须共享统一预算。记录、页面状态、批次结果分别统计，业务消费位置与采集队列位置分开。

Impit 0.14.10 公开 JS 配置没有 DNS 地址注入接口。仅“先查 DNS 再请求域名”有两次解析不一致的风险，因此使用回环代理：每条新连接检查所有地址，用验证后的数字 IP 连接。HTTPS CONNECT 不解密、不关闭证书验证。HTTP 由 Node 转发，不声称头顺序与直连浏览器完全相同。

第三方异常文本不进入公共输出，避免带出 URL、请求头或路径；公开诊断来自固定错误码与版本化事件。JSONL 与 Crawlee 队列没有跨存储事务，使用先保存结果再完成工作的顺序，为 S3 幂等恢复准备稳定键，当前不宣称已完成恢复。

## 版本核查

运行依赖和实际安装结果由 package.json/package-lock.json、.nvmrc 和验证报告确定。doctor 读取安装态版本，不联网查询 latest。浏览器包和二进制尚未安装。

开工时的固定版本包元数据：camoufox-js@0.14.0 要求 playwright-core `<1.63.0`，因此查询到的 playwright@1.66.0 不能直接组合。playwright@1.62.0 已发布；@crawlee/playwright@4.0.0 和 @crawlee/browser-pool@4.0.0 的 Playwright peer 范围为 `*`。

**1.62.0 仅是 S2 候选，不是经过验证的组合。** S2 仍要锁定包和浏览器构建、实际启动 Camoufox，并验证指纹/会话/上下文配置。S1 原计划的“三后端全部锁定”尚未完成，不用仅锁 HTTP 依赖冒充阶段全部通过。

实现参考：[Crawlee BasicCrawler](https://crawlee.dev/js/api/basic-crawler/class/BasicCrawler)、[Crawlee 反拦截指南](https://crawlee.dev/js/docs/guides/avoid-blocking)、[Impit JS 接口](https://apify.github.io/impit/js/)。上游说明不替代本项目测试。

## 当前限制

无真实站点反自动化成功率证据；本地挑战分类不等于 Camoufox 验收。TLS 指纹抓包等价性未测，仅观察了 fixture UA 和证书拒绝。当前 GET-only、单并发，无发现、重试调度、会话、恢复、RSS、清理及导出转换。新 run 不继承旧预算和冷却。仅 Linux x64 / Node 24.24.0 实测，不推断其他平台支持。这些里程碑边界不删除 v0.1 必做范围。
