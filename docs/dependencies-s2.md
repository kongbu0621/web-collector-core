# S2 依赖与浏览器构建

核查日期：2026-12-11。以 `package-lock.json` 与 `browsers.lock.json` 为准。未发布 npm；不分发浏览器二进制。

| 项目 | 锁定版本 | 作用/许可证边界 |
| --- | --- | --- |
| Node | 24.24.0（要求 24.x） | 本地运行时 |
| Crawlee basic/core/fs-storage | 4.0.0 | 单一调度器与本地队列，Apache-2.0 |
| fs-storage-native | 0.2.2 | 锁文件中的原生存储依赖 |
| Impit | 0.14.10 | HTTP/TLS 浏览器特征配置，Apache-2.0 |
| Playwright | 1.62.0 | 本地浏览器驱动，Apache-2.0 |
| Chromium / Headless Shell | 151.0.7922.34 | 与 Playwright 1.62.0 的 Chromium revision 1234 对应；取官方 Chrome for Testing 构建，保留发行包自身许可 |
| camoufox-js | 0.14.0 | 本地 Camoufox 驱动，MPL-2.0 |
| Camoufox | 152.0.4-beta.30 | 驱动自带 browser-pin.json 指定的兼容构建；保留 Firefox/Camoufox 原有许可 |
| better-sqlite3 | 13.2.0（传递锁定） | Camoufox WebGL 数据读取；须显式重建原生模块 |
| tough-cookie | 6.1.0 | 本地 HTTP Cookie jar，BSD-3-Clause |

其他直接依赖沿用 [S1 依赖表](dependencies-s1.md)。许可证列是锁定软件的声明摘要，完整传递依赖及浏览器 NOTICE 分发审查仍属于 S5，不能将所有依赖改标 MIT。

## 兼容性依据

安装态 `camoufox-js@0.14.0` 的 `__version__` 将可用构建限定在 `alpha.1 <= build < beta.32`；Playwright 1.61 及以上要求至少 beta.30。该驱动依赖范围为 `playwright-core <1.63.0`，自身 pin 为 `v152.0.4-beta.30`。因此没有采用上游浮动 latest。

来源：

- [Camoufox JS 驱动](https://github.com/apify/camoufox-js)，实际 npm 包中的约束、browser-pin 与 launchOptions。
- [Camoufox 固定发布](https://github.com/daijro/camoufox/releases/tag/v152.0.4-beta.30)。Linux x64 ZIP 的官方 release digest 为 `5720d45b894ce1770543de024c6f10d514b38be560fa2dc3226b3d8586caf672`，下载后已核对。
- [Playwright](https://github.com/microsoft/playwright)，安装态 `playwright-core/browsers.json` 的 Chromium 构建元数据。
- [Chrome for Testing](https://github.com/GoogleChromeLabs/chrome-for-testing)。归档 URL 与本次下载的 SHA-256 写入浏览器锁文件；不把本机计算的摘要称作厂商签名。
- [Crawlee 官方 Camoufox 接入说明](https://crawlee.dev/js/docs/guides/avoid-blocking)。本项目在 BasicCrawler 下直接管理两个浏览器后端，没有叠加 Crawlee BrowserPool 的指纹注入。

## 安装与启动证据边界

默认 Playwright CDN 在此环境返回 403，改从相同版本的官方 Google Chrome for Testing 下载地址取得构建。完整 Chrome 在此环境因单实例套接字限制未启动成功；官方 Headless Shell 同版本实测通过，manifest 明确选择该构建。没有把失败的完整浏览器计为通过。

Camoufox 完整归档、Headless Shell 已通过显式安装脚本解压及哈希校验。独立安装后的 npm 包实际启动两种引擎并渲染动态 fixture。运行只使用 manifest 中的固定路径，不调用 camoufox fetch 或 Playwright install。

每次 Camoufox 启动关闭默认扩展下载与 GeoIP 请求，指定已有二进制。配置辅助进程仅本地生成指纹；保存后复用相同配置。`doctor` 核对关键文件、实际启动版本和原生依赖；单纯存在文件不足以报告启动成功。
