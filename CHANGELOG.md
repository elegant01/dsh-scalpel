# Changelog

本文件记录 dsh-scalpel 的对外版本变化。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## [1.1.2] - 2026-12-14

修复 dsh 0.3.0 下的槽位注册时机问题。

### 修复

- 槽位注册统一改为声明感知的 `slots.inject`：已声明时同步注册，未声明时等父级 `children` 表声明提交后再注册。消除启动时 `conversation.view`、`conversation.chat.assistant-actions`、`conversation.chat.user-actions` 的 direct register 报错。
- 会话面板「上下文手术」活动的内容与行尾恢复按钮，改为等 `conversation.chat.aside` 声明后再注册；此前在 `sessionPanelActivities` 服务就绪时抢注册必定失败且不重试，导致活动行展开区为空、行尾恢复按钮缺失。
- 0.2.x 没有 `slots.inject` 时仍退回直接注册，旧宿主行为不变。

## [1.1.1] - 2026-12-13

### 变更

- 收录本 CHANGELOG，并随 npm 包一起发布（`files` 增加 `CHANGELOG.md`）。无代码变更。

## [1.1.0] - 2026-12-13

接入 dsh 0.3.0 新增的宿主槽位，摘除操作从「对比面板里选区间」下沉到消息与会话面板。

### 新增

- **轮级摘除**（`conversation.chat.user-actions`）：每条真人消息带「摘除本轮」按钮，再点一次恢复；正在回答的那一轮不可摘。0.2.x 上该槽位不存在时自动跳过。
- **会话面板手术记录**（`sessionPanelActivities` + `session.panel.activity.*`）：每个摘除区间列为一条「上下文手术」活动，行尾可直接恢复，展开显示说明与预演状态。
- **请求检查器直达**（`conversation.view.inspectRequest`）：对比页每条回答旁的「请求」按钮打开宿主该轮真实模型请求的 inspector；旧宿主没有该 prop 时按钮隐藏。

### 修复

- 宿主撤销支持按轮次拆分区间：从 `[1,5]` 中恢复第 3 轮得到 `[1,2]` + `[4,5]`，此前只能整段撤销。

## [1.0.2] - 2026-12-13

### 修复

- `engines.dsh` 从 `>=0.2.1-rc.1 <0.2.2` 放宽到 `>=0.2.1-rc.1 <0.4.0`。dsh 0.3.0-rc.1 起宿主按 `includePrerelease` 校验版本门禁，旧范围会让插件在启动时被禁用。

## [1.0.1] - 2026-11-06

### 变更

- 验证 npm Trusted Publisher（OIDC）发布链路；发布产物带 provenance。

## [1.0.0] - 2026-11-06

### 新增

- **同会话对比**：最多三路回答并排/逐行对齐，段落级匹配 + 词级高亮，支持折叠相同段、关键词过滤、导出 Markdown。
- **同会话剔除**：按轮号区间把消息从后续每次模型请求里摘掉，会话文件与界面保持不变；规则存 `~/.dsh/scalpel-drop.json`，按会话匹配，每轮重读。
- **真实用量**：每条回答的 token 总量、未缓存输入、缓存读取/写入、输出与缓存命中率并排对照。
- **按预算选删**：给定 200K/500K/1M 与保留最近轮数，自动选出该删区间并估算剩余 token。
- **规则可视化**：面板内查看、应用、撤销剔除规则，走插件宿主接口。
- **审计**：每轮摘除前后字符数与消息数写入 `~/.dsh/scalpel-audit.jsonl`。

## [0.0.0-stage] - 2026-10

- npm 占位版本，用于保留包名。
