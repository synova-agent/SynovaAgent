# SF-06 — 默认 JWT TTL 8 小时，撤销 jti 持久化到 SQLite

| 项 | 值 |
|---|---|
| 安全门 | SF-06（JWT 默认 TTL；JWT 撤销跨重启持久化） |
| Gitea Issue | `synova-agent/CompanyOS#607` |
| 基线 | Synova `main @ 40c4f9c97579c6a7c3f0ddac39120cc5a07b6965` |
| 范围 | 只做默认 TTL 7 天 → 8 小时；`jwt_revocations`（迁移 010 / schema 10）持久化撤销。不改 JWT 格式 / 角色 / refresh 契约 / 其它 SF |
| 结论 | 新 token 默认 8h；已撤销且未过期的 jti 在重启 / 新连接后仍 `Token revoked`；未 init DB 的测试环境退回内存（log.warn）；DB 读写异常有 typed code + log，不静默 |

## 背景（修复前）

- `getExpiresIn()` 在 `JWT_EXPIRY` 未设时返回 `7 * 24 * 3600`（7 天）。
- `revokeToken()` 只把 jti 加进进程内 `const revokedTokens = new Set<string>()`。
  进程重启（或新 DB 连接 / 新进程）后 Set 清空 ⇒ 已撤销但仍未过期的 token 重新通过
  `verifyJwtToken()` → **撤销复活**。
- `clearRevokedTokens()` 也只清这个内存 Set。

改短默认 TTL 与持久化撤销是两个互补的收窄：未撤销 token 的最长暴露窗从 7 天降到 8 小时；
已撤销 token 不再因重启而复活，直到其 `exp` 到期。

## 行为契约（修复后）

### 1. 默认 TTL

| 场景 | 结果 |
|---|---|
| 未设 `JWT_EXPIRY`，`signJwtToken(...)` | `exp - iat = 28800` 秒（8 小时） |
| `JWT_EXPIRY=120`（正整数） | `exp - iat = 120` 秒（显式覆盖仍生效） |
| `JWT_EXPIRY` 为 `0` / 负数 / 非数字 | 回落默认 28800 秒（沿用既有 `parseInt` 判正逻辑） |

JWT 格式 / header / claims（`sub` / `role` / `orgId` / `iat` / `exp` / `jti` / `departmentIds`）、
登录 / 注册 / refresh / revoke 路由的响应形状均**不变**。refresh 契约不变（仍旧 token 仍需
主动 `POST /api/auth/revoke` 撤销；不自动刷新 / 不改 refresh 语义）。

### 2. 迁移 010 / schema 10

`src/store/migrations/010-jwt-revocations.ts`（`version: 10`，`name: 'jwt-revocations'`）：

```sql
CREATE TABLE IF NOT EXISTS jwt_revocations (
  jti        TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  revoked_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_jwt_revocations_expires_at
  ON jwt_revocations (expires_at);
```

- `src/store/schema-migration.ts` 注册该迁移，`SCHEMA_VERSION = 10`。
- 迁移 001–009 文件、版本与行为不动（009 仍 `version: 9`）。
- 空库、旧 v9 库经 `reconcileSchema()` 后都有该表；`CREATE ... IF NOT EXISTS` 幂等；
  重复 `reconcileSchema()` 不重复追加版本行；`SCHEMA_TOO_NEW` 门禁仍生效（schema 11 被拒）。
- 表**只存** `jti` / `expires_at`（Unix 秒，= token 的 `exp`）/ `revoked_at`（ISO 时间）。
  **不存 token 原文、签名或密钥**；SQL 全部 `?` 参数化，无字符串拼接。

### 3. 撤销写入与验证

- `revokeToken(token)`：先 `verifyJwtToken(token)` 验签（无效 / 已过期 → `false`，不写）；
  通过后把 `jti` + `exp` + `revoked_at` 写入 `jwt_revocations`（`INSERT ... ON CONFLICT(jti)
  DO NOTHING` 幂等），**同时**保留内存 `Set` 快速路径；随后 best-effort 清理已过期行
  （`expires_at < now`；绝不删未过期撤销）。
- `isTokenRevoked(jti)`：先看内存 Set（快速路径），再查 `jwt_revocations`
  （`jti = ? AND expires_at >= ?`）。过期记录不阻止（与 `verifyJwtToken` 的 `exp < now`
  过期判定同一边界）。
- `verifyJwtToken(token)`：`Token expired` 检查之后做上述撤销检查；命中 → 仍返回
  `Token revoked`。同用户新签 token（新 jti）仍有效。
- `clearRevokedTokens()`：清内存 Set，并在 DB 可用时清 `jwt_revocations` 表（只此表，
  不动其它表）。
- 跨重启 / 新连接：同一 DB 文件关闭重开后（全新模块实例、内存 Set 为空）已撤销且未过期的
  token 仍返回 `Token revoked`；到期后按原有 `Token expired` 拒绝。

### 4. 失败与降级

| 场景 | 行为 |
|---|---|
| DB 未初始化（未 `initEngineContext()` 的单元测试 / 嵌入） | 退回仅内存撤销（兼容旧测试），**首次** `log.warn`（`code: JWT_REVOCATION_DB_UNAVAILABLE`, `degraded: true`）；生产必须 `initEngineContext()` 让 DB 可用 |
| DB 读取异常（如 `jwt_revocations` 缺失 / 连接坏） | `isTokenRevoked` 抛 `JwtRevocationStoreError`（`JWT_REVOCATION_READ_FAILED`, phase, retryable=false）+ `log.error`；`verifyJwtToken` 捕获后返回 `{ payload: null, error: 'Token revocation check failed' }` → `jwtAuthMiddleware` 走既有 **401** `UNAUTHORIZED` 结构，**不 500 / 不崩溃**（fail-closed） |
| DB 写入异常 | `revokeToken` **fail-loud**：`log.error`（`JWT_REVOCATION_WRITE_FAILED`）并上抛 `JwtRevocationStoreError` → 路由既有 500 `INTERNAL_ERROR`（degraded:true）。不把失败当成功、不先记内存 → 该 token 仍有效（可重试撤销） |
| 撤销成功后的过期清理失败 | 本次撤销已持久化仍返回 `true`；`log.warn`（`JWT_REVOCATION_PURGE_FAILED`, degraded: true） |

`JwtRevocationStore`（`src/services/jwt-revocation-store.ts`）是构造注入 `better-sqlite3`
`Database` 的分离存储：`revoke(jti, exp, revokedAt)` / `isRevoked(jti, now)` /
`purgeExpired(now)` / `clear()`；所有 SQL 异常包装为 `JwtRevocationStoreError`
（`code` / `phase` / `retryable` / `cause`）。

时间由调用方注入（time-injection 棘轮）：store 的 `now`（Unix 秒）是**必传参数**，store 内不直取
系统时钟；auth 新行用 `systemClock.now()` / `systemClock.nowIso()`（既有基线直取行不改，
冻结清单不动）。

`src/middleware/auth.ts` 通过懒取 `getDatabase()` 拿进程 SQLite 连接；测试可用
`setJwtRevocationStoreForTests(store | null | undefined)` 注入某连接（或强制仅内存），
`JwtRevocationStore` 直接用注入的 db 做跨连接 / 重启用例。

## 明确未做（residual）

- 只做 SF-06 的默认 TTL + jti 撤销持久化。**SF-07（角色 / 部门授权）、SF-08 等仍 OPEN，
  SF-09 PARTIAL**；不宣安全全通过。
- 未改 JWT 格式 / claims / 角色 / RBAC / refresh 契约；未改其它 SF 的代码 / 文档结论。
- 未部署、未接真实客户数据、未碰 live DB、未做 live migration；本迁移只在启动
  `reconcileSchema()` 时对本地 DB 生效，回滚须用迁移前 `.backup`。
- 不提供按用户 / 会话的全量撤销：撤销粒度仍是单个 jti。改密码 / 改角色 / 登出全部会话
  不在本票范围。
- 内存 Set 快速路径保留：DB 查询仍会对**未在内存命中**的 token 做一次 `jwt_revocations`
  查询（每次 verify）。不在本票做缓存 / 性能调优。

## 验证

- `tests/security/sf06-jwt-revocation.test.ts`（新，30 例）：覆盖 DEV DOC V5 §7
  A1–A6 — 默认 8h / `JWT_EXPIRY` 覆盖 / 迁移 010 & schema 10 / 表-PK-索引 / v9 升级 /
  幂等 / revoke 写库与 `Token revoked` / 同用户新 token 有效 / 同文件关开 + 全新 auth
  模块仍撤销 / 无 DB 内存兼容 + warn / 过期清理不删未过期 / 无 token 原文 / 参数化 /
  不碰其它表 / DB 读异常 401 不 500 / DB 写异常 typed error / 固定 systemClock 的 now 秒边界。
- 既有 schema 版本断言同步 `9 → 10`（7 个文件，只变版本断言；`manager-acceptance`
  migration 用例的 v8 升级演练同步为 v8 → v10）。
- 既有 auth / security / schema / migration 回归通过；`npx tsc --noEmit`、build、
  `git diff --check`、architecture、secrets 检查通过。
