# Changelog

本文件记录 dsh-scalpel 的对外版本变化。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## [1.2.0] - 2026-12-18

P0–P4 特色功能全量落地：对比可统计可回看、剔除建议引擎、剔除效果可观测、规则模板、轮次结构视图。

### 新增

- **P0 对比增强**：`compare --json` 与面板的 `summary` 增加相似度百分比、新增/删除/修改段落数与 token 差值；每次 compare 落盘 `~/.dsh/scalpel-compare.jsonl`，面板提供「对比历史」列表；三轮对比新增「共同差异」视图，标出仅某轮出现的段落（两两/共同差异可切换）。
- **P1 剔除建议引擎**：面板按需分析会话结构，给出候选区间、理由与预计节省量，逐条「应用」写入现有 `scalpel-drop.json` 格式；引擎不自动应用。
- **P2 剔除效果可观测**：应用新规则时估算缓存前缀失效代价（面板标注「估算」）；记录应用后若干轮的回答长度、工具调用次数与疑似信息缺失表述，面板展示剔除前后行为对比；「已生效」区标注「下次请求将触发缓存重建」。
- **P3 规则模板**：`tool-only` / `first-n` / `before-round` 三类按轮次特征定义，存 `~/.dsh/scalpel-templates.json`；面板支持实例化预览后写入绝对轮号区间，并支持导出/导入迁移。
- **P4 轮次结构视图**：回合表显示类型标签（user-only / tool-cycle / assistant-final / mixed）；基于 `tool_use.id` ↔ `tool_result.tool_use_id` 本地推断依赖，剔除预览提示「剔除第 N 轮可能导致第 M 轮工具调用缺少前置结果」。
- 新增 `test/features.test.mjs` 覆盖上述纯函数逻辑（13 项测试全通过）。

### 说明

- 所有新增分析（建议引擎、行为追踪、依赖推断）均为面板按需触发或宿主桥异步接口，不进入 `agent/pre-step` 主流程。
- `scalpel-drop.json` 新字段向后兼容，旧版本读取不报错；模板实例化后仍以绝对轮号区间写入，匹配逻辑不变。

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
