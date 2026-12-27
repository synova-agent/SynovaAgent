# SF-02 — 白名单写路由收口：sentinel 只读免认证，ontology ingest 移出白名单

| 项 | 值 |
|---|---|
| 安全门 | **SF-02**（白名单写路由无 `req.auth`，回落 instance org 写入） |
| Gitea Issue | `synova-agent/CompanyOS#603` |
| 基线 | Synova `main @ 1ab18692d7846f672a62f23721b2136ccf0aba1f` |
| 范围 | 只修 SF-02 **authentication gate**；不改 route handler / role / RBAC / IAM |
| 结论 | sentinel 白名单只剩 GET/HEAD 读；`/api/ontology/ingest` 移出白名单；无/无效 Bearer 401 |

## 背景（修复前）

`src/middleware/auth.ts` 的 `isWhitelisted(path)` 把 `/api/sentinel/` 全前缀与
`/api/ontology/ingest` 列为免认证。命中白名单即绕过正常 JWT 分支 ⇒ 匿名请求没有
`req.auth`；路由内 `resolveRequestOrgId()` 在无身份时回落实例 org
（`loadConfig().orgId`）⇒ 匿名写落到实例组织。

研究点名的写点：

- `POST /api/sentinel/run/:id`
- `POST /api/sentinel/tickets/:id/transition`
- `POST /api/sentinel/alerts/:id/action`
- `POST /api/ontology/ingest`

## 行为契约（修复后）

`isWhitelisted(path, method)` 以 method 为判据；唯一调用点 `jwtAuthMiddleware`
传 `isWhitelisted(req.path, req.method)`。`isWhitelisted` 也被导出，供安全测试直接
断言方法分支（不改变运行时权限）。

- **`/api/sentinel/*` 只保留 GET/HEAD 读白名单**。任何其它 method（POST / PUT /
  PATCH / DELETE …）都不命中白名单 → 走正常 JWT 分支。sentinel 的 method 判据在
  函数开头短路，**先于** `.html` / `.js` / `.css` / `.ico` 后缀白名单 —— 所以
  `POST /api/sentinel/run/x.html` 与尾斜杠写法（`POST /api/sentinel/run/s1/`）也不会
  借后缀/尾斜杠再次落入白名单。
- **`/api/ontology/ingest` 从白名单移除**：任何 method 都必须认证（`path ===
  '/api/ontology/ingest'` 这一条已删）。
- **其它既有白名单读路径不变**：`GET /api/ontology/graph/*`、`GET|POST
  /api/knowledge/ask`、`/api/healthz`、`/api/auth/login`、`/api/conversations`、
  `/api/sessions`… 都按原样保留（本票不动）。
- 正常 JWT 分支（既有 `jwtAuthMiddleware`）：
  - 无 Authorization / 非 Bearer / 空 token / 无效 token → **401**
    `{ "ok": false, "code": "UNAUTHORIZED", ... }`，**不调用 `next()`**，handler 不可达。
  - 合法 JWT → 验签后注入 `req.auth`，`next()` 正常调用，既有 handler 可达。
  - D947 的「白名单路径带有效 Bearer 仍验签注入」保留；白名单路径带无效 Bearer
    仍照旧放行（白名单 = 不要求认证）不变。
  - 跨 org 规则不变：验签身份与 `X-Org-Id` / `X-Tenant-Id` 声明不一致 ⇒ 403
    `CROSS_ORG_FORBIDDEN`（中间件），路由内声明不一致 ⇒ 403 `CROSS_ORG_DENIED`。

| 场景 | 期望 |
|---|---|
| 匿名 `POST /api/sentinel/run/s1` | 401 `UNAUTHORIZED`；`next()` 不调用；不注入 `req.auth` |
| 匿名 `POST /api/sentinel/tickets/t1/transition` | 同上 |
| 匿名 `POST /api/sentinel/alerts/a1/action` | 同上 |
| 匿名 `POST /api/ontology/ingest` | 同上；无写入（图节点数不变） |
| 匿名 `POST /api/sentinel/run/s1/`（尾斜杠）或 `.../x.html`（后缀） | 401，不绕过 |
| 匿名 `PUT/PATCH/DELETE /api/sentinel/...` | 401（所有非 GET/HEAD 都走 JWT） |
| 无效 / 空 Bearer 的上述写请求 | 401 |
| 合法 JWT 的上述四处 | `next()` 调用；`req.auth` 来自验签 payload；既有 handler 可达 |
| 匿名 `GET|HEAD /api/sentinel/tickets` 等读路径 | 仍白名单放行（`next()` 调用） |
| 匿名 `GET /api/ontology/graph/org-a`、`/api/knowledge/ask`、`/api/healthz` | 仍白名单放行 |
| 合法 JWT + 不一致 `X-Org-Id` | 403 `CROSS_ORG_FORBIDDEN`；不 `next()` |

401 例子（无 Authorization）：

```http
HTTP/1.1 401 Unauthorized
Content-Type: application/json

{"ok":false,"code":"UNAUTHORIZED","message":"Missing or invalid Authorization header. Use: Authorization: Bearer <token>"}
```

合法 JWT 的写法（`$TOKEN` 为 `signJwtToken` 签发的真实 token，勿在日志/提交里打印）：

```bash
curl -i -X POST -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"to":"acknowledged"}' \
  http://127.0.0.1:3000/api/sentinel/tickets/t1/transition
```

## 未做 / 边界

- 本票**只收 authentication gate**：不定义角色、部门授权、也不改 RBAC/IAM。
  **SF-07 仍 OPEN**。SF-01 / SF-06 / SF-07 / SF-08 仍 OPEN，SF-09 为 PARTIAL；
  不表示「Synova 安全全部通过」。
- 不改 route handler / payload / role / JWT 算法与 TTL / 撤销 / DB / COS / 合同 /
  CI / 依赖 / `vitest.config.ts`；不部署、不接真实客户数据、不打印 Secret。
- **已知后续（跨写集，未在本票修）**：本地 MCP stdio 的 `ingest_document` HTTP 桥
  （`src/mcp/tool-definitions.ts`）调用 `POST /api/ontology/ingest` 时**不带
  Authorization** ⇒ `DEV_MODE=false` 生产姿态下该调用现在会得到 401。本票不绕过、
  不改白名单、不改 MCP 代码；需要后续工单给 MCP 桥接加认证（本记录即停点）。
  MCP 只读 HTTP 桥（`query_ontology`、`knowledge_ask`）仍走只读白名单。
- 无 UI 变化，无 Before/After 视觉证据适用。

## 验证

- 新 `tests/security/sf02-whitelist-write-auth.test.ts`：真实 `jwtAuthMiddleware`
  + 最小 mock req/res，逐例 try/finally 保存/恢复 env（`DEV_MODE=false` +
  强 `JWT_SECRET`）；覆盖 A1–A5（匿名 401、合法 JWT、GET/HEAD 读白名单、尾斜杠/后缀
  写不绕过、无效 Bearer 401、跨 org 403）。
- 更新 `tests/security/org-source-http.test.ts`：旧 U-2 的「匿名写落 inst-org」断言
  按 SF-02 改成 401 且无写入（图节点数不变），仍保留 9 个只读白名单点的 403
  `auth_org_missing` 断言与跨 org 403 断言。
- 更新 `tests/mcp/tool-definitions.test.ts` DS4：`/api/ontology/graph/...`、
  `/api/knowledge/ask` 仍白名单；`/api/ontology/ingest` 匿名 mock req 为 401
  （`nextCalled:false`）；sentinel GET/HEAD 白名单与 POST 401。
- `npx tsc --noEmit`、新测试、auth / security suite、build、`git diff --check`、
  `check-architecture`、`check-secrets` 通过；exact-head CI 绿。
