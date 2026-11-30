# `dev-council` (`council`)

**本机订阅 CLI 优先 · 多模型对抗式设计与代码双审 · Vue / Python / Go 多仓 SaaS 研发 CLI**

`dev-council`（命令名：`council`）是一套面向 SaaS 与 Vibe Coding 的轻量纯 CLI 编排器（Node.js >= 20，仅 `commander` + `yaml` 两个运行时依赖）。它无需搭建阻塞式 MCP Server、不跑后台 Daemon、不黑盒代写代码：编码与对话始终留在你当前打开的 **Antigravity / DSH / Cursor / Codex / Claude Code** 主会话中，由主会话流式调用本地订阅 CLI 完成高速设计对抗评审、终审定稿、跨仓代码并行双审与可执行验证清单交付。

---

## 核心特性

- **订阅优先，默认 0 API 账单**：内置适配 `agy`（Antigravity）、`agent`（Cursor CLI）、`codex`（OpenAI Codex CLI）、`claude`（Claude Code CLI）与 `custom-cli`；同时提供 OpenAI 兼容 / Anthropic / Gemini 原生只读 3 工具微代理 API 兜底。
- **跨 5 工具一键无损装配**：一条 `council install` 将 `/saas-flow` 工作流技能与只读审查子代理安装到 Antigravity、DSH、Cursor、Codex、Claude Code（支持 `global` 与 `workspace` 作用域，幂等且绝不覆盖用户自有未托管文件）。
- **零配置多仓嗅探 & 干净 `git status`**：自动识别单仓、同父目录三仓（`Vue` + `Python` + `Go`）及 `council link` 跨目录散落多仓；所有流程产物隐形落盘在 `.dev-flow/<task>/` 并自动写入关联仓库 `.git/info/exclude`（不污染 `.gitignore`）。
- **低打扰高收敛交互**：Stage 0 严格限制在 **4 类不可逆分叉**（上限 3 题，清晰需求 **0 提问穿透**）；Stage 2 支持 `fatal_contradiction` 提前熔断；Stage 4 置顶汇总 `[架构联动]` / `[局部改动]` 默认假设并支持 `--role delta` 30 秒增量复核；Phase B 支持 `/saas-flow impl <task>` 新窗口干净会话续跑。
- **工程级安全防护**：
  1. **敏感凭据硬排除**：自动剔除 `.env*`、`*.pem`、`*.key`、`*secret*`、`credentials.*` 并脱敏内联密钥。
  2. **只读越权审计**：调用审查模型前后对比 `git status`、暂存/未暂存 Diff 与脏文件 SHA-256，严防只读评审篡改仓库。
  3. **信号回收与防递归**：监听 `SIGINT`/`SIGTERM` 清理整棵子进程树（防后台孤儿 CLI 偷跑额度），注入 `DEV_COUNCIL_CHILD=1` 严禁子进程递归调用 `council`。

---

## 1. 快速安装与跨工具装配

### 环境要求
- **必需**：Node.js `>= 20.0.0`、Git
- **可选（按项目技术栈用于增量秒级快检）**：Python 3 / Ruff、Go

### 从源码构建并全局链接

```bash
git clone https://github.com/zhuanggw/dev-councli.git
cd dev-councli
npm ci
npm run build
npm link
```

### 一键装配 5 大 AI 编程工具技能

```bash
# 默认安装全部 5 个工具到全局目录，并自动初始化 ~/.dev-council/config.yaml
council install

# 仅预览将写入的托管文件路径（0 文件写入）
council install --dry-run

# 指定单个或多个目标工具（逗号分隔）安装到当前工作区
council install --target cursor,claude --scope workspace
```

#### 5 工具托管文件落盘路径对照

| 目标工具 (`--target`) | 全局作用域 (`--scope global`，默认) | 工作区作用域 (`--scope workspace`) |
|---|---|---|
| `antigravity` | `~/.gemini/antigravity/skills/saas-flow/SKILL.md`<br>`~/.gemini/config/skills/saas-flow/SKILL.md`<br>`~/.gemini/antigravity/agents/council-reviewer.md` | `<root>/.agents/skills/saas-flow/SKILL.md`<br>`<root>/.agents/agents/council-reviewer.md` |
| `dsh` | `~/.dsh/skills/saas-flow/SKILL.md` | `<root>/.dsh/skills/saas-flow/SKILL.md` |
| `cursor` | `~/.cursor/skills/saas-flow/SKILL.md` | `<root>/.cursor/skills/saas-flow/SKILL.md`<br>`<root>/.cursor/rules/saas-flow.mdc` (`alwaysApply: false`) |
| `codex` | `${CODEX_HOME:-~/.codex}/skills/saas-flow/SKILL.md` | `<root>/.codex/skills/saas-flow/SKILL.md` |
| `claude` | `~/.claude/skills/saas-flow/SKILL.md` | `<root>/.claude/skills/saas-flow/SKILL.md` |

> **非破坏承诺**：`council install` 仅维护上表专属托管文件，绝不修改已有的 `CLAUDE.md`、`AGENTS.md`、`settings.json` 或其他技能目录；若目标路径已存在非 `dev-council` 托管的同名文件，默认标记 `skipped` 跳过（仅显式传 `--force` 时覆写）。

### 运行只读环境体检

```bash
council doctor
# CI 或强校验场景（存在必需项 fail 时返回非零退出码）：
council doctor --strict
```

---

## 2. 订阅防超额扣费必读说明

`dev-council` 默认使用本机已登录的订阅 CLI（默认激活 `agy-neon` 与 `agy-opus`），正常在订阅额度内**不会产生额外 API Token 账单**。

> **Antigravity (`agy`) 防扣费重要提示**：
> 当使用 Antigravity CLI 订阅时，请前往 Antigravity **Settings → Account / Billing**，将 **`Use AI Credits`**（超额自动购买/抵扣 AI 积分开关）设为 **关闭（OFF）**。
> 关闭后，一旦订阅并发或时段额度触顶，`agy` 会直接返回 `429 / capacity` 状态并由 `council` 执行指数退避或提示 `--only` 补跑，而**不会静默扣减付费 AI Credits**。`council doctor` 在检测到 `agy` 激活且 `protectAiCredits: true` 时也会自动输出该提醒。

---

## 3. 单仓与多仓工作区布局示例

`council` 支持以下 3 种仓库布局，且所有 `.dev-flow/<task>/` 产物均自动写入 `.git/info/exclude`，确保各仓 `git status` 100% 干净：

### 场景 A：单仓项目（零配置）

直接在任意单个 Git 仓库（或其子目录）打开 IDE / 终端即可自动识别为 `single` 模式：

```bash
cd ~/projects/my-saas-monolith
council project
```

### 场景 B：同父目录三仓（Vue + Python + Go，零配置自动嗅探）

当你在包含多个一级子仓库的父目录打开工作区时，`council` 会自动扫描一级 `.git` 并根据清单文件识别角色（`package.json` 含 `vue`/`nuxt` → `frontend`；`pyproject.toml`/`requirements.txt` → `backend`；`go.mod` → `go-service`）：

```text
saas-platform/                  # <- 在此父目录打开 IDE（自动识别为 parent-multi）
├── web-console/                # Vue 前端 -> [frontend]
├── py-api/                     # Python 后端 -> [backend]
├── go-billing/                 # Go 核心服务 -> [go-service]
└── .dev-flow/                  # 流程产物统一落盘在主工作区根目录
```

```bash
cd ~/projects/saas-platform
council project
```

### 场景 C：跨目录散落多仓（`council link` 一次绑定永久记忆）

若前后端与 Go 仓库分散在不同目录，只需在主开发仓执行一次 `council link` 即可永久绑定到 `~/.dev-council/workspaces.yaml`：

```bash
cd ~/work/py-api
council link --frontend ~/code/web-console --go ~/services/go-billing --name acme-saas

# 查看绑定拓扑与 .git/info/exclude 状态
council project

# 移除单个关联仓库或清空整组绑定
council link --unlink ~/services/go-billing
council link --clear
```

---

## 4. `council use` 模型查看与热切换

无需重启 IDE 或修改项目文件，随时在各订阅 CLI 与 API 兜底模型间热切换角色绑定（配置保存在 `~/.dev-council/config.yaml`）：

```bash
# 查看所有预置模型、计费模式（SUBSCRIPTION vs API-KEY）与当前激活角色
council model list

# 将 Stage 2 高速对抗审切换为 Codex CLI 或 Cursor CLI
council use critic codex-gpt5
council use critic cursor-sonnet

# 将 Stage 4 终审官切换为 Claude Code Opus（若 delta 原本跟随 judge 会自动同步）
council use judge claude-opus

# 单独指定 Stage 4 30 秒增量复核模型
council use delta agy-opus

# 配置 Stage 6 并行双审组合（支持逗号分隔多模型并发审查 + 共识升级去重）
council use code agy-neon,claude-opus

# 临时切换到 API 兜底模式（需在环境变量导出对应 API Key，如 OPENAI_API_KEY）
export OPENAI_API_KEY="sk-..."
council use critic api-openai
```

---

## 5. 端到端 `/saas-flow` 工作流指南

在已执行 `council install` 的工具会话中，直接输入：

```text
/saas-flow 为企业版租户增加席位配额上限校验与超限拦截，支持管理员后台调整配额并记录审计日志
```

### 全流程 8 阶段一览

1. **Stage 0（20s 极速探路）**：仅当命中 **4 类不可逆分叉**（表结构、跨仓契约、权限/套餐归属、异常回滚语义）时提出 `<= 3` 个点选题并落盘 `.dev-flow/<task>/decisions.md`；清晰需求 **0 提问穿透**。
2. **Stage 1（初稿设计）**：主会话梳理多仓数据流与迁移契约，生成 `.dev-flow/<task>/01-design-v1.md`（`council start <task>`）。
3. **Stage 2（高速对抗审）**：调用 `council review-design <task> --role critic` 产出 `02-design-critic.md`；若检测到不可调和的 `fatal_contradiction: true` 则立即提前熔断停车，省下后续终审额度。
4. **Stage 3（方案收敛）**：主会话吸收对抗审意见并为边缘问题取安全默认值，产出 `03-design-v2.md`。
5. **Stage 4（终审与定稿卡点）**：调用 `council review-design <task> --role judge` 产出 `04-design-final.md`，在文档顶部集中列出 `[架构联动]` 与 `[局部改动]` 默认假设：
   - 直接确认或仅改 `[局部改动]` → 直接进入编码。
   - 推翻任一 `[架构联动]` 假设 → 修订后运行 `council review-design <task> --role delta --section "<修订说明>"` 做 30 秒增量复核（`04-design-delta.md`）。
   - **大需求干净窗口续跑**：此时可新开干净会话直接输入 `/saas-flow impl <task>`，自动读取定稿产物接棒进入 Phase B。
6. **Stage 5（多仓编码）**：主会话按 `Go → Python → Vue` 契约顺序完成代码实现。
7. **Stage 6（增量快检 + 并行代码双审）**：运行 `council review-code <task>`：
   - 先仅对本次变更文件执行秒级静态快检（老项目存量旧债不阻塞）；
   - 构建 Smart Context Pack（自动剔除锁文件与密钥、折叠 `*.pb.go` 生成代码、置顶 `[DB_MIGRATION]` / `[CONTRACT/PROTO]` / `[AUTH/TENANT]`）；
   - 多模型并发只读审查并共识去重升级（跨仓字段/类型不一致自动置顶标为 `[P0 跨仓契约冲突]`），写入 `06-code-review.md`；
   - 若单模型瞬时限流失败，按提示执行 `council review-code <task> --only <failed-model>` 即可自动合并同伴缓存。
8. **Stage 7 & Stage 8（甄别修复 + 可执行验证清单）**：主会话筛除误报、修复真漏洞，并运行 `council checklist <task>` 生成 `.dev-flow/<task>/08-verify-checklist.md`（含多仓零停机发布/回滚顺序、带租户 Token 的正向 `curl`、跨租户 IDOR/BOLA 越权负向 `curl` 与只读核对 `SELECT` SQL）。

---

## 6. CLI 命令速查表

| 命令 | 核心用途与常用参数 |
|---|---|
| `council install` | 跨 5 工具安装技能与只读代理：`--target <antigravity\|dsh\|cursor\|codex\|claude\|all>` `--scope <global\|workspace>` `--user-home <dir>` `--cwd <dir>` `--force` `--dry-run` `--json` |
| `council doctor` | 纯只读环境与配置体检（5 项检查）：`--strict` `--cwd <dir>` `--json` |
| `council init` | 初始化 `~/.dev-council/config.yaml` 与当前工作区 `.git/info/exclude`：`--force` `--json` |
| `council model list` | 查看所有模型定义、订阅/API 模式及当前激活角色（别名：`council model ls`） |
| `council use <role> <model>` | 热切换角色模型（`<role>`: `critic` \| `judge` \| `delta` \| `code`） |
| `council project` | 查看当前工作区单仓/多仓识别模式、仓库角色栈与 `.git/info/exclude` 状态 |
| `council link [paths...]` | 绑定或解绑散落多仓：`--frontend <p>` `--backend <p>` `--go <p>` `--name <n>` `--unlink` `--clear` |
| `council start <task>` | 初始化任务目录 `.dev-flow/<task>/`、`decisions.md` 与 `01-design-v1.md` 骨架：`--title` `--description` `--decisions` `--decisions-file` |
| `council review-design <task>` | 只读设计评审：`--role <critic\|judge\|delta>` `--parallel` `--only <model>` `--section <note>` `--fail-on-halt` `--force` |
| `council review-code <task>` | 增量秒级快检 + 并行双审代码：`--only <model>` `--reviewers <m1,m2>` `--base <ref>` `--skip-gates` `--continue-on-gate-fail` `--no-merge-cache` |
| `council checklist <task>` | 生成 Stage 8 可执行验证清单（默认离线 0 调用，`--ai` / `--model <id>` 可选模型补全） |
| `council status [task]` | 查看工作区所有任务进度或指定任务的阶段、熔断状态、产物完整度与未确认假设 |

> 所有命令均支持 `--json` 输出结构化机器可读 JSON；自定义模板可通过放到 `~/.dev-council/prompts/` 同名相对路径覆盖内置模板。
