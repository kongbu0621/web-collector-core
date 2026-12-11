# S2 验证报告

日期：2026-12-11（Asia/Shanghai）。版本 `0.1.0-s2.0`。本报告记录三后端和会话的基础实现；**S2 仍为 IN_PROGRESS，完整 v0.1 未交付。**

## 本次完成

| 项目 | 结果 | 证据范围 |
| --- | --- | --- |
| 编译、原有 HTTP/CLI/存储/TLS 与合同回归 | PASS，30 项 | `npm run check`，6 份 Schema 与源码一致 |
| 真实浏览器专项 | PASS，22 项 | 无 mock、无跳过；Chromium Headless Shell 与真实 Camoufox |
| 显式浏览器安装 | PASS | 离线归档输入，校验完整归档 SHA-256，解压后从生成 manifest 启动 |
| 独立 npm 包安装 | PASS | 临时全新消费目录，包导入、迁移后的 CLI、实际 HTTP、两种浏览器动态内容与记录读回 |
| 本地三后端 demo | PASS | HTTP 内容不满足 → Chromium 被 fixture 识别 → Camoufox 得到有效数据；不外推到互联网 |
| 真实静态/动态来源 | BLOCKED | 采集进程在 robots 网络连接阶段失败 |
| 真实反自动化对照 | BLOCKED | 三组 Chromium/Camoufox 调用均停在传输阶段，无实际浏览器有效性样本 |
| 完整 Chrome 有界面、Windows/ARM64/macOS | NOT_RUN / 启动阻塞 | 当前仅 Linux x64 的 Headless Shell 与无界面 Camoufox通过 |
| 两小时、200 页稳定性与暂停恢复 | NOT_RUN | 不用单页/短时测试替代 |

完整命令、依赖版本、源文件/证据 SHA-256 见 [机器可读记录](evidence/s2-validation.json)。日志见 [基础回归](evidence/s2-check.txt)、[浏览器专项](evidence/s2-browser-check.txt)、[独立安装](evidence/s2-package-check.txt)。

浏览器专项实际覆盖：JS 渲染、两个真实内核的版本和基础 webdriver 特征、同来源 Cookie/localStorage 与 Camoufox 指纹跨运行复用、后端/来源隔离、私有会话权限、并发写锁和不兼容拒绝、受控 auto 三步切换、单页/总尝试预算、429/401/403/robots 不盲目升级、内容型挑战与登录标记、只读点击、默认 POST 拒绝及显式只读 POST、资源主机/IP边界、TLS 证书拒绝、正文/请求预算、取消、超时后后续页面继续、缺失/错误二进制拒绝。

测试中修复了代理 407 缺失认证头、异常响应重复关闭页面导致等待、脚本字符串误判挑战页、重定向未计入浏览器请求预算等问题；最终记录使用修复后的代码。

## 真实来源为何没有通过

使用来源自身[明确提供的抓取练习页面](https://www.scrapingcourse.com/)，分别选择首页、JavaScript Rendering 和 Antibot Challenge。官方页面将这些目标列为抓取练习，robots 可读内容为 `User-agent: *`、`Disallow: /ecommerce/*`，本次目标不在该路径内。

实际组件运行共 9 次：静态 1 次、动态两后端各 1 次、反自动化两后端各 3 次。所有运行均在读取 robots 的网络连接阶段返回 NETWORK_ERROR，未启动浏览器采集目标页面。有效内容 0，网站反自动化效果样本 **0**；不能据此说 Camoufox 被网站拦住，更不能宣称真实反爬已通过。

当前执行环境的外网访问经托管网络代理；独立 curl 能读取 robots，但组件使用已校验 IP 的直接本地转发路径没有打通。组件没有静默改用该环境代理、关闭 robots/TLS 或把采集交给云端服务。完整脱敏结果见 [真实来源运行记录](evidence/s2-real-sources.json)。需要在具有正常目标网络连通性的本地主机重跑原脚本，仍须保留三组普通浏览器/Camoufox对照。

## 尚未关闭的验收

- HTTP 指纹在所选 Impit 配置中实际启用，但独立 TLS/HTTP 指纹对照基准尚未完成，不能宣布 A04 全项通过。
- 本地自动化检测页只验证这些具体检测项，不代表真实网站成功率或抗所有反爬系统能力。
- 浏览器逐跳 HTTPS 重定向的发送前路径/robots 检查仍未完成；当前是域名/IP转发限制和请求观测后终止，详见 [S2 使用边界](usage-s2.md#网络与预算边界)。
- 当前为单并发、显式种子、有限动作；完整发现/分页、同后端重试、暂停恢复、RSS/Atom、导出清理、凭据导入与人工登录交接尚未交付。
- S5 的后台联网审计、跨平台、长时稳定性和完整分发许可核对尚未完成。

因此，本地能力可以继续开发与集成验证；F01–F20/A01–A30 不得整体标记通过，S2 不得因这 52 项本地测试通过而关闭。
