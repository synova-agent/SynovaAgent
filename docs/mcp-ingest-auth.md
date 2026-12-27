# MCP `ingest_document` 显式 JWT 认证（SYNOVA-MCP-INGEST-AUTH-1A）

| 项 | 值 |
|---|---|
| Gitea Issue | `synova-agent/CompanyOS#604`（SF-02 follow-up） |
| 基线 | Synova `main @ 25e7313c55bf1d5ccb3f943b3080bd92d113f45b` |
| 范围 | 仅 MCP stdio `ingest_document` 的 localhost HTTP 桥请求头 |
| 结论 | 合法 `SYNOVA_MCP_JWT` → `Authorization: Bearer <token>`；未设/空白/非法 → 结构化 `MCP_AUTH_REQUIRED`，**不调用 fetch** |

## 背景

SF-02（#603）把 `POST /api/ontology/ingest` 移出免认证白名单：无合法 Bearer 的请求在
`DEV_MODE=false` 姿态下会被 `jwtAuthMiddleware` 以 401 拒绝。本地 MCP stdio 的
`ingest_document` HTTP 桥原先只发 `Content-Type: application/json`，没有 Authorization
⇒ 该写工具不可用。本票只给这一个 HTTP 桥加**显式** JWT 认证；**没有**恢复白名单、
没有降低服务端认证，也没有改其它 MCP 工具。

## 行为契约

`handleToolCall('ingest_document', args)` 每次调用时读取进程环境变量
`SYNOVA_MCP_JWT`：

1. 取原始值 `trim()`（未设置按空串处理）；trim 后为空 ⇒ 失败。
2. trim 后含控制字符或换行（`U+0000–U+001F`、`U+007F–U+009F`）⇒ 失败。
3. trim 后长度 > `4096`（`MCP_JWT_MAX_LENGTH`）⇒ 失败。
4. trim 后必须匹配三段 base64url 紧凑 JWT（`<header>.<payload>.<signature>`，每段非空）
   ⇒ 否则失败。**这里只做结构校验**；签名、过期、撤销、org 归属仍由服务端验证。
5. 通过后，在原有 `Content-Type: application/json` 之外加入
   `Authorization: Bearer <trimmed-token>`；URL（`${httpBase()}/api/ontology/ingest`）、
   `method: 'POST'`、`body: JSON.stringify(args)` 均保持原样。响应文本原样透传（含 401 等）。
6. 失败时**不调用 fetch**，直接返回结构化 JSON，不抛异常：

```json
{
  "ok": false,
  "code": "MCP_AUTH_REQUIRED",
  "error": "MCP ingest 需要认证：未设置 SYNOVA_MCP_JWT 或值为空白。请设置 SYNOVA_MCP_JWT 为有效用户 JWT 后重试。"
}
```

`error` 只会说明缺什么/哪类格式不符（空白、控制字符、过长、非三段 JWT），**不回显
`SYNOVA_MCP_JWT` 的原始值**。没有默认 token、没有自动生成、没有匿名 fallback。

## 配置（operator）

1. 用已有的用户登录/签发流程取得**有效用户 JWT**（例如 `POST /api/auth/login` 返回的
   `token`；其 `orgId` 必须与要 ingest 的 `args.orgId` 一致）。不要把它写进仓库、日志或
   文档。
2. 只在本机 MCP 客户端进程的 `env` 里设置 `SYNOVA_MCP_JWT`（占位值如下，**不是**默认值）：

```json
{
  "mcpServers": {
    "synova-agent": {
      "command": "npx",
      "args": ["tsx", "src/mcp/index.ts"],
      "cwd": "/path/to/SynovaAgent",
      "env": {
        "SYNOVA_MCP_MODE": "full",
        "SYNOVA_MCP_JWT": "<valid-user-JWT>"
      }
    }
  }
}
```

3. 有效 JWT 默认 TTL 7 天（`JWT_EXPIRY` 可覆盖）；过期、被撤销、签名无效 → 服务端仍按原
   规则返回 401/403。org claim 与 `args.orgId` 不一致 → 既有 403（跨 org 规则不变）。
   本票不做自动续期/刷新，不改 TTL/撤销逻辑（SF-06 仍 OPEN）。
4. 未设置 `SYNOVA_MCP_JWT` 时不会发出任何请求，调用方会收到上面的 `MCP_AUTH_REQUIRED`；
   此时不能 ingest 是预期行为——不要用恢复白名单或匿名请求绕过。

## 边界（未做）

- 只改 `src/mcp/tool-definitions.ts` 的 `ingest_document` 桥；`query_ontology` /
  `knowledge_ask` / `get_session` 等其它 MCP 工具的 HTTP 桥**不带** `SYNOVA_MCP_JWT`
  （只读白名单仍原样）。
- 不改服务端白名单/认证/handler/RBAC/JWT 算法/TTL/撤销/org 规则、DB、CI、`vitest.config.ts`、
  依赖或 COS/合同；不部署、不接真实客户数据。
- 不表示其它安全门关闭：SF-01 `baseUrl` residual 仍 OPEN，SF-06/07/08 OPEN，
  SF-09 PARTIAL。无 UI 变化，无 Before/After 视觉证据适用。

## 验证

- 新 `tests/mcp/ingest-auth.test.ts`（mock `globalThis.fetch`，无真实网络；逐例恢复 env）：
  A1 合法 token → Bearer + URL/POST/Content-Type/body 不变 + 响应透传；
  A2 未设/空白 → 不 fetch + `MCP_AUTH_REQUIRED`；
  A3 CR/LF/控制字符/过长/畸形 → 不 fetch + 不回显 token；
  A4 其它 MCP 工具不带 Authorization、仍照常工作。
- 现有 `tests/mcp/`、`tests/security/`、`tests/middleware/auth*.test.ts` 等 auth 相关测试；
  `npx tsc --noEmit`、`npm run build`、`git diff --check`、`scripts/check-architecture.sh`、
  `scripts/check-secrets.sh`；exact-head CI `core-gates / core (pull_request_target)`。
