# 调研报告：启动器只留「快捷切换 + 提示词」、分类控制、最近/高频

日期：2026-12-25　对象：`mod/hooks/register.mjs`（3.9.0）　Claude Code：2.1.346

方法：三路只读调研并行——常用命令与提示词（官方文档和社区合集）、本机实际可用的命令和已有的使用记录、界面能做什么（对照官方类型声明）。本文只给事实和可选方案，没有改任何代码。

## 结论

1. **能做，约束也清楚。** 官方 API 没有 Tab 和折叠，但有单行的 `Select`、输入框 `Input`、可滚动区域；热键规则是「同一插件两个按钮同热键，后挂载的生效」，所以按类别分页就能复用热键。
2. **「高频提示词」不成立。** 本机 2,305 条不同的输入里只有 118 条重复过，重复的全是命令名。自由文本几乎不会一字不差地再发一次。有意义的是另外三样：高频命令、高频 skill、最近提示词。
3. **分类控制建议做「顶部一排分类，一次显示一类」。** 输入即筛选依赖键盘，而从 band 按钮打开的面板拿不到键盘；可折叠分区在 30–60 个按钮时热键不够用。
4. **常用内容有据可依。** 内置命令约 45 个能做成按钮，提示词归成 8 类 30 条，现有模板的 10 条都在里面。

## 一、需求

- 按钮只留两类：快捷切换（斜杠命令）和提示词。
- 按类别控制显示，能放更多开发者常用的。
- 显示历史提示词、高频提示词或高频 skill 使用记录。

## 二、界面能做什么

依据是 2.1.346 的官方类型声明（`claude-code.d.ts`，约 32,000 行）。

| 能力 | 结论 |
|---|---|
| 文本输入框 | 有，`Input`（8371 行起）：`onInput`、`onSubmit`、`placeholder`、`autoFocus`。只有它持有焦点环时可打印按键才进得去 |
| 下拉选择 | 有，`Select`（16630 行起）：终端上占一行，方向键移动、回车选中 |
| Tab、折叠、自动补全 | 没有。Box 只有 `display: 'flex' \| 'none'` |
| 滚动 | Box 的 `overflowY: 'scroll'`（1458 行起），一个面板里只能有一个滚动区 |
| 热键 | 一个数字、小写字母或 ASCII 标点（1640 行起）。作用域是 band 或它的面板；同插件同热键「后者生效」，不会被拒 |
| 可用高度和宽度 | 面板的 `e.props.scroll.bodyRows` 和 `e.props.bodyColumns` |
| 跨会话状态 | `$.store`：`~/.claude/` 下本插件的 JSON，4 MiB 上限 |
| 会话内状态 | `$.state`：绘制期间读过之后，一 `set` 就自动重画 |
| 观察使用 | `prompt.submit`（字段含 `text`、`command?`、`isMeta?`、`origin`）；不带 matcher 的 `command.run` 能听到每一条命令；`skill.prompt` 覆盖 `/名字`、Skill 工具、预加载三条路 |
| 读文件 | `$.fs.read`，相对或绝对路径都行，4 MiB 上限 |

**硬约束**：热键总共 36 个（10 个数字 + 26 个字母），出厂模板已经用掉 23 个。按钮加到 30–60 个就不能再靠「每个按钮一个热键」，只能按类别复用。

## 三、本机现状

**已装插件 11 个**，其中带命令或 skill 的是：code-review（`/code-review`）、superpowers（15 个 skill）、frontend-design、skill-creator、glm-plan-usage、glm-plan-bug。另有 14 个用户自己的 skill 和 13 个内置 skill。`everything-claude-code` 在设置里是开的，但没有安装。

**已经存在的使用记录**：

| 位置 | 内容 | 数量 |
|---|---|---|
| `~/.claude.json` → `skillUsage` | 每个 skill 的 `{usageCount, lastUsedAt}` | 52 个 skill，865 次，2026-06 起 |
| `~/.claude.json` → `pluginUsage` | 每个插件的使用次数 | 26 个 |
| `~/.claude/history.jsonl` | 每条输入的 `{display, timestamp, project, sessionId}` | 2,995 条，77 个项目，2026-06 起，780 KB 只增不删 |
| `~/.claude.json` → `projects[k].history` | 不存在 | — |

这台机器上敲得最多的命令：`/model` 120 次、`/goal` 105、`/loop` 77、`/effort` 36、`/multi-role-app-review` 31。

注意：`/model`、`/effort`、`/clear` 这类本地界面命令**不计入** `skillUsage`，只在 `history.jsonl` 里。

## 四、开发者常用什么

### 内置斜杠命令

「选」= 不带参数时打开交互选择器，必须走「填入输入框 + 回车」。

| 命令 | 用途 | 选 | 起模型回合 | 建议类别 |
|---|---|---|---|---|
| `/clear [name]` | 清上下文 | 否 | 否 | 会话 |
| `/compact [instructions]` | 压缩历史 | 否 | 是 | 会话 |
| `/resume [session]` | 恢复会话 | 是 | 否 | 会话 |
| `/rewind` | 回到检查点 | 是 | 否 | 会话 |
| `/export [filename]` | 导出 | 是 | 否 | 会话 |
| `/model [model]` | 切模型 | 是 | 否 | 模型 |
| `/fast [on\|off]` | 快速模式 | 否 | 否 | 模型 |
| `/effort [level]` | 推理力度 | 待核实 | 否 | 模型 |
| `/output-style [style]` | 输出风格 | 待核实 | 否 | 模型 |
| `/permissions` | 权限规则 | 是 | 否 | 配置 |
| `/config [key=value]` | 设置界面 | 是 | 否 | 配置 |
| `/mcp [reconnect\|enable\|disable]` | MCP 列表 | 是 | 否 | 配置 |
| `/plugin` | 插件管理 | 是 | 否 | 配置 |
| `/hooks`、`/keybindings` | 钩子、键位 | 待核实 | 否 | 配置 |
| `/memory` | 编辑 CLAUDE.md | 待核实 | 否 | 配置 |
| `/add-dir <path>` | 加目录 | 否 | 否 | 配置 |
| `/code-review [target]` | 审查 PR/分支/diff | 否 | 是 | 审查 |
| `/security-review` | 安全审查 | 否 | 是 | 审查 |
| `/diff` | 看待提交改动 | 否 | 否 | 审查 |
| `/init` | 生成 CLAUDE.md | 否 | 是 | 审查 |
| `/context [all]` | 上下文明细 | 否 | 否 | 诊断 |
| `/usage` | 用量（别名 `/cost`） | 否 | 否 | 诊断 |
| `/doctor` | 安装体检 | 否 | 否 | 诊断 |
| `/skills` | 已装 skill | 否 | 否 | 诊断 |
| `/tasks` | 后台任务 | 否 | 否 | 任务 |
| `/loop [interval] [prompt]` | 周期执行 | 否 | 是 | 任务 |
| `/goal [condition]` | 常驻目标 | 待核实 | 是 | 任务 |
| `/background [prompt]` | 后台任务 | 否 | 是 | 任务 |
| `/theme`、`/terminal-setup` | 主题、终端设置 | 部分 | 否 | 界面 |

不适合做按钮的：依赖已打开工件的（`/whiteboard`、`/slides`）、登录类、必填参数且不适合预填的（`/batch`、`/subtask`）。

### 热门插件带的命令

官方市场的 `/commit`、`/feature-dev`、`/simplify`、`/modernize`、`/hookify`、`/frontend-design`；superpowers 的 `/brainstorming`、`/writing-plans`、`/systematic-debugging`、`/test-driven-development`；everything-claude-code 99 个；wshobson/agents 103 个；claude-code-templates 288 个。

说明：没有公开的跨合集使用量排名，星标数这次大多没取到。「热门」只表示出现在官方市场和几个最大的社区合集里。

### 提示词（8 类 30 条）

| 类别 | 内容 |
|---|---|
| 会话续接 | 继续上次任务；3 行总结未提交改动；会话要点落盘 |
| 测试与修复 | 跑测试修到全绿；补单元测试；修构建错误；修告警；端到端跑一遍 |
| 审查与质量 | 审查 diff；安全审查；核对 CLAUDE.md 约定；找死代码和未用依赖 |
| 重构与性能 | 重构文件；性能分析；简化函数；迁移旧 API |
| 文档 | 补注释；更新 README；画架构图 |
| Git 与交付 | 写提交；开 PR；检查工作区；同步主干 |
| 调试定位 | 定位根因；复现报错；用日志取证；先写失败测试 |
| 解释与规划 | 解释架构；给方案与取舍；拆任务 |

现有模板的 10 条（继续任务、测试并修复、审查改动、修复告警、重构文件、补文档、写提交、定位bug、性能分析、解释架构）都在里面。

## 五、分类控制的三种机制

| | A 输入即筛选 | B 分类切换 | C 可折叠分区 |
|---|---|---|---|
| 样子 | 顶部输入框，下面是筛选结果 | 顶部分类条，下面是这一类的按钮 | 每类一个标题行，点开才显示 |
| 到任意一项 | 打开 + 敲几个字符 + 回车 | 打开 + 选类 + 选项 | 打开 + 展开 + 选项 |
| 100/120 列大约占 | 14 行 | 10–11 行 | 13 行，且要放进滚动区 |
| 热键 | 输入时热键失效 | 每类 9 个，跨类复用 | 多类同时展开要 60 个唯一热键，超预算 |
| 主要风险 | 从 band 打开拿不到键盘，输入框用不了 | 几乎没有 | 热键规则下最弱 |

```
B 的样子
╭ CCS 启动器 ──────────────────────────╮
│ 快捷  提示词  常用                    │  一级
│ 会话  模型  配置  审查  诊断          │  二级
│ 1 权限设置        2 MCP 列表          │
│ 3 插件管理        4 钩子              │
│ Esc 关闭                             │
╰──────────────────────────────────────╯
```

**建议 B**，并记住上次停在哪个分类（存 `$.store`），下次打开还在原处；A 可以以后作为可选的筛选框加上。

## 六、最近与高频：数据从哪来

| 想显示的 | 是否有意义 | 数据源 | 说明 |
|---|---|---|---|
| 高频提示词 | 意义不大 | `history.jsonl` | 自由文本几乎不重复 |
| 最近提示词 | 有意义 | `history.jsonl`，按当前项目过滤 | 按一下把那条重新填进输入框 |
| 高频命令 | 有意义 | 自己用 `command.run` 计数，或 `history.jsonl` 的首词 | `/model`、`/goal` 这类，因人而异 |
| 高频 skill | 有意义 | `~/.claude.json` 的 `skillUsage`，或自己用 `skill.prompt` 计数 | 显示成一个动态的快捷类别，按一下填 `/skill名` |
| 启动器里的高频按钮 | 有意义 | mod 自己记每次按键 | 只涉及按钮名，没有隐私问题 |

两种做法：

- **自己记**（事件 → `$.store`）：准确、格式自己定，但第一天是空的；如果存提示词原文，那是明文 JSON，模型自己的工具读得到，且跨项目共享。
- **读 Claude Code 的文件**：第一天就有数据，但那是引擎内部文件，随时被重写、格式可能变；`history.jsonl` 已经 780 KB，不能每次绘制都读。

建议：计数（命令、skill、启动器按钮）自己记；「最近提示词」只在打开那一类时读 `history.jsonl` 的尾部，不复制、不存储。可以加一个初始导入（读一次 `skillUsage`），放在 try/catch 里。

## 七、建议的方案（供选择）

**内容**

- 出厂模板只留快捷切换和提示词两类，外加用量面板这一个按钮。`url`、`run`、`group` 在配置里继续支持，已有配置不受影响。
- 快捷切换 5 类：会话（clear、compact、resume、rewind）、模型（model、fast、effort）、配置（permissions、mcp、plugin、hooks）、审查（code-review、security-review、diff）、诊断（context、usage、doctor）。
- 提示词 8 类 30 条，见第四节。

**控制**：机制 B，两级分类条；分类用固定热键，按钮用 1–9 按类别复用。

**常用**：第三个一级分类，放最近提示词、高频 skill、高频命令。

## 八、需要你定的

1. 分类控制的形态：两级分类条（建议），还是输入筛选，还是折叠？
2. `url`、`run` 这类按钮：出厂模板去掉、配置里保留（建议），还是彻底不支持？
3. 「常用」里放哪几样？是否接受 mod 读取 `~/.claude/history.jsonl` 来生成「最近提示词」？
4. 默认集的大小：快捷切换 15 个左右、提示词 30 条左右是否合适？

## 九、只能真机验证的

1. 跨分类复用热键：`display: 'none'` 的子树里的按钮会不会注册热键。
2. `Select` 在没有键盘的内联面板里能不能用；它上面的 Esc 会不会关掉面板。
3. Tab 或方向键走到滚动区外面的按钮时，会不会自动滚过去。
4. `command.run` 对 `/skill-name` 触发不触发；子代理预加载会不会重复计数。
5. 内联面板「装得下整棵树」的临界行数（100、120、150 列）。

## 来源

- 官方命令参考：`https://code.claude.com/docs/en/commands`
- 官方类型声明：2.1.346 的 `claude-code.d.ts`
- 本机：`~/.claude.json`、`~/.claude/history.jsonl`、`~/.claude/plugins/`
- 社区合集：superpowers、everything-claude-code、wshobson/agents、davila7/claude-code-templates、awesome-claude-code
