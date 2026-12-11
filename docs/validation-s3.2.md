# S3.2 RSS/Atom 与清理预览验证

2026-12-11（Asia/Shanghai），开发版 `0.1.0-s3.2`。在 Linux x64 / Node 24.24.0 本地进程中完成验证，没有安装到用户工作站或部署云服务。

最终结果：**93 项基础、CLI、恢复、分页、导出、订阅源与清理测试 + 29 项真实浏览器测试通过，0 失败、0 跳过；8 类 Schema 一致，独立安装包 13 项检查通过。** 完整 v0.1 尚未交付。

## 交付与证据

| 项目 | 结果 |
| --- | --- |
| TypeScript 编译 | [通过](evidence/s32-build.txt) |
| 核心、CLI、Python、恢复、发现、导出、feed、cleanup | [93 项通过](evidence/s32-check.txt) |
| 真实 Chromium / Camoufox | [29 项通过](evidence/s32-browser-check.txt) |
| Schema 一致性 | [8 类通过](evidence/s32-schema-check.txt) |
| 独立安装和异地 CLI | [13 项通过](evidence/s32-package-check.txt) |
| RSS/Atom → 两条记录 → JSON 导出 → 保留预览 | [读回和哈希一致](evidence/s32-demo.json) |
| 实际 S3.1 的 v4 任务由 S3.2 读取、导出和预览 | [状态不变](evidence/s32-compatibility.json) |
| 受测文件与证据哈希 | [机器可读结果](evidence/s32-validation.json) |

新增 24 项测试：13 项订阅源测试、11 项清理预览测试。旧有的 69 项基础测试和 29 项浏览器测试完整保留。

RSS/Atom 验证了命名空间别名、CDATA、Unicode、相对链接和 xml:base、作者继承、XHTML、稳定身份与内容更新、有效空结果、自定义字段、暂停续跑和导出。错误媒体类型、未知根/版本、重复 ID、缺条目字段、截断/不匹配 XML、DTD、外部实体、实体扩张、非法控制字符、XML 深度/条目数量以及 XHTML 序列化输出膨胀均明确失败；不提交部分记录、不发出外部实体或外部正文请求。

清理预览验证了终态运行与导出成组估算、最新时间留存、近期导出保护、活动采集/导出锁、暂停和可恢复状态保护、旧/损坏/缺失日志保护、孤立导出及 sessions 保留、符号链接/硬链接拒绝、扫描预算、取消和 CLI 退出码。测试前后逐文件比较内容哈希、大小、模式和 mtime，确认预览不写入、不删除；暂停任务在预览后仍可恢复。

初轮清理测试有一项预期错误：测试假设再次持锁后目录时间仍旧，实际锁操作可刷新时间，保守策略会继续保护。修正测试夹具的老化步骤后，重新验证期满候选；没有放宽保护条件。[初轮记录](evidence/s32-initial-cleanup-check.txt) 保留，不计入最终通过数量。

## 兼容与限制

- 继续使用 v4 记录/日志合同，新增 cleanup Schema，适配器元数据为 s3.2。旧 v4 实例的读取、导出、预览已实测；旧运行的 resume 继续要求匹配的冻结版本，未增加迁移或绕过校验。
- Feed 是 RSS 2.0 / Atom 1.0 的条目提取器，不是完整标准验证器；仅 HTTP。正文不执行，文章链接和 content src 不自动抓取，来源时间原文保留，顶层 published_at 仍为 null。
- XML 解析固定 sax 1.6.1；XHTML 转换输出受响应大小预算限制。第三方许可证与配置见 [使用说明](usage-s3.2.md)。
- 清理只提供 --dry-run / planCleanup，报告为建议，不是删除授权；不存在实际删除入口。预计字节数不是文件系统释放块数。
- 浏览器使用锁定 Chromium 151.0.7922.34、真实 Camoufox 152.0.4-beta.30。本地浏览器通过不代表真实网站反反爬成功率。

| 验收项 | 当前结论 |
| --- | --- |
| A13 三类解析路径 | HTML/JSON/RSS/Atom 本地链路与错误输入已验证；受信任适配插件合同待完成 |
| A16–A18 恢复与互斥 | 回归通过；feed 继承原有日志和预算语义 |
| A20 导出 | 回归通过；新增 feed JSON 读回 |
| A22 / A23 调用与安装 | 当前 SDK、CLI、Python 与独立安装验证通过 |
| A26 清理预览 | Linux x64 只读预览与保护边界通过；真实删除和来源级留存政策未实现 |
| 严格 HTTPS 浏览器逐跳路径检查 | 未完成，doctor 继续报告 false |
| 真实来源反反爬 | BLOCKED：执行环境网络限制，尚无有效外网对照样本 |
| Windows / ARM64 / macOS | NOT_RUN |
| A29 两小时/200 页稳定性 | NOT_RUN |

S2/S3/S4 保持 IN_PROGRESS；未合并 PR、未发布 npm。测试包校验和只标识当次 tarball，加入最终报告/证据后重新打包会改变哈希。当前用法见 [S3.2 说明](usage-s3.2.md)。
