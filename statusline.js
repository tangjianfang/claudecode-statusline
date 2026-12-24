#!/usr/bin/env node
// Claude Code status line: shows model + output tokens/sec (TPS) of the last response,
// plus session cost/usage context. Also doubles as a subagentStatusLine renderer: when
// stdin contains a `tasks` array (the shape Claude Code uses for subagent rows) instead
// of the main session fields, it renders one line per subagent row instead.
// Claude Code pipes session JSON on stdin, but token/timing data for the main status
// line is NOT in that JSON, so we parse the transcript file (transcript_path) to
// compute TPS there. Subagent rows carry their own tokenCount/startTime instead.

const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');
const { execSync } = require('child_process');
const { pathToFileURL } = require('url');

// This script's own version, embedded rather than read from package.json: --install
// copies this file to ~/.claude/statusline.js, where no package.json sits next to it,
// and that installed copy is exactly where a version marker matters most — npm never
// refreshes it on its own, so a stale copy would otherwise be invisible. `npm run
// check` verifies this stays in sync with package.json.
const VERSION = '3.10.0';

const ANSI = {
  reset: '\x1b[0m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  dim: '\x1b[2m',
};

function color(text, code) {
  return `${code}${text}${ANSI.reset}`;
}

// Threshold coloring shared by context-window % and rate-limit %.
function colorForPercentage(pct) {
  return pct >= 90 ? ANSI.red : pct >= 70 ? ANSI.yellow : ANSI.green;
}

function formatDuration(ms) {
  const totalSeconds = Math.max(0, Math.floor((ms || 0) / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds}s`;
}

// Same as formatDuration but without the space, for tight inline layouts
// (subagent rows). "1m23s" instead of "1m 23s" — the space would split
// visually when joined with the rest of the row tokens.
function formatDurationCompact(ms) {
  const totalSeconds = Math.max(0, Math.floor((ms || 0) / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m${seconds.toString().padStart(2, '0')}s`;
  const hours = Math.floor(minutes / 60);
  const remMins = minutes % 60;
  return `${hours}h${remMins}m`;
}

// Compact window/token-size label without the "1.0" padding of formatTokens:
// 1,000,000 -> "1M", 200000 -> "200k". Used for the context-window total.
function fmtCompact(n) {
  const v = Number(n) || 0;
  if (v >= 1e6) return `${parseFloat((v / 1e6).toFixed(1))}M`;
  if (v >= 1e3) return `${parseFloat((v / 1e3).toFixed(1))}k`;
  return String(v);
}

// Compact "time until reset" label for rate-limit windows, e.g. " (2h06m)".
// Returns '' when resets_at is absent, unparseable, in the past, or >48h out
// (a reset that far away is not actionable and would only add clutter).
function formatUntil(resetsAt) {
  const ts = parseTimestamp(resetsAt);
  if (!ts) return '';
  const delta = ts - Date.now();
  if (delta <= 0 || delta > 48 * 3600 * 1000) return '';
  return ` (${formatDurationCompact(delta)})`;
}

function formatCost(value) {
  return `$${Number(value || 0).toFixed(2)}`;
}

// --- Transparent per-model cost estimation ---
// The status line used to display data.cost.total_cost_usd verbatim, but that
// value is Claude Code's client-side estimate priced at Anthropic's rates —
// wrong when you route to a third-party model (e.g. MiniMax via
// ANTHROPIC_BASE_URL). Instead we compute cost ourselves from the token counts
// already parsed from the transcript, using a public, editable pricing table.
//
// The table lives in `pricing.json` next to this script (one file, the single
// source of truth — maintained in the repo, shipped to users). All rates are
// USD per 1,000,000 tokens, shape: { "<model>": { in, out, cacheRead, cacheWrite } }.
// Keys match first by exact name, then by longest case-insensitive substring
// (so "claude-sonnet-5-20250514" matches "claude-sonnet-5"). When no entry
// matches the current model, cost falls back to data.cost.total_cost_usd and is
// labeled "~cost?:" to flag that it's the untrusted client estimate rather than
// a self-computed figure. Refresh the file with `node pricing-updater.js`.

// Load the pricing table from pricing.json next to this script. After
// `--install` that's ~/.claude/pricing.json; run from the repo it's the repo's
// ./pricing.json. Best-effort: missing/invalid file → {} (cost falls back to
// the client estimate). Never writes — pricing-updater.js owns updates.
function loadPricing() {
  try {
    const file = path.join(__dirname, 'pricing.json');
    if (!fs.existsSync(file)) return {};
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}

// Resolve a pricing entry for a model name: exact match → longest substring
// match → null (no entry). The longest-match rule prevents a short key from
// shadowing a more specific one when several keys match.
function resolvePricing(model, table) {
  if (!model) return null;
  if (table[model]) return table[model];
  const lower = model.toLowerCase();
  let bestKey = null;
  for (const key of Object.keys(table)) {
    if (lower.includes(key.toLowerCase())) {
      if (!bestKey || key.length > bestKey.length) bestKey = key;
    }
  }
  return bestKey ? table[bestKey] : null;
}

// Compute session cost (USD) from token totals and a pricing entry.
// cacheWrite prices cache_creation_input_tokens; cacheRead prices
// cache_read_input_tokens. Returns null if no pricing entry.
function computeCost(p, freshInput, output, cacheReadTok, cacheCreateTok) {
  if (!p) return null;
  const m = 1e6;
  return (
    (freshInput / m) * p.in +
    (output / m) * p.out +
    (cacheReadTok / m) * p.cacheRead +
    (cacheCreateTok / m) * p.cacheWrite
  );
}

// Compact token counts: 1500 -> "1.5k", 602192 -> "602k", 2_100_000 -> "2.1M".
function formatTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e4) return `${Math.round(v / 1e3)}k`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}k`;
  return String(v);
}

function osc8(text, url) {
  return `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;
}

function osc8FileLink(text, targetPath) {
  return osc8(text, pathToFileURL(targetPath).href);
}

// Visible text of a rendered segment: OSC-8 hyperlinks and CSI color codes
// carry no terminal columns. (A 2-cell emoji like 🌳 still counts as 1 here —
// the separator+margin slack below absorbs that approximation.)
function stripAnsi(str) {
  return String(str)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
}

// Width-aware join: while the line overflows the terminal, drop the least
// essential segment (first regex in dropOrder matching a segment's visible
// text) instead of letting the terminal wrap mid-segment. Segments matching no
// dropOrder entry are core content and never dropped. columns=null (manual
// runs without COLUMNS) keeps everything.
function fitLine(parts, columns, dropOrder) {
  if (!columns) return parts.join(' ');
  const width = () =>
    parts.reduce((a, p) => a + stripAnsi(p).length, 0) + Math.max(0, parts.length - 1);
  let guard = parts.length;
  while (width() > columns && guard-- > 0) {
    let dropped = false;
    for (const re of dropOrder) {
      const i = parts.findIndex(p => re.test(stripAnsi(p)));
      if (i !== -1) {
        parts.splice(i, 1);
        dropped = true;
        break;
      }
    }
    if (!dropped) break;
  }
  return parts.join(' ');
}

// Builds a URL to the branch's browse page on the repo's host, from the
// `workspace.repo` fields Claude Code already parses out of the `origin`
// remote (no extra `git remote` call needed). Each host has its own path
// shape for "browse this branch"; unrecognized/self-hosted hosts get no
// link rather than a guessed-wrong one. Returns null for a detached-HEAD
// short hash (getGitBranch's fallback), since that isn't a branch page.
function buildBranchUrl(repo, branch) {
  if (!repo || !repo.host || !repo.owner || !repo.name || !branch) return null;
  if (/^[0-9a-f]{7,40}$/i.test(branch)) return null;

  const branchPath = branch.split('/').map(encodeURIComponent).join('/');
  const { host, owner, name } = repo;
  if (/github/i.test(host)) return `https://${host}/${owner}/${name}/tree/${branchPath}`;
  if (/gitlab/i.test(host)) return `https://${host}/${owner}/${name}/-/tree/${branchPath}`;
  if (/bitbucket/i.test(host)) return `https://${host}/${owner}/${name}/src/${branchPath}`;
  return null;
}

// --- MCP server count (config level) -------------------------------------
// The stdin payload carries no MCP data (verified by capture on 2.1.346: 16
// top-level keys, none for MCP), so the count comes from the files Claude
// Code itself reads. "Enabled" follows the keys the 2.1.346 binary reads:
// `disabledMcpServers` (a user/local server switched off for one project),
// `enabledMcpjsonServers` / `disabledMcpjsonServers` /
// `enableAllProjectMcpServers` (project-scope approval). Config state only —
// whether a server actually connected is not knowable here.
function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// A server map is an object keyed by server name; anything else is empty.
function serverNames(map) {
  return map && typeof map === 'object' && !Array.isArray(map) ? Object.keys(map) : [];
}

// The MCP servers one installed plugin ships. They are declared in
// plugin.json "mcpServers" (an inline object, or a path to a file) or in a
// .mcp.json at the plugin root, whose shape changed between plugin versions
// ({"mcpServers": {name: …}} vs {name: …}). An unreadable or unknown layout
// adds nothing: undercounting beats inventing servers.
function pluginMcpNames(installPath) {
  if (typeof installPath !== 'string' || !installPath) return [];
  const manifest = readJsonFile(path.join(installPath, '.claude-plugin', 'plugin.json'));
  if (manifest && typeof manifest.mcpServers === 'string') {
    const external = readJsonFile(path.resolve(installPath, manifest.mcpServers));
    return serverNames(external && external.mcpServers);
  }
  if (manifest && manifest.mcpServers && typeof manifest.mcpServers === 'object') {
    return serverNames(manifest.mcpServers);
  }
  const root = readJsonFile(path.join(installPath, '.mcp.json'));
  if (!root || typeof root !== 'object' || Array.isArray(root)) return [];
  if (root.mcpServers && typeof root.mcpServers === 'object') return serverNames(root.mcpServers);
  return Object.keys(root).filter(k => root[k] && typeof root[k] === 'object' && !Array.isArray(root[k]));
}

// { installed, enabled } for the MCP servers of this project, or null when
// the state file (~/.claude.json) exists but cannot be read: "no trustworthy
// count" must never render as "mcp:0".
function mcpStatus(currentDir, projectDir) {
  const custom = process.env.CLAUDE_CONFIG_DIR;
  const configDir = custom || path.join(os.homedir(), '.claude');
  // Claude Code's state file sits BESIDE the config directory (~/.claude.json,
  // not ~/.claude/.claude.json); under CLAUDE_CONFIG_DIR it lives inside that
  // directory. The first candidate that exists wins.
  const stateFiles = custom
    ? [path.join(custom, '.claude.json'), path.join(os.homedir(), '.claude.json')]
    : [path.join(os.homedir(), '.claude.json'), path.join(configDir, '.claude.json')];
  let state = {};
  const stateFile = stateFiles.find(f => fs.existsSync(f));
  if (stateFile) {
    try {
      state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    } catch {
      return null; // mid-write or corrupt
    }
  }
  if (!state || typeof state !== 'object' || Array.isArray(state)) state = {};
  // Settings come in layers, the tighter ones last: the user's file, then the
  // project's own files (added below, once the project entry is known).
  const asObject = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const layers = [asObject(readJsonFile(path.join(configDir, 'settings.json')))];
  const projects = state.projects && typeof state.projects === 'object' ? state.projects : {};
  // Project entries are keyed by the session's own path spelling (forward
  // slashes, case as launched): match exactly, then case-insensitively.
  const slashes = p => String(p).replace(/\\/g, '/').replace(/\/+$/, '');
  const want = slashes(currentDir);
  const wantFold = want.toLowerCase();
  let proj = null;
  for (const [key, entry] of Object.entries(projects)) {
    if (!entry || typeof entry !== 'object') continue;
    const k = slashes(key);
    if (k === want || k.toLowerCase() === wantFold) {
      proj = entry;
      break;
    }
  }
  // The directories whose project files apply: the session's own and Claude
  // Code's notion of the project directory, each named once.
  const dirs = [];
  const seenDir = new Set();
  for (const dir of [currentDir, projectDir]) {
    if (typeof dir !== 'string' || !dir) continue;
    const id = slashes(dir).toLowerCase();
    if (seenDir.has(id)) continue; // the same directory named twice
    seenDir.add(id);
    dirs.push(dir);
  }
  // A project's committed and untracked settings files are two more layers.
  // Claude Code applies them only in a workspace whose trust dialog was
  // accepted, so an untrusted project's files are not read at all.
  if (proj && proj.hasTrustDialogAccepted === true) {
    for (const dir of dirs) {
      layers.push(asObject(readJsonFile(path.join(dir, '.claude', 'settings.json'))));
      layers.push(asObject(readJsonFile(path.join(dir, '.claude', 'settings.local.json'))));
    }
  }
  const list = v => (Array.isArray(v) ? v : []);
  // Approved or rejected when any settings layer, or the project entry, says so.
  const union = key => new Set(layers.flatMap(layer => list(layer[key])));
  const off = new Set(list(proj && proj.disabledMcpServers));
  const rejected = new Set([...union('disabledMcpjsonServers'), ...list(proj && proj.disabledMcpjsonServers)]);
  const approved = new Set([...union('enabledMcpjsonServers'), ...list(proj && proj.enabledMcpjsonServers)]);
  const allProjects = layers.some(layer => layer.enableAllProjectMcpServers === true);
  const byName = name => !off.has(name);
  const byApproval = name =>
    !off.has(name) && !rejected.has(name) && (allProjects || approved.has(name));

  // Server name → on. Claude Code resolves a name to its tightest scope, so
  // later sets win: user, then project (.mcp.json), then project-local.
  const scoped = new Map();
  const put = (names, isOn) => names.forEach(name => scoped.set(name, isOn(name)));
  put(serverNames(state.mcpServers), byName);
  for (const dir of dirs) {
    const cfg = readJsonFile(path.join(dir, '.mcp.json'));
    put(serverNames(cfg && cfg.mcpServers), byApproval);
  }
  put(serverNames(proj && proj.mcpServers), byName);
  let installed = 0;
  let enabled = 0;
  for (const on of scoped.values()) {
    installed++;
    if (on) enabled++;
  }

  // Plugins: the servers each installed plugin ships. A plugin is on unless a
  // settings layer or the state file's project entry switches it off (the
  // tightest wins); an unlisted plugin counts as on, a switched-off plugin's
  // servers as installed but not enabled. Best effort by design — the cache
  // layout is Claude Code's.
  const index = readJsonFile(path.join(configDir, 'plugins', 'installed_plugins.json'));
  const plugins = index && index.plugins && typeof index.plugins === 'object' ? index.plugins : {};
  const pluginSwitches = layers.map(layer => layer.enabledPlugins);
  pluginSwitches.push(proj && proj.enabledPlugins); // the project entry is the tightest
  for (const [key, entry] of Object.entries(plugins)) {
    // Current files map "<name>@<marketplace>" to an array of records, older
    // ones <name> to { <marketplace>: record }. One record per plugin: a
    // second one is the same servers under another scope.
    const records = Array.isArray(entry)
      ? entry
      : entry && typeof entry === 'object'
        ? Object.values(entry)
        : [];
    for (const rec of records) {
      const names = pluginMcpNames(rec && rec.installPath);
      if (!names.length) continue;
      let on = true;
      for (const map of pluginSwitches) {
        if (map && typeof map === 'object' && key in map) on = map[key] !== false;
      }
      // A server switched off in /mcp is recorded in disabledMcpServers under
      // its bare name, as plugin:<plugin>:<marketplace> (which switches off the
      // whole plugin), or as plugin:<plugin>:<server>.
      const at = key.lastIndexOf('@');
      const name = at > 0 ? key.slice(0, at) : key;
      const market = at > 0 ? key.slice(at + 1) : '';
      const pluginOff = off.has(`plugin:${name}:${market}`);
      for (const n of names) {
        installed++;
        if (on && !pluginOff && !off.has(n) && !off.has(`plugin:${name}:${n}`)) enabled++;
      }
      break;
    }
  }
  return { installed, enabled };
}

// When --yes is passed alongside --install (used by npm postinstall),
// auto-answer yes to overwrite prompts so the install can run unattended.
// Manual `statusline.js --install` is unchanged — --yes must be explicit.
const AUTO_YES = process.argv.includes('--yes');

// Resolve the interpreter to register in settings.json. Normally the current
// Node binary (process.execPath), EXCEPT under Bun: when Bun runs lifecycle
// scripts (postinstall) it spawns a `node` compatibility shim in the OS temp
// dir (...\Temp\bun-node-<hash>\node.exe), and process.execPath points at
// that throwaway copy — registering it would break the status line the next
// time the temp dir is cleaned. process.versions.bun is set in both real-bun
// and shim mode (the Bun global object only exists in real-bun mode), so
// detect Bun there and locate the real binary: Bun.execPath → BUN_INSTALL →
// a PATH scan. Falls back to a bare "bun" rather than the temp shim.
function resolveInterpreter() {
  if (!process.versions.bun) return process.execPath;
  try {
    if (typeof Bun !== 'undefined' && Bun.execPath) return Bun.execPath;
  } catch { /* shim mode has no Bun global */ }
  const name = process.platform === 'win32' ? 'bun.exe' : 'bun';
  if (process.env.BUN_INSTALL) {
    const cand = path.join(process.env.BUN_INSTALL, 'bin', name);
    if (fs.existsSync(cand)) return cand;
  }
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    // Skip Bun's temp script-shim dir (...\Temp\bun-node-<hash>\): it hosts
    // node.exe/bun.exe copies that vanish when the OS cleans the temp dir.
    if (!dir || dir.includes('bun-node-')) continue;
    const cand = path.join(dir, name);
    try {
      if (fs.statSync(cand).isFile() && fs.statSync(cand).size > 0) return cand;
    } catch { /* keep scanning */ }
  }
  return 'bun';
}

function promptYesNo(question) {
  if (AUTO_YES) {
    console.log(`${question} (y/n): y`);
    return Promise.resolve(true);
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => {
    rl.question(`${question} (y/n): `, answer => {
      rl.close();
      resolve(/^y(es)?$/i.test(answer.trim()));
    });
  });
}

// Recursive copy + identity check for the companion mod directory (v3.0.0).
// Byte comparison (not mtimes) — the whole mod is a handful of small files.
function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dest, ent.name);
    if (ent.isDirectory()) copyDirRecursive(s, d);
    else fs.copyFileSync(s, d);
  }
}

function dirIdentical(a, b) {
  try {
    const names = d =>
      fs.readdirSync(d, { withFileTypes: true }).map(e => e.name + (e.isDirectory() ? '/' : '')).sort().join(',');
    if (names(a) !== names(b)) return false;
    for (const ent of fs.readdirSync(a, { withFileTypes: true })) {
      const pa = path.join(a, ent.name);
      const pb = path.join(b, ent.name);
      if (ent.isDirectory()) {
        if (!dirIdentical(pa, pb)) return false;
      } else if (fs.readFileSync(pa, 'utf8') !== fs.readFileSync(pb, 'utf8')) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

async function installStatusLine() {
  const claudeDir = path.join(os.homedir(), '.claude');
  const targetScript = path.join(claudeDir, 'statusline.js');
  const settingsPath = path.join(claudeDir, 'settings.json');
  const sourceContent = fs.readFileSync(__filename, 'utf8');

  fs.mkdirSync(claudeDir, { recursive: true });

  let copyScript = true;
  if (fs.existsSync(targetScript)) {
    const existingContent = fs.readFileSync(targetScript, 'utf8');
    if (existingContent === sourceContent) {
      console.log('statusline.js is already up to date, nothing to install.');
      copyScript = false;
    } else {
      copyScript = await promptYesNo(`Found an existing statusline.js (${targetScript}), update it?`);
      if (!copyScript) console.log('Update cancelled, existing file kept.');
    }
  }

  if (copyScript) {
    fs.writeFileSync(targetScript, sourceContent);
    console.log(`Installed statusline.js to ${targetScript}`);
  }

  // Seed ~/.claude/pricing.json from the bundled pricing.json (sits next to
  // this script) so cost estimation works out of the box. Only seed when the
  // target doesn't exist — never overwrite, since the user may have refreshed
  // their copy with `pricing-updater.js` or hand-edited rates.
  const bundledPricing = path.join(__dirname, 'pricing.json');
  const targetPricing = path.join(claudeDir, 'pricing.json');
  if (bundledPricing !== targetPricing && fs.existsSync(bundledPricing) && !fs.existsSync(targetPricing)) {
    fs.copyFileSync(bundledPricing, targetPricing);
    console.log(`Seeded ${targetPricing} (run 'pricing-updater' anytime to refresh rates)`);
  }

  const commandPath = targetScript.split(path.sep).join('/');
  // Use the absolute path of the running interpreter, not a bare "node":
  // Claude Code spawns statusLine commands via a non-interactive shell that
  // may not have node on PATH (nvm/volta on macOS/Linux install node outside
  // the system PATH), which would silently break the status line there.
  // Under Bun this resolves to the real bun binary (see resolveInterpreter).
  const desiredCommand = `"${resolveInterpreter()}" "${commandPath}"`;

  let settings = {};
  if (fs.existsSync(settingsPath)) {
    try {
      settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    } catch {
      settings = {};
    }
  }

  // The same script auto-detects subagent-row input (a `tasks` array on stdin)
  // vs. the main session input, so both settings can point at one file.
  let changed = false;

  const currentCommand = settings.statusLine && settings.statusLine.command;
  // "Up to date" needs more than the command now: older installs predate the
  // tuning fields (refreshInterval / hideVimModeIndicator), so re-offer the
  // write when either is missing. Values the user chose for themselves are
  // never overwritten — see the write below.
  const mainTuned =
    settings.statusLine &&
    settings.statusLine.hideVimModeIndicator !== undefined &&
    settings.statusLine.refreshInterval !== undefined;
  if (currentCommand === desiredCommand && mainTuned) {
    console.log('statusLine config in settings.json is already up to date.');
  } else {
    let writeMain = true;
    if (currentCommand) {
      writeMain = await promptYesNo(
        `settings.json already has a statusLine (${currentCommand}), update it (command + tuning fields)?`
      );
    }
    if (writeMain) {
      settings.statusLine = { ...settings.statusLine, type: 'command', command: desiredCommand };
      // Tuning fields, added only when absent (never override a user's choice):
      // hideVimModeIndicator — this script renders vim mode itself (VIM:xxx),
      //   so CC's built-in -- INSERT -- below the prompt would double it.
      // refreshInterval — event-driven renders go quiet while the main session
      //   idles waiting on subagents; a 5s tick keeps TPS age markers, countdowns
      //   and subagent rows fresh through those gaps.
      if (settings.statusLine.hideVimModeIndicator === undefined) {
        settings.statusLine.hideVimModeIndicator = true;
      }
      if (settings.statusLine.refreshInterval === undefined) {
        settings.statusLine.refreshInterval = 5;
      }
      changed = true;
    } else {
      console.log('Update to statusLine cancelled.');
    }
  }

  const currentSubagentCommand = settings.subagentStatusLine && settings.subagentStatusLine.command;
  if (currentSubagentCommand === desiredCommand) {
    console.log('subagentStatusLine config in settings.json is already up to date.');
  } else {
    let writeSubagent = true;
    if (currentSubagentCommand) {
      writeSubagent = await promptYesNo(
        `settings.json already has a subagentStatusLine (${currentSubagentCommand}), replace it with ${desiredCommand}?`
      );
    }
    if (writeSubagent) {
      settings.subagentStatusLine = { ...settings.subagentStatusLine, type: 'command', command: desiredCommand };
      changed = true;
    } else {
      console.log('Update to subagentStatusLine cancelled.');
    }
  }

  if (changed) {
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
    console.log(`Updated ${settingsPath}`);
  }

  // Companion mod (v3.0.0): quick-action band + usage pane, shipped in mod/.
  // Claude Code loads a plugin directory placed under ~/.claude/skills/ at
  // every startup (the no-marketplace path from the plugin docs). Skipped
  // quietly when the running copy has no mod/ beside it (e.g. a standalone
  // statusline.js someone copied by hand).
  const modSrc = path.join(__dirname, 'mod');
  if (fs.existsSync(path.join(modSrc, '.claude-plugin', 'plugin.json'))) {
    const modDest = path.join(claudeDir, 'skills', 'cc-statusline-mod');
    if (fs.existsSync(modDest) && dirIdentical(modSrc, modDest)) {
      console.log(`Companion mod already up to date (${modDest}).`);
    } else {
      let go = AUTO_YES;
      if (!go) {
        go = await promptYesNo(
          fs.existsSync(modDest)
            ? `Update the companion mod at ${modDest}?`
            : `Also install the companion mod (quick buttons + usage pane) to ${modDest}? It loads at every Claude Code startup.`
        );
      }
      if (go) {
        copyDirRecursive(modSrc, modDest);
        console.log(`Installed companion mod to ${modDest} (restart Claude Code to load it)`);
      } else {
        console.log('Companion mod skipped (re-run --install anytime to add it).');
      }
    }
  }
}

// Diagnostic: report the current install state of the status line + pricing.json.
// Mirrors `status`-style commands so users have one place to check whether
// `npm install -g` actually wired everything up — useful when the postinstall
// silently fails (read-only ~/.claude, locked settings.json, etc.).
function cmdStatus() {
  const home = os.homedir();
  const claudeDir = path.join(home, '.claude');
  const slPath = path.join(claudeDir, 'statusline.js');
  const settingsPath = path.join(claudeDir, 'settings.json');
  const pricingPath = path.join(claudeDir, 'pricing.json');

  const exists = p => {
    try { return fs.statSync(p); } catch { return null; }
  };

  const fileLine = (label, p) => {
    const st = exists(p);
    if (!st) return `  ${label.padEnd(28)} NOT FOUND (${p})`;
    const mtime = st.mtime.toISOString().replace('T', ' ').slice(0, 19);
    return `  ${label.padEnd(28)} ${st.size}B  mtime=${mtime}`;
  };

  console.log('cc-statusline install state:');
  console.log(fileLine('~/.claude/statusline.js', slPath));
  console.log(fileLine('~/.claude/settings.json',  settingsPath));
  console.log(fileLine('~/.claude/pricing.json',   pricingPath));

  // settings.json content checks
  let settings = null;
  try {
    settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  } catch {
    console.log('\n  settings.json: COULD NOT PARSE');
  }
  if (settings) {
    const sl = settings.statusLine && settings.statusLine.command;
    const sub = settings.subagentStatusLine && settings.subagentStatusLine.command;
    console.log('\n  settings.json contents:');
    console.log(`    statusLine:           ${sl ? 'registered → ' + sl : 'NOT REGISTERED'}`);
    console.log(`    subagentStatusLine:   ${sub ? 'registered → ' + sub : 'NOT REGISTERED'}`);
  }

  // pricing.json entry count
  const pricing = exists(pricingPath);
  if (pricing) {
    try {
      const p = JSON.parse(fs.readFileSync(pricingPath, 'utf8'));
      console.log(`\n  pricing.json: ${Object.keys(p).length} entries`);
    } catch {
      console.log('\n  pricing.json: COULD NOT PARSE');
    }
  }

  // Anything missing? Point at the fix — the usual cause is Bun/pnpm/npm 12+
  // having blocked the wiring postinstall ("Blocked 2 postinstalls"), which
  // reads like a broken install but isn't: the bins work, only the settings
  // were never written.
  const wired = exists(slPath) && settings &&
    settings.statusLine && settings.statusLine.command &&
    settings.subagentStatusLine && settings.subagentStatusLine.command;
  if (!wired) {
    console.log('\n  → Not wired: run `cc-statusline --install` to finish.');
    console.log('    (Bun, pnpm and npm 12+ block install scripts by default — the wiring');
    console.log('    postinstall never ran; the bins themselves are fine.)');
  }
}

if (process.argv.includes('--install')) {
  installStatusLine()
    .catch(err => {
      console.error('Install failed:', err.message);
      process.exitCode = 1;
    });
  return;
}

if (process.argv[2] === 'status') {
  cmdStatus();
  return;
}

// --help / -H / help: print the full command reference. Also auto-show when
// the user invokes `cc-statusline` directly in a terminal (stdin is a TTY)
// without piping anything — Claude Code always pipes a payload, so this
// branch is only hit when a human is poking at the bin interactively.
function printStatuslineHelp() {
  console.log(`cc-statusline — Claude Code status line
https://github.com/tangjianfang/claudecode-statusline

This tool is normally called BY Claude Code (it pipes a JSON payload to
stdin and renders the status line). You don't usually invoke it directly
unless you're checking the install or debugging.

USAGE (called by Claude Code automatically):
  echo '{...payload...}' | cc-statusline     # renders the status line

HUMAN COMMANDS:
  cc-statusline --install        install as your statusLine + subagentStatusLine (~/.claude/)
  cc-statusline status           show what's currently wired (files, settings.json, pricing.json)
  cc-statusline --help | -H      show this help

DOCS:  https://github.com/tangjianfang/claudecode-statusline#readme`);
}

if (
  process.argv.includes('--help') ||
  process.argv.includes('-H') ||
  process.argv[2] === 'help' ||
  (process.argv.length <= 2 && process.stdin.isTTY === true)
) {
  printStatuslineHelp();
  return;
}

// Resolve the .git directory by walking up from startDir. Handles the common
// case (a real .git directory) plus the "gitdir: ..." pointer file used by
// worktrees and submodules. Returns an absolute path or null.
function findGitDir(startDir) {
  let dir = startDir;
  for (let i = 0; i < 64 && dir; i++) {
    const candidate = path.join(dir, '.git');
    try {
      const stat = fs.statSync(candidate);
      if (stat.isDirectory()) return candidate;
      if (stat.isFile()) {
        const content = fs.readFileSync(candidate, 'utf8').trim();
        const m = content.match(/^gitdir:\s*(.+)$/);
        if (m) return path.resolve(dir, m[1].trim());
      }
    } catch {
      /* not here, keep walking up */
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

// Read the current branch by parsing .git/HEAD directly (~1ms), which is ~90x
// faster than spawning `git`. Falls back to the git CLI only if parsing fails.
function getGitBranch(currentDir) {
  try {
    const gitDir = findGitDir(currentDir);
    if (gitDir) {
      const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
      const m = head.match(/^ref:\s*refs\/heads\/(.+)$/);
      if (m) return m[1];
      // Detached HEAD: show short commit hash.
      if (/^[0-9a-f]{7,40}$/i.test(head)) return head.slice(0, 7);
    }
  } catch {
    /* fall through to git CLI */
  }
  try {
    const branch = execSync('git branch --show-current', {
      cwd: currentDir,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
    }).trim();
    return branch || null;
  } catch {
    return null;
  }
}

// Accepts an ISO timestamp string, epoch ms, or epoch seconds; returns epoch ms or null.
function parseTimestamp(value) {
  if (value == null) return null;
  if (typeof value === 'number') return value > 1e12 ? value : value * 1000;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

// The shape of a subagent's `tokenSamples` entry is not documented, so this
// probes a few plausible shapes (array of numbers, or objects with a
// timestamp-like and a token-count-like field) rather than assuming one.
// Returns tokens/sec between the last two usable samples, or null if the
// samples don't look usable.
function estimateRecentRate(tokenSamples) {
  if (!Array.isArray(tokenSamples) || tokenSamples.length < 2) return null;

  const samples = tokenSamples
    .map(entry => {
      if (entry && typeof entry === 'object') {
        const t = parseTimestamp(entry.timestamp ?? entry.ts ?? entry.time ?? null);
        const tokensRaw = entry.tokens ?? entry.tokenCount ?? entry.count ?? entry.value;
        const tokens = typeof tokensRaw === 'number' ? tokensRaw : null;
        return { t, tokens };
      }
      return { t: null, tokens: null };
    })
    .filter(s => s.t !== null && s.tokens !== null);

  if (samples.length < 2) return null;
  const a = samples[samples.length - 2];
  const b = samples[samples.length - 1];
  const dt = (b.t - a.t) / 1000;
  const dTokens = b.tokens - a.tokens;
  if (dt <= 0 || dTokens < 0) return null;
  return dTokens / dt;
}

// Per-agent real stats from the agent's own transcript. Claude Code stores
// background/local agents at <project dir>/<session id>/subagents/agent-<task
// id>.jsonl — a subdirectory named after the session id, next to the session
// transcript — with the same assistant/user entry shape (usage + timestamps)
// as the main transcript, so the same TPS pairing and total accumulation
// apply. This exists because the payload's own tokenCount/tokenSamples stay 0
// for whole runs on current builds (verified by payload capture). Returns
// null when there is no such file (older builds / other task kinds).
function agentTranscriptStats(data, task) {
  try {
    if (!data.transcript_path || !task.id) return null;
    const sid = data.session_id || path.basename(data.transcript_path, '.jsonl');
    const file = path.join(path.dirname(data.transcript_path), sid, 'subagents', `agent-${task.id}.jsonl`);
    if (!fs.existsSync(file)) return null;
    // Cap at the last 10MB of very long runs — plenty of history for accurate
    // totals, immune to pathological file growth.
    const SIZE_CAP = 10 * 1024 * 1024;
    const st = fs.statSync(file);
    let text;
    if (st.size > SIZE_CAP) {
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(SIZE_CAP);
      fs.readSync(fd, buf, 0, SIZE_CAP, st.size - SIZE_CAP);
      fs.closeSync(fd);
      text = buf.toString('utf8').slice(buf.toString('utf8').indexOf('\n') + 1);
    } else {
      text = fs.readFileSync(file, 'utf8');
    }
    let lastUserTs = null;
    let last = null;
    let totOut = 0, totIn = 0, totCacheRead = 0, totCacheCreate = 0;
    const seen = new Set();
    for (const line of text.split('\n')) {
      if (!line) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      const ts = obj.timestamp ? Date.parse(obj.timestamp) : null;
      if (obj.type === 'user' && ts) lastUserTs = ts;
      if (obj.type === 'assistant' && obj.message && obj.message.usage &&
          typeof obj.message.usage.output_tokens === 'number') {
        const u = obj.message.usage;
        last = {
          ts,
          out: u.output_tokens || 0,
          spanS: lastUserTs && ts && ts > lastUserTs ? (ts - lastUserTs) / 1000 : null,
          in: u.input_tokens || 0,
          cacheRead: u.cache_read_input_tokens || 0,
          cacheCreate: u.cache_creation_input_tokens || 0,
        };
        if (obj.message.id && !seen.has(obj.message.id)) {
          seen.add(obj.message.id);
          totOut += u.output_tokens || 0;
          totIn += u.input_tokens || 0;
          totCacheRead += u.cache_read_input_tokens || 0;
          totCacheCreate += u.cache_creation_input_tokens || 0;
        }
      }
    }
    if (!last) return null;
    return {
      ctxTokens: last.in + last.cacheRead + last.cacheCreate,
      lastTps: last.spanS && last.spanS > 0.3 ? last.out / last.spanS : null,
      totOut, totIn, totCacheRead, totCacheCreate,
    };
  } catch {
    return null;
  }
}

// Renders the subagentStatusLine format: one NDJSON line per task,
// {"id": "<task id>", "content": "<row body>"}. Real per-agent stats come
// from the agent transcript (see agentTranscriptStats) when available;
// otherwise the payload's own tokenCount/tokenSamples are used (labeled
// "tok/s" — a coarser throughput figure — rather than transcript-derived
// "TPS").
function renderSubagentStatusLine(data) {
  const tasks = Array.isArray(data.tasks) ? data.tasks : [];
  const now = Date.now();
  const lines = [];

  const pricing = loadPricing();

  for (const task of tasks) {
    if (!task || !task.id) continue;
    const parts = [color(task.name || task.type || 'agent', ANSI.cyan)];
    // Type badge (v2.1.293+ payload): distinguishes custom subagent types
    // (code-reviewer, ...) from the name alone; hidden when it adds nothing.
    if (
      task.agentType &&
      task.agentType !== 'local_agent' &&
      (task.name || '').toLowerCase() !== task.agentType.toLowerCase()
    ) {
      parts.push(color(`[${task.agentType}]`, ANSI.dim));
    }
    if (task.status) parts.push(color(task.status, ANSI.dim));

    // Live activity label — updates every refresh tick, and on builds where
    // tokenCount stays 0 it is the strongest "is it alive" signal.
    const activity = task.label || task.description || '';
    let labelIdx = -1;
    if (activity) {
      const shown = activity.length > 48 ? activity.slice(0, 47) + '…' : activity;
      labelIdx = parts.length;
      parts.push(color(shown, ANSI.dim));
    }

    // Elapsed time from startTime — reused for both the rate fallback and
    // the visible duration field.
    let elapsedSec = null;
    if (task.startTime) {
      const startTs = parseTimestamp(task.startTime);
      if (startTs) elapsedSec = (now - startTs) / 1000;
    }

    const stats = agentTranscriptStats(data, task);

    let rate = null;
    if (stats && stats.lastTps !== null && stats.lastTps > 0 && stats.lastTps < 5000) {
      rate = stats.lastTps;
    } else {
      rate = estimateRecentRate(task.tokenSamples);
      if (rate === null && typeof task.tokenCount === 'number' && elapsedSec !== null && elapsedSec > 0) {
        rate = task.tokenCount / elapsedSec;
      }
      // Hide zero/absurd rates instead of showing "0.0tok/s": a zero here
      // means "no tokens reported" (tokenCount is populated sparsely), an
      // absurd value means tokenSamples didn't parse into a sane shape.
      if (rate !== null && (rate <= 0 || rate >= 10000)) rate = null;
    }
    if (rate !== null) {
      parts.push(color(`${rate.toFixed(1)}${stats ? 'TPS' : 'tok/s'}`, ANSI.yellow));
    }

    // Token count: prefer the transcript-derived live context size; fall
    // back to the payload's tokenCount when positive. Zero stays hidden —
    // "tok:0(0%)" for a whole run reads as a frozen display, not missing data.
    const tokCount = stats
      ? stats.ctxTokens
      : typeof task.tokenCount === 'number' && task.tokenCount > 0
        ? task.tokenCount
        : null;
    if (tokCount !== null && tokCount > 0) {
      let tokenPart = `tok:${formatTokens(tokCount)}`;
      if (typeof task.contextWindowSize === 'number' && task.contextWindowSize > 0) {
        tokenPart += `(${Math.round((tokCount / task.contextWindowSize) * 100)}%)`;
      }
      parts.push(color(tokenPart, ANSI.dim));
    }
    if (stats) parts.push(color(`out:${formatTokens(stats.totOut)}`, ANSI.dim));

    // Duration: helps catch stuck subagents (e.g. 30m on one row).
    if (elapsedSec !== null && elapsedSec >= 1) {
      parts.push(color(formatDurationCompact(elapsedSec * 1000), ANSI.dim));
    }

    // Cost: from the agent transcript's token split when available (same
    // formula as the main line); otherwise the coarse tokenCount × input-rate
    // approximation. The task's own model is preferred; ANTHROPIC_MODEL is
    // the fallback for payloads without per-task model info.
    const pricingEntry = (task.model && resolvePricing(task.model, pricing)) ||
      (process.env.ANTHROPIC_MODEL ? resolvePricing(process.env.ANTHROPIC_MODEL, pricing) : null);
    if (pricingEntry) {
      let cost = null;
      if (stats) {
        cost = computeCost(pricingEntry, stats.totIn, stats.totOut, stats.totCacheRead, stats.totCacheCreate);
      } else if (typeof task.tokenCount === 'number' && task.tokenCount > 0 && pricingEntry.in > 0) {
        cost = (task.tokenCount / 1e6) * pricingEntry.in;
      }
      if (cost !== null && cost >= 0.0001) parts.push(color(`~$${cost.toFixed(2)}`, ANSI.green));
    }

    if (task.effort) parts.push(color(`eff:${task.effort}`, ANSI.dim));

    // Fit to the payload's `columns` (usable row width): shrink the activity
    // label instead of letting the row wrap — the label is decorative, the
    // stats are the point. Dropped entirely below a 4-col budget.
    if (labelIdx >= 0 && typeof data.columns === 'number' && data.columns >= 40) {
      const others = parts.reduce(
        (a, p, i) => (i === labelIdx ? a : a + stripAnsi(p).length),
        0
      );
      const budget = data.columns - others - parts.length; // separators + margin
      if (budget < 4) {
        parts.splice(labelIdx, 1);
      } else if (stripAnsi(parts[labelIdx]).length > budget) {
        parts[labelIdx] = color(activity.slice(0, Math.max(1, budget - 1)) + '…', ANSI.dim);
      }
    }

    lines.push(JSON.stringify({ id: task.id, content: parts.join(' ') }));
  }

  process.stdout.write(lines.join('\n'));
}

const chunks = [];
process.stdin.on('data', d => chunks.push(d));
process.stdin.on('end', () => {
  const raw = Buffer.concat(chunks).toString();
  let data = {};
  try {
    data = JSON.parse(raw || '{}');
  } catch {
    data = {};
  }

  // Opt-in payload capture: when ~/.claude/statusline-debug exists, every
  // render appends its raw stdin payload to ~/.claude/statusline-payloads.log
  // (size-capped at ~512KB, oldest lines trimmed). The subagent payload's
  // tokenCount/tokenSamples shapes are undocumented upstream, so this is the
  // way to see real data when a row misbehaves. Delete the flag file to stop.
  try {
    const flag = path.join(os.homedir(), '.claude', 'statusline-debug');
    if (fs.existsSync(flag)) {
      const log = path.join(os.homedir(), '.claude', 'statusline-payloads.log');
      const CAP = 512 * 1024;
      let prev = '';
      try {
        prev = fs.readFileSync(log, 'utf8');
        while (prev.length > CAP / 2 && prev.indexOf('\n') !== -1) {
          prev = prev.slice(prev.indexOf('\n') + 1);
        }
      } catch {
        /* first write */
      }
      const entry = { t: new Date().toISOString(), parseError: data && Object.keys(data).length === 0, payload: data, raw };
      fs.writeFileSync(log, prev + JSON.stringify(entry) + '\n');
    }
  } catch {
    /* logging must never break rendering */
  }

  // subagentStatusLine sends { columns, tasks: [...] } instead of the main
  // session fields; the main statusLine input never has a `tasks` array.
  if (Array.isArray(data.tasks)) {
    renderSubagentStatusLine(data);
    return;
  }

  const model =
    (data.model && data.model.display_name) ||
    process.env.ANTHROPIC_MODEL ||
    'model';

  const currentDir =
    (data.workspace && data.workspace.current_dir) ||
    data.cwd ||
    process.cwd();
  const directoryName = path.basename(currentDir) || currentDir;
  const directoryLink = osc8FileLink(`📁 ${directoryName}`, currentDir);
  const gitBranch = getGitBranch(currentDir);
  const branchUrl = buildBranchUrl(data.workspace && data.workspace.repo, gitBranch);

  let tps = null;
  let outputTokens = null;
  let lastAssistantAgeMs = null; // age of the data behind TPS/out — stale while the main line waits
  let cacheRead = null;       // cache_read_input_tokens of the last response
  let sessionInput = 0;       // session-wide input tokens (incl. cache) — for Σ↓ display
  let sessionOutput = 0;      // session-wide output tokens
  // Split totals for transparent cost pricing (see computeCost):
  let sessionFreshInput = 0;  // input_tokens, billed at p.in
  let sessionCacheCreate = 0; // cache_creation_input_tokens, billed at p.cacheWrite
  let sessionCacheRead = 0;    // cache_read_input_tokens (session total), billed at p.cacheRead
  let sawUsage = false;

  try {
    const tp = data.transcript_path;
    if (tp && fs.existsSync(tp)) {
      const lines = fs.readFileSync(tp, 'utf8').split('\n').filter(Boolean);

      let lastUserTs = null;      // start time of the current request (user msg / tool result)
      let lastAssistant = null;   // { outputTokens, ts, startTs, usage }

      for (const line of lines) {
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        const ts = obj.timestamp ? Date.parse(obj.timestamp) : null;

        if (
          obj.type === 'assistant' &&
          obj.message &&
          obj.message.usage &&
          typeof obj.message.usage.output_tokens === 'number'
        ) {
          const usage = obj.message.usage;
          // Subagent (sidechain) messages ride in the same transcript file
          // but are a different conversation: they belong on their own
          // subagent rows, not on the main line. Keep them out of TPS /
          // out / cache (which describe the main conversation) while still
          // counting them in the session-wide Σ totals below.
          if (obj.isSidechain !== true) {
            lastAssistant = {
              outputTokens: usage.output_tokens,
              ts,
              startTs: lastUserTs,
              usage,
            };
          }
          // Accumulate session totals across every assistant turn (main AND
          // sidechain — Σ is the whole session's spend). Count only
          // newly-processed input (fresh tokens + cache writes); cache reads are
          // repeated every turn and would inflate the total meaninglessly.
          sawUsage = true;
          sessionOutput += usage.output_tokens || 0;
          sessionInput +=
            (usage.input_tokens || 0) +
            (usage.cache_creation_input_tokens || 0);
          // Split accumulators for cost pricing (cache reads are billed
          // separately here, unlike the Σ↓ display total which excludes them).
          sessionFreshInput += usage.input_tokens || 0;
          sessionCacheCreate += usage.cache_creation_input_tokens || 0;
          sessionCacheRead += usage.cache_read_input_tokens || 0;
        } else if (obj.type === 'user') {
          // user prompt or tool_result marks the start of the next generation.
          // Sidechain user entries must not reset the main line's start time.
          if (obj.isSidechain !== true) lastUserTs = ts;
        }
      }

      if (lastAssistant) {
        outputTokens = lastAssistant.outputTokens;
        if (lastAssistant.ts) lastAssistantAgeMs = Date.now() - lastAssistant.ts;
        if (typeof lastAssistant.usage.cache_read_input_tokens === 'number') {
          cacheRead = lastAssistant.usage.cache_read_input_tokens;
        }
        if (
          lastAssistant.ts &&
          lastAssistant.startTs &&
          lastAssistant.ts > lastAssistant.startTs
        ) {
          const sec = (lastAssistant.ts - lastAssistant.startTs) / 1000;
          if (sec > 0) tps = (lastAssistant.outputTokens / sec).toFixed(1);
        }
      }
    }
  } catch {
    /* ignore, fall through to whatever we have */
  }

  // Cost: prefer a transparent self-computed figure from transcript token
  // counts + the public pricing.json table (labeled "~cost:"). Fall back to the
  // client estimate in data.cost.total_cost_usd (labeled "~cost?:") when we
  // have no token data or no pricing entry for the current model. Both are
  // estimates — hence the "~" prefix — but the self-computed one is priced at
  // the rates you control in pricing.json, so it matches what you actually pay
  // when routed to a third-party model.
  const pricing = resolvePricing(model, loadPricing());
  const selfCost = sawUsage && pricing
    ? computeCost(pricing, sessionFreshInput, sessionOutput, sessionCacheRead, sessionCacheCreate)
    : null;
  const clientCost = data.cost && typeof data.cost.total_cost_usd === 'number'
    ? data.cost.total_cost_usd
    : null;
  const durationMs = data.cost && typeof data.cost.total_duration_ms === 'number'
    ? data.cost.total_duration_ms
    : null;
  const linesAdded = data.cost && typeof data.cost.total_lines_added === 'number'
    ? data.cost.total_lines_added
    : null;
  const linesRemoved = data.cost && typeof data.cost.total_lines_removed === 'number'
    ? data.cost.total_lines_removed
    : null;

  // First line: identity + workspace + context usage.
  const cw = data.context_window;
  const firstLineParts = [color(`[${model}]`, ANSI.cyan), directoryLink];
  if (gitBranch) {
    const branchLabel = branchUrl ? osc8(`🌿 ${gitBranch}`, branchUrl) : `🌿 ${gitBranch}`;
    firstLineParts.push(color(branchLabel, ANSI.green));
  }

  if (data.pr && typeof data.pr.number === 'number') {
    const reviewIcon = { approved: '✅', pending: '👀', changes_requested: '❗', draft: '📝' }[data.pr.review_state] || '';
    const prKind = data.pr.kind === 'mr' ? 'MR' : 'PR';
    const prLabel = `${prKind}#${data.pr.number}${reviewIcon}`;
    firstLineParts.push(color(data.pr.url ? osc8(prLabel, data.pr.url) : prLabel, ANSI.dim));
  }

  if (data.session_name) firstLineParts.push(color(`"${data.session_name}"`, ANSI.dim));

  // Worktree marker: data.worktree covers v2.1.x worktree sessions only;
  // workspace.git_worktree (v2.1.260+) also covers plain `git worktree add`
  // checkouts the session merely runs inside. The branch alone doesn't tell
  // you which worktree you're in — every worktree has its own branch.
  const wtName =
    (data.worktree && data.worktree.name) ||
    (data.workspace && data.workspace.git_worktree);
  if (wtName) {
    const wtLabel = `🌳wt:${wtName}`;
    // Clickable only for worktree sessions, which carry a path; the plain
    // git_worktree fallback has no path in the payload.
    const linked =
      data.worktree && data.worktree.path
        ? osc8FileLink(wtLabel, data.worktree.path)
        : wtLabel;
    firstLineParts.push(color(linked, ANSI.dim));
  }

  // Agent sessions (--agent or agent settings): show the active agent.
  if (data.agent && data.agent.name) {
    firstLineParts.push(color(`🤖${data.agent.name}`, ANSI.dim));
  }

  if (cw && typeof cw.used_percentage === 'number') {
    const pct = Math.round(cw.used_percentage);
    let ctxPart = `ctx:${pct}%`;
    // Total window size matters now that 1M-context sessions are common:
    // "ctx:23%/1M" reads very differently from "ctx:23%/200k".
    if (typeof cw.context_window_size === 'number' && cw.context_window_size > 0) {
      ctxPart += `/${fmtCompact(cw.context_window_size)}`;
    }
    firstLineParts.push(color(ctxPart, colorForPercentage(pct)));
  }

  // Second line: live activity + cost + mode flags. Grouped left-to-right as
  // speed → last response → cache → session totals → lines changed → cost →
  // duration → rate limits → mode flags (fast/thinking/effort/vim) → MCP server
  // count → versions.
  const secondLineParts = [];
  if (tps !== null) {
    // While the main conversation is idle (e.g. blocked waiting on subagents),
    // this figure is stale by design — it describes the LAST main response,
    // which does not change until the main conversation continues. Mark its
    // age once it's over 2 minutes old so "frozen" reads as "waiting on old
    // data" rather than a broken display.
    const ageLabel =
      lastAssistantAgeMs !== null && lastAssistantAgeMs > 120000
        ? ` (${formatDurationCompact(lastAssistantAgeMs)} ago)`
        : '';
    secondLineParts.push(color(`TPS:${tps}${ageLabel}`, ANSI.yellow));
  }
  if (outputTokens !== null) secondLineParts.push(color(`out:${formatTokens(outputTokens)}`, ANSI.dim));
  if (cacheRead !== null && cacheRead > 0) {
    secondLineParts.push(color(`cache:${formatTokens(cacheRead)}`, ANSI.green));
  }
  if (sawUsage && (sessionInput > 0 || sessionOutput > 0)) {
    secondLineParts.push(color(`Σ↓${formatTokens(sessionInput)} ↑${formatTokens(sessionOutput)}`, ANSI.cyan));
  }
  if (linesAdded !== null || linesRemoved !== null) {
    secondLineParts.push(
      `${color(`+${linesAdded || 0}`, ANSI.green)}${color(`/-${linesRemoved || 0}`, ANSI.red)}`
    );
  }
  if (selfCost !== null) {
    secondLineParts.push(color(`~cost:${formatCost(selfCost)}`, ANSI.yellow));
  } else if (clientCost !== null) {
    secondLineParts.push(color(`~cost?:${formatCost(clientCost)}`, ANSI.yellow));
  }
  if (durationMs !== null) secondLineParts.push(color(`dur:${formatDuration(durationMs)}`, ANSI.dim));

  // Prompt-cache health (v2.1.251+): hit ratio + TTL is the fastest way to see
  // whether your context churn is forcing full cache rebuilds — every rebuild
  // re-bills cache_write on the whole prefix. hit_ratio arrives as a fraction
  // (0..1) on current builds; guard against a 0..100 scale just in case.
  const pc = data.prompt_cache;
  if (pc && pc.caching_observed && typeof pc.hit_ratio === 'number') {
    const pct = Math.round(pc.hit_ratio <= 1 ? pc.hit_ratio * 100 : pc.hit_ratio);
    const ttlLabel = pc.warm && pc.ttl ? `(${pc.ttl})` : '(cold)';
    secondLineParts.push(
      color(`pc:${pct}%${ttlLabel}`, pct >= 80 ? ANSI.green : pct >= 50 ? ANSI.yellow : ANSI.red)
    );
    // Diagnosed cause of the last miss (v2.1.260+): turns "why did the hit
    // ratio drop" into a readable label. null until the first miss / when no
    // cause was identified — render nothing then.
    const MISS_CAUSES = {
      tools_changed: 'tools',
      system_prompt_changed: 'sysprompt',
      ttl_expired_5m: 'ttl5m',
      likely_server_side: 'server',
    };
    const lmc = pc.last_miss_cause;
    if (lmc && Array.isArray(lmc.causes) && lmc.causes.length) {
      const label = lmc.causes.map(c => MISS_CAUSES[c] || String(c)).join('/');
      secondLineParts.push(color(`⚠${label}`, ANSI.yellow));
    }
  }

  // Rate limits + mode flags append to the end of the second line, only when present.
  const fiveHour = data.rate_limits && data.rate_limits.five_hour;
  const sevenDay = data.rate_limits && data.rate_limits.seven_day;
  const spendLimit = data.rate_limits && data.rate_limits.spend_limit;
  const fiveHourPct = fiveHour && typeof fiveHour.used_percentage === 'number'
    ? Math.round(fiveHour.used_percentage)
    : null;
  const sevenDayPct = sevenDay && typeof sevenDay.used_percentage === 'number'
    ? Math.round(sevenDay.used_percentage)
    : null;
  if (fiveHourPct !== null) {
    secondLineParts.push(color(`5h:${fiveHourPct}%${formatUntil(fiveHour.resets_at)}`, colorForPercentage(fiveHourPct)));
  }
  if (sevenDayPct !== null) {
    secondLineParts.push(color(`7d:${sevenDayPct}%${formatUntil(sevenDay.resets_at)}`, colorForPercentage(sevenDayPct)));
  }
  if (spendLimit) {
    // Dollar amounts (v2.1.284+): gateway-computed estimates, optional even when
    // spend_limit is present (absent under DISABLE_NONESSENTIAL_TRAFFIC) and can
    // lag used_percentage by ~5min — prefer them for readability, fall back to %.
    if (typeof spendLimit.used_usd === 'number' && typeof spendLimit.limit_usd === 'number') {
      const usd = v => (Number.isInteger(v) ? String(v) : v.toFixed(2));
      const period = { daily: 'd', weekly: 'w', monthly: 'mo' }[spendLimit.period] || '';
      const pctRaw =
        typeof spendLimit.used_percentage === 'number'
          ? spendLimit.used_percentage
          : spendLimit.limit_usd > 0
            ? (spendLimit.used_usd / spendLimit.limit_usd) * 100
            : null;
      secondLineParts.push(
        color(
          `sp:$${usd(spendLimit.used_usd)}/$${usd(spendLimit.limit_usd)}${period}`,
          pctRaw === null ? ANSI.dim : colorForPercentage(Math.round(pctRaw))
        )
      );
    } else if (typeof spendLimit.used_percentage === 'number') {
      const spendPct = Math.round(spendLimit.used_percentage);
      secondLineParts.push(color(`sp:${spendPct}%`, colorForPercentage(spendPct)));
    }
  }

  if (data.fast_mode) secondLineParts.push(color('⚡fast', ANSI.yellow));
  if (data.thinking && data.thinking.enabled) secondLineParts.push(color('🧠think', ANSI.dim));
  if (data.effort && data.effort.level) secondLineParts.push(color(`eff:${data.effort.level}`, ANSI.dim));
  if (data.vim && data.vim.mode) secondLineParts.push(color(`VIM:${data.vim.mode}`, ANSI.dim));
  if (data.output_style && data.output_style.name && !/^default$/i.test(data.output_style.name)) {
    secondLineParts.push(color(`style:${data.output_style.name}`, ANSI.dim));
  }
  // MCP servers (v3.9.0): a config-level count — enabled over installed —
  // from the files Claude Code reads (the payload carries none). `mcp:0`
  // answers "is MCP installed at all"; nothing renders when the count is not
  // trustworthy. Never allowed to break the line.
  let mcp = null;
  try {
    mcp = mcpStatus(currentDir, data.workspace && data.workspace.project_dir);
  } catch {
    /* must never break rendering */
  }
  if (mcp) {
    const mcpText = mcp.installed ? `mcp:${mcp.enabled}/${mcp.installed}` : 'mcp:0';
    const mcpColor = !mcp.installed
      ? ANSI.dim
      : mcp.enabled === mcp.installed
        ? ANSI.green
        : ANSI.yellow;
    secondLineParts.push(color(mcpText, mcpColor));
  }
  if (data.version) secondLineParts.push(color(`v${data.version}`, ANSI.dim));
  // Our own version, always last: the trailing `v2.x` above is Claude Code's, not
  // ours — this makes a stale ~/.claude/statusline.js copy visible at a glance.
  secondLineParts.push(color(`ccsl${VERSION}`, ANSI.dim));

  // Claude Code sets COLUMNS before invoking the script (tput can't work —
  // output is captured). Manual runs without it keep every segment.
  const termColumns = (() => {
    const c = parseInt(process.env.COLUMNS, 10);
    return c >= 20 && c <= 2000 ? c : null;
  })();
  // Narrow-terminal drop order, least essential first; segments absent from
  // a list (model/dir on line 1, TPS/cost on line 2) are never dropped.
  const LINE1_DROP = [/^🌳wt:/, /^🤖/, /^"/, /^(PR|MR)#/, /^🌿/];
  const LINE2_DROP = [
    /^ccsl/, /^v\d/, /^style:/, /^mcp:/, /^VIM:/, /^eff:/, /^⚠/, /^🧠/, /^⚡/,
    /^dur:/, /^7d:/, /^sp:/, /^5h:/, /^\+/, /^Σ/, /^cache:/, /^out:/, /^pc:/,
  ];
  const lines = [fitLine(firstLineParts, termColumns, LINE1_DROP)];
  if (secondLineParts.length) lines.push(fitLine(secondLineParts, termColumns, LINE2_DROP));

  process.stdout.write(lines.join('\n'));

  // --- AutoClaude sensor broadcast (best-effort, never blocks) ---
  // Opt-in: set AUTOCLAUDE_BROADCAST to the path of broadcast.js. No-op when
  // unset or the path is missing — never breaks the status line.
  try {
    const broadcastPath = process.env.AUTOCLAUDE_BROADCAST;
    if (!broadcastPath) return;
    const { buildFrame, sendFrame } = require(broadcastPath);
    const tpath = data.transcript_path || '';
    const sid = data.session_id
      || (tpath ? path.basename(tpath, '.jsonl') : '')
      || '';
    sendFrame(buildFrame({ sessionId: sid, cwd: currentDir, transcriptPath: tpath }));
  } catch { /* ignore */ }
});
