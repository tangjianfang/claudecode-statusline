# 分类启动器 3.10.0（两级分类 + 常用）— Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 启动器变成两级分类条（快捷 / 提示词 / 常用 › 各类下的分类），一次只显示一个分类；出厂只留快捷切换和提示词；「常用」显示常用按钮、高频 skill、高频命令和最近提示词。

**Architecture:** `mod/hooks/register.mjs` 里新增一个纯数据的启动器模型（一级 → 二级分类 → 带热键的按钮），两个绘制点和高度请求都读它。视图位置和各类计数存在 `$.store`。最近提示词只在打开时读 Claude Code 的历史文件尾部，不落盘。

**Tech Stack:** Claude Code mods API（2.1.346 类型声明），零依赖。

**Spec:** `docs/superpowers/specs/2026-12-25-launcher-categories-design.md`

**维护者的指示（2026-12-25）:**「一步到位。全部按推荐的实现即可」——一个版本 3.10.0 做完设计与常用，不拆期；设计稿里的开放问题由执行者按设计稿的原则自行裁定并记入台账，不停下来问。

## Global Constraints

- `$` 名词只在绑定它的 hook 里调用；两份 `pressButton` 保持复制。每次 mods API 调用包在 `safe()` 里。
- 按钮 label 不用 emoji。已有的 `LEGACY_TEMPLATES` 条目字节冻结。
- 不新增依赖，不在仓库里建测试目录：冒烟脚本放 `C:\Users\tjf\AppData\Local\Temp\ccsl-390-smoke\smoke-mod.mjs`（沿用现成的桩），新用例追加在后面。
- 版本统一 `3.10.0`：`package.json`、`mod/.claude-plugin/plugin.json`、`statusline.js` 的 `VERSION`。
- 提示词原文不写进任何文件；`$.store` 里只有按钮名、skill 名、命令名和次数。
- 文件保持各自的换行：`register.mjs`、`statusline.js`、`package.json` 是 LF，`README.md`、`CLAUDE.md`、`CHANGELOG.md` 是 CRLF。
- 基线是 `5f4c790`（3.9.0 已本地提交）。完成后在 main 上本地提交，不推送。

## Review Focus

1. 手改过的旧配置（3.8/3.9 出厂模板加上用户改动）加载后每个按钮都要找得到，热键撞了要换并有说明。（Task 1，测试 c、d）
2. 恢复出的视图指向已不存在的分类时要退回，不能画出空屏或被拒的树。（Task 2，测试 v3）
3. 分类名或 label 里有重复、特殊字符时元素 key 不能撞。（Task 2，测试 k）
4. `history.jsonl` 尾部被截断在半行、有空行、有坏行时不能抛错。（Task 3，测试 r）
5. 没有任何使用记录时「常用」不出现；有记录时清空后立即消失。（Task 3，测试 u1、u4）

---

### Task 1: 配置模型与出厂模板

**Files:** Modify `mod/hooks/register.mjs`（模块状态、`configTemplate`、`normalizeButton`、`applyConfigText`、新的纯函数、`LEGACY_TEMPLATES` 末尾）

**Interfaces:**
- Produces: `buttonId(b: object): string`
- Produces: `categoryOf(b: object): string`、`kindOf(b: object): 'quick' | 'prompt'`
- Produces: `buildLauncher(list: object[]): { kinds: Array<{ key, title, color, hotkey, mark, cats: Array<{ key, title, items: Array<{ b, hotkey: string | null, id }> }> }>, dropped: string[] }`
- Produces: `launcherKinds(): 同 kinds`（含动态的「常用」）、`currentView(kinds): { kind, cat } | null`
- Produces: 模块状态 `launcher`（加载时由 `buildLauncher(buttons)` 得出）、`view`、`historyOn`
- 配置：按钮多一个可选的 `category`（最多 12 个码点）；顶层可选 `history: false`

- [ ] Step 1: 追加冒烟用例并看它失败
- [ ] Step 2: 实现，跑到全绿
- [ ] Step 3: 出厂模板换成 16 + 30，追加 3.9.0 的出厂模板到 `LEGACY_TEMPLATES`，`claude plugin validate mod`

### Task 2: 视图、分类条与绘制

**Files:** Modify `mod/hooks/register.mjs`（`launcherRows`、`sectionEls` → `launcherEls`、两个绘制点、`session.start`）

**Interfaces:**
- Produces: `launcherRows(): number`（所有分类里最高的一屏）
- Produces: `screenRows(kind, cat): number`
- Consumes: `$.store` 键 `launcher-view`（`{ kind, cat }`）

- [ ] Step 1: 追加冒烟用例并看它失败
- [ ] Step 2: 实现，跑到全绿

### Task 3: 「常用」

**Files:** Modify `mod/hooks/register.mjs`（计数、`skill.prompt` 与 `command.run` 钩子、一次性导入、最近提示词、清空按钮、两份 `pressButton`）

**Interfaces:**
- Produces: `notePress(b)`、`noteSkill(name)`、`noteCommand(name)`、`parseRecent(text, cwd, limit): string[]`、`importCounts(historyText, stateJson)`
- Consumes: `$.store` 键 `launcher-presses`、`skill-counts`、`command-counts`；`$.fs.read`、`$.session.cwd()`、`$.env.get`
- 按钮对象多一个内部字段 `clearUsed: true`（「清空记录」）

- [ ] Step 1: 追加冒烟用例并看它失败
- [ ] Step 2: 实现，跑到全绿

### Task 4: 版本、文档、校验、本机刷新

- [ ] 版本三处 `3.10.0`；README 的 mod 小节、CLAUDE.md 的 mod 段落、CHANGELOG
- [ ] `npm run check`、两组冒烟、`claude plugin validate mod`
- [ ] 刷新本机副本；本机配置若是「3.9.0 出厂模板 + colors」则换成「3.10.0 出厂模板 + colors」
- [ ] 本地提交，不推送
