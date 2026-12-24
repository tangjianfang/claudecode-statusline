# cc-statusline

A custom status line for [Claude Code](https://claude.ai/code): model, output TPS, token/cost totals, git branch, context usage, prompt-cache health and rate limits — plus one row per subagent. Single-file Node.js scripts, zero dependencies (built-ins only), Node ≥ 16 or Bun.

![cc-statusline running in Claude Code with multiple subagents](docs/cc-statusline-preview.png)

## What it shows

Main session — two lines; every segment appears only when the data exists:

```
[Sonnet 5] 📁 my-project 🌿 main PR#123👀 🌳wt:my-wt ctx:42%/200k
TPS:38.2 out:1.2k cache:15k pc:87%(5m) Σ↓120k ↑8.4k +120/-15 ~cost:$0.31 dur:2m 14s 5h:24% (2h06m) 7d:81% sp:45% ⚡fast 🧠think eff:high mcp:5/7
```

| Segment | Meaning |
|---|---|
| `[model]` `📁` `🌿` `PR#` | Model, cwd (clickable `file://` link), branch (clickable link to its GitHub / GitLab / Bitbucket page), PR/MR number (clickable link to the PR page) |
| `PR#123👀` / `MR#` | PR number + review state; GitLab merge requests render `MR#` |
| `🌳wt:` / `🤖` | Worktree name (worktree sessions and plain linked worktrees; clickable in worktree sessions) / agent name (`--agent` sessions) |
| `ctx:42%/200k` | Context usage against the actual window size (green → yellow → red) |
| `TPS:38.2` | Output tokens/sec of the last response; `(Xm ago)` once it's over 2 min stale |
| `out:` `cache:` | Last response's output / cache-read tokens |
| `pc:87%(5m)` `⚠tools` | Prompt-cache hit ratio + TTL (`(cold)` while rebuilding) — every miss re-bills cache-write on the whole prefix; `⚠` names the diagnosed cause of the last miss (`tools` / `sysprompt` / `ttl5m` / `server`) |
| `Σ↓ ↑` | Session-wide input/output token totals |
| `+120/-15` | Lines added / removed |
| `~cost:` | Self-computed cost (see below); `~cost?:` marks the untrusted client-estimate fallback |
| `dur:` | Session duration |
| `5h:` `7d:` `sp:` | Rate-limit / spend-limit usage, with a compact time-to-reset; `sp:` shows `$used/$limit` dollars behind a gateway when available |
| `⚡fast` `🧠think` `eff:` `VIM:` `style:` | Mode flags; the trailing `v2.x` is the Claude Code version, `ccsl2.x` the status line's own version (a stale install becomes visible) |
| `mcp:5/7` | MCP servers: enabled over installed, counted from Claude Code's own config: user, project and project-local servers plus the ones enabled plugins ship, honouring what `/mcp` switched off and the approvals in a trusted project's `.claude/settings.json` and `settings.local.json`; `mcp:0` when none. Config-level only — whether a server actually connected is not knowable from a status line |

Subagent rows — one line per task, real stats from the agent's own transcript when available (`TPS`), payload-derived fallback otherwise (`tok/s`):

```
local_agent  running  Verifying soak.sh binary configuration  67.5TPS  tok:198k(20%)  out:8.7k  1h7m  ~$1.23
Explore      running  166.7tok/s  tok:50k(25%)  5m00s  ~$0.01  eff:high
```

## Install

```bash
npm install -g @tangjianfang/claudecode-statusline
```

Done — the postinstall copies `statusline.js` to `~/.claude/`, registers it as both `statusLine` and `subagentStatusLine`, and seeds `~/.claude/pricing.json`. Restart Claude Code. Also published under the shorter name `@tangjianfang/cc-statusline`.

Other package managers and newer npm (all tested; the only difference is whether the wiring postinstall is allowed to run):

| Manager | Command | Wiring |
|---|---|---|
| npm ≤ 11 | `npm install -g @tangjianfang/claudecode-statusline` | automatic |
| npm 12+ | add `--allow-scripts=@tangjianfang/claudecode-statusline` to the install (or `npm config set allow-scripts=@tangjianfang/claudecode-statusline --location=user` once, for all global installs) — npm v12 blocks install scripts by default | after `--allow-scripts` |
| Yarn Classic (v1) | `yarn global add @tangjianfang/claudecode-statusline` | automatic |
| Bun | `bun add -g @tangjianfang/claudecode-statusline` then `bun pm -g trust @tangjianfang/claudecode-statusline` | after `trust` |
| pnpm (v10+) | `pnpm add -g @tangjianfang/claudecode-statusline` then `pnpm approve-builds -g` | after approval |
| Yarn Berry (v2+) | add as a project dependency, then run `cc-statusline --install` once | manual (Berry removed `global add`) |

Under Bun the registered interpreter is the real Bun binary, so Node doesn't need to be installed. Manual wiring works everywhere: `cc-statusline --install` (or `git clone` + `./install.sh`); check what's wired with `cc-statusline status`.

> **Installed with Bun, pnpm or npm 12+ and the status line doesn't show?** Nothing is broken — those managers block package install scripts by default, so the wiring postinstall never ran (Bun prints one easy-to-miss line, `Blocked 2 postinstalls`). Run `cc-statusline --install` to wire it manually, or let the scripts run as shown in the table above.

> **Upgrading from v1.x?** The `loopctl` auto-continue loop was removed — Claude Code has native `/goal` now. The postinstall deregisters its Stop hook and deletes the old files automatically.

## Cost estimation

Claude Code's `total_cost_usd` is priced at Anthropic's rates — wrong when you route to a third-party model via `ANTHROPIC_BASE_URL` (MiniMax, GLM, Kimi, …). So the script self-computes cost from the transcript's token counts × a plain, editable pricing table:

```
cost = freshInput/1M × in + output/1M × out + cacheRead/1M × cacheRead + cacheCreate/1M × cacheWrite
```

`pricing.json` ships with the repo and is seeded to `~/.claude/pricing.json` on install (never overwrites your copy). It covers the canonical chat models of Anthropic, OpenAI, Gemini, MiniMax, DeepSeek, Llama, Mistral, Grok, Cohere, Qwen, Z.ai/GLM and Moonshot/Kimi, keyed by model name — exact match first, then longest substring (`glm-5.3[1m]` matches `glm-5.3`). No match → falls back to the client estimate, shown as `~cost?:`.

Refresh rates on demand (deliberately no auto-update — rewriting rate data in the background is not this tool's job):

```bash
pricing-updater                                  # merge fresh rates into ~/.claude/pricing.json
pricing-updater --list minimax                   # inspect matching keys + rates, write nothing
pricing-updater --out pricing.json --overwrite   # maintainer: refresh the repo's shipped copy
```

## How it works

Claude Code pipes a JSON payload on stdin. Per-message token/timing data isn't in it, so the script re-parses the JSONL transcript at `transcript_path`, pairing each assistant message's `usage.output_tokens` with the preceding user-message timestamp to derive TPS, and accumulating session-wide totals (sidechain entries feed the Σ totals but not the main-line figures). Subagent stats come from `<project dir>/<session id>/subagents/agent-<task id>.jsonl`, parsed the same way. To see what your build actually sends: `touch ~/.claude/statusline-debug`, reproduce, then read `~/.claude/statusline-payloads.log`.

## Companion mod (quick buttons + usage pane)

A Claude Code **mod** shipped alongside the status line. It runs inside Claude Code, so it can do things a status-line subprocess can't: hotkeyed buttons and per-request usage stats, straight from the engine.

### Quick start

`cc-statusline --install` offers to copy it to `~/.claude/skills/cc-statusline-mod/` (loaded at every startup); preview one session with `claude --plugin-dir /path/to/node_modules/@tangjianfang/claudecode-statusline/mod`. Then:

1. Press `m` (or click `CCS`, the accent-colored button at the left of the band) — the launcher opens
2. Pick a kind (`q` 快捷 / `w` 提示词 / `e` 常用), a category (`1`–`9`), then a button (its letter) — or just click. Opened from the band the pane has no keys yet (the band holds them and focus is only a request); click the pane, or run `/ccsl`, which places it with the keyboard at any width. Links and commands run at once; prompts and mode switches **fill the composer** — review, then Enter. The launcher reopens on the category you left it on. Esc closes

What you see — one category at a time, behind two rows of chips:

```
╭─────────────────────────────────────────────╮
│ ▁▂▃▅▃▂▁  295ko · $13.59 · 240req           │
│ q: [快捷]    w: 提示词    e: 常用            │
│ 1: [会话]  2: 模型  3: 配置  4: 审查  5: 诊断 │
│ ⚡ 快捷 › 会话                               │
│ a: 清空上下文        c: 压缩上下文          │
│ d: 恢复会话                                 │
╰─────────────────────────────────────────────╯
```

`常用` appears once you have used something. On a terminal too narrow to seat the pane, the same view expands inline in the band instead — same buttons, any width, but the category chips there have no digit hotkeys (a digit typed into an empty prompt would press a band button).

### What's on it

| Kind | Categories | What they do |
|---|---|---|
| ⚡ 快捷 | 会话 · 模型 · 配置 · 审查 · 诊断 | 16 mode switches and views, filled for Enter: clear, compact, resume / model, fast, effort / permissions, mcp, plugin / code-review, security-review, diff / the usage pane, context, usage, doctor |
| ✏ 提示词 | 续接 · 测试 · 审查 · 重构 · 文档 · 提交 · 调试 · 规划 | 30 engineering prompts, filled for review then Enter (继续任务, 测试并修复, 审查改动, 写提交, 定位bug, …) |
| ★ 常用 | 按钮 · SKILL · 命令 · 最近 | fills itself from what you use: your most-pressed buttons, most-used skills and commands, and this project's recent prompts — all filled for Enter |

A mod can't set permission modes (API limitation) — the 权限设置 quick switch opens Claude Code's permissions dialog, which is the shortest path.

`/ccsl-usage` opens the usage pane: per-request output sparkline, cumulative totals, **cost** (`$X 会话 · $Y 累计` — computed from the same `~/.claude/pricing.json` the status line uses; run `pricing-updater` once to generate it) and the context line `ctx n/<window> (%)` — the session's live figures, the same numbers the status line shows. The totals window is a rolling "last 240 requests" across sessions and includes subagent steps; two concurrent sessions share one history (last writer wins). A toast warns once when the context passes 80% and 90% of that window (`contextWindow` in `~/.claude/ccsl-buttons.json` is only the fallback for Claude Code builds without the live figures; re-arms after a `/compact`). While a turn runs, a dim `· 运行中` marks the band.

`/ccsl` toggles the launcher straight from the composer — unlike the band button it always takes the keyboard (hotkeys work at once), it places at any width, and it's the entry point while the mod is hidden below `hideBelow`. Optional key bindings:

```json
{
  "bindings": [
    { "context": "Chat", "bindings": {
      "meta+u": "command:ccsl-usage",
      "meta+e": "command:ccsl"
    } }
  ]
}
```

### Customize

Buttons live in `~/.claude/ccsl-buttons.json` (auto-created with the template above). One button = one action — five action types, an optional `category` and an optional `hotkey`:

```json
{
  "toggle": { "label": "CCS", "hotkey": "m" },
  "buttons": [
    { "label": "预检", "prompt": "Check CI status and summarize failures.", "category": "测试" },
    { "label": "发布页", "url": "https://example.com/deploy", "category": "发布" },
    { "label": "跑构建", "run": ["npm", "run", "build"], "category": "发布", "hotkey": "z" },
    { "label": "面板", "pane": "ccsl-usage", "category": "诊断" }
  ]
}
```

- `slash` fills `/<command>` (fast, permissions, model, compact…); `prompt` fills the text — Enter sends it, nothing runs unconfirmed; `url`, `run`, `pane` open a bookmark, a host command, or a mod pane at once
- `category` names the category of its kind that a button sits in (prompts under 提示词, everything else under 快捷); left out, a button is placed by its action and command. `toggle` restyles the band button (label/hotkey), and `"colors": ["yellow", "cyan", "green"]` inside it draws one colored letter each (a theme key or `#hex`; the pane title and the inline hint follow `label`); `history: false` hides 常用 › 最近 (the mod reads your recent prompts from the tail of Claude Code's own history while 常用 is open, shows them and never stores them; `清空记录` hides them until the next session); `contextWindow` is the fallback token window for the budget alerts when the live window is unavailable (default 200000); `hideBelow` hides the mod entirely below that many columns (default 100 — small terminals are never fought over, `/ccsl` still works); `band: false` removes the band row for command-only use
- hotkeys: optional. A button's letter only has to be unique inside its category; `q w e m b` and the digits belong to the launcher. A colliding letter is replaced by an automatic one and the pane says so. Hotkeys work while the launcher holds the focus

Edit the file, then `/ccsl-buttons` reloads it (skipped entries and reassigned hotkeys are reported; a broken file keeps the last good config and says why). A file that still byte-matches an old factory template upgrades itself automatically on load — your edits are never overwritten. Note the file is a one-press host-command entry point: treat write access to it accordingly.

Remove the mod by deleting `~/.claude/skills/cc-statusline-mod/`. It never runs when `disableAllHooks` is true (that flag also disables custom status lines).

## Limitations

- **TPS describes the last response, not real-time decode** — the window includes network round-trips and time-to-first-token, and the line only re-runs when a new message completes. Add `"refreshInterval": 2` to the statusLine config for more frequent refresh.
- **`~cost:` is an estimate** — as accurate as your `pricing.json` rates.
- **Subagent stats depend on the agent transcript** — without it, rows fall back to the payload's sparsely-populated `tokenCount`/`tokenSamples`; absent fields are omitted rather than shown as zeros.
- **Narrow terminals** — when a line exceeds `COLUMNS`, the least-essential segments drop off (version markers → mode flags → …); model/dir and TPS/cost always stay. Subagent rows shrink their activity label instead of wrapping.
- **`pc:` / `5h:` / `7d:` / `sp:` need gateway data** — they appear only after the first API response, and may never appear on third-party `ANTHROPIC_BASE_URL` gateways.
- **Branch links cover GitHub / GitLab / Bitbucket** — self-hosted Git renders plain text.
- **The companion mod rides on a young API** — every call is feature-checked and failure-tolerant, but a Claude Code update can still change what it draws. The status line never depends on it.

## Releasing a new version (maintainer)

Pushes to `main` auto-publish via CI — but only when the version in `package.json` differs from npm, so docs-only pushes stay silent. Flow: `npm version patch` → update `CHANGELOG.md` → commit & push. CI publishes both package names, pushes the `vX.Y.Z` tag, and creates the GitHub Release.

CI authentication: the classic route is a granular npm token with publish scope on both packages stored as the `NPM_TOKEN` secret — note npm is deprecating 2FA-bypass tokens (they lose account/package management now and direct publish around Jan 2027, per npm's [security changelog](https://github.blog/changelog/2026-07-08-npm-install-time-security-and-gat-bypass2fa-deprecation/)), so plan to migrate the workflow to npm **trusted publishing** (OIDC, tokenless) before then.
