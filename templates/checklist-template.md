# 可执行验证清单（Stage 8）：{{TASK_TITLE}}

- **Task ID**: `{{TASK_ID}}`
- **生成时间**: {{GENERATED_AT}}
- **生成模式**: {{GENERATION_MODE}}
- **工作区模式**: `{{WORKSPACE_MODE}}`
- **Diff 基准**: `{{DIFF_BASE}}`

---

## 1. 多仓发布顺序与回滚顺序

### 推荐发布顺序（零停机兼容）
{{DEPLOY_ORDER}}

### 应急回滚顺序
{{ROLLBACK_ORDER}}

---

## 2. 本次变更文件与高危项核查

### 2.1 高危置顶变更（`[DB_MIGRATION]` / `[CONTRACT/PROTO]` / `[AUTH/TENANT]`）
{{HIGH_RISK_SUMMARY}}

### 2.2 变更文件清单（按仓库汇总）
{{CHANGED_FILES_SUMMARY}}

### 2.3 设计假设与双审问题闭环摘要
{{REVIEW_CLOSURE_SUMMARY}}

---

## 3. 正向功能与跨仓契约验证（可执行 `curl`）

> 请替换环境变量后直接执行：
> `export API_BASE="http://localhost:8000"`
> `export TENANT_A_TOKEN="<tenant_a_valid_jwt>"`
> `export TENANT_B_TOKEN="<tenant_b_valid_jwt>"`

```bash
# 3.1 正常业务主路径（验证字段结构、HTTP 状态码与跨仓数据联动）
curl -sS -i -X POST "${API_BASE}/api/v1/<resource>" \
  -H "Authorization: Bearer ${TENANT_A_TOKEN}" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: verify-{{TASK_ID}}-001" \
  -d '{"example": true}'

# 3.2 幂等重放验证（使用相同 Idempotency-Key 重复提交，确认不产生重复扣费/脏数据）
curl -sS -i -X POST "${API_BASE}/api/v1/<resource>" \
  -H "Authorization: Bearer ${TENANT_A_TOKEN}" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: verify-{{TASK_ID}}-001" \
  -d '{"example": true}'
```

---

## 4. SaaS 安全红线与越权负向验证（必跑）

```bash
# 4.1 未鉴权访问 -> 预期 401 Unauthorized
curl -sS -i -X GET "${API_BASE}/api/v1/<resource>/<tenant_a_resource_id>"

# 4.2 跨租户越权（IDOR/BOLA）：使用租户 B Token 访问租户 A 资源 -> 预期 403 或 404
curl -sS -i -X GET "${API_BASE}/api/v1/<resource>/<tenant_a_resource_id>" \
  -H "Authorization: Bearer ${TENANT_B_TOKEN}"

# 4.3 伪造租户 Header/Body 注入：尝试篡改 X-Tenant-Id 越权写入 -> 预期忽略或 403
curl -sS -i -X POST "${API_BASE}/api/v1/<resource>" \
  -H "Authorization: Bearer ${TENANT_B_TOKEN}" \
  -H "X-Tenant-Id: <tenant_a_id>" \
  -H "Content-Type: application/json" \
  -d '{"tenant_id": "<tenant_a_id>"}'
```

---

## 5. 只读数据库核对 SQL（禁止写操作）

```sql
-- 5.1 核对迁移版本已生效
SELECT version_num FROM alembic_version;

-- 5.2 核对目标租户数据完整性且无跨租户脏数据（替换为实际表名与 tenant_id）
SELECT tenant_id, COUNT(*) AS row_count
FROM <target_table>
WHERE tenant_id IN ('<tenant_a_id>', '<tenant_b_id>')
GROUP BY tenant_id;

-- 5.3 核对审计日志 / 幂等记录已正确落库
SELECT id, tenant_id, created_at
FROM <audit_or_idempotency_table>
WHERE tenant_id = '<tenant_a_id>'
ORDER BY created_at DESC
LIMIT 10;
```

---

## 6. 前端（Vue）与端到端交互检查

- [ ] 页面刷新、空态、加载态、接口报错（401 / 403 / 422 / 500）展示准确，无未捕获控制台异常
- [ ] 无权限角色或低配套餐用户无法触发受限操作（且后端同样强制拦截）
- [ ] 表单重复点击防抖 / 按钮 loading 态正常，响应字段与后端契约完全对齐

---

## 7. 交付签收

- [ ] 所有 `[P0 跨仓契约冲突]` 与 `P0` / `P1` 审查问题已确认修复或说明原因
- [ ] 所有关联仓库 `git status` 干净，无 `.dev-flow/` 或敏感文件误提交
- [ ] 上述正向、越权负向及只读 SQL 校验全部通过
