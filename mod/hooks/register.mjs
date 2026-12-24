// cc-statusline companion mod — quick actions + per-request usage stats.
//
// Runs INSIDE Claude Code (a plugin "mod"), unlike statusline.js which is a
// subprocess. That buys two things the status line can't do:
//   * a single toggle button above the prompt (the AbovePrompt band) that
//     opens a two-level category launcher of quick-action buttons,
//   * direct sight of every model request via `turn.step`, so usage stats
//     arrive with zero transcript parsing.
//
// The launcher has TWO LEVELS: a kind (快捷 / 提示词 / 常用) holds categories,
// a category holds buttons, and ONE CATEGORY IS ON SCREEN AT A TIME — kind
// chips, category chips, the title, then the buttons (two per row; links and
// commands one per line with their address or argv; a finished command
// renders its result inline). It reopens on the category it was left on. If
// the engine won't place the pane (opens outside the person's press dispatch
// wait undrawn below 144 columns; open() then answers { isPlaced: false,
// reason }), the same tree expands INLINE in the band — reachable at any
// width, the engine's reason toasted rather than swallowed, and without the
// category chips' digit hotkeys (a bare digit in an empty composer answers a
// band Button).
//
// Custom buttons: ~/.claude/ccsl-buttons.json (auto-created with a working
// engineering template — 16 quick switches in 5 categories and 30 prompts in
// 8; /ccsl-buttons reloads it). The band carries only the toggle (restyled
// via "toggle"). Each button is one of (hotkey and category are optional):
//   { label, hotkey, pane:   "ccsl-usage" }                  open a mod pane
//   { label, hotkey, slash:  "fast" }        fill "/fast" — Enter runs it
//                                            (interactive commands like /model
//                                            only run from the person's Enter;
//                                            permissions opens CC's dialog, the
//                                            API has no mode setter yet)
//   { label, hotkey, prompt: "text" }        fill the prompt — Enter sends it
//   { label, hotkey, url:    "https://..." }                 open in browser
//   { label, hotkey, run:    ["npm", "test"] }               host command
//   { label, hotkey, ..., group: "name" }                      own category
// Nothing a person hasn't confirmed runs: slash/prompt buttons FILL the
// composer (result checked, refusal toasted) and close the launcher — a
// picked action means back to the conversation. The other kinds keep it
// open. Hotkeys are the launcher's keyboard and only have to be unique
// INSIDE a category (one category is mounted at a time, and 36 hotkeys
// cannot cover 46 factory buttons): a configured letter is kept unless it
// collides there or with the chrome (q w e, the band toggle, the usage pane's
// back button; digits belong to the category chips), else one is assigned.
//
// 常用 is the third kind and fills itself from usage records in $.store:
// launcher presses, skill and command uses (counted by gates that pass
// everything through), and this project's recent prompts — read from the
// tail of Claude Code's own history file only while 常用 is on screen,
// shown and never stored. 清空记录 empties the records.
//
// API discipline (learned from Claude Code's module validator + runtime):
//   * $ nouns ($.store, $.ui, $.command, $.fs, $.process, $.prompt) must be
//     CALLED, never read as values or passed to helpers — call them where the
//     handler bound them, duplicate small loaders rather than factor them out.
//   * streaming events (turn.step) take an async generator: yield* the chunks
//     through, record usage, return the result.
//   * draw sites (Pane body, AbovePrompt band) are ANSWERED: the hook returns
//     the element tree it wants drawn. next(e) resolves to what the rest of
//     the chain drew — wrap it to compose.
//   * command.run matches on { command: <name> }, answers with { text }, and
//     its registration needs a .catch (it's a gating event).
//   * the engine only credits a pane open to the person's press while the
//     call leaves the press dispatch: the toggle decides from tracked state
//     and issues open/close SYNCHRONOUSLY (never after an await), then reads
//     the result's isPlaced for the inline fallback.
//   * every button action toasts — a silent failure is an undiagnosable one.
// Anything that fails here degrades to "not shown" and never breaks a turn.

const PANE = 'ccsl-usage';
const BUTTONS_PANE = 'ccsl-buttons';
const MAX_POINTS = 240;

// Per-request usage records: [{ ts, out, in, cacheR, cacheW, cost?, ctx? }]
let history = [];

// Pricing table (~/.claude/pricing.json — the same file the status line
// reads and pricing-updater refreshes) and cost accumulated across sessions.
let pricing = null;
let costAll = 0; // dollars, persisted via $.store

// Context-budget alerting. The window is the LIVE one whenever the engine
// reports it: sessionCtx is `$.session.usage().context` — the status line's
// own figures (tokens, window, percent; 2.1.346+). ctxWindow (config
// "contextWindow", default 200k) is only the fallback for engines without
// that call, measured against a request's in+cacheR. Each threshold toasts
// once per fill cycle.
let ctxWindow = 200000;
let sessionCtx = null;
let warnedCtx = 0;

// Band visibility: hideBelow = the width (columns) under which the mod goes
// SILENT — nothing drawn, anything open collapsed, a small terminal never
// fought over (/ccsl still reaches the launcher); band:false hides the band
// entirely for command-only users. A run button is ignored while it runs.
let hideBelow = 100;
let bandOn = true;
let runningCmd = null;

// Config-load outcome for the reload command and the pane's warning line:
// null when everything loaded, else why entries were skipped or the parse
// failed. Never silent — a config that quietly degrades is undiagnosable.
let configNote = null;

// Loaded button config (module state; session.start + /ccsl-buttons load it).
let buttons = null;
let toggle = null;

// Launcher visibility. paneUp tracks the engine's pane (refreshed from
// $.ui.panes() at every band draw, set by our own open/close); inlineUp is
// the band-embedded fallback used when the engine won't place the pane.
let paneUp = false;
let inlineUp = false;

// Last finished host command, rendered inline under the $命令 section.
let lastRun = null;

// --- Category launcher (3.10.0) -------------------------------------------
// Two levels: a KIND (quick switches / prompts / most used) holds CATEGORIES,
// a category holds buttons. One category is on screen at a time, so hotkeys
// only have to be unique inside a category and can be reused across them —
// with 36 hotkeys to go around and 46 factory buttons, one global hotkey per
// button cannot work.
let view = null; // { kind, cat } — the category on screen, remembered in the store
let launcher = { kinds: [], dropped: [] }; // built from the loaded buttons
// Usage records behind 常用: launcher presses, skill uses, command uses.
let presses = {};
let skillCounts = {};
let commandCounts = {};
let countsSeeded = false; // the one-time import from Claude Code's own files ran
let historyOn = true; // config "history": false hides 最近
let recent = { at: 0, items: [] }; // 最近, re-read at most every 30 s
let recentOff = false; // 清空记录 hides 最近 for the rest of the session: the mod cannot delete Claude Code's own history

const KIND_STYLES = [
  { key: 'quick', title: '快捷', color: 'yellow', hotkey: 'q', mark: '⚡' },
  { key: 'prompt', title: '提示词', color: 'cyan', hotkey: 'w', mark: '✏' },
  { key: 'used', title: '常用', color: 'green', hotkey: 'e', mark: '★' },
];
// Hotkeys the launcher's own chrome owns: the kind chips, the band toggle (m)
// and the usage pane's back button (b). A button never gets one of these.
const CHROME_HOTKEYS = new Set(['q', 'w', 'e', 'm', 'b']);
// Letters given to buttons that name no usable hotkey, in this order.
const AUTO_HOTKEYS = 'acdfghijklnoprstuvxyz'.split('');
// Where a slash command with no explicit category belongs.
const SLASH_CATEGORY = {
  clear: '会话', compact: '会话', resume: '会话', rewind: '会话',
  model: '模型', fast: '模型', effort: '模型',
  permissions: '配置', mcp: '配置', plugin: '配置', hooks: '配置', config: '配置',
  'code-review': '审查', 'security-review': '审查', diff: '审查',
  context: '诊断', usage: '诊断', cost: '诊断', doctor: '诊断',
};

// Run fn, swallow any throw, return fallback. Mods must never break a turn.
async function safe(fn, fallback) {
  try {
    const v = await fn();
    return v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

// Extract a usage record from whatever shape an event/result hands us.
function usageFrom(e) {
  const u =
    (e && (e.usage || (e.response && e.response.usage) || (e.result && e.result.usage))) ||
    null;
  if (!u || typeof u.output_tokens !== 'number') return null;
  return {
    ts: Date.now(),
    out: u.output_tokens,
    in: u.input_tokens || 0,
    cacheR: u.cache_read_input_tokens || 0,
    cacheW: u.cache_creation_input_tokens || 0,
  };
}

function totals() {
  return history.reduce(
    (a, r) => ({
      out: a.out + r.out,
      in: a.in + r.in,
      cacheR: a.cacheR + r.cacheR,
      cacheW: a.cacheW + r.cacheW,
      cost: a.cost + (r.cost || 0),
    }),
    { out: 0, in: 0, cacheR: 0, cacheW: 0, cost: 0 }
  );
}

// Pricing-model resolution, ported from statusline.js: exact name, then the
// longest case-insensitive substring (so "glm-5.3[1m]" matches "glm-5.3").
// rates: per-1M-token dollars { in, out, cacheRead, cacheWrite }.
function resolvePricing(model, table) {
  if (!model || !table) return null;
  if (table[model]) return table[model];
  const lower = model.toLowerCase();
  let best = null;
  for (const key of Object.keys(table)) {
    if (lower.includes(key.toLowerCase()) && (!best || key.length > best.length)) best = key;
  }
  return best ? table[best] : null;
}

// Dollars for one usage record: per-1M rates × token counts.
function computeCost(rec, rates) {
  const micros =
    (rates.in || 0) * rec.in +
    (rates.out || 0) * rec.out +
    (rates.cacheRead || 0) * rec.cacheR +
    (rates.cacheWrite || 0) * rec.cacheW;
  return micros / 1e6;
}

function fmt(n) {
  if (n >= 995e3) return (n / 1e6).toFixed(1) + 'M'; // carry 999999 → 1.0M
  if (n >= 1e3) return Math.round(n / 1e3) + 'k';
  return String(n);
}

// Unicode sparkline: one bar per value, scaled to the tallest.
const BARS = '▁▂▃▄▅▆▇█';
function spark(vals) {
  if (!vals.length) return '';
  const max = Math.max(...vals, 1);
  return vals
    .map(v => BARS[Math.min(BARS.length - 1, Math.floor((v / max) * BARS.length))])
    .join('');
}

// Code-point-safe truncation — a UTF-16 .slice() through an emoji leaves a
// lone surrogate half, which the engine draws as U+FFFD.
function clip(s, n) {
  return Array.from(s).slice(0, n).join('');
}

// The default buttons, used until a config file exists.
function defaultButtons() {
  return [
    { label: '快速模式', hotkey: 'f', slash: 'fast' },
    { label: '权限设置', hotkey: 'p', slash: 'permissions' },
    { label: '用量面板', hotkey: 'u', pane: PANE },
  ];
}

// The band's one toggle button — the launcher stays one keypress away even
// with everything else customized away. The label is drawn by the engine as a
// plain LABEL with variant primary (never a styled Text child, unless the
// config opts into `colors`): the engine then draws it in the theme's accent
// color AND inverts the whole button under the focus and the pointer — a
// styled child keeps its own color and the selection state lands beside the
// icon instead of on it (real-machine-verified).
function defaultToggle() {
  // "CCS" — cc-statusline's own initials. Pure ASCII: three single cells on
  // every terminal, so the button's brackets never drift. (＊ was fullwidth
  // and steady too; ✳ U+2733 was not: engines count one cell, CJK fonts draw
  // two, and the right bracket drifts — real-machine-verified.)
  return { label: 'CCS', hotkey: 'm' };
}

// Colors `toggle.colors` may name: the section colors this mod already draws,
// `red` (command results), and the theme keys of the official type
// declarations. Anything else is dropped at load — one unknown name would
// make the engine refuse the whole band tree.
const TOGGLE_COLORS = [
  'yellow', 'cyan', 'blue', 'green', 'gray', 'red',
  'success', 'warning', 'error', 'suggestion', 'subtle', 'remember', 'inactive', 'text', 'inverseText', 'claude',
];

// The factory button config. Only two kinds of button ship — quick switches
// and prompts — grouped into categories; 常用 fills itself from what the
// person actually uses. No factory button pins a hotkey: each category's
// letters are assigned in order, so the config stays readable and a button
// can be moved without renumbering anything.
function configTemplate() {
  return `${JSON.stringify(
    {
      _doc: 'cc-statusline mod buttons. The band shows one toggle; it opens the launcher — two levels: 快捷 (commands, links) / 提示词 (prompts) / 常用 (most used), then the categories of that kind. Only one category is on screen at a time and the launcher reopens where you left it. Actions: pane=<pane id> | slash=<command> (fills /<command> — Enter runs it; permissions opens CC dialog, no mode setter API yet) | prompt=<text> (fills the composer — Enter sends; nothing runs unconfirmed) | url=<https://...> | run=[argv]. category: which category of its kind a button sits in (default: by action and command); group=<name> means the same under 快捷. hotkey: optional, one lowercase letter, unique within its category — q w e m b belong to the launcher and digits to the categories; left out = assigned automatically. toggle restyles the band button (label/hotkey; colors: optional, one theme key or #hex per label character, drawn as colored letters). contextWindow: fallback context window in tokens for the 80%/90% alerts when the live window is unavailable (default 200000). history:false hides 常用 › 最近, which reads your recent prompts from Claude Code\'s own history when that category opens (the mod never stores them). hideBelow: below this many columns the mod hides completely (default 100). band:false removes the band row (/ccsl remains). Reload with /ccsl-buttons.',
      toggle: { label: 'CCS', hotkey: 'm' },
      contextWindow: 200000,
      hideBelow: 100,
      buttons: [
        { label: '清空上下文', slash: 'clear', category: '会话' },
        { label: '压缩上下文', slash: 'compact', category: '会话' },
        { label: '恢复会话', slash: 'resume', category: '会话' },
        { label: '模型选择', slash: 'model', category: '模型' },
        { label: '快速模式', slash: 'fast', category: '模型' },
        { label: '推理力度', slash: 'effort', category: '模型' },
        { label: '权限设置', slash: 'permissions', category: '配置' },
        { label: 'MCP列表', slash: 'mcp', category: '配置' },
        { label: '插件管理', slash: 'plugin', category: '配置' },
        { label: '代码审查', slash: 'code-review', category: '审查' },
        { label: '安全审查', slash: 'security-review', category: '审查' },
        { label: '查看改动', slash: 'diff', category: '审查' },
        { label: '用量面板', pane: PANE, category: '诊断' },
        { label: '上下文明细', slash: 'context', category: '诊断' },
        { label: '用量限额', slash: 'usage', category: '诊断' },
        { label: '环境体检', slash: 'doctor', category: '诊断' },
        { label: '继续任务', category: '续接', prompt: '继续上次中断的任务：先回顾我们最近在做什么，然后接着完成。' },
        { label: '总结改动', category: '续接', prompt: '用 3 行总结当前未提交的改动，并指出还没完成的部分；先不改代码。' },
        { label: '列出待办', category: '续接', prompt: '列出这个任务还没做完的事，按优先级排序，等我确认再动手。' },
        { label: '测试并修复', category: '测试', prompt: '运行完整测试套件；若有失败：定位根因后修复，再跑一遍直到全绿。总结改了什么。' },
        { label: '补单元测试', category: '测试', prompt: '为刚改动的代码补单元测试，覆盖边界情况；测试全绿后停止，不改生产代码。' },
        { label: '修构建错误', category: '测试', prompt: '构建项目并修复所有编译错误，保持行为不变；最后贴出构建输出证明通过。' },
        { label: '修复告警', category: '测试', prompt: '运行 lint 和类型检查，修复所有告警，不改变行为。' },
        { label: '审查改动', category: '审查', prompt: '审查当前 git diff：找正确性 bug、边界情况和安全隐患，按严重程度列出，先不改代码。' },
        { label: '安全审查', category: '审查', prompt: '对当前改动做安全审查：注入、越权、信息泄露；按严重程度列出问题，先不改代码。' },
        { label: '核对约定', category: '审查', prompt: '检查当前改动是否符合 CLAUDE.md 的约定，逐条列出违规项，不改代码。' },
        { label: '清理死代码', category: '审查', prompt: '找出当前文件里的死代码和未使用的依赖，先列清单，等我确认再删。' },
        { label: '重构文件', category: '重构', prompt: '重构当前文件：提高可读性、消除重复，不改变任何行为；改完运行测试验证。' },
        { label: '性能分析', category: '重构', prompt: '找出当前最热路径的性能瓶颈：先测量再优化，给出前后对比数据。' },
        { label: '简化函数', category: '重构', prompt: '简化我指出的函数：降低复杂度、消除重复，行为不变；测试全绿后停止。' },
        { label: '迁移旧API', category: '重构', prompt: '把当前文件里对旧 API 的用法迁移到新 API，以编译和测试通过为准；不确定的地方先问我。' },
        { label: '补文档', category: '文档', prompt: '为刚才的改动更新文档：面向新用户，简明，附使用示例。' },
        { label: '补注释', category: '文档', prompt: '为刚改动的代码补注释，只写代码本身看不出来的原因和取舍，不改任何逻辑。' },
        { label: '画架构图', category: '文档', prompt: '用 Mermaid 画出这个模块的架构图：模块职责与依赖，与代码结构一一对应。' },
        { label: '写提交', category: '提交', prompt: '把当前改动写成一条 conventional commit 并提交（不要推送），提交信息说明为什么这样改。' },
        { label: '写PR说明', category: '提交', prompt: '根据当前分支相对主干的改动写一份 PR 说明：改了什么、为什么、怎么验证的；先给我看，不要创建 PR。' },
        { label: '检查工作区', category: '提交', prompt: '检查工作区：未提交的改动、未跟踪的文件、stash，列清单等我处理，不要删任何东西。' },
        { label: '同步主干', category: '提交', prompt: '把 main 的最新改动合进当前分支，有冲突先停下来报告，不要自行解决。' },
        { label: '定位bug', category: '调试', prompt: '根据我贴的错误信息系统性定位根因：先复现、再缩小范围；修复前先说明根因。' },
        { label: '复现报错', category: '调试', prompt: '复现我贴的报错，给出完整错误栈和最小复现步骤，先不修。' },
        { label: '日志取证', category: '调试', prompt: '针对我描述的现象提出最可能的根因，用最少的日志或实验验证它，再用证据回答。' },
        { label: '先写失败测试', category: '调试', prompt: '针对我描述的现象先写一个会失败的测试，再修到测试通过。' },
        { label: '解释架构', category: '规划', prompt: '解释这个仓库：模块划分、关键数据流、要改某类东西该去哪里，面向新人。' },
        { label: '方案取舍', category: '规划', prompt: '评估这个需求：给出至少两个可行方案和各自的取舍，推荐一个并说明理由；等我选了再实现。' },
        { label: '拆解任务', category: '规划', prompt: '把这个需求拆成带验收标准的任务清单，按依赖顺序排列；先不动代码。' },
        { label: '评估影响', category: '规划', prompt: '评估这次改动的影响面：哪些调用方、配置、文档会受影响，列出风险；不改代码。' },
      ],
    },
    null,
    2
  )}\n`;
}


// Byte-exact factory templates of past versions. A config file that matches
// one was never hand-edited — upgrade it to the current template instead of
// leaving a stale demo behind (a hand-edited file never matches and is always
// preserved). When configTemplate() changes, append the outgoing template.
const LEGACY_TEMPLATES = [
`{
  "_doc": "cc-statusline mod buttons. The band shows one toggle; it opens the one-view launcher. Actions: pane=<pane id> | slash=<command> (fills /<command> — Enter runs it; permissions opens CC dialog, no mode setter API yet) | prompt=<text> (fills the composer — Enter sends; nothing runs unconfirmed) | url=<https://...> | run=[argv]. Sections by type: slash/pane=⚡快捷切换 prompt=✏提示词 url=🔗链接 run=$命令; group=<name> gives a button its own section. toggle restyles the band button (label/hotkey). contextWindow: model context window in tokens, for the 80%/90% budget alerts (default 200000). hotkey: one digit/lowercase letter, works while the site (band or pane) holds focus — keep them unique across all buttons. Reload with /ccsl-buttons.",
  "toggle": {
    "label": "＊",
    "hotkey": "m"
  },
  "contextWindow": 200000,
  "buttons": [
    {
      "label": "快速模式",
      "hotkey": "f",
      "slash": "fast"
    },
    {
      "label": "权限设置",
      "hotkey": "p",
      "slash": "permissions"
    },
    {
      "label": "模型选择",
      "hotkey": "o",
      "slash": "model"
    },
    {
      "label": "压缩上下文",
      "hotkey": "k",
      "slash": "compact"
    },
    {
      "label": "用量面板",
      "hotkey": "u",
      "pane": "ccsl-usage"
    },
    {
      "label": "继续任务",
      "hotkey": "n",
      "prompt": "继续上次中断的任务：先回顾我们最近在做什么，然后接着完成。"
    },
    {
      "label": "测试并修复",
      "hotkey": "t",
      "prompt": "运行完整测试套件；若有失败：定位根因后修复，再跑一遍直到全绿。总结改了什么。"
    },
    {
      "label": "审查改动",
      "hotkey": "r",
      "prompt": "审查当前 git diff：找正确性 bug、边界情况和安全隐患，按严重程度列出，先不改代码。"
    },
    {
      "label": "修复告警",
      "hotkey": "l",
      "prompt": "运行 lint 和类型检查，修复所有告警，不改变行为。"
    },
    {
      "label": "重构文件",
      "hotkey": "w",
      "prompt": "重构当前文件：提高可读性、消除重复，不改变任何行为；改完运行测试验证。"
    },
    {
      "label": "补文档",
      "hotkey": "d",
      "prompt": "为刚才的改动更新文档：面向新用户，简明，附使用示例。"
    },
    {
      "label": "写提交",
      "hotkey": "s",
      "prompt": "把当前改动写成一条 conventional commit 并提交（不要推送），提交信息说明为什么这样改。"
    },
    {
      "label": "定位bug",
      "hotkey": "b",
      "prompt": "根据我贴的错误信息系统性定位根因：先复现、再缩小范围；修复前先说明根因。"
    },
    {
      "label": "性能分析",
      "hotkey": "q",
      "prompt": "找出当前最热路径的性能瓶颈：先测量再优化，给出前后对比数据。"
    },
    {
      "label": "解释架构",
      "hotkey": "x",
      "prompt": "解释这个仓库：模块划分、关键数据流、要改某类东西该去哪里，面向新人。"
    },
    {
      "label": "仓库",
      "hotkey": "a",
      "url": "https://github.com/tangjianfang/claudecode-statusline"
    },
    {
      "label": "议题",
      "hotkey": "i",
      "url": "https://github.com/tangjianfang/claudecode-statusline/issues"
    },
    {
      "label": "git状态",
      "hotkey": "g",
      "run": [
        "git",
        "status",
        "-sb"
      ]
    },
    {
      "label": "同步拉取",
      "hotkey": "y",
      "run": [
        "git",
        "pull",
        "--ff-only"
      ]
    },
    {
      "label": "语法检查",
      "hotkey": "j",
      "run": [
        "npm",
        "run",
        "check"
      ]
    },
    {
      "label": "构建示例",
      "hotkey": "v",
      "run": [
        "npm",
        "run",
        "build"
      ]
    },
    {
      "label": "其他命令",
      "hotkey": "z",
      "group": "misc",
      "run": [
        "node",
        "--version"
      ]
    }
  ]
}
`,
`{
  "_doc": "cc-statusline mod buttons. The band shows one toggle; it opens the one-view launcher. Actions: pane=<pane id> | slash=<command> (fills /<command> — Enter runs it; permissions opens CC dialog, no mode setter API yet) | prompt=<text> (fills the composer — Enter sends; nothing runs unconfirmed) | url=<https://...> | run=[argv]. Sections by type: slash/pane=⚡快捷切换 prompt=✏提示词 url=🔗链接 run=$命令; group=<name> gives a button its own section. toggle restyles the band button (label/hotkey). hotkey: one digit/lowercase letter, works while the site (band or pane) holds focus — keep them unique across all buttons. Reload with /ccsl-buttons.",
  "toggle": {
    "label": "✳",
    "hotkey": "m"
  },
  "buttons": [
    {
      "label": "快速模式",
      "hotkey": "f",
      "slash": "fast"
    },
    {
      "label": "权限设置",
      "hotkey": "p",
      "slash": "permissions"
    },
    {
      "label": "模型选择",
      "hotkey": "o",
      "slash": "model"
    },
    {
      "label": "压缩上下文",
      "hotkey": "k",
      "slash": "compact"
    },
    {
      "label": "用量面板",
      "hotkey": "u",
      "pane": "ccsl-usage"
    },
    {
      "label": "继续任务",
      "hotkey": "n",
      "prompt": "继续上次中断的任务：先回顾我们最近在做什么，然后接着完成。"
    },
    {
      "label": "测试并修复",
      "hotkey": "t",
      "prompt": "运行完整测试套件；若有失败：定位根因后修复，再跑一遍直到全绿。总结改了什么。"
    },
    {
      "label": "审查改动",
      "hotkey": "r",
      "prompt": "审查当前 git diff：找正确性 bug、边界情况和安全隐患，按严重程度列出，先不改代码。"
    },
    {
      "label": "修复告警",
      "hotkey": "l",
      "prompt": "运行 lint 和类型检查，修复所有告警，不改变行为。"
    },
    {
      "label": "重构文件",
      "hotkey": "w",
      "prompt": "重构当前文件：提高可读性、消除重复，不改变任何行为；改完运行测试验证。"
    },
    {
      "label": "补文档",
      "hotkey": "d",
      "prompt": "为刚才的改动更新文档：面向新用户，简明，附使用示例。"
    },
    {
      "label": "写提交",
      "hotkey": "s",
      "prompt": "把当前改动写成一条 conventional commit 并提交（不要推送），提交信息说明为什么这样改。"
    },
    {
      "label": "定位bug",
      "hotkey": "b",
      "prompt": "根据我贴的错误信息系统性定位根因：先复现、再缩小范围；修复前先说明根因。"
    },
    {
      "label": "性能分析",
      "hotkey": "q",
      "prompt": "找出当前最热路径的性能瓶颈：先测量再优化，给出前后对比数据。"
    },
    {
      "label": "解释架构",
      "hotkey": "x",
      "prompt": "解释这个仓库：模块划分、关键数据流、要改某类东西该去哪里，面向新人。"
    },
    {
      "label": "仓库",
      "hotkey": "a",
      "url": "https://github.com/tangjianfang/claudecode-statusline"
    },
    {
      "label": "议题",
      "hotkey": "i",
      "url": "https://github.com/tangjianfang/claudecode-statusline/issues"
    },
    {
      "label": "git状态",
      "hotkey": "g",
      "run": [
        "git",
        "status",
        "-sb"
      ]
    },
    {
      "label": "同步拉取",
      "hotkey": "y",
      "run": [
        "git",
        "pull",
        "--ff-only"
      ]
    },
    {
      "label": "语法检查",
      "hotkey": "j",
      "run": [
        "npm",
        "run",
        "check"
      ]
    },
    {
      "label": "构建示例",
      "hotkey": "v",
      "run": [
        "npm",
        "run",
        "build"
      ]
    },
    {
      "label": "其他命令",
      "hotkey": "z",
      "group": "misc",
      "run": [
        "node",
        "--version"
      ]
    }
  ]
}
`,
`{
  "_doc": "cc-statusline mod buttons. The band shows one toggle; it opens the one-view launcher. Actions: pane=<pane id> | slash=<command> (submits /<command>; permissions opens CC dialog — no mode setter API yet) | prompt=<text> (+submit:true to send at once) | url=<https://...> | run=[argv]. Sections by type: slash/pane=⚡快捷切换 prompt=✏提示词 url=🔗链接 run=$命令; group=<name> gives a button its own section. toggle restyles the band button. hotkey: one digit/lowercase letter, works while the site (band or pane) holds focus — keep them unique across all buttons. Reload with /ccsl-buttons.",
  "toggle": {
    "label": "✳",
    "hotkey": "m",
    "color": "#D97757"
  },
  "buttons": [
    {
      "label": "快速模式",
      "hotkey": "f",
      "slash": "fast"
    },
    {
      "label": "权限设置",
      "hotkey": "p",
      "slash": "permissions"
    },
    {
      "label": "模型选择",
      "hotkey": "o",
      "slash": "model"
    },
    {
      "label": "压缩上下文",
      "hotkey": "k",
      "slash": "compact"
    },
    {
      "label": "用量面板",
      "hotkey": "u",
      "pane": "ccsl-usage"
    },
    {
      "label": "继续任务",
      "hotkey": "n",
      "prompt": "继续上次中断的任务：先回顾我们最近在做什么，然后接着完成。",
      "submit": true
    },
    {
      "label": "测试并修复",
      "hotkey": "t",
      "prompt": "运行完整测试套件；若有失败：定位根因后修复，再跑一遍直到全绿。总结改了什么。",
      "submit": true
    },
    {
      "label": "审查改动",
      "hotkey": "r",
      "prompt": "审查当前 git diff：找正确性 bug、边界情况和安全隐患，按严重程度列出，先不改代码。",
      "submit": true
    },
    {
      "label": "修复告警",
      "hotkey": "l",
      "prompt": "运行 lint 和类型检查，修复所有告警，不改变行为。",
      "submit": true
    },
    {
      "label": "重构文件",
      "hotkey": "w",
      "prompt": "重构当前文件：提高可读性、消除重复，不改变任何行为；改完运行测试验证。",
      "submit": true
    },
    {
      "label": "补文档",
      "hotkey": "d",
      "prompt": "为刚才的改动更新文档：面向新用户，简明，附使用示例。",
      "submit": true
    },
    {
      "label": "写提交",
      "hotkey": "s",
      "prompt": "把当前改动写成一条 conventional commit 并提交（不要推送），提交信息说明为什么这样改。",
      "submit": true
    },
    {
      "label": "定位bug",
      "hotkey": "b",
      "prompt": "根据我贴的错误信息系统性定位根因：先复现、再缩小范围；修复前先说明根因。",
      "submit": true
    },
    {
      "label": "性能分析",
      "hotkey": "q",
      "prompt": "找出当前最热路径的性能瓶颈：先测量再优化，给出前后对比数据。",
      "submit": true
    },
    {
      "label": "解释架构",
      "hotkey": "x",
      "prompt": "解释这个仓库：模块划分、关键数据流、要改某类东西该去哪里，面向新人。",
      "submit": true
    },
    {
      "label": "仓库",
      "hotkey": "a",
      "url": "https://github.com/tangjianfang/claudecode-statusline"
    },
    {
      "label": "议题",
      "hotkey": "i",
      "url": "https://github.com/tangjianfang/claudecode-statusline/issues"
    },
    {
      "label": "git状态",
      "hotkey": "g",
      "run": [
        "git",
        "status",
        "-sb"
      ]
    },
    {
      "label": "同步拉取",
      "hotkey": "y",
      "run": [
        "git",
        "pull",
        "--ff-only"
      ]
    },
    {
      "label": "语法检查",
      "hotkey": "j",
      "run": [
        "npm",
        "run",
        "check"
      ]
    },
    {
      "label": "构建示例",
      "hotkey": "v",
      "run": [
        "npm",
        "run",
        "build"
      ]
    },
    {
      "label": "其他命令",
      "hotkey": "z",
      "group": "misc",
      "run": [
        "node",
        "--version"
      ]
    }
  ]
}
`,
`{
  "_doc": "cc-statusline mod buttons. The band shows one toggle; it opens the one-view launcher. Actions: pane=<pane id> | slash=<command> (submits /<command>; permissions opens CC dialog — no mode setter API yet) | prompt=<text> (+submit:true to send at once) | url=<https://...> | run=[argv]. Sections by type: slash/pane=⚡快捷切换 prompt=✏提示词 url=🔗链接 run=$命令; group=<name> gives a button its own section. toggle restyles the band button. hotkey: one digit/lowercase letter, works while the site (band or pane) holds focus — keep them unique across all buttons. Reload with /ccsl-buttons.",
  "toggle": {
    "label": "✳",
    "hotkey": "m",
    "color": "#D97757"
  },
  "buttons": [
    {
      "label": "⚡快速模式",
      "hotkey": "f",
      "slash": "fast"
    },
    {
      "label": "🔑权限设置",
      "hotkey": "p",
      "slash": "permissions"
    },
    {
      "label": "⚙模型选择",
      "hotkey": "o",
      "slash": "model"
    },
    {
      "label": "🗜压缩上下文",
      "hotkey": "k",
      "slash": "compact"
    },
    {
      "label": "📊用量面板",
      "hotkey": "u",
      "pane": "ccsl-usage"
    },
    {
      "label": "继续任务",
      "hotkey": "n",
      "prompt": "继续上次中断的任务：先回顾我们最近在做什么，然后接着完成。",
      "submit": true
    },
    {
      "label": "测试并修复",
      "hotkey": "t",
      "prompt": "运行完整测试套件；若有失败：定位根因后修复，再跑一遍直到全绿。总结改了什么。",
      "submit": true
    },
    {
      "label": "审查改动",
      "hotkey": "r",
      "prompt": "审查当前 git diff：找正确性 bug、边界情况和安全隐患，按严重程度列出，先不改代码。",
      "submit": true
    },
    {
      "label": "修复告警",
      "hotkey": "l",
      "prompt": "运行 lint 和类型检查，修复所有告警，不改变行为。",
      "submit": true
    },
    {
      "label": "重构文件",
      "hotkey": "w",
      "prompt": "重构当前文件：提高可读性、消除重复，不改变任何行为；改完运行测试验证。",
      "submit": true
    },
    {
      "label": "补文档",
      "hotkey": "d",
      "prompt": "为刚才的改动更新文档：面向新用户，简明，附使用示例。",
      "submit": true
    },
    {
      "label": "写提交",
      "hotkey": "s",
      "prompt": "把当前改动写成一条 conventional commit 并提交（不要推送），提交信息说明为什么这样改。",
      "submit": true
    },
    {
      "label": "定位bug",
      "hotkey": "b",
      "prompt": "根据我贴的错误信息系统性定位根因：先复现、再缩小范围；修复前先说明根因。",
      "submit": true
    },
    {
      "label": "性能分析",
      "hotkey": "q",
      "prompt": "找出当前最热路径的性能瓶颈：先测量再优化，给出前后对比数据。",
      "submit": true
    },
    {
      "label": "解释架构",
      "hotkey": "x",
      "prompt": "解释这个仓库：模块划分、关键数据流、要改某类东西该去哪里，面向新人。",
      "submit": true
    },
    {
      "label": "仓库",
      "hotkey": "a",
      "url": "https://github.com/tangjianfang/claudecode-statusline"
    },
    {
      "label": "议题",
      "hotkey": "i",
      "url": "https://github.com/tangjianfang/claudecode-statusline/issues"
    },
    {
      "label": "git状态",
      "hotkey": "g",
      "run": [
        "git",
        "status",
        "-sb"
      ]
    },
    {
      "label": "同步拉取",
      "hotkey": "y",
      "run": [
        "git",
        "pull",
        "--ff-only"
      ]
    },
    {
      "label": "语法检查",
      "hotkey": "j",
      "run": [
        "npm",
        "run",
        "check"
      ]
    },
    {
      "label": "构建示例",
      "hotkey": "v",
      "run": [
        "npm",
        "run",
        "build"
      ]
    },
    {
      "label": "其他命令",
      "hotkey": "z",
      "group": "misc",
      "run": [
        "node",
        "--version"
      ]
    }
  ]
}
`,
`{
  "_doc": "cc-statusline mod buttons. Actions: pane=<pane id> | prompt=<text> (+submit:true to send at once) | url=<https://...> | run=[argv]. hotkey: one digit/lowercase letter, works while the band holds focus (ctrl+x). Reload with /ccsl-buttons.",
  "buttons": [
    {
      "label": "usage",
      "hotkey": "u",
      "pane": "ccsl-usage"
    },
    {
      "label": "tokens",
      "hotkey": "c",
      "pane": "ccsl-usage"
    },
    {
      "label": "tests",
      "hotkey": "t",
      "prompt": "Run the full test suite and fix any failures.",
      "submit": false
    },
    {
      "label": "repo",
      "hotkey": "o",
      "url": "https://github.com/tangjianfang/claudecode-statusline"
    },
    {
      "label": "check",
      "hotkey": "k",
      "run": [
        "npm",
        "run",
        "check"
      ]
    }
  ]
}
`,
`{
  "_doc": "cc-statusline mod buttons. The band shows one toggle; it opens the one-view launcher. Actions: pane=<pane id> | slash=<command> (submits /<command>; permissions opens CC dialog — no mode setter API yet) | prompt=<text> (+submit:true to send at once) | url=<https://...> | run=[argv]. Sections by type: slash/pane=⚡快捷切换 prompt=✏提示词 url=🔗链接 run=$命令; group=<name> gives a button its own section. toggle restyles the band button. hotkey: one digit/lowercase letter, works while the site (band or pane) holds focus — keep them unique across all buttons. Reload with /ccsl-buttons.",
  "toggle": {
    "label": "🎛",
    "hotkey": "m"
  },
  "buttons": [
    {
      "label": "⚡快速模式",
      "hotkey": "f",
      "slash": "fast"
    },
    {
      "label": "🔑权限设置",
      "hotkey": "p",
      "slash": "permissions"
    },
    {
      "label": "⚙模型选择",
      "hotkey": "o",
      "slash": "model"
    },
    {
      "label": "🗜压缩上下文",
      "hotkey": "k",
      "slash": "compact"
    },
    {
      "label": "📊用量面板",
      "hotkey": "u",
      "pane": "ccsl-usage"
    },
    {
      "label": "继续任务",
      "hotkey": "n",
      "prompt": "继续上次中断的任务：先回顾我们最近在做什么，然后接着完成。",
      "submit": true
    },
    {
      "label": "测试并修复",
      "hotkey": "t",
      "prompt": "运行完整测试套件；若有失败：定位根因后修复，再跑一遍直到全绿。总结改了什么。",
      "submit": true
    },
    {
      "label": "审查改动",
      "hotkey": "r",
      "prompt": "审查当前 git diff：找正确性 bug、边界情况和安全隐患，按严重程度列出，先不改代码。",
      "submit": true
    },
    {
      "label": "修复告警",
      "hotkey": "l",
      "prompt": "运行 lint 和类型检查，修复所有告警，不改变行为。",
      "submit": true
    },
    {
      "label": "重构文件",
      "hotkey": "w",
      "prompt": "重构当前文件：提高可读性、消除重复，不改变任何行为；改完运行测试验证。",
      "submit": true
    },
    {
      "label": "补文档",
      "hotkey": "d",
      "prompt": "为刚才的改动更新文档：面向新用户，简明，附使用示例。",
      "submit": true
    },
    {
      "label": "写提交",
      "hotkey": "s",
      "prompt": "把当前改动写成一条 conventional commit 并提交（不要推送），提交信息说明为什么这样改。",
      "submit": true
    },
    {
      "label": "定位bug",
      "hotkey": "b",
      "prompt": "根据我贴的错误信息系统性定位根因：先复现、再缩小范围；修复前先说明根因。",
      "submit": true
    },
    {
      "label": "性能分析",
      "hotkey": "q",
      "prompt": "找出当前最热路径的性能瓶颈：先测量再优化，给出前后对比数据。",
      "submit": true
    },
    {
      "label": "解释架构",
      "hotkey": "x",
      "prompt": "解释这个仓库：模块划分、关键数据流、要改某类东西该去哪里，面向新人。",
      "submit": true
    },
    {
      "label": "仓库",
      "hotkey": "a",
      "url": "https://github.com/tangjianfang/claudecode-statusline"
    },
    {
      "label": "议题",
      "hotkey": "i",
      "url": "https://github.com/tangjianfang/claudecode-statusline/issues"
    },
    {
      "label": "git状态",
      "hotkey": "g",
      "run": [
        "git",
        "status",
        "-sb"
      ]
    },
    {
      "label": "同步拉取",
      "hotkey": "y",
      "run": [
        "git",
        "pull",
        "--ff-only"
      ]
    },
    {
      "label": "语法检查",
      "hotkey": "j",
      "run": [
        "npm",
        "run",
        "check"
      ]
    },
    {
      "label": "构建示例",
      "hotkey": "v",
      "run": [
        "npm",
        "run",
        "build"
      ]
    },
    {
      "label": "其他命令",
      "hotkey": "z",
      "group": "misc",
      "run": [
        "node",
        "--version"
      ]
    }
  ]
}
`,
`{
  "_doc": "cc-statusline mod buttons. The band shows one toggle; it opens the one-view launcher (or /ccsl from the composer). Actions: pane=<pane id> | slash=<command> (fills /<command> — Enter runs it; permissions opens CC dialog, no mode setter API yet) | prompt=<text> (fills the composer — Enter sends; nothing runs unconfirmed) | url=<https://...> | run=[argv]. Sections by type: slash/pane=⚡快捷切换 prompt=✏提示词 url=🔗链接 run=$命令; group=<name> gives a button its own section. toggle restyles the band button (label/hotkey). contextWindow: model window in tokens for the 80%/90% budget alerts (default 200000). hideBelow: below this many columns the mod hides completely (default 100). band:false removes the band row (/ccsl remains). hotkey: one digit/lowercase letter, works while the site (band or pane) holds focus — duplicates are dropped with a note. Reload with /ccsl-buttons.",
  "toggle": {
    "label": "＊",
    "hotkey": "m"
  },
  "contextWindow": 200000,
  "hideBelow": 100,
  "buttons": [
    {
      "label": "快速模式",
      "hotkey": "f",
      "slash": "fast"
    },
    {
      "label": "权限设置",
      "hotkey": "p",
      "slash": "permissions"
    },
    {
      "label": "模型选择",
      "hotkey": "o",
      "slash": "model"
    },
    {
      "label": "压缩上下文",
      "hotkey": "k",
      "slash": "compact"
    },
    {
      "label": "用量面板",
      "hotkey": "u",
      "pane": "ccsl-usage"
    },
    {
      "label": "继续任务",
      "hotkey": "n",
      "prompt": "继续上次中断的任务：先回顾我们最近在做什么，然后接着完成。"
    },
    {
      "label": "测试并修复",
      "hotkey": "t",
      "prompt": "运行完整测试套件；若有失败：定位根因后修复，再跑一遍直到全绿。总结改了什么。"
    },
    {
      "label": "审查改动",
      "hotkey": "r",
      "prompt": "审查当前 git diff：找正确性 bug、边界情况和安全隐患，按严重程度列出，先不改代码。"
    },
    {
      "label": "修复告警",
      "hotkey": "l",
      "prompt": "运行 lint 和类型检查，修复所有告警，不改变行为。"
    },
    {
      "label": "重构文件",
      "hotkey": "w",
      "prompt": "重构当前文件：提高可读性、消除重复，不改变任何行为；改完运行测试验证。"
    },
    {
      "label": "补文档",
      "hotkey": "d",
      "prompt": "为刚才的改动更新文档：面向新用户，简明，附使用示例。"
    },
    {
      "label": "写提交",
      "hotkey": "s",
      "prompt": "把当前改动写成一条 conventional commit 并提交（不要推送），提交信息说明为什么这样改。"
    },
    {
      "label": "定位bug",
      "hotkey": "b",
      "prompt": "根据我贴的错误信息系统性定位根因：先复现、再缩小范围；修复前先说明根因。"
    },
    {
      "label": "性能分析",
      "hotkey": "q",
      "prompt": "找出当前最热路径的性能瓶颈：先测量再优化，给出前后对比数据。"
    },
    {
      "label": "解释架构",
      "hotkey": "x",
      "prompt": "解释这个仓库：模块划分、关键数据流、要改某类东西该去哪里，面向新人。"
    },
    {
      "label": "仓库",
      "hotkey": "a",
      "url": "https://github.com/tangjianfang/claudecode-statusline"
    },
    {
      "label": "议题",
      "hotkey": "i",
      "url": "https://github.com/tangjianfang/claudecode-statusline/issues"
    },
    {
      "label": "git状态",
      "hotkey": "g",
      "run": [
        "git",
        "status",
        "-sb"
      ]
    },
    {
      "label": "同步拉取",
      "hotkey": "y",
      "run": [
        "git",
        "pull",
        "--ff-only"
      ]
    },
    {
      "label": "最近提交",
      "hotkey": "j",
      "run": [
        "git",
        "log",
        "--oneline",
        "-5"
      ]
    },
    {
      "label": "构建示例",
      "hotkey": "v",
      "run": [
        "npm",
        "run",
        "build"
      ]
    },
    {
      "label": "其他命令",
      "hotkey": "z",
      "group": "misc",
      "run": [
        "node",
        "--version"
      ]
    }
  ]
}
`,
`{
  "_doc": "cc-statusline mod buttons. The band shows one toggle; it opens the one-view launcher (or /ccsl from the composer). Actions: pane=<pane id> | slash=<command> (fills /<command> — Enter runs it; permissions opens CC dialog, no mode setter API yet) | prompt=<text> (fills the composer — Enter sends; nothing runs unconfirmed) | url=<https://...> | run=[argv]. Sections by type: slash/pane=⚡快捷切换 prompt=✏提示词 url=🔗链接 run=$命令; group=<name> gives a button its own section. toggle restyles the band button (label/hotkey; colors: optional, one theme key or #hex per label character, drawn as colored letters). contextWindow: fallback context window in tokens for the 80%/90% alerts when the live window is unavailable (default 200000). hideBelow: below this many columns the mod hides completely (default 100). band:false removes the band row (/ccsl remains). hotkey: one digit/lowercase letter, works while the site (band or pane) holds focus — duplicates are dropped with a note. Reload with /ccsl-buttons.",
  "toggle": {
    "label": "CCS",
    "hotkey": "m"
  },
  "contextWindow": 200000,
  "hideBelow": 100,
  "buttons": [
    {
      "label": "快速模式",
      "hotkey": "f",
      "slash": "fast"
    },
    {
      "label": "权限设置",
      "hotkey": "p",
      "slash": "permissions"
    },
    {
      "label": "模型选择",
      "hotkey": "o",
      "slash": "model"
    },
    {
      "label": "压缩上下文",
      "hotkey": "k",
      "slash": "compact"
    },
    {
      "label": "用量面板",
      "hotkey": "u",
      "pane": "ccsl-usage"
    },
    {
      "label": "继续任务",
      "hotkey": "n",
      "prompt": "继续上次中断的任务：先回顾我们最近在做什么，然后接着完成。"
    },
    {
      "label": "测试并修复",
      "hotkey": "t",
      "prompt": "运行完整测试套件；若有失败：定位根因后修复，再跑一遍直到全绿。总结改了什么。"
    },
    {
      "label": "审查改动",
      "hotkey": "r",
      "prompt": "审查当前 git diff：找正确性 bug、边界情况和安全隐患，按严重程度列出，先不改代码。"
    },
    {
      "label": "修复告警",
      "hotkey": "l",
      "prompt": "运行 lint 和类型检查，修复所有告警，不改变行为。"
    },
    {
      "label": "重构文件",
      "hotkey": "w",
      "prompt": "重构当前文件：提高可读性、消除重复，不改变任何行为；改完运行测试验证。"
    },
    {
      "label": "补文档",
      "hotkey": "d",
      "prompt": "为刚才的改动更新文档：面向新用户，简明，附使用示例。"
    },
    {
      "label": "写提交",
      "hotkey": "s",
      "prompt": "把当前改动写成一条 conventional commit 并提交（不要推送），提交信息说明为什么这样改。"
    },
    {
      "label": "定位bug",
      "hotkey": "b",
      "prompt": "根据我贴的错误信息系统性定位根因：先复现、再缩小范围；修复前先说明根因。"
    },
    {
      "label": "性能分析",
      "hotkey": "q",
      "prompt": "找出当前最热路径的性能瓶颈：先测量再优化，给出前后对比数据。"
    },
    {
      "label": "解释架构",
      "hotkey": "x",
      "prompt": "解释这个仓库：模块划分、关键数据流、要改某类东西该去哪里，面向新人。"
    },
    {
      "label": "仓库",
      "hotkey": "a",
      "url": "https://github.com/tangjianfang/claudecode-statusline"
    },
    {
      "label": "议题",
      "hotkey": "i",
      "url": "https://github.com/tangjianfang/claudecode-statusline/issues"
    },
    {
      "label": "git状态",
      "hotkey": "g",
      "run": [
        "git",
        "status",
        "-sb"
      ]
    },
    {
      "label": "同步拉取",
      "hotkey": "y",
      "run": [
        "git",
        "pull",
        "--ff-only"
      ]
    },
    {
      "label": "最近提交",
      "hotkey": "j",
      "run": [
        "git",
        "log",
        "--oneline",
        "-5"
      ]
    },
    {
      "label": "构建示例",
      "hotkey": "v",
      "run": [
        "npm",
        "run",
        "build"
      ]
    },
    {
      "label": "其他命令",
      "hotkey": "z",
      "group": "misc",
      "run": [
        "node",
        "--version"
      ]
    }
  ]
}
`,
];

// The upgraded template for an untouched legacy config file, else null.
function templateUpgrade(text) {
  return LEGACY_TEMPLATES.includes(text) ? configTemplate() : null;
}

// Normalize one config entry: label required, hotkey one digit/lowercase
// letter, exactly one action field, optional group. Returns null for junk.
function normalizeButton(b) {
  if (!b || typeof b.label !== 'string' || !b.label) return null;
  const out = { label: clip(b.label, 24) };
  if (typeof b.category === 'string' && b.category.trim()) out.category = clip(b.category.trim(), 12);
  if (typeof b.hotkey === 'string' && /^[0-9a-z]$/.test(b.hotkey)) out.hotkey = b.hotkey;
  if (typeof b.pane === 'string' && b.pane) out.pane = b.pane;
  else if (typeof b.slash === 'string') {
    const s = b.slash.replace(/^\//, '').toLowerCase();
    if (!/^[a-z0-9-]+$/.test(s)) return null;
    out.slash = s;
  } else if (typeof b.prompt === 'string' && b.prompt) {
    out.prompt = b.prompt;
  } else if (typeof b.url === 'string' && /^https?:\/\//.test(b.url)) out.url = b.url;
  else if (Array.isArray(b.run) && b.run.length && b.run.every(a => typeof a === 'string')) {
    out.run = b.run;
  } else return null;
  if (typeof b.group === 'string' && b.group) {
    // The four builtin section keys are reserved — a group named like one
    // would collide section keys and break the tree.
    const g = clip(b.group, 24);
    out.group = ['quick', 'prompt', 'url', 'run'].includes(g) ? `#${g}` : g;
  }
  return out;
}

// Normalize the band toggle: unusable parts fall back to the defaults.
// `colors` is optional — one entry per label character (by code point), each
// a name from TOGGLE_COLORS or a #hex color, at most six. A letter whose
// entry is missing or unusable keeps the button's own color; junk is dropped
// rather than passed on, because one unknown color would make the engine
// refuse the band.
function normalizeToggle(t) {
  const out = defaultToggle();
  if (!t || typeof t !== 'object') return out;
  if (typeof t.label === 'string' && t.label) out.label = clip(t.label, 6);
  if (typeof t.hotkey === 'string' && /^[0-9a-z]$/.test(t.hotkey)) out.hotkey = t.hotkey;
  if (Array.isArray(t.colors)) {
    const n = Math.max(Array.from(out.label).length, Math.min(t.colors.length, 6));
    const colors = Array.from({ length: n }, (_, i) => {
      const c = t.colors[i];
      return typeof c === 'string' && (TOGGLE_COLORS.includes(c) || /^#[0-9a-fA-F]{3,8}$/.test(c))
        ? c
        : null;
    });
    if (colors.some(Boolean)) out.colors = colors;
  }
  return out;
}

// Parse config text into module state. Pure (no $ nouns) so session.start's
// loader and the /ccsl-buttons reload share it. Throws on bad JSON — callers
// wrap in safe(), which leaves the previous state standing.
function applyConfigText(text) {
  const parsed = JSON.parse(text); // throws — callers catch and set configNote
  const raw = Array.isArray(parsed.buttons) ? parsed.buttons : [];
  const list = [];
  const skipped = [];
  raw.forEach((b, i) => {
    const norm = normalizeButton(b);
    if (!norm) {
      skipped.push(`#${i + 1} 无效`);
      return;
    }
    list.push(norm);
  });
  buttons = list.length ? list : defaultButtons();
  // Hotkeys only have to be unique inside a category (one category is mounted
  // at a time), so a duplicate is resolved by the model rather than dropped.
  launcher = buildLauncher(buttons);
  const notes = [];
  if (raw.length && skipped.length) notes.push(`接受 ${list.length}/${raw.length} 条，跳过：${skipped.join('；')}`);
  if (raw.length && !list.length) notes[0] = `全部 ${raw.length} 条配置无效，已回退默认按钮`;
  if (launcher.dropped.length) notes.push(`热键与分类条或同分类的按钮重复，已自动分配：${launcher.dropped.join('、')}`);
  configNote = notes.length ? notes.join('。') : null;
  toggle = normalizeToggle(parsed.toggle);
  if (typeof parsed.contextWindow === 'number' && parsed.contextWindow > 0) {
    ctxWindow = parsed.contextWindow;
  }
  hideBelow = typeof parsed.hideBelow === 'number' && parsed.hideBelow >= 0 ? parsed.hideBelow : 100;
  historyOn = parsed.history !== false;
  bandOn = parsed.band !== false;
  return buttons.length;
}

// Two buttons per row: pairs keep the launcher short enough to scan whole.
function pairRows(items) {
  const rows = [];
  for (let i = 0; i < items.length; i += 2) rows.push(items.slice(i, i + 2));
  return rows;
}

// A bookmark-style address: no protocol, capped.
function displayUrl(url) {
  const bare = url.replace(/^https?:\/\//, '');
  return bare.length > 42 ? clip(bare, 41) + '…' : bare;
}

// The argv a run button will execute, shown beside its label.
function displayRun(argv) {
  const s = argv.join(' ');
  return s.length > 36 ? clip(s, 35) + '…' : s;
}

function browserArgv(url) {
  // rundll32 takes no shell: a URL's & can't start a second command the way
  // `cmd /c start` let it (real-machine class of bug on Windows).
  if (process.platform === 'win32') return ['rundll32', 'url.dll,FileProtocolHandler', url];
  if (process.platform === 'darwin') return ['open', url];
  return ['xdg-open', url];
}

// Windows: npm/npx/yarn/pnpm/bun are .cmd shims a shell-less spawn can't
// resolve (ENOENT) — route them through cmd.
function hostArgv(argv) {
  if (process.platform === 'win32' && /^(npm|npx|yarn|pnpm|bun)(\.cmd)?$/i.test(argv[0])) {
    return ['cmd', '/c', ...argv];
  }
  return argv;
}

// A button's identity across reloads and sessions: what it does, not how it
// is labelled or where it sits.
function buttonId(b) {
  if (b.clearUsed) return 'clear';
  if (typeof b.slash === 'string') return `slash:${b.slash}`;
  if (typeof b.prompt === 'string') return `prompt:${b.prompt}`;
  if (b.url) return `url:${b.url}`;
  if (Array.isArray(b.run)) return `run:${b.run.join(' ')}`;
  return `pane:${b.pane || PANE}`;
}

// A prompt is its own kind; everything else is a quick switch.
function kindOf(b) {
  return typeof b.prompt === 'string' ? 'prompt' : 'quick';
}

// Which category a button belongs to when the config names none: its group,
// else its action, else the command's usual home.
function categoryOf(b) {
  if (b.category) return b.category;
  if (b.group) return b.group;
  if (Array.isArray(b.run)) return '命令';
  if (b.url) return '链接';
  if (b.pane) return '诊断';
  if (typeof b.prompt === 'string') return '提示词';
  return SLASH_CATEGORY[b.slash] || '其他';
}

// Hotkeys for one category's buttons. A configured letter is kept unless this
// category already uses it or the chrome owns it; digits belong to the
// category chips. Every other button gets the next free automatic letter.
function assignHotkeys(items, dropped) {
  const taken = new Set();
  const out = items.map(b => {
    const ok =
      typeof b.hotkey === 'string' && /^[a-z]$/.test(b.hotkey) &&
      !CHROME_HOTKEYS.has(b.hotkey) && !taken.has(b.hotkey);
    if (ok) taken.add(b.hotkey);
    else if (b.hotkey) dropped.push(b.label);
    return { b, hotkey: ok ? b.hotkey : null, id: buttonId(b) };
  });
  for (const it of out) {
    if (it.hotkey) continue;
    const next = AUTO_HOTKEYS.find(letter => !taken.has(letter));
    if (next) {
      taken.add(next);
      it.hotkey = next;
    }
  }
  return out;
}

// The launcher's structure for a button list: kinds in a fixed order, each
// with its categories in first-appearance order. Pure — the draw sites and the
// height request all read it. 常用 is not here: it is built from the usage
// records at draw time.
function buildLauncher(list) {
  const dropped = [];
  const kinds = [];
  for (const style of KIND_STYLES) {
    if (style.key === 'used') continue;
    const ofKind = list.filter(b => kindOf(b) === style.key);
    if (!ofKind.length) continue;
    const cats = [];
    for (const b of ofKind) {
      const key = categoryOf(b);
      let cat = cats.find(c => c.key === key);
      if (!cat) cats.push((cat = { key, items: [] }));
      cat.items.push(b);
    }
    kinds.push({
      ...style,
      cats: cats.map(c => ({ key: c.key, title: c.key, items: assignHotkeys(c.items, dropped) })),
    });
  }
  return { kinds, dropped };
}

// One more use of something: a count and the time of the latest.
function bump(table, key) {
  const rec = table[key] || { n: 0, t: 0 };
  rec.n += 1;
  rec.t = Date.now();
  table[key] = rec;
}
// Only the config's own buttons are counted. A 常用 entry (a skill, a command,
// a recent prompt) is a shortcut to something else — and a prompt's text must
// never reach the store.
function notePress(b) {
  if (b && !b.clearUsed && (buttons || []).includes(b)) bump(presses, buttonId(b));
}
// A plugin's skill is named the way it is typed: plugin:skill.
function noteSkill(name, plugin) {
  if (typeof name !== 'string' || !name) return;
  bump(skillCounts, plugin ? `${plugin}:${name}` : name);
}
// The launcher's own commands are chrome, not something the person reaches for.
function noteCommand(name) {
  if (typeof name === 'string' && name && !/^ccsl(-|$)/.test(name)) bump(commandCounts, name);
}

// Seed the 常用 counts from what Claude Code already knows: skill uses from
// its state file (skillUsage), command uses from the first word of every
// prompt in its history. Returns the two tables; malformed input gives empty
// ones rather than an error.
function importCounts(historyText, stateJson) {
  const skills = {};
  const commands = {};
  const usage = stateJson && typeof stateJson === 'object' ? stateJson.skillUsage : null;
  if (usage && typeof usage === 'object') {
    for (const [name, rec] of Object.entries(usage)) {
      if (rec && typeof rec === 'object' && typeof rec.usageCount === 'number' && rec.usageCount > 0) {
        skills[name] = { n: rec.usageCount, t: typeof rec.lastUsedAt === 'number' ? rec.lastUsedAt : 0 };
      }
    }
  }
  for (const line of String(historyText || '').split('\n')) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue; // a blank line, the half line at the start of a tail, junk
    }
    const m = row && typeof row.display === 'string' && /^\/([A-Za-z0-9][\w:-]*)/.exec(row.display);
    if (!m || /^ccsl(-|$)/.test(m[1])) continue; // the mod's own commands are chrome
    const rec = commands[m[1]] || { n: 0, t: 0 };
    rec.n += 1;
    rec.t = typeof row.timestamp === 'number' ? row.timestamp : rec.t;
    commands[m[1]] = rec;
  }
  return { skills, commands };
}

// The last few distinct prompts of one project from Claude Code's history
// file, newest first: not commands, carrying no paste, short enough to show.
// The text may start mid-line (it is a file tail); that line simply fails to
// parse.
function parseRecent(text, cwd, limit) {
  const fold = p => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const want = fold(cwd);
  const out = [];
  const seen = new Set();
  const lines = String(text || '').split('\n');
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    let row;
    try {
      row = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    const display = row && typeof row.display === 'string' ? row.display.trim() : '';
    if (!display || display.length > 120 || /^\//.test(display)) continue;
    if (want && fold(row.project) !== want) continue;
    if (row.pastedContents && Object.keys(row.pastedContents).length) continue;
    if (seen.has(display)) continue;
    seen.add(display);
    out.push(display);
  }
  return out;
}

// 常用: four categories built from the usage records — the launcher's own
// buttons by presses, skills and commands by uses, this project's recent
// prompts. A skill, command or prompt here is an ordinary fill button, so the
// press dispatch serves it unchanged. Every non-empty category ends with the
// button that empties all the records.
const CLEAR_BUTTON = { label: '清空记录', clearUsed: true };
const labelOfPrompt = text => (text.length > 24 ? `${clip(text, 23)}…` : text).replace(/\s*\n\s*/g, ' ');
function usedKind() {
  const style = KIND_STYLES.find(k => k.key === 'used');
  const top = (table, n) =>
    Object.entries(table)
      .filter(([, r]) => r && typeof r === 'object' && typeof r.n === 'number')
      .sort((a, b) => b[1].n - a[1].n || (b[1].t || 0) - (a[1].t || 0))
      .slice(0, n);
  const byId = new Map((buttons || []).map(b => [buttonId(b), b]));
  const category = (key, list) => {
    const items = list.slice(0, 8);
    return { key, title: key, items: items.length ? assignHotkeys([...items, CLEAR_BUTTON], []) : [] };
  };
  const cats = [
    category('按钮', top(presses, 8).map(([id]) => byId.get(id)).filter(Boolean)),
    category('SKILL', top(skillCounts, 8).map(([name]) => ({ label: clip(name, 24), slash: name }))),
    category('命令', top(commandCounts, 8).map(([name]) => ({ label: clip(`/${name}`, 24), slash: name }))),
  ];
  if (historyOn && !recentOff) cats.push(category('最近', recent.items.map(text => ({ label: labelOfPrompt(text), prompt: text }))));
  return { ...style, cats: cats.filter(c => c.items.length) }; // nothing to show, no chip
}

// Every kind with something to show, in display order.
function launcherKinds() {
  return [...launcher.kinds, usedKind()].filter(k => k.cats.some(c => c.items.length));
}

// The category on screen: the remembered one while it still exists, else the
// first of its kind, else the first of all.
function currentView(kinds) {
  const kind = kinds.find(k => view && k.key === view.kind) || kinds[0];
  if (!kind) return null;
  const cat = kind.cats.find(c => view && c.key === view.cat) || kind.cats[0];
  return { kind, cat };
}

// A short, stable element-key stem for a button identity (a prompt's is the
// whole prompt text).
function shortId(id) {
  let h = 5381;
  for (const ch of String(id)) h = ((h << 5) + h + ch.codePointAt(0)) | 0;
  return (h >>> 0).toString(36);
}

// Rows one category screen needs: the kind chips, the category chips (when
// there is a choice — two rows past six), the title, then the buttons — two
// per row, or one per row when the category shows details. 常用 screens are
// sized for a full set of eight even before any is read.
function screenRows(kind, cat) {
  const count = kind.key === 'used' ? Math.max(cat.items.length, 9) : cat.items.length;
  const oneLine = cat.items.some(it => it.b.url || Array.isArray(it.b.run));
  const chipRows = kind.cats.length > 6 ? 2 : 1;
  return 1 + (kind.cats.length > 1 ? chipRows : 0) + 1 + (oneLine ? count : Math.ceil(count / 2));
}

// Content height the pane asks for: the tallest category screen, so a taller
// category is not clipped when the person switches to it (a live pane is only
// ever retitled, never resized), plus the overview line, a warning line, a
// command result and a line of slack.
function launcherRows() {
  let n = 0;
  for (const k of launcherKinds()) for (const c of k.cats) n = Math.max(n, screenRows(k, c));
  return Math.max(6, Math.min(30, n + 4));
}

export function register(on) {
  // session.start fires on load AND on every hot reload of this module.
  on('session.start', async ($, e, next) => {
    await safe(async () => {
      const saved = await $.store.get('usage-history');
      if (Array.isArray(saved))
        history = saved.filter(r => r && typeof r.out === 'number').slice(-MAX_POINTS);
      const savedCost = await $.store.get('usage-cost-total');
      if (typeof savedCost === 'number') costAll = savedCost;
      // The launcher reopens on the category the person left.
      const v = await $.store.get('launcher-view');
      if (v && typeof v === 'object' && typeof v.kind === 'string') {
        view = { kind: v.kind, cat: typeof v.cat === 'string' ? v.cat : '' };
      }
      // The usage records behind 常用, and — once — a seed from what Claude
      // Code already knows, so the category is useful on its first day.
      const asTable = value => (value && typeof value === 'object' ? value : {});
      presses = asTable(await $.store.get('launcher-presses'));
      skillCounts = asTable(await $.store.get('skill-counts'));
      commandCounts = asTable(await $.store.get('command-counts'));
      // The seed runs once per machine, not once per session: a record the
      // person emptied must not come back from Claude Code's own files.
      countsSeeded = (await $.store.get('counts-seeded')) === true;
      if (!countsSeeded) {
        countsSeeded = true;
        const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'));
        if (home) {
          const seed = importCounts(
            await safe(async () => await $.fs.read(`${home}/.claude/history.jsonl`.replace(/\\/g, '/')), null),
            await safe(async () => JSON.parse(await $.fs.read(`${home}/.claude.json`.replace(/\\/g, '/'))), null)
          );
          // What was counted here already stands; the seed only raises a count.
          const keep = (mine, theirs) => {
            for (const [name, rec] of Object.entries(theirs)) {
              if (!mine[name] || typeof mine[name].n !== 'number' || mine[name].n < rec.n) mine[name] = rec;
            }
          };
          keep(skillCounts, seed.skills);
          keep(commandCounts, seed.commands);
          await $.store.set('skill-counts', skillCounts);
          await $.store.set('command-counts', commandCounts);
          await $.store.set('counts-seeded', true);
        }
      }
    }, null);
    // The pricing table the status line and pricing-updater maintain; without
    // it the cost line just says so (tokens still count).
    await safe(async () => {
      const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'));
      if (!home) return;
      const txt = await $.fs.read(`${home}/.claude/pricing.json`.replace(/\\/g, '/'));
      const p = JSON.parse(txt);
      if (p && typeof p === 'object') pricing = p;
    }, null);
    // Load button config, creating the file with a working engineering
    // template when it doesn't exist yet so customizing is just "edit this
    // file". Apply BEFORE write: a failed write must not leave the session
    // without buttons. A parse failure lands in configNote (the pane draws
    // it) instead of silently degrading.
    try {
      const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'));
      if (home) {
        const cfgPath = `${home}/.claude/ccsl-buttons.json`.replace(/\\/g, '/');
        const text = await safe(async () => await $.fs.read(cfgPath), null);
        if (text === null) {
          applyConfigText(configTemplate());
          await safe(async () => await $.fs.write(cfgPath, configTemplate()), null);
        } else {
          // Untouched legacy factory file — refresh it in place so upgrades
          // actually reach the person (an edited file never matches and is
          // always preserved).
          const up = templateUpgrade(text);
          applyConfigText(up || text);
          if (up) {
            await safe(async () => await $.fs.write(cfgPath, up), null);
            $.ui.toast(`ccsl: 未修改的旧按钮模板已自动升级（${buttons.length} 个按钮）`);
          }
        }
      }
    } catch (err) {
      configNote = `配置解析失败：${err && err.message}（已回退默认）`;
    }
    for (const cmd of [
      { name: 'ccsl-usage', description: 'Token usage stats + sparkline (cc-statusline mod)' },
      { name: 'ccsl-buttons', description: 'Reload ~/.claude/ccsl-buttons.json button config' },
      { name: 'ccsl', description: 'Toggle the cc-statusline launcher pane' },
    ]) {
      await safe(async () => {
        await $.command.register(cmd);
      }, null);
    }
    return next(e);
  });

  // Every model request reports its usage here — the data source the status
  // line has to parse transcripts for, handed to us directly. turn.step is a
  // STREAMING event: yield the chunks next() produces through untouched, take
  // the return value, record usage from whichever shape carried it.
  on('turn.step', async function* ($, e, next) {
    let result;
    const n = next(e);
    if (n && typeof n[Symbol.asyncIterator] === 'function') {
      result = yield* n; // delegate: pass every chunk through, take the return
    } else {
      result = await n;
    }
    try {
      const rec = usageFrom(result); // TurnStepInput carries no usage; the result does
      if (rec) {
        // Cost rides the record when the pricing table knows the model
        // (e.model is the engine's resolved name for this step); in+cacheR
        // approximates the context the request sat in.
        const rates = resolvePricing(e.model, pricing);
        if (rates) rec.cost = computeCost(rec, rates);
        rec.ctx = rec.in + rec.cacheR;
        history.push(rec);
        if (history.length > MAX_POINTS) history = history.slice(-MAX_POINTS);
        if (rec.cost) costAll += rec.cost;
        await safe(async () => {
          // The rolling window must survive restarts — 3.7.0 dropped this
          // write, freezing every panel at whatever the store last held;
          // cost-total rides the same write.
          await $.store.set('usage-history', history);
          await $.store.set('usage-cost-total', costAll);
        }, null);
        // Context-budget alert: one toast per threshold per fill cycle; a
        // drop back under 70% (a compact, a new session) re-arms them. The
        // ratio uses the session's live context figures — a 1M-window session
        // must not be told it is "80% full" at 160k tokens.
        await safe(async () => {
          const u = await $.session.usage(); // the status line's own figures
          if (u && u.context && typeof u.context.window === 'number' && u.context.window > 0) sessionCtx = u.context;
        }, null);
        const ratio =
          (sessionCtx && typeof sessionCtx.tokens === 'number' ? sessionCtx.tokens : rec.ctx) /
          (sessionCtx ? sessionCtx.window : ctxWindow);
        if (ratio >= 0.9 && warnedCtx < 0.9) {
          warnedCtx = 0.9;
          $.ui.toast(`ccsl: 上下文已用 ${Math.round(ratio * 100)}% — 建议 /compact 压缩`);
        } else if (ratio >= 0.8 && warnedCtx < 0.8) {
          warnedCtx = 0.8;
          $.ui.toast(`ccsl: 上下文已用 ${Math.round(ratio * 100)}%`);
        }
        if (ratio < 0.7) warnedCtx = 0;
        await safe(async () => {
          await $.ui.invalidate('ui.render');
        }, null);
      }
    } catch {
      /* recording must never break the stream */
    }
    return result;
  });

  // /ccsl-usage — instant command, zero model turns, works while Claude runs.
  on('command.run', { command: 'ccsl-usage' }, async ($, e) => {
    await safe(async () => {
      await $.ui.open({ id: PANE, title: 'Usage', focus: true, closeOnEscape: true });
    }, null);
    return { text: 'cc-statusline: opening the usage pane (Esc closes it; /ccsl-usage reopens).' };
  }).catch(() => {});

  // /ccsl-buttons — reload the config file after editing it. Invalidates the
  // draws (a reload without a redraw keeps showing the old buttons), reports
  // skipped entries, and says why a parse failed instead of "could not load".
  on('command.run', { command: 'ccsl-buttons' }, async ($, e) => {
    let msg = 'cc-statusline: could not load the config.';
    try {
      const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'));
      const cfgPath = `${home}/.claude/ccsl-buttons.json`.replace(/\\/g, '/');
      const text = await $.fs.read(cfgPath);
      const up = templateUpgrade(text);
      const n = applyConfigText(up || text);
      if (up) {
        await safe(async () => await $.fs.write(cfgPath, up), null);
        msg = `cc-statusline: 旧出厂模板已升级 — ${n} 个按钮（${cfgPath}）。`;
      } else {
        msg = `cc-statusline: loaded ${n} button(s) from ${cfgPath}.`;
      }
      if (configNote) msg += ` · ${configNote}`;
      $.ui.invalidate('ui.render');
    } catch (err) {
      configNote = `配置加载失败：${err && err.message}（沿用上次配置）`;
      msg = `cc-statusline: 配置加载失败 — ${err && err.message}（沿用上次配置）`;
    }
    return { text: msg };
  }).catch(() => {});

  // /ccsl — toggle the launcher from the composer. This open is
  // person-attributed (the person's command): placed at ANY width and it
  // TAKES the keyboard — the fix for the band path, where a press on the
  // band holds the keys and the pane opens without them (hotkeys dead until
  // a click or ctrl+x tab). Also the only entry while hidden below hideBelow.
  on('command.run', { command: 'ccsl' }, async ($, e) => {
    let msg = 'cc-statusline: opening the launcher.';
    await safe(async () => {
      const panes = await $.ui.panes();
      if (panes.some(p => p.id === BUTTONS_PANE)) {
        paneUp = false;
        await $.ui.close({ id: BUTTONS_PANE });
        msg = 'cc-statusline: launcher closed.';
      } else {
        paneUp = true;
        await $.ui.open({
          id: BUTTONS_PANE,
          title: `${(toggle || defaultToggle()).label} 启动器`,
          focus: true,
          closeOnEscape: true,
          rows: launcherRows(),
        });
      }
    }, null);
    return { text: msg };
  }).catch(() => {});

  // Usage records behind 常用 › SKILL and › 命令. Both are gates: each counts
  // and passes everything through untouched; the store write is not awaited,
  // so no command or skill ever waits on it.
  on('skill.prompt', async ($, e, next) => {
    noteSkill(e && e.skill, e && e.pluginName);
    safe(async () => {
      await $.store.set('skill-counts', skillCounts);
    }, null);
    return next(e);
  });
  on('command.run', async ($, e, next) => {
    noteCommand(e && e.command);
    safe(async () => {
      await $.store.set('command-counts', commandCounts);
    }, null);
    return next(e);
  }).catch(() => {});

  // The launcher's body for whichever category is on screen — the same shape
  // in the pane and in the band fallback. pressButton and switchTo are handed
  // in from the hook that bound $ (helpers never receive $ nouns); this layer
  // only lays out. One card in the kind's color: a row of kind chips, a row of
  // category chips, the category's title, then the buttons — two per row in
  // fixed-width cells (wrapping below ~44 cols), or one per line for links
  // and commands with the target shown dim beside the label (bookmark
  // address / the actual argv). A chip is a plain button and the active one
  // carries its mark in the label, "[快捷]", because a plain button ignores
  // variant. No emoji in button labels: terminals render them at inconsistent
  // widths and they collide with the text; they live in the title. The
  // finished command's result line is colored by exit code.
  function launcherEls(ui, pressButton, switchTo, keyPrefix, cols, digitChips) {
    const kinds = launcherKinds();
    const cur = currentView(kinds);
    if (!cur) return [];
    let firstBtn = true;
    // Element keys must be unique or the engine refuses the whole tree: an
    // ordinal suffix settles whatever the config hands us.
    const seenKeys = new Set();
    const keyOf = base => {
      let k = base, i = 2;
      while (seenKeys.has(k)) k = `${base}#${i++}`;
      seenKeys.add(k);
      return k;
    };
    const chip = (base, hotkey, label, active, onPress) => {
      const props = { key: keyOf(base), plain: true, label: active ? `[${label}]` : label, onPress };
      if (hotkey) props.hotkey = hotkey;
      if (firstBtn) {
        firstBtn = false;
        props.autoFocus = true; // the focus ring starts here once the pane has the keys
      }
      return ui.Box({ key: keyOf(`${base}-cell`), marginRight: 2, children: [ui.Button(props)] });
    };
    const shownKind = cur.kind.key;
    const body = [
      ui.Box({
        key: `${keyPrefix}-kinds`,
        flexDirection: 'row',
        flexWrap: 'wrap',
        children: kinds.map(k =>
          chip(
            `${keyPrefix}-kind-${k.key}`,
            k.hotkey,
            k.title,
            k.key === shownKind,
            switchTo(k.key, k.key === shownKind ? cur.cat.key : k.cats[0].key)
          )
        ),
      }),
    ];
    if (cur.kind.cats.length > 1) {
      body.push(
        ui.Box({
          key: `${keyPrefix}-cats`,
          flexDirection: 'row',
          flexWrap: 'wrap',
          // Digits pick a category — except in the inline form, where a bare
          // digit typed into an empty composer would answer a band button.
          children: cur.kind.cats.map((c, i) =>
            chip(
              `${keyPrefix}-cat-${c.key}`,
              digitChips && i < 9 ? String(i + 1) : null,
              c.title,
              c.key === cur.cat.key,
              switchTo(shownKind, c.key)
            )
          ),
        })
      );
    }
    body.push(
      ui.Text({
        key: `${keyPrefix}-title`,
        color: cur.kind.color,
        bold: true,
        children: `${cur.kind.mark} ${cur.kind.title} › ${cur.cat.title}`,
      })
    );
    const buttonEl = it => {
      const props = {
        key: keyOf(`ccsl-btn-${shortId(it.id)}`),
        hotkey: it.hotkey,
        plain: true,
        onPress: pressButton(it.b),
      };
      if (!it.hotkey) delete props.hotkey; // more buttons than letters: none left to give
      if (firstBtn) {
        firstBtn = false;
        props.autoFocus = true; // the focus ring starts here once the pane has the keys
      }
      const detail = it.b.url ? displayUrl(it.b.url) : Array.isArray(it.b.run) ? displayRun(it.b.run) : null;
      return detail
        ? ui.Button({
            ...props,
            children: [
              it.b.label,
              ui.Text({ key: `ccsl-det-${props.key}`, dimColor: true, children: `  ${detail}` }),
            ],
          })
        : ui.Button({ ...props, label: it.b.label });
    };
    const withDetail = cur.cat.items.some(it => it.b.url || Array.isArray(it.b.run));
    if (!cur.cat.items.length) {
      body.push(
        ui.Text({
          key: `${keyPrefix}-empty`,
          dimColor: true,
          children:
            shownKind === 'used'
              ? '还没有记录 — 按过的按钮、用过的 skill 和命令会出现在这里'
              : '这个分类里还没有按钮',
        })
      );
    } else if (withDetail) {
      for (const it of cur.cat.items) body.push(buttonEl(it));
    } else {
      for (const [ri, row] of pairRows(cur.cat.items).entries()) {
        body.push(
          ui.Box({
            key: `${keyPrefix}-row-${ri}`,
            flexDirection: 'row',
            flexWrap: 'wrap',
            children: row.map((it, i) =>
              ui.Box({
                key: `${keyPrefix}-cell-${ri}-${i}`,
                width: 20,
                marginRight: i ? 0 : 2,
                children: [buttonEl(it)],
              })
            ),
          })
        );
      }
    }
    if (lastRun && cur.cat.items.some(it => Array.isArray(it.b.run))) {
      body.push(
        ui.Text({
          key: `${keyPrefix}-lastrun`,
          color: lastRun.exitCode === 0 ? 'success' : 'error',
          children: `↳ ${lastRun.label}: exit ${lastRun.exitCode}${lastRun.tail ? ` · ${lastRun.tail}` : ''}`,
        })
      );
    }
    return [
      ui.Box({
        key: `${keyPrefix}-card`,
        borderStyle: 'round',
        borderColor: cur.kind.color,
        flexDirection: 'column',
        alignItems: 'center',
        width: cols ? Math.min(cols, 56) : undefined,
        paddingX: 1,
        children: body,
      }),
    ];
  }

  // The launcher pane: every section in one view + hint. Answering (no next)
  // means we own this body entirely.
  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== BUTTONS_PANE) return next(e);
    const ui = await safe(async () => $.ui.resolve(e), null);
    if (!ui || !ui.Box || !ui.Button || !ui.Text) return next(e);
    const pressButton = b => async () => {
      // Dispatch by action type. Every $ call happens right here (the
      // $-noun discipline), and every path toasts — silent failures were
      // how dead buttons stayed undiagnosable.
      try {
        if (b.clearUsed) {
          // 常用 › 清空记录: forget every record, here and in the store.
          presses = {};
          skillCounts = {};
          commandCounts = {};
          recent = { at: 0, items: [] };
          recentOff = true;
          // 常用 has nothing left to show: leave it, and remember that — a view
          // left pointing at it would read the history tail right back.
          const firstKind = launcher.kinds[0];
          view = firstKind && firstKind.cats[0] ? { kind: firstKind.key, cat: firstKind.cats[0].key } : null;
          await safe(async () => {
            for (const key of ['launcher-presses', 'skill-counts', 'command-counts']) await $.store.delete(key);
            if (view) await $.store.set('launcher-view', view);
            else await $.store.delete('launcher-view');
          }, null);
          await safe(async () => {
            await $.ui.invalidate('ui.render');
          }, null);
          $.ui.toast('ccsl: 已清空常用记录');
          return;
        }
        // One more use of this button (inlined — $ nouns never reach helpers).
        notePress(b);
        safe(async () => {
          await $.store.set('launcher-presses', presses);
        }, null);
        if (b.url) {
          $.ui.toast(`opening ${b.url}`);
          $.process
            .run(browserArgv(b.url))
            .then(() => {})
            .catch(err => $.ui.toast(`ccsl: ${err && err.message}`));
        } else if (typeof b.slash === 'string' || typeof b.prompt === 'string') {
          // Fill the composer and let the person press Enter — nothing runs
          // without confirmation (and a plugin's prompt.submit can't run
          // interactive commands like /model at all: it queues a turn of its
          // own instead). Collapse whichever launcher form is up first — the
          // close is AWAITED so the composer takes the keys before the fill
          // (inlined — $ nouns never reach helpers).
          if (inlineUp) {
            inlineUp = false;
            $.ui.invalidate('ui.render');
          }
          if (paneUp) {
            paneUp = false;
            await safe(async () => await $.ui.close({ id: BUTTONS_PANE }), null);
          }
          const text = typeof b.slash === 'string' ? `/${b.slash}` : b.prompt;
          // replace, not insert: 'insert' splices at the caret, so a
          // half-typed draft would end up mashed around the template; the
          // button IS the next input (d.ts PromptFillMode).
          await $.prompt
            .fill({ text, mode: 'replace' })
            .then(r => {
              if (r && r.isFilled === false) {
                $.ui.toast(`ccsl: 无法填入${r.refusal === 'dialog' ? '（对话框占用）' : r.refusal === 'no_composer' ? '（无可用的输入框）' : ''}`);
              } else {
                $.ui.toast('已填入 — Enter 执行');
              }
            })
            .catch(err => $.ui.toast(`ccsl: ${err && err.message}`));
        } else if (Array.isArray(b.run)) {
          // A second press while the same command runs is a no-op — two
          // presses used to start two processes.
          const runKey = b.run.join(' ');
          if (runningCmd === runKey) {
            $.ui.toast(`${b.label}: 已在运行中…`);
          } else {
            runningCmd = runKey;
            $.ui.toast(`${b.label}: running…`);
            $.process
              .run(hostArgv(b.run), { timeoutMs: 600000 })
              .then(r => {
                const tail = ((r.stdout || '') + (r.stderr || '')).trim().slice(-160);
                lastRun = { label: b.label, exitCode: r.exitCode, tail };
                $.ui.invalidate('ui.render');
                $.ui.toast(`${b.label}: exit ${r.exitCode}`);
              })
              .catch(err => {
                lastRun = { label: b.label, exitCode: '?', tail: err && err.message };
                $.ui.invalidate('ui.render');
                $.ui.toast(`${b.label}: ${err && err.message}`);
              })
              .finally(() => {
                runningCmd = null;
              });
          }
        } else {
          const paneId = b.pane || PANE;
          $.ui
            .open({
              id: paneId,
              title: b.label,
              focus: true,
              closeOnEscape: true,
              // rows is only a request, but without it the pane seats at a
              // third — the launcher asks for its full height like /ccsl.
              rows: paneId === BUTTONS_PANE ? launcherRows() : undefined,
            })
            .then(() => $.ui.toast(`${b.label}: opened`))
            .catch(err => $.ui.toast(`ccsl: ${err && err.message}`));
        }
      } catch (err) {
        $.ui.toast(`ccsl: ${err && err.message}`);
      }
    };
    const kids = [];
    if (configNote) {
      // A config that quietly degrades is undiagnosable — the pane says it.
      kids.push(ui.Text({ key: 'ccsl-cfgwarn', color: 'error', children: `⚠ ${configNote}` }));
    }
    // Usage overview at a glance (no pane-hopping); details stay one
    // hotkey away in the usage pane.
    {
      const t2 = totals();
      const bars2 = spark(history.slice(-40).map(r => r.out));
      if (bars2) {
        kids.push(
          ui.Text({
            key: 'ccsl-ov',
            dimColor: true,
            children: `${bars2}  ${fmt(t2.out)}o · $${t2.cost.toFixed(2)} · ${history.length}req`,
          })
        );
      }
    }
    // 最近 is read only while 常用 is on screen, from the tail of Claude Code's
    // own history file, at most every 30 s; the text is shown and dropped,
    // never stored (inlined — $ nouns never reach helpers).
    if (historyOn && !recentOff && view && view.kind === 'used') {
      await safe(async () => {
        if (Date.now() - recent.at < 30000) return;
        const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'));
        if (!home) return;
        recent = { at: Date.now(), items: recent.items };
        const file = `${home}/.claude/history.jsonl`.replace(/\\/g, '/');
        const { size } = await $.fs.stat(file);
        const offset = Math.max(0, size - 256 * 1024);
        const text = await $.fs.read(file, { offset, length: size - offset });
        recent = { at: Date.now(), items: parseRecent(text, await $.session.cwd(), 8) };
      }, null);
    }
    // A chip press switches the screen: the state changes and the redraw is
    // asked for at once; the place is remembered after (inlined — $ nouns
    // never reach helpers). In the pane, digits pick a category.
    const switchTo = (kind, cat) => () => {
      view = { kind, cat };
      safe(async () => {
        await $.ui.invalidate('ui.render');
      }, null);
      safe(async () => {
        await $.store.set('launcher-view', view);
      }, null);
    };
    launcherEls(ui, pressButton, switchTo, 'ccsl-pane', e.props && e.props.bodyColumns, true).forEach(k => kids.push(k));
    kids.push(
      ui.Text({
        key: 'ccsl-btns-hint',
        dimColor: true,
        children: '编辑 ~/.claude/ccsl-buttons.json · /ccsl-buttons 重载 · Esc 关闭',
      })
    );
    return ui.Box({ key: 'ccsl-buttons-pane', flexDirection: 'column', children: kids });
  });

  // Quick-action band above the prompt: ONE toggle button that opens and
  // closes the launcher. The open/close must leave this press dispatch
  // synchronously — the engine credits a pane open to the person's press
  // only then; anything after an await counts as the plugin acting alone and
  // waits undrawn below 144 columns. So the toggle branches on tracked state
  // and reads the open() result afterwards for the inline fallback. A draw
  // site is answered with a tree: compose ours UNDER whatever the rest of
  // the chain drew, and yield entirely while a survey holds the band.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props && e.props.hasSurvey) return next(e);
    // band:false — command-only users want the row gone.
    if (!bandOn) return next(e);
    const ui = await safe(async () => $.ui.resolve(e), null);
    if (!ui || !ui.Box || !ui.Button || !ui.Text) return next(e);
    // Re-sync with the engine's record (Esc closes, reloads, wider terms).
    const panes = await safe(async () => await $.ui.panes(), null);
    if (panes) paneUp = panes.some(p => p.id === BUTTONS_PANE && p.isPlaced !== false);
    // hideBelow — a terminal narrower than this gets SILENCE: nothing drawn,
    // anything open collapsed (checked AFTER the re-sync so an open pane is
    // actually seen and closed); a small window is never fought over. /ccsl
    // still reaches the launcher.
    const width = e.props && e.props.bodyColumns;
    if (typeof width === 'number' && width > 0 && width < hideBelow) {
      if (inlineUp) inlineUp = false;
      if (paneUp) {
        paneUp = false;
        $.ui.close({ id: BUTTONS_PANE }).catch(() => {});
      }
      return next(e);
    }
    const t = toggle || defaultToggle();
    // Synchronous dispatch — no await before open/close, ever (see above).
    const togglePress = () => {
      try {
        if (paneUp) {
          paneUp = false;
          $.ui.close({ id: BUTTONS_PANE }).catch(err => $.ui.toast(`ccsl: ${err && err.message}`));
        } else if (inlineUp) {
          inlineUp = false;
          $.ui.invalidate('ui.render');
        } else {
          paneUp = true;
          $.ui
            .open({
              id: BUTTONS_PANE,
              title: `${(toggle || defaultToggle()).label} 启动器`,
              focus: true,
              closeOnEscape: true,
              rows: launcherRows(),
            })
            .then(r => {
              if (r && r.isPlaced === false) {
                paneUp = false;
                inlineUp = true;
                $.ui.toast(`ccsl: 面板暂不摆放 (${r && r.reason}) — 已在带内展开`);
                $.ui.invalidate('ui.render');
              }
            })
            .catch(err => {
              paneUp = false;
              $.ui.toast(`ccsl: ${err && err.message}`);
            });
        }
      } catch (err) {
        paneUp = false;
        $.ui.toast(`ccsl: ${err && err.message}`);
      }
    };
    // toggle.colors: each letter a colored Text child drawn in place of the
    // label (the label still names the control); a letter with no usable
    // color stays a plain string. Opt-in because of what the 3.6.0 real
    // machine showed: styled children keep their own color, so the focus and
    // pointer inversion no longer covers the letters.
    const letters = t.colors
      ? Array.from(t.label).map((ch, i) =>
          t.colors[i] ? ui.Text({ key: `ccsl-toggle-${i}`, color: t.colors[i], children: ch }) : ch)
      : null;
    const toggleBtn = letters
      ? ui.Button({
          key: 'ccsl-toggle',
          label: t.label,
          hotkey: t.hotkey,
          variant: 'primary',
          children: letters,
          onPress: togglePress,
        })
      : ui.Button({
          key: 'ccsl-toggle',
          label: t.label,
          hotkey: t.hotkey,
          variant: 'primary',
          onPress: togglePress,
        });
    // The toggle stays at the LEFT of the band; while a model turn runs, a
    // dim marker beside it says so (e.props.isWorking is the engine's word).
    const rowKids = [toggleBtn];
    if (e.props && e.props.isWorking) {
      rowKids.push(ui.Text({ key: 'ccsl-working', dimColor: true, children: ' · 运行中' }));
    }
    const kids = [
      ui.Box({
        key: 'ccsl-band-row',
        flexDirection: 'row',
        children: rowKids,
      }),
    ];
    if (inlineUp) {
      // The inline fallback mirrors the pane's launcher — same sections, same
      // dispatch, duplicated here because the press factory must bind this
      // hook's $ (helpers never receive $ nouns).
      const pressButton = b => async () => {
        try {
          if (b.clearUsed) {
            // 常用 › 清空记录: forget every record, here and in the store.
            presses = {};
            skillCounts = {};
            commandCounts = {};
            recent = { at: 0, items: [] };
            recentOff = true;
            // 常用 has nothing left to show: leave it, and remember that.
            const firstKind = launcher.kinds[0];
            view = firstKind && firstKind.cats[0] ? { kind: firstKind.key, cat: firstKind.cats[0].key } : null;
            await safe(async () => {
              for (const key of ['launcher-presses', 'skill-counts', 'command-counts']) await $.store.delete(key);
              if (view) await $.store.set('launcher-view', view);
              else await $.store.delete('launcher-view');
            }, null);
            await safe(async () => {
              await $.ui.invalidate('ui.render');
            }, null);
            $.ui.toast('ccsl: 已清空常用记录');
            return;
          }
          // One more use of this button (inlined — $ nouns never reach helpers).
          notePress(b);
          safe(async () => {
            await $.store.set('launcher-presses', presses);
          }, null);
          if (b.url) {
            $.ui.toast(`opening ${b.url}`);
            $.process
              .run(browserArgv(b.url))
              .then(() => {})
              .catch(err => $.ui.toast(`ccsl: ${err && err.message}`));
          } else if (typeof b.slash === 'string' || typeof b.prompt === 'string') {
            if (inlineUp) {
              inlineUp = false;
              $.ui.invalidate('ui.render');
            }
            if (paneUp) {
              paneUp = false;
              await safe(async () => await $.ui.close({ id: BUTTONS_PANE }), null);
            }
            const text = typeof b.slash === 'string' ? `/${b.slash}` : b.prompt;
            await $.prompt
              .fill({ text, mode: 'replace' })
              .then(r => {
                if (r && r.isFilled === false) {
                  $.ui.toast(`ccsl: 无法填入${r.refusal === 'dialog' ? '（对话框占用）' : r.refusal === 'no_composer' ? '（无可用的输入框）' : ''}`);
                } else {
                  $.ui.toast('已填入 — Enter 执行');
                }
              })
              .catch(err => $.ui.toast(`ccsl: ${err && err.message}`));
          } else if (Array.isArray(b.run)) {
            const runKey = b.run.join(' ');
            if (runningCmd === runKey) {
              $.ui.toast(`${b.label}: 已在运行中…`);
            } else {
              runningCmd = runKey;
              $.ui.toast(`${b.label}: running…`);
              $.process
                .run(hostArgv(b.run), { timeoutMs: 600000 })
                .then(r => {
                  const tail = ((r.stdout || '') + (r.stderr || '')).trim().slice(-160);
                  lastRun = { label: b.label, exitCode: r.exitCode, tail };
                  $.ui.invalidate('ui.render');
                  $.ui.toast(`${b.label}: exit ${r.exitCode}`);
                })
                .catch(err => {
                  lastRun = { label: b.label, exitCode: '?', tail: err && err.message };
                  $.ui.invalidate('ui.render');
                  $.ui.toast(`${b.label}: ${err && err.message}`);
                })
                .finally(() => {
                  runningCmd = null;
                });
            }
          } else {
            const paneId = b.pane || PANE;
            $.ui
              .open({
                id: paneId,
                title: b.label,
                focus: true,
                closeOnEscape: true,
                rows: paneId === BUTTONS_PANE ? launcherRows() : undefined,
              })
              .then(() => $.ui.toast(`${b.label}: opened`))
              .catch(err => $.ui.toast(`ccsl: ${err && err.message}`));
          }
        } catch (err) {
          $.ui.toast(`ccsl: ${err && err.message}`);
        }
      };
      // 最近 is read only while 常用 is on screen (same as the pane; inlined
      // because this hook's $ is the only one that may be called here).
      if (historyOn && !recentOff && view && view.kind === 'used') {
        await safe(async () => {
          if (Date.now() - recent.at < 30000) return;
          const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'));
          if (!home) return;
          recent = { at: Date.now(), items: recent.items };
          const file = `${home}/.claude/history.jsonl`.replace(/\\/g, '/');
          const { size } = await $.fs.stat(file);
          const offset = Math.max(0, size - 256 * 1024);
          const text = await $.fs.read(file, { offset, length: size - offset });
          recent = { at: Date.now(), items: parseRecent(text, await $.session.cwd(), 8) };
        }, null);
      }
      const switchTo = (kind, cat) => () => {
        view = { kind, cat };
        safe(async () => {
          await $.ui.invalidate('ui.render');
        }, null);
        safe(async () => {
          await $.store.set('launcher-view', view);
        }, null);
      };
      // No digit chips here: the inline launcher is the band, and a bare digit
      // typed into an empty composer answers a band button.
      launcherEls(ui, pressButton, switchTo, 'ccsl-inline', e.props && e.props.bodyColumns, false).forEach(k => kids.push(k));
      kids.push(ui.Text({ key: 'ccsl-inline-hint', dimColor: true, children: `再按一次 ${(toggle || defaultToggle()).label} 收起` }));
    }
    const band = ui.Box({ key: 'ccsl-band', flexDirection: 'column', children: kids });
    const inner = await safe(() => next(e), null);
    if (inner && typeof inner === 'object') {
      return ui.Box({
        key: 'ccsl-band-wrap',
        flexDirection: 'column',
        children: [inner, band],
      });
    }
    return band;
  });

  // The usage pane: sparkline of per-request output tokens + colored
  // cumulative totals. Answering (no next) means we own this body entirely.
  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE) return next(e);
    const ui = await safe(async () => $.ui.resolve(e), null);
    if (!ui || !ui.Box || !ui.Text) return next(e);
    // Self-heal: if session.start's restore failed (or landed after this
    // draw), pull the persisted history right here — the pane never lies about
    // having no data while the store holds some.
    if (!history.length) {
      await safe(async () => {
        const saved = await $.store.get('usage-history');
        if (Array.isArray(saved))
        history = saved.filter(r => r && typeof r.out === 'number').slice(-MAX_POINTS);
      }, null);
    }
    const t = totals();
    const recent = history.slice(-60);
    const bars = spark(recent.map(r => r.out));
    const last = history[history.length - 1];
    // The same figures the status line shows: the session's live context when
    // the engine reports it, else our own estimate over the configured window.
    await safe(async () => {
      const u = await $.session.usage(); // the status line's own figures
      if (u && u.context && typeof u.context.window === 'number' && u.context.window > 0) sessionCtx = u.context;
    }, null);
    let ctxTxt = null;
    if (last && last.ctx) {
      const live = sessionCtx && typeof sessionCtx.window === 'number' ? sessionCtx : null;
      const tokens = live && typeof live.tokens === 'number' ? live.tokens : last.ctx;
      const win = live ? live.window : ctxWindow;
      const pct = live && typeof live.percent === 'number' ? Math.round(live.percent) : Math.round((tokens / win) * 100);
      ctxTxt = `ctx ${fmt(tokens)}/${fmt(win)} (${Math.min(99, pct)}%)`;
    }
    return ui.Box({
      key: 'ccsl-pane',
      flexDirection: 'column',
      children: [
        ui.Button({
          key: 'ccsl-back',
          label: '← 返回启动器',
          hotkey: 'b',
          plain: true,
          onPress: () => {
            // Back to the launcher — panes are tabs, this un-buries it.
            try {
              $.ui.open({
                id: BUTTONS_PANE,
                title: `${(toggle || defaultToggle()).label} 启动器`,
                focus: true,
                closeOnEscape: true,
                rows: launcherRows(),
              });
            } catch (err) {
              $.ui.toast(`ccsl: ${err && err.message}`);
            }
          },
        }),
        ui.Text({
          key: 'ccsl-spark',
          color: 'cyan',
          children: bars ? `out/request ${bars}` : 'no usage recorded yet — run a prompt first',
        }),
        ui.Box({
          key: 'ccsl-totals',
          flexDirection: 'row',
          children: [
            ui.Text({ key: 'ccsl-tot-req', dimColor: true, children: `最近${history.length}次请求(含子代理)   ` }),
            ui.Text({ key: 'ccsl-tot-out', color: 'cyan', children: `out ${fmt(t.out)}   ` }),
            ui.Text({ key: 'ccsl-tot-in', color: 'green', children: `in ${fmt(t.in)}   ` }),
            ui.Text({ key: 'ccsl-tot-cr', color: 'magenta', children: `cacheR ${fmt(t.cacheR)}   ` }),
            ui.Text({ key: 'ccsl-tot-cw', color: 'yellow', children: `cacheW ${fmt(t.cacheW)}` }),
          ],
        }),
        ui.Text({
          key: 'ccsl-cost',
          color: 'yellow',
          children: pricing
            ? `cost $${t.cost.toFixed(2)} 最近${history.length}次 · $${costAll.toFixed(2)} 累计`
            : 'cost — 无定价表（~/.claude/pricing.json，跑一次 pricing-updater 生成）',
        }),
        ...(ctxTxt
          ? [ui.Text({ key: 'ccsl-ctx', dimColor: true, children: ctxTxt })]
          : []),
        ui.Text({ key: 'ccsl-hint', dimColor: true, children: 'Esc closes · /ccsl-usage reopens' }),
      ],
    });
  });
}
