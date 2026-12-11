# S1 依赖记录

> S1 历史快照（提交 da4d76d）。当前实现、合同版本与命令见 [S2 使用说明](usage-s2.md) 和 [S2 验证报告](validation-s2.md)。

日期：2026-12-11。使用 package-lock.json 与 npm ci --ignore-scripts。下表为直接依赖，不代表完整传递依赖许可审计已结束。

| 依赖 | 固定版本 | 声明许可证 | 作用 |
| --- | --- | --- | --- |
| @crawlee/basic | 4.0.0 | Apache-2.0 | 采集执行器 |
| @crawlee/core | 4.0.0 | Apache-2.0 | 配置、错误、日志接口 |
| @crawlee/fs-storage | 4.0.0 | Apache-2.0 | 本地队列 |
| impit | 0.14.10 | Apache-2.0 | HTTP 后端 |
| cheerio | 1.2.0 | MIT | HTML/CSS |
| ipaddr.js | 2.5.0 | MIT | 地址分类 |
| robots-parser | 3.1.2 | MIT | robots |
| zod | 4.6.7 | MIT | 校验和 Schema |
| typescript（开发） | 5.9.3 | Apache-2.0 | 编译 |
| @types/node（开发） | 24.10.1 | MIT | 类型 |

安装态 @crawlee/fs-storage-native 为 0.2.2。原生平台二进制由 npm 可选依赖加载，锁文件保存分发包及完整性值。没有重新编译浏览器或下载浏览器构建。

各依赖保留其包内许可证；MIT 仅覆盖自有封装。S5 发布前须完成传递依赖、浏览器发行包及 NOTICE 的分发审查。当前未发布 npm。
