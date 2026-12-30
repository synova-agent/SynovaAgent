import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { systemClock } from '../services/clock';
import { loadEnvFile } from './env';
import { safeCode } from './errors';
import { startWorkSignalServer } from './service';
import {
  initSourcesState,
  mutateSourceState,
  readSourcesState,
  safeSourceSummary,
} from './state';

/**
 * 本地 CLI：独立 loopback 服务 + 本地 admin（无 HTTP 写 API）。
 *
 *   work-signals serve --data-dir <dir> --port <n> --env-path <path>
 *   （兼容别名 --env-file，但 Node 20.6+/22 运行时会在任意位置抢先解析该旗标；推荐 --env-path）
 *   work-signals sources init --data-dir <dir> [--tenant-id <id>]
 *   work-signals sources authorize|pause|resume|revoke --data-dir <dir> --instance-id <id>
 *   work-signals sources list --data-dir <dir>
 *
 * 输出仅安全状态/固定错误码；不打印 env 值、路径、凭据、原文。
 */

const USAGE = [
  'Usage:',
  '  work-signals serve --data-dir <dir> --port <n> --env-path <path>  (alias: --env-file; Node reserves it)',
  '  work-signals sources init --data-dir <dir> [--tenant-id <id>]',
  '  work-signals sources authorize|pause|resume|revoke --data-dir <dir> --instance-id <id>',
  '  work-signals sources list --data-dir <dir>',
].join('\n');

const DEFAULT_PORT = 3107;

interface ParsedFlags {
  flags: Record<string, string>;
  positionals: string[];
}

function parseFlags(args: string[]): ParsedFlags {
  const flags: Record<string, string> = {};
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      let key: string;
      let value: string;
      if (eq >= 0) {
        key = arg.slice(2, eq);
        value = arg.slice(eq + 1);
      } else {
        key = arg.slice(2);
        const next = args[i + 1];
        if (next === undefined || next.startsWith('--')) throw new Error('invalid_arguments');
        value = next;
        i += 1;
      }
      if (key.length === 0 || Object.prototype.hasOwnProperty.call(flags, key) || value.length === 0) {
        throw new Error('invalid_arguments');
      }
      flags[key] = value;
    } else {
      positionals.push(arg);
    }
  }
  return { flags, positionals };
}

function assertOnlyFlags(flags: Record<string, string>, allowed: readonly string[]): void {
  for (const key of Object.keys(flags)) {
    if (!allowed.includes(key)) throw new Error('invalid_arguments');
  }
}

function requireFlag(flags: Record<string, string>, key: string): string {
  const value = flags[key];
  if (value === undefined || value.length === 0) throw new Error('invalid_arguments');
  return value;
}

function writeJson(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function fail(error: unknown, fallback = 'cli_error'): number {
  const code = error instanceof Error && /^[a-z0-9_]+$/.test(error.message)
    ? error.message
    : error instanceof Error && 'code' in error && typeof error.code === 'string' && /^[a-z0-9_]+$/.test(error.code)
      ? error.code
      : safeCode(error, fallback);
  process.stderr.write(`ERROR ${code}\n`);
  return 1;
}

async function runServe(args: string[]): Promise<number> {
  const { flags, positionals } = parseFlags(args);
  if (positionals.length > 0) throw new Error('invalid_arguments');
  assertOnlyFlags(flags, ['data-dir', 'port', 'env-path', 'env-file']);
  const dataDir = requireFlag(flags, 'data-dir');
  if (flags['env-path'] !== undefined && flags['env-file'] !== undefined) throw new Error('invalid_arguments');
  const envFile = flags['env-path'] ?? flags['env-file'];
  if (envFile === undefined || envFile.length === 0) throw new Error('invalid_arguments');
  let port = DEFAULT_PORT;
  if (flags.port !== undefined) {
    if (!/^\d+$/.test(flags.port)) throw new Error('invalid_arguments');
    port = Number(flags.port);
    if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error('invalid_arguments');
  }
  const env = loadEnvFile(envFile);
  // 启动前校验 state 存在且合法（损坏/缺失 fail closed）
  readSourcesState(dataDir);

  const running = await startWorkSignalServer({ dataDir, env, port });
  process.stdout.write(`READY ${running.url}\n`);

  await new Promise<void>((resolve) => {
    let closing = false;
    const shutdown = () => {
      if (closing) return;
      closing = true;
      void running.close().then(() => resolve());
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
  return 0;
}

function runAdmin(args: string[]): number {
  const action = args[0];
  if (action === undefined) throw new Error('invalid_arguments');
  const { flags, positionals } = parseFlags(args.slice(1));
  if (positionals.length > 0) throw new Error('invalid_arguments');

  if (action === 'init') {
    assertOnlyFlags(flags, ['data-dir', 'tenant-id']);
    const dataDir = requireFlag(flags, 'data-dir');
    const tenantId = flags['tenant-id'] ?? null;
    const now = systemClock.nowIso();
    const result = initSourcesState(dataDir, tenantId, now);
    writeJson({
      ok: true,
      command: 'init',
      created: result.created,
      sources: result.state.sources.map(safeSourceSummary),
    });
    return 0;
  }

  if (action === 'list') {
    assertOnlyFlags(flags, ['data-dir']);
    const dataDir = requireFlag(flags, 'data-dir');
    const state = readSourcesState(dataDir);
    writeJson({ ok: true, command: 'list', sources: state.sources.map(safeSourceSummary) });
    return 0;
  }

  if (action === 'authorize' || action === 'pause' || action === 'resume' || action === 'revoke') {
    assertOnlyFlags(flags, ['data-dir', 'instance-id']);
    const dataDir = requireFlag(flags, 'data-dir');
    const instanceId = requireFlag(flags, 'instance-id');
    const now = systemClock.nowIso();
    const next = mutateSourceState(dataDir, instanceId, action, now);
    const updated = next.sources.find((s) => s.instanceId === instanceId);
    if (!updated) throw new Error('instance_not_found');
    writeJson({ ok: true, command: action, source: safeSourceSummary(updated) });
    return 0;
  }

  throw new Error('invalid_arguments');
}

export async function runCli(argv: string[]): Promise<number> {
  try {
    if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
      process.stdout.write(`${USAGE}\n`);
      return argv.length === 0 ? 1 : 0;
    }
    const command = argv[0];
    const rest = argv.slice(1);
    if (command === 'serve') {
      return await runServe(rest);
    }
    if (command === 'sources') {
      return runAdmin(rest);
    }
    throw new Error('invalid_arguments');
  } catch (error) {
    return fail(error);
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const modulePath = fileURLToPath(import.meta.url);

if (invokedPath !== '' && invokedPath === modulePath) {
  void runCli(process.argv.slice(2)).then((code) => {
    if (code !== 0) process.exitCode = code;
  });
}
