# SF-03 — CORS 精确 allowlist 与默认 loopback 监听面

| 项 | 值 |
|---|---|
| 安全门 | SF-03（CORS wildcard + 默认全接口监听） |
| Gitea Issue | `synova-agent/CompanyOS#599` |
| 基线 | Synova `main @ 231f5ed469440e3256a72540e97ee016577702c5` |
| 范围 | 仅 SF-03；其它安全门不在本票改变 |
| 结论 | 默认只监听 `127.0.0.1`；CORS 只回显 allowlist 中的精确 Origin；未列 Origin 在业务路由前 403 |

## 背景（修复前）

- `src/server.ts` 与 `src/mvp-server.ts` 都有 `app.use(cors())`，会回显
  `Access-Control-Allow-Origin: *`，任意网页 Origin 都可跨源读响应。
- 两个入口的 `app.listen(port, …)` 未传 host，Node 默认绑定全部网络接口。
- `docker-compose.yml` 发布 `3000:3000`，将端口暴露到宿主机所有接口。

## 行为契约（修复后）

两个入口共用 `src/security/network-exposure.ts` 的同一套策略：

| 场景 | 结果 |
|---|---|
| 无 `Origin` 头（CLI、同进程 fetch、健康探针） | 放行 → `next()`，行为不变 |
| `Origin` 命中 allowlist | 正常处理；响应带精确 `Access-Control-Allow-Origin: <origin>` 与 `Vary: Origin` |
| `Origin` 未命中（含字面量 `null`） | **403** `{ ok:false, code:"CORS_ORIGIN_NOT_ALLOWED", message:"Origin 不在允许列表中" }`，后续 handler 不执行，响应不带 ACAO |
| allowlist Origin 的 `OPTIONS` 预检 | `204`，带精确 ACAO、`Access-Control-Allow-Methods: GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS`、`Access-Control-Allow-Headers: Content-Type,Authorization,Idempotency-Key` |
| 未列 Origin 的 `OPTIONS` 预检 | 与普通未列 Origin 相同：403，无 ACAO |

补充约定：

- **绝不**回显 `Access-Control-Allow-Origin: *`，不反射未知 Origin，不设置
  `Access-Control-Allow-Credentials: true`。
- 中间件挂在 server 的最前面（早于 `/app` 静态与 `/login` redirect）与 mvp 的业务路由之前。
- 未列 Origin 的拒绝日志只记录 origin 的 sha256 前缀（`originHash`），不打印原始头。
- 允许的方法 / 请求头是保守枚举，不反射 `Access-Control-Request-Headers`。

## 监听 host：`SYNOVA_HOST`

- 未设 / 空白 → 默认 **`127.0.0.1`**（`resolveBindHost` 的 `DEFAULT_BIND_HOST`）。
- 显式 `SYNOVA_HOST` 是唯一 override，例如 `0.0.0.0`、`::1`、`localhost`、一个合法主机名。
- 含控制字符（换行/制表符/NUL）、内部空白、端口（`127.0.0.1:3000`）、URL
  （`http://…`）、通配符（`*`）、路径/凭据、方括号 IPv6 等非法形态 → 启动时抛
  `NetworkExposureConfigError`（`code=SYNOVA_HOST_INVALID`, `phase=startup`,
  `retryable=false`），**不会**悄悄回退到全接口。
- 非 loopback 的显式 override 仍被允许（Docker 需要），启动日志会打
  `SYNOVA_HOST_NON_LOOPBACK` warning —— operator 自担暴露责任，仅建议受控测试/容器使用。

## CORS allowlist：`SYNOVA_CORS_ORIGINS`

默认 allowlist 只有本机同端口的两个精确 origin：

```
http://127.0.0.1:<port>
http://localhost:<port>
```

用 `SYNOVA_CORS_ORIGINS` 追加（逗号分隔、trim、去空项、去重）。每项必须是**精确
canonical origin**：`http://` 或 `https://` 的 `host[:port]`，且必须严格等于
`new URL(input).origin`。

允许：`https://app.example.com`、`https://app.example.com:8443`、`http://[::1]:3000`。

拒绝（任一非法项 → 启动失败 `CORS_ORIGINS_INVALID`，**不静默忽略**）：

- `*`、`null`、子域通配（`https://*.example.com`）
- `file://`、`data:`、`ftp://` 等非 http/https 协议
- 带路径（含尾斜杠 `/`）、查询串、片段、用户名/密码
- 非法端口；非 canonical 写法（如默认端口 `https://example.com:443`、大写 host）

`port` 必须在 1–65535 的整数范围内，否则 `CORS_PORT_INVALID`。

> 既有测试夹具会用 `PORT=0` 让 OS 随机分配端口：`createServer()` 在该模式下不派生
> 默认 origin（allowlist 为空，任何带 Origin 的请求 fail-closed 403），无 Origin 的既有
> 测试不受影响。生产监听端口不会为 0。

## Docker：仅 host loopback

`docker-compose.yml` 的 `synova-agent`：

```yaml
ports:
  - "127.0.0.1:3000:3000"
environment:
  - SYNOVA_HOST=0.0.0.0    # 仅容器内：让 Docker 端口转发可达；host 端只发布到 127.0.0.1
```

- host 端口只发布到 `127.0.0.1`；容器内必须显式 `SYNOVA_HOST=0.0.0.0` 才能让
  Docker 转发进来。
- 容器内 healthcheck 仍访问 `http://localhost:3000/health`。
- 从 Docker 或其它机器通过**非** `localhost/127.0.0.1` 的 Origin 访问 UI 时，必须显式把该
  精确 origin 加入 `SYNOVA_CORS_ORIGINS`；否则跨源写请求会被 403 拒绝。
- 使用 `docker run` 时同样需要 `-p 127.0.0.1:3000:3000 -e SYNOVA_HOST=0.0.0.0`。

## 代码位置

- `src/security/network-exposure.ts`：`resolveBindHost`、`isLoopbackBindHost`、
  `parseAllowedCorsOrigins`、`normalizeCorsOrigin`、`createCorsPolicyMiddleware`、
  `NetworkExposureConfigError`。
- `src/server.ts`：移除 `app.use(cors())`；在 `createServer()` 最先挂
  `createCorsPolicyMiddleware`；`app.listen(config.port, bindHost, …)`。
- `src/mvp-server.ts`：同一策略 + `app.listen(port, bindHost, …)`。
- `docker-compose.yml`：host loopback 端口发布 + 容器内 `SYNOVA_HOST=0.0.0.0`。
- `tests/security/sf03-network-exposure.test.ts`：A1–A4 单元 + 真监听 mini Express 动态验证。

## 验证

```bash
npx vitest run tests/security/sf03-network-exposure.test.ts
npx tsc --noEmit
npm run build
git diff --check
```

## 仍然 OPEN（本票不改变）

本票只收口 SF-03。SF-01（认证前 LLM config/SSRF）、SF-02（sentinel/ontology 未认证写）、
SF-04（DEV_MODE 自动 admin）、SF-05（默认 master key）、SF-06（JWT 撤销）、
SF-07（角色授权）、SF-08（数据保留/导出/DPA 外发）仍为 **OPEN**。

**本票不表示 Synova 安全全部通过，也不表示可以生产/公网暴露**：未做真实公网或多用户
安全评估。默认 loopback 与 CORS allowlist 只是一道最小网络暴露闸门。
