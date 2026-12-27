/**
 * tests/security/master-secret.test.ts —— #838 E-2（fail-closed）＋ SF-05 #601（显式强主密钥）
 *
 * 覆盖（每条都是「改坏必红」的判别力面）:
 *   ① backup 管理员备用通道: 环境变量未设 ⇒ 403 ADMIN_KEY_UNSET（旧实现 `undefined===undefined` ⇒ 放行）
 *      已配置 + 错头 ⇒ 403 FORBIDDEN；已配置 + 对头 ⇒ 过守卫（进入参数校验 400）
 *   ③ 主密钥（SF-05）:
 *      - 非 dev 无 env + engineTokens 非空 ⇒ MASTER_SECRET_MISSING（绝不再回退 engineTokens/dev）
 *      - 显式强 env（≥32 字符、非占位）⇒ 原样返回
 *      - 短/占位/纯重复/空白 ⇒ typed fail-closed；错误消息不回显 key；devMode=true + 弱 env 也拒绝
 *      - 显式 devMode=true 且无 env ⇒ 既有开发常量（不是生产）；非 dev 不走
 *      - docker-compose 无默认口令，CREDENTIAL_MASTER_KEY / ENGINE_TOKENS 必填
 *
 * 铁律 12: 走真实 express 路由（listen(0) + fetch）；不 mock 管线的判定。
 * 隔离: 每条用例自存/恢复 `CREDENTIAL_MASTER_KEY` / `SYNOVA_ADMIN_KEY`。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import express from 'express';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Server } from 'http';
import {
  resolveMasterSecret,
  MasterSecretMissingError,
  MasterSecretInsecureError,
} from '../../src/security/master-secret';

/** dev 密钥的历史字面量（模块已内部化该常量；此处锁死兼容值）。 */
const DEV_MASTER_SECRET = 'synova-dev-secret';
/** 非占位、≥32 字符的测试主密钥（仅测试夹具，不是 Secret）。 */
const STRONG_MASTER_SECRET = 'sf05-test-master-key-0123456789abcdef0123456789abcdef';
type TypedErr = { name?: string; code?: string; phase?: string; retryable?: boolean; message?: string };

const ORIG_MASTER = process.env['CREDENTIAL_MASTER_KEY'];
const ORIG_ADMIN = process.env['SYNOVA_ADMIN_KEY'];

function restoreMasterEnv(): void {
  if (ORIG_MASTER === undefined) delete process.env['CREDENTIAL_MASTER_KEY'];
  else process.env['CREDENTIAL_MASTER_KEY'] = ORIG_MASTER;
}

describe('#838 E-2 ①: backup 管理员备用通道 fail-closed', () => {
  let server: Server;
  let baseUrl = '';

  beforeAll(async () => {
    const router = (await import('../../src/routes/backup')).default;
    const app = express();
    app.use(express.json());
    app.use(router);
    server = app.listen(0, () => {
      const addr = server.address();
      if (addr && typeof addr !== 'string') baseUrl = `http://localhost:${addr.port}`;
    });
    await new Promise<void>((resolve) => {
      const t = setInterval(() => { if (baseUrl) { clearInterval(t); resolve(); } }, 10);
    });
  });

  afterAll(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));

  beforeEach(() => { delete process.env['SYNOVA_ADMIN_KEY']; });
  afterEach(() => {
    if (ORIG_ADMIN === undefined) delete process.env['SYNOVA_ADMIN_KEY'];
    else process.env['SYNOVA_ADMIN_KEY'] = ORIG_ADMIN;
  });

  const postRestore = (headers: Record<string, string> = {}) =>
    fetch(`${baseUrl}/api/backup/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({}),
    });

  it('E2-①a 未设 SYNOVA_ADMIN_KEY + 无身份/无头 ⇒ 403 ADMIN_KEY_UNSET（改前放行）', async () => {
    const res = await postRestore();
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe('ADMIN_KEY_UNSET');
  });

  it('E2-①b 已配置 + 错头 ⇒ 403 FORBIDDEN', async () => {
    process.env['SYNOVA_ADMIN_KEY'] = 'k-secret';
    const res = await postRestore({ 'x-admin-key': 'wrong' });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe('FORBIDDEN');
  });

  it('E2-①c 已配置 + 对头 ⇒ 过守卫（进入参数校验 400，而非 403）', async () => {
    process.env['SYNOVA_ADMIN_KEY'] = 'k-secret';
    const res = await postRestore({ 'x-admin-key': 'k-secret' });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain('packPath');
  });

  it('E2-①d 空头 + 已配置 ⇒ 403（空串不得等于任何配置值）', async () => {
    process.env['SYNOVA_ADMIN_KEY'] = 'k-secret';
    const res = await postRestore({ 'x-admin-key': '   ' });
    expect(res.status).toBe(403);
  });
});

describe('#838 E-2 ③ / SF-05 #601: 主密钥 fail-closed（显式强 CREDENTIAL_MASTER_KEY）', () => {
  beforeEach(() => { delete process.env['CREDENTIAL_MASTER_KEY']; });
  afterEach(restoreMasterEnv);

  it('A1 非 dev 无 env + engineTokens 非空 ⇒ MASTER_SECRET_MISSING（不回退 engineTokens/dev）', () => {
    const engineToken = 'engine-token-must-not-become-master-0123456789abcdef';
    let caught: unknown;
    try {
      resolveMasterSecret({ engineTokens: engineToken });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(MasterSecretMissingError);
    const err = caught as TypedErr;
    expect(err.name).toBe('MasterSecretMissingError');
    expect(err.code).toBe('MASTER_SECRET_MISSING');
    expect(err.phase).toBe('startup');
    expect(err.retryable).toBe(false);
    expect(err.message ?? '').toContain('MASTER_SECRET_MISSING');
    expect(err.message ?? '').not.toContain(engineToken);
  });

  it('A1b 即使 engineTokens 是 ≥32 字符强值也不影响主密钥（仍 MISSING）', () => {
    expect(() => resolveMasterSecret({ engineTokens: STRONG_MASTER_SECRET })).toThrow(MasterSecretMissingError);
    let resolved: string | undefined;
    try {
      resolved = resolveMasterSecret({ engineTokens: STRONG_MASTER_SECRET });
    } catch {
      resolved = undefined;
    }
    expect(resolved).toBeUndefined();
  });

  it('A1c 非 devMode（缺省/false）不走 dev 常量', () => {
    expect(() => resolveMasterSecret({})).toThrow(/MASTER_SECRET_MISSING/);
    expect(() => resolveMasterSecret({ devMode: false })).toThrow(/MASTER_SECRET_MISSING/);
  });

  it('A2 强 env（≥32 字符、非占位）原样返回；同时有 engineTokens 仍用 env', () => {
    process.env['CREDENTIAL_MASTER_KEY'] = STRONG_MASTER_SECRET;
    expect(STRONG_MASTER_SECRET.length).toBeGreaterThanOrEqual(32);
    expect(resolveMasterSecret({ engineTokens: 'cfg-engine-token' })).toBe(STRONG_MASTER_SECRET);
    expect(resolveMasterSecret({ devMode: true })).toBe(STRONG_MASTER_SECRET);
  });

  it('A2b 前后空白 trim 后返回主密钥本体（空白不构成新 key）', () => {
    process.env['CREDENTIAL_MASTER_KEY'] = `  ${STRONG_MASTER_SECRET}  `;
    expect(resolveMasterSecret({})).toBe(STRONG_MASTER_SECRET);
  });

  it('A3 短 env（<32 字符）⇒ MASTER_SECRET_INSECURE，错误不回显 key', () => {
    const shortKey = STRONG_MASTER_SECRET.slice(0, 31);
    expect(shortKey.length).toBe(31);
    process.env['CREDENTIAL_MASTER_KEY'] = shortKey;
    let caught: unknown;
    try {
      resolveMasterSecret({});
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(MasterSecretInsecureError);
    const err = caught as TypedErr;
    expect(err.name).toBe('MasterSecretInsecureError');
    expect(err.code).toBe('MASTER_SECRET_INSECURE');
    expect(err.phase).toBe('startup');
    expect(err.retryable).toBe(false);
    expect(err.message ?? '').not.toContain(shortKey);
    expect(err.message ?? '').toContain('MASTER_SECRET_INSECURE');
  });

  it('A3e 弱 env 即使 engineTokens 是强值也不回退（仍 INSECURE）', () => {
    process.env['CREDENTIAL_MASTER_KEY'] = 'too-short';
    expect(() => resolveMasterSecret({ engineTokens: STRONG_MASTER_SECRET }))
      .toThrow(MasterSecretInsecureError);
  });

  it('A2c 恰好 32 字符的强值通过（长度门槛边界）', () => {
    const exact32 = '0123456789abcdef0123456789abcdef';
    expect(exact32.length).toBe(32);
    process.env['CREDENTIAL_MASTER_KEY'] = exact32;
    expect(resolveMasterSecret({})).toBe(exact32);
  });

  it('A3b 已知占位默认值（含大小写/空白归一、含长变体）⇒ MASTER_SECRET_INSECURE', () => {
    const placeholders = [
      'change-me-in-production',
      'CHANGE-ME-IN-PRODUCTION',
      '  change-me-in-production  ',
      'change-me-in-production-CHANGE-ME-IN-PRODUCTION',
      'synova-dev-token',
      'synova-dev-secret',
      'change-me',
      'change-me'.repeat(5),
    ];
    for (const value of placeholders) {
      process.env['CREDENTIAL_MASTER_KEY'] = value;
      let caught: unknown;
      try {
        resolveMasterSecret({});
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(MasterSecretInsecureError);
      const err = caught as TypedErr;
      expect(err.code).toBe('MASTER_SECRET_INSECURE');
      expect(err.message ?? '').not.toContain(value.trim());
    }
  });

  it('A3c 全同一字符（≥32）也按弱密钥拒绝', () => {
    process.env['CREDENTIAL_MASTER_KEY'] = 'a'.repeat(32);
    expect(() => resolveMasterSecret({})).toThrow(MasterSecretInsecureError);
  });

  it('A3d devMode=true + 弱 env 仍拒绝（不静默用 dev 常量）', () => {
    process.env['CREDENTIAL_MASTER_KEY'] = 'too-short';
    expect(() => resolveMasterSecret({ devMode: true })).toThrow(MasterSecretInsecureError);
    process.env['CREDENTIAL_MASTER_KEY'] = 'change-me-in-production';
    expect(() => resolveMasterSecret({ devMode: true })).toThrow(MasterSecretInsecureError);
  });

  it('A4 devMode=true 且无 env ⇒ 既有开发常量 synova-dev-secret', () => {
    expect(resolveMasterSecret({ devMode: true })).toBe(DEV_MASTER_SECRET);
  });

  it('A4b 空白 env 不等于已配置：非 dev ⇒ MISSING；devMode=true ⇒ 开发常量', () => {
    process.env['CREDENTIAL_MASTER_KEY'] = '   ';
    expect(() => resolveMasterSecret({ engineTokens: '' })).toThrow(/MASTER_SECRET_MISSING/);
    expect(resolveMasterSecret({ devMode: true })).toBe(DEV_MASTER_SECRET);
  });
});

describe('SF-05 #601 A5: docker-compose 无默认口令、CREDENTIAL_MASTER_KEY/ENGINE_TOKENS 必填', () => {
  const compose = readFileSync(
    fileURLToPath(new URL('../../docker-compose.yml', import.meta.url)),
    'utf8',
  );

  it('不再含 change-me-in-production 默认口令', () => {
    expect(compose).not.toContain('change-me-in-production');
  });

  it('不再有 ENGINE_TOKENS:- / CREDENTIAL_MASTER_KEY:- 的默认值语法', () => {
    expect(compose).not.toMatch(/ENGINE_TOKENS:-/);
    expect(compose).not.toMatch(/CREDENTIAL_MASTER_KEY:-/);
  });

  it('ENGINE_TOKENS 与 CREDENTIAL_MASTER_KEY 改为 compose 必填（:? 未设即报错）', () => {
    expect(compose).toMatch(/- ENGINE_TOKENS=\$\{ENGINE_TOKENS:\?[^}]*\}/);
    expect(compose).toMatch(/- CREDENTIAL_MASTER_KEY=\$\{CREDENTIAL_MASTER_KEY:\?[^}]*\}/);
  });
});
