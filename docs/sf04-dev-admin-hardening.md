# SF-04 — DEV_MODE 不再默认自动 admin，改为显式本机开发 opt-in

| 项 | 值 |
|---|---|
| 安全门 | SF-04（`DEV_MODE=true` 且无 `JWT_SECRET` 时任意请求自动成为 admin） |
| Gitea Issue | `synova-agent/CompanyOS#602` |
| 基线 | Synova `main @ 49e39fd83f184dd95c1fdcff3b9e9c6a3b589da0` |
| 范围 | 仅 SF-04；其它安全门不在本票改变 |
| 结论 | 无凭据 dev-admin 只在 `DEV_MODE=true` + `SYNOVA_ALLOW_DEV_ADMIN=true` + 无可用 `JWT_SECRET` 时保留；仅设 `DEV_MODE` 不再自动 admin，无有效 Bearer → 401 |

## 背景（修复前）

- `src/middleware/auth.ts` 的 `getSecret()` 在 `DEV_MODE=true` 时允许没有
  `JWT_SECRET`；`jwtAuthMiddleware` 随后在 `!secret && DEV_MODE === 'true'` 时
  给任意请求注入 `role: 'admin'`（`sub: 'dev-admin'`，日志 `AUTH_DEV_MODE_GRANT`）。
- 白名单分支的 `whitelistDevMode` 也只依据 `DEV_MODE === 'true'` 派生实例组织身份，
  用于跨 org 判定。
- 结果：只要按旧文档设置 `DEV_MODE=true` 且未设 `JWT_SECRET`，所有非白名单请求
  都自动获得管理员身份，没有任何显式的本机开发确认。

## 行为契约（修复后）

唯一判定 `isDevAdminOptIn(env = process.env)`：

```ts
export function isDevAdminOptIn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.DEV_MODE === 'true' && env.SYNOVA_ALLOW_DEV_ADMIN === 'true';
}
```

- 两个值都必须**严格等于字符串 `'true'`**；缺省、`'1'`、`'yes'`、`'TRUE'` 等均视为未开启。
- 无凭据 dev-admin 仍额外要求**没有可用 `JWT_SECRET`**（`!process.env.JWT_SECRET`）。
- 三个既有路径共用这个 gate：
  1. `getSecret()` 的 dev no-secret 分支；
  2. 白名单分支的 `whitelistDevMode`（实例组织身份）；
  3. `jwtAuthMiddleware` 的自动 admin 分支（`AUTH_DEV_MODE_GRANT`）。

| 场景 | 结果 |
|---|---|
| `DEV_MODE=true` + 无 `JWT_SECRET` + 无/非 `'true'` opt-in | **401 `UNAUTHORIZED`**；不调用 `next()`；不注入 `req.auth`；无 `AUTH_DEV_MODE_GRANT` 记录 |
| `DEV_MODE=true` + 无 `JWT_SECRET` + `SYNOVA_ALLOW_DEV_ADMIN=true` | 原 dev-admin 本地开发行为：`next()`、`req.auth.sub='dev-admin'`、`role='admin'`、`AUTH_DEV_MODE_GRANT` |
| `DEV_MODE=false` + `SYNOVA_ALLOW_DEV_ADMIN=true` | 仍 **401**；opt-in 单独不能授予 admin |
| 有效 `JWT_SECRET`（≥16 字符） | 正常 JWT 验签路径不变；缺/无效 Bearer 仍 401；opt-in 不能覆盖有效密钥路径 |
| 白名单路径（如 `/api/healthz`） | 仍不要求认证（可达性不变）；无 opt-in 时不获得 dev-admin 身份；opt-in 时的实例组织身份与跨 org 拒绝逻辑保留 |

补充：

- 有效 `JWT_SECRET` 存在时不会进入 dev-admin 分支；JWT 校验算法、角色、TTL、
  撤销逻辑均未改动。
- opt-in 白名单的跨 org 判定仍生效：声明了不一致的 `X-Org-Id` / `X-Tenant-Id`
  仍返回 403 `CROSS_ORG_FORBIDDEN`。
- `SYNOVA_ALLOW_DEV_ADMIN` **只用于本机开发/测试**，不是生产开关；生产必须设置
  `JWT_SECRET` 并保持 `DEV_MODE=false`。源码没有给该变量任何默认 true 值。

## 本地开发用法与测试环境

```bash
DEV_MODE=true SYNOVA_ALLOW_DEV_ADMIN=true npx tsx src/index.ts
```

- `DEV_MODE` 仍用于其它本地开发行为（如 LLM Key 校验）；本票只收紧 admin 自动授予。
- `vitest.config.ts` 的 `test.env` 在既有 `DEV_MODE: 'true'` 旁新增
  `SYNOVA_ALLOW_DEV_ADMIN: 'true'`，仅作为测试夹具保留依赖旧 dev-admin 的既有测试；
  生产配置不设该默认。
- 仅 `DEV_MODE=true` 的原有测试若不再显式设置 opt-in，会按新 contract 得到 401；
  新增测试逐例显式设置并恢复环境。

## 与其它安全门的关系

- **SF-03**：HTTP 默认只监听 `127.0.0.1`（`SYNOVA_HOST` 显式覆盖）。这是网络暴露面
  的收口，不是 SF-04 的替代；本机开发 opt-in 也仍应只在 loopback 上使用。
- **SF-05**：`CREDENTIAL_MASTER_KEY` 是凭据加密主密钥的强制门槛；它不能替代
  `JWT_SECRET`，也不参与 SF-04 判定。
- **SF-04** 仅收口自动 dev-admin。SF-01、SF-02、SF-06、SF-07、SF-08 仍 OPEN，
  SF-09 为 PARTIAL；不表示「Synova 安全全部通过」，也不代表 G2/C5/G3/G4 完成。

## 验证与边界

- 新测试：`tests/security/sf04-dev-admin-optin.test.ts`（A1–A5，真实
  `jwtAuthMiddleware` + mock req/res，逐例 try/finally 恢复 env）。
- 相关检查：`npx tsc --noEmit`、新测试、`tests/middleware/auth.test.ts`、
  `tests/middleware/auth.integration.test.ts`、`tests/security/`、`npm run build`、
  `git diff --check`。
- 不做：不改其它 SF、业务路由、LLM、JWT 算法/TTL/撤销、DB、COS、合同、CI、live；
  不部署、不接真实客户数据，不打印 Secret。
