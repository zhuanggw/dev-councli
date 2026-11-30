# 设计方案（v1）：{{TASK_TITLE}}

- **Task ID**: `{{TASK_ID}}`
- **创建时间**: {{CREATED_AT}}
- **工作区模式**: `{{WORKSPACE_MODE}}`
- **关联仓库**:
{{REPOS_SUMMARY}}

---

## 1. 需求背景与目标

{{TASK_DESCRIPTION}}

### 目标（In-Scope）
- [ ] 待补充核心业务目标与验收口径

### 明确不做（Non-Goals）
- [ ] 列出本次有意排除的范围，防止过度设计

---

## 2. Stage 0 前置决策摘要（`decisions.md`）

{{DECISIONS_SUMMARY}}

---

## 3. 多仓架构与端到端数据流（Vue / Python / Go）

> 梳理本次需求涉及的跨仓调用链（前端 Vue → Python 后端 → Go 服务 / DB / 队列 / 缓存）。

```text
[Vue Frontend] -> [Python Backend API] -> [Go Service] -> [DB / Redis / MQ]
```

### 3.1 各仓库改动职责
- **Frontend (Vue)**: 页面/状态流转、表单校验、权限显隐、错误态处理
- **Backend (Python)**: 鉴权、租户校验、业务编排、DB 读写、事件/RPC 调用
- **Go Service**: 高并发处理、核心领域计算/计费/配额、幂等落库

---

## 4. 多租户隔离、权限与套餐边界（SaaS 红线）

- **租户识别来源**: 仅从可信鉴权上下文（JWT / Session / 网关注入 `tenant_id`）获取，严禁信任前端传入的 `tenant_id` 覆盖
- **数据隔离策略**: 所有 SQL 查询、更新、删除、缓存 Key（`tenant:{tenant_id}:...`）与异步任务 Payload 必须显式绑定 `tenant_id`
- **RBAC / 套餐权限（Entitlement）**: 明确所需角色权限与套餐额度校验点，避免仅在前端隐藏按钮

---

## 5. 数据库表结构与零停机迁移方案

- **Schema 变更**: 新增表 / 字段 / 索引清单（标注字段类型、默认值、唯一约束与 `tenant_id` 复合索引）
- **零停机兼容（Expand & Contract）**: 避免锁表 DDL、避免直接添加无默认值的 `NOT NULL` 列或破坏性改名/删列
- **存量数据回填与回滚策略**: 迁移失败或应用回滚时的向后兼容保障

---

## 6. 跨仓契约（API / Proto / OpenAPI）

| 接口 / RPC | 调用方 → 提供方 | 请求字段与类型 | 响应字段与类型 | 错误码与幂等键 |
|---|---|---|---|---|
| 待补充 | Vue → Python / Python → Go | 待补充 | 待补充 | 待补充 |

> 核对重点：字段命名风格（`snake_case` vs `camelCase`）、枚举值集合、可选/空值语义、分页结构、HTTP 状态码与 gRPC 错误码映射。

---

## 7. 异常、并发与回滚语义

- **幂等性保障**: 重复请求 / 重试 / 并发点击的去重机制（唯一约束 / Idempotency-Key / 乐观锁）
- **跨服务失败补偿**: Python ↔ Go 或 DB ↔ 外部调用部分失败时的补偿、重试或状态机收敛策略
- **超时与降级**: 上下游超时设置与失败提示

---

## 8. 边缘业务默认假设（待 Stage 2/4 审计分级）

> 边缘问题先采用安全默认值推进，交由 Stage 2/4 标注 `[架构联动]` 或 `[局部改动]`：
- 待补充（如无则留空）
