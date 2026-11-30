# `dev-council` 项目开发实施计划（v1.0 终审定稿版）

## 1. 终审定稿结论与架构边界

经过多轮架构对抗与 SaaS / Vibe Coding 体验打磨，本方案正式定稿为：
**「纯 CLI (`council`) + 跨工具通用 `SKILL.md` + 本机订阅 CLI 优先 + 工作区 `.dev-flow/` 隐形契约 + Vue/Python/Go 多仓与 SaaS 专项审计」**。

### 明确边界（Non-Goals，坚决不做）
- **不做** Web 流水线控制台、独立前端 SPA、常驻后台 Daemon 或 SQLite；
- **不做**阻塞式 MCP Server（由宿主原生 Shell 流式调用 `council`，彻底规避 MCP 超时、递归加载与配置碎片）；
- **不做**后台黑盒编码（写代码与交互永远留在当前打开的 Antigravity / DSH / Cursor / Codex 主会话里）。

### 内置 3 项长期工程防护
1. **适配器单文件隔离**：`agy` / `cursor` / `codex` / `claude` 参数与输出结构独立封装，官方 CLI 升级时互不影响。
2. **敏感文件硬排除**：内置剔除 `.env*`、`*.pem`、`*.key`、`*secret*`、`credentials.*`，严防跨模型或 API 兜底时泄露密钥。
3. **信号转发与防孤儿进程**：主进程监听 `SIGINT` / `SIGTERM` 并清理整个子进程树，确保终端 `Ctrl+C` 取消时不会残留后台 CLI 进程偷跑订阅额度。

---

## 2. 最终端到端 Vibe Coding 交互流

```mermaid
flowchart TB
    U1(["1句话发起需求"]) --> S0{"Stage 0: 20s 极速探路 (4类不可逆分叉?)"}
    S0 -->|"有 (<=3题, 原生点选卡片)"| D0["5s 点选 -> 落盘 decisions.md"]
    S0 -->|"无 (清晰需求 0提问穿透)"| A1
    D0 --> A1["Stage 1: Carbon 梳理多仓数据流 -> 01-design-v1.md"]
    A1 --> A2["Stage 2: council review-design (Neon 只读对抗审)"]
    A2 --> CB{"致命业务矛盾? (fatal_contradiction)"}
    CB -->|"是 (极少数情况)"| StopEarly["提前熔断请示用户 (省 Opus 额度)"]
    CB -->|"否 (边缘问题取安全默认)"| A3["Stage 3: Carbon 收敛方案 -> 03-design-v2.md"]
    A3 --> A4["Stage 4: council review-design (Opus 5.5 终审 -> 04-design-final.md)"]
    A4 --> Gate{"定稿卡点 (顶部汇总 [局部改动]/[架构联动] 默认假设)"}
    Gate -->|"直接通过 / 仅改[局部改动]"| B1["Phase B (支持新开干净会话): Carbon 实现 Go/Python/Vue"]
    Gate -->|"推翻了[架构联动]假设"| Delta["Opus 5.5 30s 增量复核修订章节"] --> B1
    B1 --> B2["Stage 6: council review-code (增量秒级快检 + Smart Context Pack)"]
    B2 --> Fork(("并发只读审查"))
    Fork --> R1["Neon (SaaS红线 + 跨仓契约)"]
    Fork --> R2["Opus 5.5 (深度逻辑 + Spec对齐)"]
    R1 --> Join(("共识升级去重 -> 06-code-review.md"))
    R2 --> Join
    Join --> B3["Stage 7: Carbon 自动甄别真伪并修复真问题"]
    B3 --> B4["Stage 8: Carbon 产出可执行测试清单 -> 08-verify-checklist.md"]
    B4 --> Done(["交付: 多仓代码 + 双审修复摘要 + 可执行 curl/SQL 验证清单"])
```

---

## 3. 推荐仓库结构

建议仓库名：`dev-council`（CLI 命令名：`council`，Node.js >= 20，TypeScript ESM，仅 `commander` + `yaml` 两个运行时依赖）。

```text
dev-council/
├── package.json
├── tsconfig.json
├── vitest.config.ts
├── README.md                              # 安装、订阅防扣费说明、多仓示例、热切模型指南
├── .github/workflows/ci.yml               # typecheck + vitest + build (Linux/macOS/Windows)
├── skills/
│   └── saas-flow/
│       └── SKILL.md                       # 跨 Antigravity / DSH / Cursor / Codex / Claude 通用流程指令
├── templates/
│   ├── agents/
│   │   └── council-reviewer.md            # Antigravity 专用只读审查 Agent (inheritMcp: false)
│   ├── design-template.md                 # Stage 1 SaaS 数据流/租户/迁移/跨仓契约模板
│   ├── checklist-template.md              # Stage 8 可执行验证清单模板 (部署顺序/curl/越权/SQL)
│   └── rubrics/
│       ├── saas-design-critic.md          # Stage 2 Neon 防过度设计 + SaaS 红线 + fatal/assumption Rubric
│       ├── saas-design-judge.md           # Stage 4 Opus 5.5 终审定稿 + 增量复核 Rubric
│       └── saas-code-review.md            # Stage 6 Vue + Python + Go 跨仓代码审计 Rubric
├── src/
│   ├── index.ts                           # CLI 入口与全局信号清理注册
│   ├── types.ts                           # 核心类型与 JSON Schema 契约
│   ├── paths.ts                           # 全局 ~/.dev-council 与工作区 .dev-flow 路径解析
│   ├── config.ts                          # ~/.dev-council/config.yaml 读写与模型热切换
│   ├── workspace.ts                       # 零配置多仓/单仓自动嗅探 + 散落多仓记忆 + .git/info/exclude
│   ├── task.ts                            # .dev-flow/<task>/ 产物、decisions.md 与 task.json 管理
│   ├── context-pack.ts                    # 多仓联合 Diff 降噪 + 敏感排除 + 高危置顶 + 变更文件上下文内联
│   ├── fast-gates.ts                      # 仅针对改动文件的秒级快检 (Vue/Python/Go) + 可选门禁
│   ├── prompts.ts                         # 模板加载（支持 ~/.dev-council/prompts/ 覆盖）与 Prompt 组装
│   ├── review-parser.ts                   # 容错 JSON 提取 + 双模型共识去重 + 默认假设风险分级渲染
│   ├── adapters/
│   │   ├── index.ts                       # 适配器工厂 + 限流指数退避 + 并发调度 + 子进程树清理
│   │   ├── agy.ts                         # Antigravity CLI 订阅适配器 (含 JSON envelope 解包)
│   │   ├── cursor.ts                      # Cursor CLI (agent -p --mode plan) 适配器
│   │   ├── codex.ts                       # Codex CLI (codex exec --sandbox read-only) 适配器
│   │   ├── claude.ts                      # Claude Code CLI (claude -p --allowedTools Read,Grep,Glob) 适配器
│   │   ├── custom-cli.ts                  # 自定义 CLI 模板适配器
│   │   └── api.ts                         # OpenAI兼容 / Anthropic / Gemini API + 3工具只读微代理兜底
│   └── commands/
│       ├── init.ts                        # council init
│       ├── link.ts                        # council link / project (散落多仓路径绑定与查看)
│       ├── model.ts                       # council model list & council use <role> <model>
│       ├── start.ts                       # council start <task>
│       ├── review-design.ts               # council review-design <task> (--role critic|judge|delta | --parallel)
│       ├── review-code.ts                 # council review-code <task> (--only / --skip-gates / --reviewers)
│       ├── checklist.ts                   # council checklist <task>
│       ├── status.ts                      # council status [task]
│       ├── install.ts                     # council install --target antigravity|dsh|cursor|codex|claude|all
│       └── doctor.ts                      # council doctor (环境/登录态/模型/多仓自检)
└── tests/
    ├── workspace-and-pack.test.ts         # 三仓自动嗅探 + .git/info/exclude + Diff降噪/敏感排除
    ├── fast-gates.test.ts                 # 仅对改动文件跑秒级快检，不受存量旧债阻塞
    ├── review-parser.test.ts              # 容错解析 + 双模型共识升级 + 跨仓 P0 置顶 + 假设风险分级
    ├── adapters-and-e2e.test.ts           # Mock CLI 端到端闭环 + 脏写检测 + 限流重试 + 熔断/增量复核
    └── install-and-config.test.ts         # council use 热切模型 + 5 工具安装路径验证
```

---

## 4. 核心模块定稿规格

| 模块 | 定稿设计细则 |
|---|---|
| **Stage 0 提问红线 & 默认假设风险分级 (`SKILL.md` + `review-parser.ts`)** | • **Stage 0 前置探路**：仅允许对 **4 类不可逆分叉**（表结构、跨仓契约、权限/套餐归属、异常回滚语义）发问，上限 3 题，优先调宿主原生点选卡片，落盘 `decisions.md`；清晰需求 **0 提问穿透**。<br>• **中途不停车 + 熔断保护**：Stage 1→4 连续运行；Neon/Opus 发现的边缘业务假设先取安全默认值写进方案，置顶汇总到 `04-design-final.md` 顶部并标注 `[局部改动]` 或 `[架构联动]`；仅当 `fatal_contradiction: true` 时在 Stage 2 提前熔断。<br>• **增量复核 (`--role delta`)**：若用户在 Stage 4 推翻 `[架构联动]` 假设，仅对变更章节做一次 Opus 5.5 30 秒增量复核，不重跑全流程。 |
| **零配置多仓嗅探 & `.dev-flow/` 隐形落盘 (`workspace.ts` + `task.ts`)** | • 父目录含多个子仓时，自动扫描一级 `.git` 并按 `go.mod` (`go-service`)、`pyproject.toml/requirements.txt` (`backend`)、`package.json` 含 `vue` (`frontend`) 识别三仓；散落多仓支持 `council link` 永久记忆；单仓零配置兜底。<br>• `.dev-flow/<task>/` 始终落在当前打开的主工作区根目录（IDE 文件树可见、支持 `@` 自动补全、无跨目录权限弹窗），并自动写入关联仓库的 `.git/info/exclude`（不触碰 `.gitignore`）。 |
| **Smart Context Pack (`context-pack.ts`)** | 剔除锁文件（`pnpm-lock.yaml`/`poetry.lock`/`uv.lock`/`go.sum`）、构建缓存与敏感密钥文件；折叠生成代码（`*.pb.go`/`*_pb2.py`），完整保留 `.proto`/OpenAPI；置顶高亮 `[DB_MIGRATION]` / `[CONTRACT/PROTO]` / `[AUTH/TENANT]`；直接内联变更文件上下文并约束评审模型“非跨文件缺失不再盲搜全仓”，将并行双审压至 **45~90 秒**。 |
| **增量秒级快检 (`fast-gates.ts`)** | 默认仅检查**本次变更文件**（Python: `ruff check <files>` 或 `py_compile`；Go: `go vet <changed_pkgs>`；Vue: 轻量语法检查），全量测试作为可选项目配置，杜绝老项目存量报错卡死流程。 |
| **订阅优先适配器层 (`adapters/`)** | Prompt 统一走本地临时文件指针传参（避开 `ARG_MAX`）；注入 `DEV_COUNCIL_CHILD=1` 与各 CLI 原生只读参数；前后对比 `git status --porcelain` 防越权改文件；内置 `429/capacity` 指数退避与 `--only <model>` 单模型补跑。 |
| **Phase B 一镜到底交付 (`SKILL.md`)** | Stage 4 确认后（大任务附赠一行新窗口续跑口令 `/saas-flow impl <task>`），Stage 5（编码）→ Stage 6（快检 + Neon∥Opus 并行审代码）→ Stage 7（Carbon 自动筛除误报并修复真漏洞）→ Stage 8（生成含三仓发布顺序、带租户 Token 的 `curl`、越权负向用例、只读核对 SQL 的可执行清单）一气呵成。 |

---

## 5. 分里程碑开发路线（M1 – M5）

### Milestone 1：工程基建、配置热切与零配置多仓工作区
- [x] 搭建 TypeScript ESM + Vitest + 跨平台 CI 骨架与全局信号子进程清理器
- [x] 实现 `~/.dev-council/config.yaml`（预置 `agy` / `cursor` / `codex` / `claude` 订阅配置 + API 备选）及 `council init` / `model list` / `use`
- [x] 实现 `workspace.ts` 与 `task.ts`：单仓零配置、父目录三仓嗅探（Vue + Python + Go）、散落多仓 `council link`、`.dev-flow/<task>/` 与 `.git/info/exclude` 自动维护
- **验收标准**：单仓、同父目录三仓、跨目录绑定三仓 3 种布局全部 0 配置/一次绑定即识别，且所有仓库 `git status` 完全干净。

### Milestone 2：Smart Context Pack 与增量秒级快检
- [x] 实现 `context-pack.ts`：多仓联合 Diff、锁文件/生成物/敏感文件过滤、SaaS 高危标签置顶、变更文件关键上下文内联与字符预算控制
- [x] 实现 `fast-gates.ts`：按本次变更文件执行 Python / Go / Vue 秒级静态快检，支持可选项目级自定义门禁与 `--skip-gates`
- **验收标准**：测试验证 `.env*` / 锁文件 100% 剔除、`*.pb.go` 自动摘要、未改动文件的存量错误绝不阻塞快检。

### Milestone 3：订阅 CLI / API 适配器与并发容错调度
- [x] 独立实现 `agy.ts`、`cursor.ts`、`codex.ts`、`claude.ts`、`custom-cli.ts` 及 `api.ts`（含 3 工具只读微代理）
- [x] 实现 `adapters/index.ts`：并发池、`429/capacity` 退避重试、只读 `git status` 审计、`SIGINT/SIGTERM` 子进程回收
- **验收标准**：Mock CLI 测试覆盖 4 大 CLI 参数与 JSON 解包、`DEV_COUNCIL_CHILD=1` 注入、脏写告警、单模型失败保留同伴结果并生成 `--only` 重试提示。

### Milestone 4：核心工作流命令、业务假设分级与 SaaS 模板集
- [x] 编写 `templates/`（设计模板、验证清单模板、Vue+Python+Go 三套 SaaS Rubric）与 `review-parser.ts`（共识升级去重、`[P0 跨仓契约冲突]` 置顶、`fatal_contradiction` 熔断、`[局部改动]`/`[架构联动]` 假设置顶渲染）
- [x] 实现 `council start`、`review-design`（`critic` / `judge` / `delta` / `--parallel`）、`review-code`、`checklist`、`status`
- **验收标准**：三仓端到端集成测试跑通正常流、致命矛盾熔断流、`[架构联动]` 增量复核流与双模型共识合并流。

### Milestone 5：跨 5 工具一键装配、环境体检与真实 SaaS 实战验收
- [x] 定稿 `skills/saas-flow/SKILL.md`（含 Stage 0 四类提问红线、两段式干净会话口令、Phase B 一镜到底）与 Antigravity `council-reviewer.md`
- [x] 实现 `council install --target antigravity|dsh|cursor|codex|claude|all` 与 `council doctor`（含 `agy` 关闭 `Use AI Credits` 防扣费检查提示）
- [x] 编写 `README.md`，并在真实 Vue + Python (+ Go) SaaS 项目中实测完整需求做最终微调
- **验收标准**：在真实开发环境中 0 API Key、0 手动切模型跑通需求，交互不超过 2~3 次，评审耗时与输出信噪比达标。
