# SF-05 — 主密钥不再回退 ENGINE_TOKENS，强制显式强 CREDENTIAL_MASTER_KEY

| 项 | 值 |
|---|---|
| 安全门 | SF-05（主密钥可预测：ENGINE_TOKENS 回退 + compose 默认口令） |
| Gitea Issue | `synova-agent/CompanyOS#601` |
| 基线 | Synova `main @ af50f1ad367d5e1d01505ec0cb2a29e9e531772d` |
| 范围 | 仅 SF-05；其它安全门不在本票改变 |
| 结论 | 非 dev 只接受显式强 `CREDENTIAL_MASTER_KEY`；`engineTokens` 不再回退；compose 两项必填、无默认口令 |

## 背景（修复前）

- `resolveMasterSecret(config)` 的取值顺序是 `CREDENTIAL_MASTER_KEY` → `config.engineTokens`
  → dev 常量。engine token 是另一类凭据，被当成数据库加密主密钥。
- `docker-compose.yml` 给 `ENGINE_TOKENS` 一个默认值 `change-me-in-production`，
  `CREDENTIAL_MASTER_KEY=${CREDENTIAL_MASTER_KEY:-}` 为空 ⇒ 默认启动就得到已知的主密钥。
- 显式 `CREDENTIAL_MASTER_KEY` 没有强度门槛：短值 / 占位默认值也能启动。

## 行为契约（修复后）

`src/security/master-secret.ts` 的 `resolveMasterSecret(config)`（签名不变）：

| 场景 | 结果 |
|---|---|
| `CREDENTIAL_MASTER_KEY` 显式、trim 后 ≥32 字符、非占位、非全同一字符 | 返回该值 |
| 未设 env / 仅空白 + 非 dev | 抛 `MasterSecretMissingError`（`MASTER_SECRET_MISSING`, phase=startup, retryable=false） |
| env 非空但过短 / 占位默认值 / 全同一字符 | 抛 `MasterSecretInsecureError`（`MASTER_SECRET_INSECURE`, phase=startup, retryable=false） |
| 显式 `devMode === true` 且无 env | 返回历史开发常量 `synova-dev-secret`（仅本地开发） |
| 显式 `devMode === true` + 弱 env | 同样拒绝（`MASTER_SECRET_INSECURE`），不回退 dev 常量 |
| `config.engineTokens` 任意值 | 完全不影响主密钥解析（不再读、不再回退） |

- 占位判断：trim + 小写归一后包含已知默认值（`change-me-in-production`、`synova-dev-token`、
  `synova-dev-secret`、`change-me`，以及 `changeme`、`replace-me`、`your-master-key`、
  `your-master-secret`）即拒绝。
- 错误消息不回显 `CREDENTIAL_MASTER_KEY` 的值；不打印 Secret。
- 本票只做启动时 fail-closed 门槛；不做 KMS / 密钥轮换（另卡）。

## docker-compose

`docker-compose.yml` 的 `synova-agent.environment`：

```yaml
environment:
  - ENGINE_TOKENS=${ENGINE_TOKENS:?Set a random ENGINE_TOKENS (required; no default)}
  - CREDENTIAL_MASTER_KEY=${CREDENTIAL_MASTER_KEY:?Set a strong random CREDENTIAL_MASTER_KEY (required; 32+ chars, not a placeholder)}
```

- 两项都是 compose `${VAR:?err}` 必填形式：未设置（或为空）时 `docker compose` 直接报错，
  不会回落到默认口令。
- `ENGINE_TOKENS` 不再有 `change-me-in-production` 默认值；`CREDENTIAL_MASTER_KEY` 不再允许空串。
- 本地开发只有显式 `DEV_MODE=true` 且未设 `CREDENTIAL_MASTER_KEY` 时才用开发常量。
- `.env.example` 的占位文字不在本票写集内，未改；不得把它当作可用的默认主密钥。

## 测试

- `tests/security/master-secret.test.ts`：20 项通过（含 #838 E-2 backup 通道 4 项、
  SF-05 主密钥新行为、compose 静态断言）。
  - A1 非 dev 无 env + engineTokens 非空 ⇒ `MASTER_SECRET_MISSING`；
  - A2 强 env（≥32 字符、非占位）原样返回；
  - A3 短/占位/纯重复/空白 ⇒ typed fail-closed，错误不含 key；devMode=true + 弱 env 也拒绝；
  - A4 devMode=true 无 env ⇒ 既有开发常量；非 dev 不走；
  - A5 compose 无 `change-me-in-production` / `ENGINE_TOKENS:-` 默认，`CREDENTIAL_MASTER_KEY` /
    `ENGINE_TOKENS` 必填。
- 两个受影响路由测试的短测试主密钥字面值改为 ≥32 字符非占位测试夹具（只改字面值）：
  `tests/routes/middleware-order.test.ts`、`tests/routes/workspace-access-write-endpoint.test.ts`。

## 仍 OPEN / 未做

- 只收口 SF-05。SF-01/02/04/06/07/08 仍 OPEN，SF-09 PARTIAL；本票成功不等于安全全部通过。
- 未做 live 密钥轮换/数据迁移，未部署，未接入真实客户数据。
