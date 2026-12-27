# SF-01 #606 — LLM baseUrl origin allowlist（provider 默认 origin 或显式 env allowlist）

| 项 | 值 |
|---|---|
| 安全门 | SF-01 residual：LLM baseUrl 提交面（#605 loopback gate 之后） |
| Gitea Issue | `synova-agent/CompanyOS#606` |
| 基线 | Synova `main @ d35b1bdde2e1ffc9c9d18cc1de93f8becab2fb57` |
| 范围 | 仅 `POST /api/llm/config` 保存前 + `POST /api/llm/test` fetch 前的 baseUrl policy 与 redirect 处理 |
| 结论 | 非空 baseUrl 只允许该 provider 默认 origin 或显式 `SYNOVA_LLM_ALLOWED_BASE_URLS` 的 canonical origin |

## 背景（修复前）

#605 把 `llmConfigRoutes`（`GET/POST /api/llm/config`、`POST /api/llm/test`）的 pre-auth
访问限为本机 loopback（socket + Host + 无转发头），但提交的 `baseUrl` 仍是任意
`http(s)` 地址，`POST /api/llm/test` 会向它 `fetch` `/chat/completions`（默认跟随
redirect）。本票补 baseUrl 的 SSRF 面：非空 baseUrl 只允许该 provider 官方默认 origin
或 operator 显式 allowlist origin；config 保存前、test fetch 前拒绝；test fetch 不跟随
redirect。

## 行为契约（修复后）

### 允许

- **空 baseUrl 保持旧语义**：policy 返回 `ok:true, origin:null`。`/api/llm/test` 的
  deepseek 空值仍取 provider index 的默认 baseUrl（`defaultBaseUrlForProvider('deepseek')`）；
  其它 provider 空值仍返回 200 `{ok:false, code:'VALIDATION_ERROR', message:'该 provider 需要填写 baseUrl'}`。
  `POST /api/llm/config` 空 baseUrl 仍可保存（与旧行为一致）。
- **provider 默认 origin**：`new URL(baseUrl).origin === new URL(provider 默认 baseUrl).origin`。
  默认 baseUrl 的单一源是 `src/providers/index.ts` 的 `PROVIDER_DEFAULTS`（经
  `defaultBaseUrlForProvider(type)` 查询）——不复制第二份 provider 列表。
  同 origin 的任意路径允许；默认端口、大小写主机名由 `URL.origin` canonical 化。
- **显式 allowlist**：origin 精确等于 `SYNOVA_LLM_ALLOWED_BASE_URLS` 中某条目 canonical
  `URL.origin`（见下）。默认没有任何额外 origin：不默认放行 localhost / 127 / 私网 /
  云元数据 / 任意公网。

### 拒绝

非空 baseUrl 必须：`http:` 或 `https:`；无 username/password；无 query；无 hash；原始串
无空白/控制字符；URL 可解析；origin 在允许集合内。否则 policy 返回
`{ok:false, code:'LLM_BASE_URL_NOT_ALLOWED', message:<通用文案>}`（消息不回显用户输入或 key）。

- `POST /api/llm/config`：400 `{ok:false, code:'VALIDATION_ERROR', error:<通用文案>}`，
  **不保存**（不写 credential 文件）。
- `POST /api/llm/test`：200 `{ok:false, code:'VALIDATION_ERROR', message:<通用文案>}`，
  **不 fetch**。`INVALID_CREDENTIAL` / `RATE_LIMIT` / `SERVER` / `NETWORK` / `TIMEOUT` /
  `INVALID_REQUEST` 既有分类不变。
- 拒绝时只记结构化 `provider` + `code` 的 log；不记 key/baseUrl 原文。
- 两个入口复用同一 `validateLlmBaseUrl()`；`/api/llm/test` 解析出的默认 baseUrl 也走同一政策。

### 显式 `SYNOVA_LLM_ALLOWED_BASE_URLS`

```
SYNOVA_LLM_ALLOWED_BASE_URLS=http://127.0.0.1:19001,http://127.0.0.1:12345
```

- 逗号分隔；条目 trim；合法条目归一为 canonical `URL.origin`（尾部 `/`、路径、大小写、
  默认端口都归一）。条目本身也不得带 userinfo/query/hash/空白/控制字符。
- 空条目/非法条目（`*`、`http://127.0.0.1:*`、`not-a-url`、`http://user:pass@…`、非
  http(s) 等）**被忽略，绝不会变成通配**。
- 只在请求中显式列出的 origin 允许（同 origin 任意路径）。这是 operator 显式信任的例外，
  适用于本机测试/custom gateway。
- 未设置或空 env ⇒ 无额外 origin；不会隐含放行 localhost/127/私网/元数据。
  `gateway` 的 `http://127.0.0.1:18789` 只是它在 `PROVIDER_DEFAULTS` 的 provider 默认
  origin，不是通用 localhost 放行。
- 本仓库的测试只为本地 mock upstream 的 origin 临时设 env 并在 afterAll 恢复；没有全局
  默认值，也没有改 vitest config。

### redirect

`POST /api/llm/test` 的 `fetch(...)` 加 `redirect: 'error'`：3xx 不跟随到（未经 policy
校验的）redirect 目标，fetch 拒绝后归入既有 `NETWORK`，响应 200 `{ok:false, code:'NETWORK', message}`。
只改变 redirect 接受面，不动超时/状态码分类/响应 body 零透传。

## 安全含义与限制

- **#605 loopback gate 仍是必需的前提**：本票只约束 HTTP API 提交的 baseUrl；它不替代
  入口 gate，`GET/POST /api/llm/config`、`POST /api/llm/test` 仍只接受本机 loopback。
- 只约束 HTTP API 提交路径；直接 `createProvider()` 或 operator 环境变量配置的 baseUrl
  属 operator 信任域，不在本票范围。
- **不做 DNS 解析/钉 IP/重绑定防护**：origin 比较的是 URL hostname/origin 字符串，
  fetch 时的实际 DNS 解析结果不被 reread。不是全面 SSRF 防护。
- **不是阻止本机用户故意读取/扫本机端口的机制**：allowlist 是 operator 显式信任的
  origin；本机 loopback 调用者仍可选择 `gateway` 的 provider 默认 origin，或 operator
  给某个 origin 加 allowlist。这里只禁止未在 provider 默认 origin / 显式 allowlist 中
  的 origin。
- 不改 LLM provider 运行期、凭据存储/迁移、JWT/RBAC、DB、其他 SF、CI、依赖。
- **不宣 SF-01 全部关闭**：本票只补 baseUrl 提交面（#605 loopback gate 之前的另一面）；
  SF-07/08 仍 OPEN、SF-09 PARTIAL，未部署/未接真实数据。

## 实现

- `src/providers/index.ts`：导出 `PROVIDER_DEFAULTS`（单一源）、
  `defaultBaseUrlForProvider(type)`、`isProviderType(value)`；不改 provider 创建行为。
- `src/security/llm-base-url-policy.ts`（新）：`validateLlmBaseUrl(provider, rawBaseUrl, env?)`
  与 `parseAllowedLlmBaseUrlOrigins`（纯函数、无 IO、稳定 code、通用消息）。
- `src/routes/llm-config.ts`：`validateConfigBody` 的 baseUrl 检查改为 policy（config 与
  test 两个入口共用）；`/api/llm/test` 解析默认 baseUrl 后用 provider index 的单源并用同一
  policy 复核，fetch 加 `redirect: 'error'`。
- `tests/security/sf01-llm-baseurl-allowlist.test.ts`（新）：A1–A4 纯函数 + 真实
  Express/真实 HTTP 路由行为（拒绝先于保存/fetch、allowlist 放行、redirect 目标 0 命中）。
- `tests/routes/llm-config.test.ts`、`tests/user-visible/llm-config.integration.test.ts`：
  只为本地 mock upstream 的 origin 临时设置 `SYNOVA_LLM_ALLOWED_BASE_URLS` 并恢复，未弱化断言。
- `README.md`：更新 SF-01 residual 说明（不再写「baseUrl SSRF 白名单仍 OPEN」）。

## 验证（exact head 见 PR）

- `./node_modules/.bin/vitest run tests/security/sf01-llm-baseurl-allowlist.test.ts`（32 tests）
- `./node_modules/.bin/vitest run tests/routes/llm-config.test.ts tests/user-visible/llm-config.integration.test.ts tests/security/sf01-llm-config-loopback.test.ts tests/llm-config-frontend.test.ts`
- `npx tsc --noEmit`、`npm run build`、`git diff --check`、
  `bash scripts/check-architecture.sh`、`bash scripts/check-secrets.sh`、exact-head CI
