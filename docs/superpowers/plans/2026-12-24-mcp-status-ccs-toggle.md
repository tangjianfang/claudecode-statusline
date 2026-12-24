# 3.9.0：状态栏 MCP 段 + 启动器图标 CCS + 上下文窗口对齐 — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 状态栏第二行显示 `mcp:启用/已安装`；启动器按钮默认 `CCS`、可选三色；mod 的上下文读数和告警与状态栏同源。

**Architecture:** `statusline.js` 每次渲染同步读 Claude Code 自己的配置文件来数 MCP（payload 里没有这类数据）。`mod/hooks/register.mjs` 把出厂图标换成 `CCS`、新增 `toggle.colors`、改用 `$.session.usage()` 取实时上下文窗口。两者共用版本号 3.9.0。

**Tech Stack:** Node 内置模块（单文件、零依赖）；Claude Code mods API（2.1.346 类型声明）。

**Spec:** `docs/superpowers/specs/2026-12-24-mcp-status-ccs-toggle-design.md`

## Global Constraints

- 不新增依赖，不在仓库里建测试目录：冒烟脚本一律放 `C:\Users\tjf\AppData\Local\Temp\ccsl-390-smoke\`。
- 版本统一为 `3.9.0`：`package.json`、`mod/.claude-plugin/plugin.json`、`statusline.js` 的 `VERSION`（`npm run check` 会核对后两者）。
- `register.mjs` 里 `$` 名词只在绑定它的 hook 内调用，不传给助手函数；每次 mods API 调用都包在 `safe()` 里。
- `LEGACY_TEMPLATES` 里已有的五份旧模板是字节冻结资产，一个字符都不能动。
- 按钮 label 不用 emoji（CLAUDE.md 规则）。
- 状态栏渲染路径里任何异常都不能中断输出。
- 所有文件保持 LF 换行。
- 本轮不提交、不推送：改动留在工作区，由维护者决定。

## Review Focus

1. `~/.claude.json` 存在但解析失败 → 不画 `mcp:`，不能画成 `mcp:0`。（Task 1，测试 f）
2. `toggle.colors` 里有拼错的颜色名 → 该条丢弃，band 照常渲染，树不能被引擎拒收。（Task 2，测试 c、h）
3. 旧版 Claude Code 没有 `$.session.usage()` → 用量面板退回 `rec.ctx / ctxWindow`，不抛错。（Task 3，测试 k）
4. 手改过的配置文件在出厂模板换成 `CCS` 后必须原样保留。（Task 2，测试 f）
5. `.claude.json` 的项目键大小写与 payload 里的路径不一致 → 仍能找到项目条目。（Task 1，测试 g）

---

### Task 1: `statusline.js` 的 `mcp:` 段

**Files:**
- Modify: `statusline.js`（新函数放在 `buildBranchUrl()` 之后、`AUTO_YES` 之前；段落在 `eff:` 之后；丢弃顺序在 `LINE2_DROP`）
- Test: `C:\Users\tjf\AppData\Local\Temp\ccsl-390-smoke\smoke-statusline.mjs`

**Interfaces:**
- Produces: `mcpStatus(currentDir: string, projectDir: string | null | undefined): { installed: number, enabled: number } | null`——模块级函数；`<CLAUDE_CONFIG_DIR || ~/.claude>/.claude.json` 存在但读不出时返回 `null`。

- [ ] **Step 1: 写冒烟脚本 `smoke-statusline.mjs`**

黑盒：每个用例搭一个临时 `CLAUDE_CONFIG_DIR`（`.claude.json`、`settings.json`、`plugins/installed_plugins.json`）和一个带 `.mcp.json` 的临时项目目录，`spawnSync` 跑 `node statusline.js`，stdin 喂 `{"cwd":P,"workspace":{"current_dir":P,"project_dir":P},"model":{"id":"m","display_name":"m"},"version":"2.1.346"}`，去掉 ANSI 后对第二行断言。

| 用例 | 夹具 | 期望 |
|---|---|---|
| a | 没有 `.claude.json` | 含 `mcp:0` |
| b | 用户级 `mcpServers: {a:{}, b:{}}` | 含 `mcp:2/2` |
| c | b + 项目条目 `{mcpServers:{c:{}}, disabledMcpServers:["a"]}` | 含 `mcp:2/3` |
| d | b + 项目 `.mcp.json` `{mcpServers:{p:{}, q:{}}}`，未批准 | 含 `mcp:2/5` |
| d2 | d + 项目条目 `enabledMcpjsonServers:["p"]` | 含 `mcp:3/5` |
| d3 | d + `settings.json` 的 `enableAllProjectMcpServers:true` | 含 `mcp:4/5` |
| e | b + 两个插件（数组形态），x 的 `.mcp.json` 是 `{mcpServers:{sx:{}}}`，y 的是 `{sy:{}}`，`enabledPlugins:{"y@m":false}` | 含 `mcp:3/4` |
| e2 | b + 一个旧形态插件 `{plugins:{z:{m:{installPath}}}}` | 含 `mcp:3/3` |
| f | `.claude.json` 内容为 `{bad` | 整个输出不含 `mcp:` |
| g | c，但 `.claude.json` 的项目键全小写 | 含 `mcp:2/3` |
| h | b + `.mcp.json` 一台服务器 `p`，项目条目 `enabledMcpjsonServers:["p"]`，payload 的 `current_dir` 与 `project_dir` 是同一目录 | 含 `mcp:3/3`（同一份文件只算一次） |
| i | a + payload 带 `effort:{level:"xhigh"}` | 第二行里 `eff:xhigh` < `mcp:0` < `v2.1.346`（下标先后） |
| j | a + 临时 transcript（一条 user、一条带 `usage` 的 assistant） | `COLUMNS=200` 时含 `mcp:0`；`COLUMNS` 从 20 扫到 80，存在某个宽度输出含 `TPS:` 而不含 `mcp:` |

- [ ] **Step 2: 跑一遍，确认失败** — Run: `node C:/Users/tjf/AppData/Local/Temp/ccsl-390-smoke/smoke-statusline.mjs` — Expected: 除 f 外全部 FAIL（输出里没有 `mcp:`）。

- [ ] **Step 3: 实现**

  - `mcpStatus(currentDir, projectDir)`，按 spec「①」统计：用户级 + 项目本地级（不在 `disabledMcpServers` 即启用）；`.mcp.json` 看 `currentDir` 与 `projectDir` 两处、去重（在 `enabledMcpjsonServers` 或 `enableAllProjectMcpServers`，且不在 `disabledMcpjsonServers`）；插件的 `plugins` 值是数组或「市场名 → 记录」的对象都认，每条记录的 `installPath` 下读 `.claude-plugin/plugin.json` 的 `mcpServers`（对象或文件路径），否则读根目录 `.mcp.json`（有 `mcpServers` 取它，否则顶层键里值为对象的），每个插件只取第一条能解析出服务器的记录；`enabledPlugins[<key>] === false` 的插件算已安装未启用，项目条目优先于 `settings.json`，没列出的按启用。
  - 项目键匹配：把 `\` 换成 `/` 后精确匹配，找不到再不区分大小写匹配。
  - 段落：`mcp.installed` 为 0 → `mcp:0`（`ANSI.dim`）；全启用 → `mcp:<enabled>/<installed>`（`ANSI.green`）；否则 `ANSI.yellow`。`mcpStatus` 返回 `null` 不画。调用处包 `try { … } catch { /* 必须不影响渲染 */ }`。
  - `LINE2_DROP` 里 `/^mcp:/` 紧跟在 `/^style:/` 之后。

- [ ] **Step 4: 跑到全绿** — Run: 同 Step 2 — Expected: a–j 全 PASS。

- [ ] **Step 5: 本机真实渲染** — Run: `echo '{"cwd":"C:\\tjf\\github\\CCStatusLine","workspace":{"current_dir":"C:\\tjf\\github\\CCStatusLine","project_dir":"C:\\tjf\\github\\CCStatusLine"},"model":{"id":"glm-5.4[1m]","display_name":"glm-5.4[1m]"},"version":"2.1.346"}' | node statusline.js` — Expected: 第二行含 `mcp:7/7`。

---

### Task 2: mod 出厂图标 `CCS` + 可选 `colors`

**Files:**
- Modify: `mod/hooks/register.mjs:196-216`（`defaultToggle`、`configTemplate`）、`:1056-1062`（`normalizeToggle`）、`:1348`、`:1631`、`:1793`（面板标题）、`:1742`（内联提示）、`:1611-1654`（band 按钮）、`LEGACY_TEMPLATES` 数组末尾
- Create（临时）: `C:\Users\tjf\AppData\Local\Temp\ccsl-390-smoke\append-legacy.mjs`、`smoke-mod.mjs`

**Interfaces:**
- Produces: `defaultToggle(): { label: 'CCS', hotkey: 'm' }`
- Produces: `normalizeToggle(t: unknown): { label: string, hotkey: string, colors?: (string | null)[] }`——`colors` 按 label 的码点一一对应，无效条目为 `null`，全无效时不带这个键
- Produces: 模块级常量 `TOGGLE_COLORS: readonly string[]`（颜色白名单）

- [ ] **Step 1: 写 `append-legacy.mjs`** — `git show f994e6a:mod/hooks/register.mjs` 取旧源码，抽出 `const PANE = …` 与 `function configTemplate() {…}` 两段求值得到旧出厂模板原文；把它转义后（`\`、`` ` ``、`${`）作为模板字面量插到 `LEGACY_TEMPLATES` 的收尾 `];` 之前。只打印结果长度，不改动其它内容。

- [ ] **Step 2: 写冒烟脚本 `smoke-mod.mjs`**

把 `register.mjs` 复制到临时目录并追加一行 `export { normalizeToggle, applyConfigText, templateUpgrade, configTemplate, defaultToggle, LEGACY_TEMPLATES };` 后 `import`。hook 类用例用 `register(on)` 收集 hook，再喂桩 `$`。

| 用例 | 断言 |
|---|---|
| a | `defaultToggle()` 深等于 `{ label: 'CCS', hotkey: 'm' }` |
| b | `normalizeToggle({label:'CCS',hotkey:'m',colors:['yellow','cyan','green']})` 的 `colors` 为 `['yellow','cyan','green']` |
| c | `colors:['yellow','nope','red','#f5d90a']` → `['yellow',null,'red','#f5d90a']`；`colors:['nope']` → 结果没有 `colors` 键；label 5 个字符只给 2 个颜色 → 第 3–5 位为 `null` |
| d | `configTemplate()` 里 `"label": "CCS"` 且不含 `"colors"` |
| e | `templateUpgrade(<f994e6a 的出厂模板>)` 等于 `configTemplate()`；`LEGACY_TEMPLATES` 无重复项 |
| f | `templateUpgrade(configTemplate() + ' ')` 为 `null` |
| g | band hook（`AbovePrompt`，`bodyColumns: 120`，无 `colors`）：按钮 `label === 'CCS'`、`variant === 'primary'`、没有 `children` |
| h | 同 g，有 `colors`：按钮 `label === 'CCS'`，`children` 是 3 个 `Text`，`color` 依次为 `yellow`、`cyan`、`green`；`colors:['yellow','nope','green']` 时第 2 个 child 是字符串 `'C'` |
| i | 按下按钮（桩 `$.ui.open` 记录入参，返回 `{isPlaced:true}`）：`title === 'CCS 启动器'`；`open` 返回 `{isPlaced:false}` 后再画一次 band，能找到 `key === 'ccsl-inline-hint'`、文本为 `再按一次 CCS 收起` 的 `Text` |

- [ ] **Step 3: 跑一遍，确认失败** — Run: `node C:/Users/tjf/AppData/Local/Temp/ccsl-390-smoke/smoke-mod.mjs` — Expected: a–e、g–i FAIL。

- [ ] **Step 4: 改代码**

  - `defaultToggle()` 返回 `CCS`，注释改成「ASCII 三格恒定、cc-statusline 的缩写」。
  - `configTemplate()`：`toggle` 为 `{ label: 'CCS', hotkey: 'm' }`；`_doc` 里这两句原样替换：
    - `toggle restyles the band button (label/hotkey).` → `toggle restyles the band button (label/hotkey; colors: optional, one theme key or #hex per label character, drawn as colored letters).`
    - `contextWindow: model window in tokens for the 80%/90% budget alerts (default 200000).` → `contextWindow: fallback context window in tokens for the 80%/90% alerts when the live window is unavailable (default 200000).`
  - `TOGGLE_COLORS` = `['yellow','cyan','blue','green','gray','red','success','warning','error','suggestion','subtle','remember','inactive','text','inverseText','claude']`；`normalizeToggle` 只收白名单里的名字或 `^#[0-9a-fA-F]{3,8}$`，最多 6 个。
  - band：把现有 `onPress` 的箭头函数提为 `const togglePress = () => {…}`；`t.colors` 存在时按钮带 `children`（有颜色的字母是 `ui.Text({ key: \`ccsl-toggle-${i}\`, color, children: ch })`，其余是字符串），否则与现在一字不差。
  - 三处标题改为 `${(toggle || defaultToggle()).label} 启动器`，内联提示改为 `` `再按一次 ${(toggle || defaultToggle()).label} 收起` ``。

- [ ] **Step 5: 追加旧模板** — Run: `node C:/Users/tjf/AppData/Local/Temp/ccsl-390-smoke/append-legacy.mjs` — Expected: 打印新数组长度为 6，`node --check mod/hooks/register.mjs` 通过。

- [ ] **Step 6: 跑到全绿并过校验** — Run: `node …/smoke-mod.mjs && MSYS_NO_PATHCONV=1 claude plugin validate mod` — Expected: a–i 全 PASS；validate 无拒绝项。

---

### Task 3: mod 上下文窗口取实时值

**Files:**
- Modify: `mod/hooks/register.mjs:71-76`（状态与注释）、`:1276-1286`（告警比值）、`:1772-1778`（面板 `ctx` 行）

**Interfaces:**
- Produces: 模块状态 `sessionCtx: { tokens?: number, window: number, percent?: number } | null`
- Consumes: `$.session.usage()`（2.1.346+，`context` 字段）

- [ ] **Step 1: 在 `smoke-mod.mjs` 追加用例**

| 用例 | 断言 |
|---|---|
| j | 用量面板 hook：桩 `$.session.usage()` 返回 `{context:{tokens:193000, window:1000000, percent:19}}`，history 里有一条 `ctx: 40000` → 面板树里有文本为 `ctx 193k/1.0M (19%)` 的 `Text` |
| k | 同 j，但 `$` 上没有 `session` → 文本为 `ctx 40k/200k (20%)` |
| l | `turn.step` hook：`session.usage` 给 `{tokens:160000, window:1000000}`，记录 `ctx: 160000` → 没有 toast；去掉 `session` 后 → 有一条含 `上下文已用 80%` 的 toast |

- [ ] **Step 2: 跑一遍，确认失败** — Run: `node …/smoke-mod.mjs` — Expected: j、l 的前半 FAIL。

- [ ] **Step 3: 实现**

  - 新增 `let sessionCtx = null;`，`ctxWindow` 的注释改为「兜底」。
  - `turn.step` 记录完一条之后、算告警比值之前；用量面板算 `ctxTxt` 之前——两处各写一遍：`await safe(async () => { const u = await $.session.usage(); if (u && u.context && typeof u.context.window === 'number' && u.context.window > 0) sessionCtx = u.context; }, null);`
  - 告警：`ratio = (sessionCtx && typeof sessionCtx.tokens === 'number' ? sessionCtx.tokens : rec.ctx) / (sessionCtx ? sessionCtx.window : ctxWindow)`。
  - 面板：有实时值时 `ctx ${fmt(sessionCtx.tokens)}/${fmt(sessionCtx.window)} (${percent}%)`，`percent` 优先取 `sessionCtx.percent`，没有再算；否则保持原式。

- [ ] **Step 4: 跑到全绿** — Run: `node …/smoke-mod.mjs` — Expected: a–l 全 PASS。

---

### Task 4: 版本、文档、校验、本机刷新

**Files:**
- Modify: `package.json:3`、`mod/.claude-plugin/plugin.json:3`、`statusline.js:22`、`README.md:94`、`README.md:153` 及状态栏段列表与 mod 配置说明、`CLAUDE.md` 第 11 行的 mod 段落与第 2 行的段列表、`CHANGELOG.md`

- [ ] **Step 1: 版本** — 三处都改 `3.9.0`。

- [ ] **Step 2: README** — 状态栏段列表加 `mcp:启用/已安装`（配置层面，不含连接状态）；第 94 行的 ＊ 改 `CCS`；第 153 行示例的 `"label": "✳"` 改 `"CCS"` 并补一个带 `colors` 的示例；`contextWindow` 的说明改为「取不到实时窗口时的兜底」。

- [ ] **Step 3: CLAUDE.md** — mod 段落：默认图标 `CCS`（ASCII 三格）、`toggle.colors`、标题与提示跟随 label、上下文预算改用 `$.session.usage()`；主状态栏 Line 2 的段列表加 `mcp:`。

- [ ] **Step 4: CHANGELOG** — 在 `[Unreleased]` 之上加 `## [3.9.0] - 2026-12-24`（Added：`mcp:` 段、`toggle.colors`；Changed：出厂图标 `CCS`；Fixed：上下文读数与告警），并加一行说明 3.0.0–3.8.1 没有条目。

- [ ] **Step 5: 校验** — Run: `npm run check && node …/smoke-statusline.mjs && node …/smoke-mod.mjs && MSYS_NO_PATHCONV=1 claude plugin validate mod` — Expected: 版本一致、a–l 全 PASS、validate 无拒绝。

- [ ] **Step 6: 本机刷新** — 把 `statusline.js` 复制到 `~/.claude/statusline.js`，把 `mod/.claude-plugin/plugin.json` 与 `mod/hooks/register.mjs` 复制到 `~/.claude/skills/cc-statusline-mod/` 对应位置。若 `~/.claude/ccsl-buttons.json` 与 f994e6a 的出厂模板逐字节相同，则换成新出厂模板并在 `toggle` 里加 `"colors": ["yellow", "cyan", "green"]`；否则不动它并在汇报里说明。Expected: 复制后两处 `fc`（或字节比较）一致。
