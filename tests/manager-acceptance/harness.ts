/**
 * ManagerAcceptance 验收 harness — 真 HTTP + 真 JWT + 真 SQLite + 真 UserStore。
 * 不 mock 被测管线：express + jwtAuthMiddleware + rateLimit + rbacMiddleware + 真路由。
 */
import express from 'express';
import Database from 'better-sqlite3';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { SqliteGraphStore } from '../../src/adapters/sqlite-graph-store';
import { UserStore } from '../../src/growth/user-store';
import { jwtAuthMiddleware, signJwtToken } from '../../src/middleware/auth';
import { rbacMiddleware } from '../../src/middleware/rbac';
import { createFixedWindowLimiter, type FixedWindowLimiter } from '../../src/middleware/rate-limit';
import {
  createManagerAcceptanceRouter,
  managerAcceptanceJsonSyntaxErrorHandler,
} from '../../src/routes/manager-acceptance';
import workspaceDataRoutes from '../../src/routes/workspace-data';
import { createGoalNavigationPort } from '../../src/deploy/goal-navigation-port';
import { createDecisionCapturePort, createDecisionLedgerReaderPort } from '../../src/deploy/bootstrap';
import { setGoalNavigationPort } from '../../src/agent/goal-navigation-service';
import { AuditService } from '../../src/services/audit-service';
import type { MutableClock } from '../../src/services/clock';

process.env.JWT_SECRET = 'manager-acceptance-test-secret-0123456789';
process.env.DEV_MODE = 'false';

export const ORG = 'org-manager-acceptance';
export const OTHER_ORG = 'org-manager-acceptance-other';
export const DEPT = 'dept-hr';
export const OTHER_DEPT = 'dept-finance';
export const T0 = Date.parse('2026-12-20T00:00:00.000Z');

export interface HttpResult {
  status: number;
  body: Record<string, unknown>;
  text: string;
  headers: Headers;
}

export interface CallOptions {
  token?: string;
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
}

export interface Harness {
  db: Database.Database;
  store: SqliteGraphStore;
  userStore: UserStore;
  clock: MutableClock;
  limiter: FixedWindowLimiter;
  base: string;
  server: Server;
  close(): Promise<void>;
  call(method: string, path: string, opts?: CallOptions): Promise<HttpResult>;
}

export async function createHarness(options?: { rateMax?: number }): Promise<Harness> {
  const db = new Database(':memory:');
  const store = new SqliteGraphStore(db, { standardKeyGuard: false });
  const userStore = new UserStore(store);
  AuditService.init(db);
  let nowMs = T0;
  const clock: MutableClock = {
    now: () => nowMs,
    nowIso: () => new Date(nowMs).toISOString(),
    set: value => { nowMs = typeof value === 'number' ? value : Date.parse(value); },
    advance: ms => { nowMs += ms; },
  };
  const decisionCapture = createDecisionCapturePort(store, 'growth');
  const ledgerReader = createDecisionLedgerReaderPort(store, 'growth');
  setGoalNavigationPort(createGoalNavigationPort({
    store,
    db,
    clock,
    decisionCapture,
    ledgerReader,
  }));

  const limiter = createFixedWindowLimiter(options?.rateMax ?? 1000, 60_000);
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(managerAcceptanceJsonSyntaxErrorHandler);
  app.use(jwtAuthMiddleware);
  app.use(limiter);
  app.use(rbacMiddleware);
  app.locals.graphStore = store;
  app.use(workspaceDataRoutes);
  app.use(createManagerAcceptanceRouter({ db, graphStore: store, now: () => clock.now() }));

  const server = app.listen(0);
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}`;

  const call = async (method: string, path: string, opts: CallOptions = {}): Promise<HttpResult> => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.token !== undefined) headers.Authorization = `Bearer ${opts.token}`;
    let payload: string | undefined;
    if (opts.rawBody !== undefined) {
      payload = opts.rawBody;
      headers['Content-Type'] = headers['Content-Type'] ?? 'application/json';
    } else if (opts.body !== undefined) {
      payload = JSON.stringify(opts.body);
      headers['Content-Type'] = headers['Content-Type'] ?? 'application/json';
    }
    const response = await fetch(`${base}${path}`, {
      method,
      headers,
      body: payload,
    });
    const text = await response.text();
    let body: Record<string, unknown> = {};
    if (text.length > 0) {
      try {
        body = JSON.parse(text) as Record<string, unknown>;
      } catch {
        body = { __unparsed: text };
      }
    }
    return { status: response.status, body, text, headers: response.headers };
  };

  return {
    db,
    store,
    userStore,
    clock,
    limiter,
    base,
    server,
    call,
    async close(): Promise<void> {
      await new Promise<void>(resolve => server.close(() => resolve()));
      AuditService.resetInstance();
      db.close();
    },
  };
}

export interface UserSpec {
  orgId?: string;
  role?: string;
  department?: string;
  status?: string;
  displayName?: string;
  email?: string;
}

/** 真 USER 节点（enterprise graph），由真 UserStore.getById 读取。 */
export function createUser(h: Harness, spec: UserSpec = {}): string {
  const orgId = spec.orgId ?? ORG;
  const email = spec.email ?? `user-${randomUUID()}@example.test`;
  return h.store.createNode('USER', {
    email,
    passwordHash: 'not-used-in-this-test',
    role: spec.role ?? 'manager',
    orgId,
    status: spec.status ?? 'active',
    displayName: spec.displayName ?? '张经理',
    department: spec.department ?? DEPT,
    phone: '',
    wechatId: '',
    createdAt: '2026-12-01T00:00:00.000Z',
  }, 'enterprise');
}

export function signToken(userId: string, orgId: string = ORG, role: string = 'manager'): string {
  const token = signJwtToken({ sub: userId, role, orgId });
  if (!token) throw new Error('test JWT signing failed');
  return token;
}

export interface GoalSpec {
  orgId?: string;
  ownerDeptId?: string;
  title?: string;
  priority?: string;
  assignedTo?: string | null;
  deadline?: string;
  status?: string;
}

export interface GoalFixture {
  goalId: string;
  nodeId: string;
  props: Record<string, unknown>;
}

export function createGoalFixture(h: Harness, spec: GoalSpec = {}): GoalFixture {
  const goalId = `goal-${randomUUID()}`;
  const props: Record<string, unknown> = {
    goalId,
    orgId: spec.orgId ?? ORG,
    proposalId: 'proposal-synthetic',
    diagnosisId: 'diagnosis-synthetic',
    title: spec.title ?? '提升到岗人数',
    description: '合成目标描述',
    priority: spec.priority ?? 'P0',
    status: spec.status ?? 'active',
    ownerDeptId: spec.ownerDeptId ?? DEPT,
    assignedTo: spec.assignedTo === undefined ? '王负责人' : spec.assignedTo,
    createdAt: '2026-12-01T00:00:00.000Z',
    lastModifiedAt: '2026-12-01T00:00:00.000Z',
    deadline: spec.deadline ?? '2027-03-31T00:00:00.000Z',
    metrics: [{
      metricId: 'hiring.headcount_ontime',
      metricName: '到岗人数',
      unit: '人',
      targetValue: 50,
      computeContractId: null,
    }],
    successCriteria: [{ description: '到岗 50 人', done: false }],
    dependsOn: [],
    conflictsWith: [],
    plannedDurationDays: 90,
    reDiagnosisCount: 0,
    createdBy: { role: 'manager', departmentId: spec.ownerDeptId ?? DEPT },
  };
  const nodeId = h.store.createNode('GOAL', props, 'growth');
  return { goalId, nodeId, props };
}

export async function loadGoal(h: Harness, goalId: string): Promise<Record<string, unknown>> {
  const nodes = h.store.queryNodesStrict('GOAL', { goalId }, 'growth');
  const props = nodes[0]?.props;
  if (!props) throw new Error(`goal not found: ${goalId}`);
  return props;
}

export async function currentVersion(h: Harness, goalId: string, token: string): Promise<string> {
  const result = await h.call('GET', `/api/workspace/goals/${goalId}/experience`, { token });
  if (result.status !== 200) {
    throw new Error(`experience not readable: ${result.status} ${result.text}`);
  }
  const data = result.body.data as Record<string, unknown>;
  const goal = data.goal as Record<string, unknown>;
  const version = goal.goalContentVersion;
  if (typeof version !== 'string') throw new Error('experience goal.goalContentVersion missing');
  return version;
}

export function countRows(h: Harness, table: string, where = '', params: unknown[] = []): number {
  const sql = `SELECT COUNT(*) AS n FROM ${table}${where ? ` WHERE ${where}` : ''}`;
  const row = h.db.prepare(sql).get(...params) as { n: number };
  return row.n;
}

export function counts(h: Harness): { acceptances: number; idempotency: number; audits: number } {
  return {
    acceptances: countRows(h, 'manager_acceptances'),
    idempotency: countRows(h, 'manager_acceptance_idempotency'),
    audits: countRows(h, 'audit_log', "action = 'ManagerAcceptanceCreated'"),
  };
}

export function bodyOf(result: HttpResult): Record<string, unknown> {
  const data = result.body.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`expected data object, got: ${result.text}`);
  }
  return data as Record<string, unknown>;
}
