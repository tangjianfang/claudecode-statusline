# 3.9.0 设计稿：状态栏 MCP 段 + 启动器图标 CCS + 上下文窗口对齐

日期：2026-12-24　基线：`f994e6a`（3.8.1）　Claude Code：2.1.346

## 意图

三件事都来自 2026-12-24 的现场使用：

1. **状态栏看不出 MCP 的情况**——装没装、装了几个、启用几个，要一个个翻配置或跑 `/mcp` 才知道。
2. **启动器的 `[ ＊ ]` 不讨喜**——维护者想要一个更可爱、更有意义的图标，自己提议用 `CCS`，并问能否三个字母三种颜色。
3. **两个上下文读数打架**——mod 用量面板显示 `ctx 193k/200k (97%)`，状态栏显示 `ctx:20%/1M`。

## 目标 / 非目标

**目标**

- 状态栏多一段 `mcp:`，一眼回答「装没装、装了几个、启用几个」，够窄时最先让位。
- 启动器按钮默认显示 `CCS`；面板标题和「再按一次收起」提示跟着按钮走。
- 三色字母可开可关，开关在配置里，不用改代码。
- mod 的上下文读数与告警和状态栏用同一份数据。

**非目标**

- 不显示 MCP 的连接状态（payload 没有这类数据，见约束 1）。
- 不做启动器布局改版（`docs/design/launcher-prototype/`，未提交，原样搁置）。
- 不回填 3.0–3.8 的 CHANGELOG。

## 约束（均已取证）

1. **payload 里没有 MCP 字段。** 抓了 56 次渲染，顶层键只有 16 个：`session_id, transcript_path, cwd, prompt_id, effort, session_name, model, workspace, version, output_style, cost, context_window, exceeds_200k_tokens, prompt_cache, fast_mode, thinking`。状态栏只能自己读配置。
2. **「启用」存在哪，以 2.1.346 程序文件为准。** 二进制里有这些键：`disabledMcpServers`（用户级/本地级服务器被某项目关掉）、`enabledMcpjsonServers` / `disabledMcpjsonServers`（项目 `.mcp.json` 的逐个批准，项目条目和 `settings.json` 都可能有）、`enableAllProjectMcpServers`（settings.json）。
3. **插件自带的 MCP 声明有两种形态。** `~/.claude/plugins/installed_plugins.json` 的 `plugins` 是 `"<name>@<marketplace>" → [记录]`（旧版是 `<name> → {<marketplace>: 记录}`）；每个记录的 `installPath` 下，`.mcp.json` 要么是 `{"mcpServers": {…}}`，要么直接就是 `{"<server>": {…}}`；`plugin.json` 也可能带 `mcpServers`（内联对象或文件路径）。
4. **按钮文字上色只有一条路。** 官方类型声明（2.1.346 `claude-code.d.ts`，`ButtonProps.label`）：字符串和 `Text` 子元素画在 label 的位置。`Button` 没有 `color` 属性。3.6.0 真机实测：字母带了自己的颜色后，聚焦/悬停时整体反色盖不住字母——2.1.346 上是否仍如此未验证。
5. **图标必须恒定占格。** ✳（U+2733）引擎算 1 格、CJK 字体画 2 格，括号漂移；ASCII 每格 1 列，任何终端都稳。
6. **mod 能拿到状态栏那份窗口数据。** `$.session.usage()` 返回 `context: { tokens?, window, percent? }`，文档写明就是「状态栏的 `context_window` 数字」。旧版 Claude Code 没有这个方法。
7. **`$` 名词只能在绑定它的 hook 里调用**，不能传给助手函数——取数代码在两个 hook 里各写一遍。

## 方案取舍

**MCP 数据从哪来**

- 读配置文件（选它）：同步、几毫秒、每次渲染都能跑。
- 跑 `claude mcp list`：会真的去连每个服务器，几秒起步，还会起进程——状态栏每 5 秒跑一次，不可行。
- 等 payload 加字段：2.1.346 没有，等不来。

**MCP 数哪些**

- 只数三个标准作用域（用户级、项目本地级、项目 `.mcp.json`），即 `claude mcp add` 管的那些：最简单、最稳，但本机会显示 5，而 `/mcp` 里有 7。
- 连插件自带的一起数（选它）：和实际加载的一致（本机 7）。代价是多解析一个版本化的缓存目录；认不出的结构就不计，只会少数，不会多报。

**图标**

- `田 / 目 / 启 / ツ / ^-^`（我提的候选）：都是恒定占格，但含义要靠解释。
- `CCS`（选它，维护者提议）：ASCII 三格恒定，是 cc-statusline 的缩写，不需要解释。
- emoji（如 🚀）：最可爱，但 3.5.2 真机实测 emoji 在按钮里会和括号重叠（CLAUDE.md 已列成规则），不选。

**三色字母**

- 做成 `toggle.colors` 配置项、出厂默认不开（选它）：出厂保持已验证的单色反色；想看彩色的人加一行就行，`/ccsl-buttons` 重载即生效，不用重启。
- 直接设为出厂默认：所有人都能看到彩色，但聚焦态没在新引擎上验证过，出问题就是全员回归。
- 不做：最省事，但维护者明确想要。

**mod 的上下文窗口**

- 用 `$.session.usage()` 的实时值，取不到再退回配置（选它）：和状态栏同一份数据，两个读数不再打架。
- 按模型名后缀猜（`[1m]` → 1M）：不用调 API，但只认得这一种写法。
- 维持现状（配置里写 200k）：1M 会话在 16 万 tokens 就误报「已用 80%」。

## 设计

### ① `statusline.js`：`mcp:` 段

- 新增 `mcpStatus(currentDir, projectDir)`，返回 `{ installed, enabled }`；`~/.claude.json` 存在但读不出来时返回 `null`（不画，不把「读不到」画成 0）。
- 统计范围：
  - 用户级 `mcpServers`、当前项目的本地级 `projects[<cwd>].mcpServers`——不在 `projects[<cwd>].disabledMcpServers` 里的算启用。项目键按 `/` 归一后匹配，找不到再不区分大小写找一次。
  - 项目 `.mcp.json`：看 `cwd` 和 `workspace.project_dir` 两处（同一份文件只算一次）。在 `enabledMcpjsonServers` 里（项目条目或 `settings.json`）或 `enableAllProjectMcpServers` 为真，且不在 `disabledMcpjsonServers` 里的算启用。
  - 插件：`enabledPlugins[<key>]` 为 `false` 的插件，它的服务器算「已安装、未启用」；项目条目里的 `enabledPlugins` 优先于 `settings.json` 的；没列出的按启用算。每个插件只取第一条能解析出服务器的记录。
- 显示：全启用 `mcp:7/7`（绿）；有停用 `mcp:5/7`（黄）；一个都没有 `mcp:0`（暗）。格式是 `mcp:启用/已安装`。
- 位置：第二行，`style:` 之后、`v<版本>` 之前。丢弃顺序插在 `/^style:/` 之后——窄终端下很早让位。
- `CLAUDE_CONFIG_DIR` 设了就从那里找 `.claude.json`、`settings.json` 和插件目录；脚本其余部分不动（统一处理另议）。
- 整段包在 try/catch 里，任何异常都不影响渲染。

### ② `mod`：默认 `CCS` + 可选 `colors`

- `defaultToggle()` 和出厂模板的 `toggle` 改为 `{ label: 'CCS', hotkey: 'm' }`。
- `toggle.colors`：可选数组，每个 label 字符一个颜色（主题键如 `yellow`，或 `#hex`）。只接受已知可用的名字（mod 已在用的分区色、`red`，和类型声明列出的 ThemeKey）与十六进制；不认识的条目丢弃，没颜色的字母保持按钮本色。全部无效时当作没写。
- 有 `colors` 时按钮画成三个带颜色的 `Text` 子元素（`label` 仍传，作为控件名）；没有时和现在完全一样。
- 出厂模板不带 `colors`。
- 三处面板标题 `✳ 启动器` 和内联提示 `再按一次 ✳ 收起` 改为跟随 `toggle.label`（现在写死的是旧字符 ✳，连 ＊ 都没跟上）。
- 出厂模板一变，旧的模板文本要原样追加进 `LEGACY_TEMPLATES`，没手改过的出厂配置才会自动升级到 `CCS`。

### ③ `mod`：上下文窗口取实时值

- 新模块状态 `sessionCtx`（`$.session.usage().context`），在 `turn.step` 记录完一条之后、以及用量面板每次绘制之前刷新，两处各写一遍。
- 用量面板的 `ctx` 行：有实时值就画 `ctx <tokens>/<window> (<percent>%)`，与状态栏同一份数字；没有才退回 `rec.ctx / ctxWindow`。
- 80%/90% 告警的比值同样改用实时值；配置项 `contextWindow` 降为兜底，模板 `_doc` 和 README 照此改写。

### 版本与文档

- 一个版本：`package.json`、`mod/.claude-plugin/plugin.json`、`statusline.js` 的 `VERSION` 都到 `3.9.0`。
- README：状态栏段列表加 `mcp:`；mod 小节的 ＊ 改 `CCS`，补 `colors` 和 `contextWindow` 新语义；示例配置同步。
- CLAUDE.md：mod 段落的默认图标、`mcp:` 段、上下文预算三处同步。
- CHANGELOG：加 `3.9.0` 条目，并注明 3.0.0–3.8.1 没有条目。

## 留给实现者的

- 函数命名、放置位置、注释措辞。
- 颜色白名单的具体写法（一个常量数组即可）。
- 调试捕获开关只用于取证，用完已删（`~/.claude/statusline-debug` 和日志文件都不留）。

## 验证

- `npm run check`、`claude plugin validate mod`。
- 临时冒烟脚本（放 `%TEMP%`，不进仓库）：`mcpStatus` 在「无配置 / 只有用户级 / 有停用 / `.mcp.json` 未批准 / 插件启用与停用 / 状态文件损坏」各情形的返回值；`normalizeToggle` 对 `colors` 的接受与丢弃；旧出厂模板能被 `templateUpgrade` 识别。
- 本机实际渲染一次，确认 `mcp:` 段出现在第二行且数值与本机配置相符。
- 真机由维护者看：`[ CCS ]` 的样子、三色版在聚焦/悬停时的表现、用量面板的 `ctx` 行与状态栏一致。
