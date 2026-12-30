import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initSourcesState, mutateSourceState, readSourcesState } from '../../../src/work-signals/state';
import { loadEnvFile } from '../../../src/work-signals/env';
import type { WorkSignalEnv } from '../../../src/work-signals/env';
import type { SourcesState } from '../../../src/work-signals/types';

export interface TempWorkspace {
  root: string;
  dataDir: string;
  envFile: string;
  cleanup: () => void;
}

export function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function createTempWorkspace(envContent: string): TempWorkspace {
  const root = makeTempDir('synova-work-signals-');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { mode: 0o700 });
  fs.chmodSync(dataDir, 0o700);
  const envFile = path.join(root, 'ingress.env');
  fs.writeFileSync(envFile, envContent, { mode: 0o600 });
  fs.chmodSync(envFile, 0o600);
  return {
    root,
    dataDir,
    envFile,
    cleanup: () => {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

export const TEST_TOKEN = 'test-ingress-token-0123456789';
export const TEST_TENANT = 'tenant-test-01';
export const TEST_QQ_USER = 'qq-tester@qq.com';
export const TEST_QQ_CODE = 'qq-auth-code-test';
export const TEST_163_USER = 'mail-tester@163.com';
export const TEST_163_CODE = 'netease-auth-code-test';
export const TEST_GITEA_TOKEN = 'test-gitea-token-0123456789';
export const TEST_GITEA_REPO = 'synova-agent/COS';

export function baseEnvContent(overrides: {
  giteaBaseUrl?: string;
  includeQq?: boolean;
  include163?: boolean;
  includeGitea?: boolean;
  extraLines?: string[];
} = {}): string {
  const lines: string[] = [
    `WORK_SIGNAL_INGRESS_TOKEN=${TEST_TOKEN}`,
    `WORK_SIGNAL_TENANT_ID=${TEST_TENANT}`,
  ];
  if (overrides.includeQq ?? true) {
    lines.push(`WORK_SIGNAL_QQ_IMAP_USER=${TEST_QQ_USER}`);
    lines.push(`WORK_SIGNAL_QQ_IMAP_AUTH_CODE=${TEST_QQ_CODE}`);
  }
  if (overrides.include163 ?? true) {
    lines.push(`WORK_SIGNAL_163_IMAP_USER=${TEST_163_USER}`);
    lines.push(`WORK_SIGNAL_163_IMAP_AUTH_CODE=${TEST_163_CODE}`);
  }
  if (overrides.includeGitea ?? true) {
    lines.push(`WORK_SIGNAL_GITEA_BASE_URL=${overrides.giteaBaseUrl ?? 'http://127.0.0.1:3000'}`);
    lines.push(`WORK_SIGNAL_GITEA_TOKEN=${TEST_GITEA_TOKEN}`);
    lines.push(`WORK_SIGNAL_GITEA_REPO=${TEST_GITEA_REPO}`);
  }
  for (const extra of overrides.extraLines ?? []) lines.push(extra);
  return `${lines.join('\n')}\n`;
}

export function writeEnvFile(filePath: string, content: string, mode = 0o600): void {
  fs.writeFileSync(filePath, content, { mode });
  fs.chmodSync(filePath, mode);
}

export function initAndAuthorize(dataDir: string, instanceIds: string[]): SourcesState {
  initSourcesState(dataDir, TEST_TENANT, '2026-12-30T00:00:00.000Z');
  let state = readSourcesState(dataDir);
  for (const instanceId of instanceIds) {
    state = mutateSourceState(dataDir, instanceId, 'authorize', '2026-12-30T00:00:01.000Z');
  }
  return state;
}

export function loadTestEnv(envFile: string): WorkSignalEnv {
  return loadEnvFile(envFile);
}
