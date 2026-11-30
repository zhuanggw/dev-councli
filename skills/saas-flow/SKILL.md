---
name: saas-flow
description: "Subscription-first multi-model SaaS Vibe Coding workflow (Vue + Python + Go) powered by dev-council (`council`). Supports full flow (`/saas-flow <requirement>`) and clean-session Phase B resume (`/saas-flow impl <task>`)."
---

<!-- managed-by: dev-council -->

# `/saas-flow` — 多模型对抗式 SaaS 研发流水线（Vue + Python + Go）

本技能由当前宿主会话（Carbon 主编码模型）驱动本地 `council` CLI，在 **不离开当前 IDE / CLI、默认 0 API Token 账单** 的前提下完成多仓架构设计对抗评审、代码双审收敛与可执行交付验收。

---

## 0. 子进程防递归与只读硬红线（最高优先级）

在执行任何步骤前，先检查当前上下文与环境变量：

- **若环境变量 `DEV_COUNCIL_CHILD=1` 已激活**，或你当前是以 `council` 拉起的只读审查子进程 / `council-reviewer` 身份运行：
  1. **严禁调用任何 `council` 命令**（禁止递归触发 `council review-design` / `council review-code` / `council status` 等）。
  2. **严禁创建、修改、格式化、暂存或删除任何仓库文件或 `.dev-flow/` 产物**。
  3. 仅读取提示词（或 `DEV_COUNCIL_PROMPT_FILE` 指向的提示词文件）中内联的上下文；仅当跨文件类型/契约定义真正缺失时做最小只读查阅，并**严格只输出 Rubric 要求的单一合法 JSON 对象**，随后立即结束。

---

## 1. 双入口路由（完整流 vs 干净会话续跑流）

根据用户口令选择入口：

### 入口 A：完整端到端流 — `/saas-flow <一句话需求>`
从 **Phase A（Stage 0 → Stage 4）** 执行至定稿卡点，用户确认后无缝进入 **Phase B（Stage 5 → Stage 8）**。

### 入口 B：新窗口干净会话续跑流 — `/saas-flow impl <task>`
当用户在大型需求 Stage 4 定稿后新开干净会话并输入 `/saas-flow impl <task>` 时，**跳过 Phase A**，按以下步骤直接接棒：
1. 运行 `council status <task>` 检查任务阶段、`Halt Status` 与未确认假设。
2. **熔断拦截**：若任务处于 `design-halt`（`fatal_contradiction: true`），立即停止编码并向用户展示 `fatalReason`，提示先澄清矛盾并重跑 `council review-design <task> --role critic`。
3. 读取 `.dev-flow/<task>/decisions.md`（若存在）、`.dev-flow/<task>/04-design-final.md` 以及 `.dev-flow/<task>/04-design-delta.md`（若存在，增量复核结论覆盖对应修订章节）。
4. 直接进入下方 **Phase B（Stage 5 → Stage 8 一镜到底）**。

---

## 2. Phase A：极速探路与双模型设计收敛（Stage 0 → Stage 4）

### Stage 0：20 秒极速探路与 4 类不可逆分叉红线
1. 快速运行 `council project`（若尚未确认单仓/多仓拓扑；如遇散落多仓可按用户路径运行 `council link <paths...>`）。
2. **严格提问红线（仅限以下 4 类不可逆架构分叉）**：
   - ① **数据库表结构与迁移归属**（核心实体拆分、租户隔离键、存量历史数据口径）
   - ② **跨仓契约边界**（Vue ↔ Python ↔ Go 职责切分、核心 API / Proto 破坏性变更）
   - ③ **权限与套餐归属（RBAC / Entitlement）**（角色读写边界、配额/计费扣减规则）
   - ④ **异常、并发与回滚语义**（跨服务部分失败时强一致回滚、异步补偿还是幂等重放）
3. **数量上限与 0 提问穿透**：
   - 提问数量**严格不超过 3 题**（优先调用宿主原生多选点选卡片工具，如 `ask_question`，并给出推荐默认项）。
   - **清晰需求 0 提问穿透**：只要上述 4 类不可逆分叉无实质歧义，**禁止提问（0 提问）**，严禁就局部 UI 文案、字段命名细节、默认分页常数等小事打断用户，直接进入 Stage 1！
4. **落盘前置决策**：生成简洁的 `task` 标识（如 `tenant-seat-quota`），运行：
   ```bash
   # 有 Stage 0 点选结论时（多行 Markdown 优先传 --decisions-file 避免跨平台 Shell 转义破坏）：
   council start <task> --title "<需求标题>" --description "<一句话目标>" --decisions-file <临时或已写好的决策文件路径>
   # 简短单行结论也可直接传 --decisions "<摘要>"；0 提问穿透时直接初始化：
   council start <task> --title "<需求标题>" --description "<一句话目标>"
   ```
   确保决策写入 `.dev-flow/<task>/decisions.md`，且所有关联仓库 `.git/info/exclude` 自动生效、`git status` 保持干净。

### Stage 1 → Stage 4：中途不停车连续推进 + 致命矛盾熔断保护
> **连续运行原则**：从 Stage 1 到 Stage 4 中途**不要**停下来向用户反复请示边缘问题；边缘不确定项一律先取安全默认值写进方案，交由评审模型分级汇总到 Stage 4 顶部卡点。

- **Stage 1（梳理多仓数据流 → `01-design-v1.md`）**：
  结合关联仓库真实代码，完善 `.dev-flow/<task>/01-design-v1.md`，明确 Vue → Python → Go 数据流、`tenant_id` 强制隔离来源、零停机 Expand-Only 数据库迁移、跨仓接口/Proto 字段契约与幂等回滚策略。

- **Stage 2（高速对抗审 → `02-design-critic.md`）**：
  运行只读对抗审查：
  ```bash
  council review-design <task> --role critic
  ```
  - **`fatal_contradiction` 提前熔断保护**：检查输出与 `02-design-critic.md`。若 `Halted: true`（`fatal_contradiction: true` / `stage: design-halt`），**立即熔断停车**（不再调用 Stage 4 Judge 模型以节省订阅额度），向用户清晰汇报致命业务矛盾原因；待用户拍板更新 `decisions.md` 与 `01-design-v1.md` 后，重新执行 `council review-design <task> --role critic` 解锁。
  - **正常流（`fatal_contradiction: false`）**：不停车，继续进入 Stage 3。

- **Stage 3（收敛方案 → `03-design-v2.md`）**：
  吸收 `02-design-critic.md` 中的所有 `P0`/`P1` 缺陷与防过度设计（YAGNI）建议，为边缘业务假设填入安全默认值，将收敛后的完整方案写入 `.dev-flow/<task>/03-design-v2.md`。

- **Stage 4（终审定稿与定稿卡点 → `04-design-final.md`）**：
  运行终审定稿：
  ```bash
  council review-design <task> --role judge
  ```
  **定稿卡点交互（Phase A 唯一常规停靠点）**：
  1. 向用户简明汇报 `04-design-final.md` 核心架构方案，并**置顶列出所有 `[架构联动]` 与 `[局部改动]` 默认假设**供用户一眼确认。
  2. 附赠一行干净会话续跑口令（适合大中型改动清空上下文）：
     `如需在全新干净窗口执行编码交付，可直接输入：/saas-flow impl <task>`
  3. **根据用户反馈分流**：
     - **直接通过** 或 **仅微调 `[局部改动]` 假设**：将微调记录更新至 `decisions.md` / `04-design-final.md`，**无需重跑评审**，直接进入 Phase B。
     - **推翻了任一 `[架构联动]` 假设**：先修订 `decisions.md` 与 `04-design-final.md` 对应章节，随后执行 **30 秒增量复核**（只审修订章节与跨仓涟漪影响，不重跑全流程）：
       ```bash
       council review-design <task> --role delta --section "<被推翻的架构联动假设及修订说明>"
       ```
       确认 `.dev-flow/<task>/04-design-delta.md` 无阻塞项后进入 Phase B。

---

## 3. Phase B：多仓编码、双审去重修复与可执行验证一镜到底（Stage 5 → Stage 8）

> **一镜到底原则**：进入 Phase B 后，连续完成 Stage 5 → Stage 6 → Stage 7 → Stage 8，除非遇到真实环境阻塞或不可调和矛盾，中途不再中断等待。

### Stage 5：按契约实现多仓代码（Go / Python / Vue）
严格对照 `04-design-final.md`（及 `04-design-delta.md`、`decisions.md`）在当前会话完成代码编写：
- 优先按 **下游契约先行** 顺序推进：`Go 服务 (Proto/RPC/领域逻辑)` → `Python 后端 (迁移/鉴权租户隔离/API)` → `Vue 前端 (类型/状态/页面交互)`。
- 死守 SaaS 安全红线：`tenant_id` 必须取自可信鉴权上下文（严禁信任请求体/Header 伪造覆盖）、写接口具备幂等保护、数据库迁移保持向后兼容。

### Stage 6：增量秒级快检 + 并行双模型只读审代码（`06-code-review.md`）
运行跨仓联合代码审计：
```bash
council review-code <task>
```
- **快检阻塞自愈**：`council review-code` 会先仅对本次改动文件运行 Vue / Python / Go 秒级静态快检。若快检报错，直接修复语法/类型/vet 错误后重跑 `council review-code <task>`（非环境缺失原因不要传 `--skip-gates`）。
- **单模型失败 `--only` 补跑与缓存共识合并**：若并行双审中某一个模型因 `429/capacity` 瞬时限流失败而同伴模型成功，`council` 会保留成功模型缓存并打印重试提示。此时只需按提示执行：
  ```bash
  council review-code <task> --only <failed-model-id>
  ```
  `council` 会自动读取 `.dev-flow/<task>/.code-review-runs/` 中同伴模型的健康缓存，完成双模型共识升级与去重合并！

### Stage 7：Carbon 对抗甄别误报并修复真缺陷
精读 `.dev-flow/<task>/06-code-review.md`（重点关注置顶的 `[P0 跨仓契约冲突]`、双模型共识升级项、`P0` 与 `P1`）：
1. **核实真伪**：对照真实多仓代码逐条核验。对脱离上下文的误报或吹毛求疵的风格 nit 予以筛除（在最终交付摘要中简述筛除理由，不盲从乱改）。
2. **彻底修复真问题**：修复所有确认属实的跨仓契约错位、租户越权漏洞、迁移风险、并发竞态与逻辑缺陷。
3. 若修复涉及核心契约或高危文件（`[DB_MIGRATION]` / `[CONTRACT/PROTO]` / `[AUTH/TENANT]`），可重跑 `council review-code <task>` 确认零阻塞闭环。

### Stage 8：生成可执行验证清单并收官交付（`08-verify-checklist.md`）
1. 运行清单生成命令产出带三仓发布/回滚顺序的验证骨架：
   ```bash
   council checklist <task>
   ```
2. 结合本次真实改动的路由、表名与字段名，直接完善 `.dev-flow/<task>/08-verify-checklist.md`，确保全部示例**开箱可复制执行**：
   - **多仓零停机发布顺序与应急回滚顺序**（DB 迁移 → Go → Python → Vue）。
   - **正向业务与幂等重放 `curl`**：使用真实接口路径、真实 JSON 字段与 `${TENANT_A_TOKEN}` 占位符。
   - **跨租户越权负向用例 `curl`（必含）**：未登录 `401`、使用 `${TENANT_B_TOKEN}` 访问租户 A 资源的 IDOR/BOLA `403/404`、伪造 `tenant_id` 注入拦截测试。
   - **严格只读核对 SQL**：仅允许 `SELECT` 语句（核对迁移版本、租户数据隔离与幂等记录），严禁包含 `INSERT`/`UPDATE`/`DELETE`/`DROP`，严禁硬编码真实密钥或生产 Token。
3. 检查所有关联仓库 `git status`（确保无 `.dev-flow/` 或敏感文件污染），向用户输出精炼交付报告：各仓变更摘要、Stage 6 双审修复 vs 误报筛除清单，以及 `.dev-flow/<task>/08-verify-checklist.md` 路径。
