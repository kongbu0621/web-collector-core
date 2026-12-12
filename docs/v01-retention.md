# 会话与采集材料的留存

## 会话

来源设置 session_ref 后才持久化会话。session_idle_seconds 为可选的本地闲置秒数，范围 1 至 31536000。每次保存记录期限。打开时按磁盘已存期限和当前配置按最后修改时间算出的期限取更早者。过期文件在同一写锁下移除，随后使用空状态。缺少过期字段的旧文件仍可读。此规则控制跨次复用，运行中网站自身的 Cookie 规则仍然生效。

可选 session_clear_on_auth_failure 会在 HTTP 401 或浏览器判定 AUTH_REQUIRED 时使该后端持久会话失效。普通 403 或挑战页面不据此删除会话。会话按来源、后端和引用隔离。配置或浏览器绑定不符仍拒绝重用。

## 正文和截图

来源顶层可添加以下配置。截图限有浏览器的模式。材料默认关闭，与 credential_ref、session_ref、HEAD 和零留存上限互斥。只允许用于可留存的非敏感内容。页面自身可能包含私人信息，工具无法自动辨认全部敏感字段。

```json
{
  "evidence": {
    "raw": true,
    "screenshot": true,
    "max_files": 8,
    "max_bytes": 8388608,
    "retain_seconds": 3600
  }
}
```

仅对通过内容校验的页面保存。raw 是解码后按 UTF-8 保存的正文或浏览器渲染后的 DOM。png 是当前可见视口。材料先正文后截图，每个 run 累计计数，最大 2000 个文件、1 GiB。超过配额整件省略，page_result.evidence.omitted 标注 capacity，HTTP 路径无法截图时标注 not_applicable。该独立配额不改变记录的成功判定。写入出错返回 STORAGE_ERROR。材料先写入私有目录并同步，随后由 SQLite 页面提交记录相对路径、大小、SHA-256 和过期时间。中断可能留下未确认文件，恢复时仍计算容量。只有日志中的索引代表已提交材料。

有效期限取 retain_seconds、运行留存时间与来源天数上限的最短值。到期仅表示允许删除。需在本机运行清理，组件没有常驻定时服务。若来源禁止保存或要求严格按时删除，应关闭材料留存或安排本机按时清理。

## 预览和删除

SDK 用 `pruneLocal({ data_dir, target, apply: false })`，核实后改为 true。CLI 的 target 文件只能指定一个运行或一个会话，例如 `{"run_id":"实际运行 UUID"}` 或 `{"source_id":"demo","backend":"impit","session_ref":"local"}`。

```bash
node dist/cli/index.js prune --data-dir /absolute/data --target /absolute/target.json --dry-run
node dist/cli/index.js prune --data-dir /absolute/data --target /absolute/target.json --apply
```

每次获取实际写锁再检查期限。活动写者、未知材料名、符号链接和多硬链接一律拒绝。旧会话无保存期限时不自动删除。过期材料可以独立删除，事件中的历史哈希保留。完整终态任务和导出仍用 [cleanup](usage-s4.2.md)。升级至 0.1.0-s53 时先用原运行时完成旧暂停任务。
