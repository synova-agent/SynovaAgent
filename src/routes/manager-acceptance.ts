/**
 * routes/manager-acceptance.ts — ManagerAcceptance 三路由（#596）。
 *
 *   POST /api/workspace/goals/:goalId/acceptances
 *   GET  /api/workspace/goals/:goalId/acceptances
 *   GET  /api/workspace/acceptances/:acceptanceId
 *
 * 必须挂在 jwtAuthMiddleware → rateLimitMiddleware → rbacMiddleware 之后
 * (server.ts 挂载点)。路由自身仍 fail-closed: 只消费 req.auth + req.rbac，
 * 从不读 body/query/header 的身份字段；UserStore 的 active 真人才是授权真源。
 *
 * 另导出 managerAcceptanceJsonSyntaxErrorHandler: 仅把 express.json()
 * 的 JSON 语法错误映射为 `400 {ok:false,code:'INVALID_JSON',error:string}`。
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import type Database from 'better-sqlite3';
import { createLogger } from '@synova/logger';
import { UserStore, type GraphStoreLike } from '../growth/user-store';
import type { JwtPayload } from '../middleware/auth';
import type { RbacContext } from '../middleware/rbac';
import {
  createManagerAcceptanceService,
  type ManagerAcceptanceAuditSink,
  type ManagerAcceptanceGoalStore,
  type ManagerAcceptanceService,
  type ManagerAcceptanceUserStore,
} from '../services/manager-acceptance/service';
import type { ManagerAcceptanceActorContext, ManagerAcceptanceFailure } from '../services/manager-acceptance/types';

const log = createLogger('routes/manager-acceptance');

export interface ManagerAcceptanceRouterDeps {
  db: Database.Database;
  /** 真实 SqliteGraphStore（或测试等价物，须有 queryNodesStrict）。 */
  graphStore?: unknown;
  /** 可选显式 UserStore；默认从 graphStore 构造同一个权威 UserStore。 */
  userStore?: ManagerAcceptanceUserStore | null;
  now?: () => number;
  auditStore?: ManagerAcceptanceAuditSink | null;
}

function pickGoalStore(graphStore: unknown): ManagerAcceptanceGoalStore | null {
  if (graphStore === null || graphStore === undefined || typeof graphStore !== 'object') return null;
  if (typeof (graphStore as { queryNodesStrict?: unknown }).queryNodesStrict !== 'function') return null;
  return graphStore as ManagerAcceptanceGoalStore;
}

function asGraphStoreLike(graphStore: unknown): GraphStoreLike | null {
  if (graphStore === null || graphStore === undefined || typeof graphStore !== 'object') return null;
  const candidate = graphStore as Partial<GraphStoreLike>;
  if (typeof candidate.createNode !== 'function'
    || typeof candidate.queryNodes !== 'function'
    || typeof candidate.getNode !== 'function'
    || typeof candidate.updateNode !== 'function') {
    return null;
  }
  return graphStore as GraphStoreLike;
}

function pickUserStore(
  graphStore: unknown,
  explicit: ManagerAcceptanceUserStore | null | undefined,
): ManagerAcceptanceUserStore | null {
  if (explicit !== undefined) return explicit;
  const compatible = asGraphStoreLike(graphStore);
  return compatible ? new UserStore(compatible) : null;
}

function actorFromRequest(req: Request): ManagerAcceptanceActorContext {
  const auth = (req as Request & { auth?: JwtPayload }).auth;
  const rbac = (req as Request & { rbac?: RbacContext }).rbac;
  return {
    authenticated: rbac?.authenticated === true && auth !== undefined,
    subjectId: auth?.sub ?? '',
    orgId: auth?.orgId ?? '',
  };
}

function sendFailure(res: Response, failure: ManagerAcceptanceFailure): void {
  const payload: { ok: false; code: string; error: string; errors?: string[] } = {
    ok: false,
    code: failure.code,
    error: failure.error,
  };
  if (failure.errors && failure.errors.length > 0) payload.errors = failure.errors;
  res.status(failure.httpStatus).json(payload);
}

function isJsonParseFailure(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false;
  const candidate = err as { type?: unknown; status?: unknown };
  return candidate.type === 'entity.parse.failed' && candidate.status === 400;
}

function rawBodyOfJsonParseFailure(err: unknown): string | null {
  if (err === null || typeof err !== 'object') return null;
  const candidate = err as { body?: unknown };
  return typeof candidate.body === 'string' ? candidate.body : null;
}

/**
 * 最窄映射：只处理 express.json() 的 JSON 解析失败（entity.parse.failed）。
 *   · 语法非法 → 400 INVALID_JSON
 *   · 语法合法但不是对象/数组（express strict 会在这里抛）→ 400 INVALID_BODY
 * 其它错误原样 next(err) 交回既有 Express 错误路径。
 * 必须挂在 express.json() 之后、路由中间件之前。
 */
export function managerAcceptanceJsonSyntaxErrorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!isJsonParseFailure(err)) {
    next(err);
    return;
  }
  const rawBody = rawBodyOfJsonParseFailure(err);
  if (rawBody !== null) {
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      if (parsed === null || typeof parsed !== 'object') {
        res.status(400).json({ ok: false, code: 'INVALID_BODY', error: 'request body must be a JSON object' });
        return;
      }
    } catch {
      // Fall through to INVALID_JSON below: this is really invalid JSON syntax.
    }
  }
  res.status(400).json({ ok: false, code: 'INVALID_JSON', error: 'request body is not valid JSON' });
}

export function createManagerAcceptanceRouter(deps: ManagerAcceptanceRouterDeps): Router {
  const service: ManagerAcceptanceService = createManagerAcceptanceService({
    db: deps.db,
    goalStore: pickGoalStore(deps.graphStore),
    userStore: pickUserStore(deps.graphStore, deps.userStore),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.auditStore ? { auditStore: deps.auditStore } : {}),
  });
  const router = Router();

  router.post('/api/workspace/goals/:goalId/acceptances', (req: Request, res: Response) => {
    try {
      const result = service.create({
        actor: actorFromRequest(req),
        goalId: String(req.params.goalId),
        body: req.body,
        idempotencyKey: req.header('Idempotency-Key'),
      });
      if (!result.ok) {
        sendFailure(res, result);
        return;
      }
      if (result.replayed === true) res.setHeader('Idempotent-Replayed', 'true');
      res.status(201).json({ ok: true, data: result.data });
    } catch (err: unknown) {
      log.warn({ err: err instanceof Error ? err.message : String(err) }, 'ManagerAcceptance POST 异常');
      res.status(500).json({ ok: false, code: 'ACCEPTANCE_WRITE_FAILED', error: 'manager acceptance write failed' });
    }
  });

  router.get('/api/workspace/goals/:goalId/acceptances', (req: Request, res: Response) => {
    try {
      const result = service.list({
        actor: actorFromRequest(req),
        goalId: String(req.params.goalId),
      });
      if (!result.ok) {
        sendFailure(res, result);
        return;
      }
      res.status(200).json({ ok: true, data: result.data });
    } catch (err: unknown) {
      log.warn({ err: err instanceof Error ? err.message : String(err) }, 'ManagerAcceptance 列表异常');
      res.status(500).json({ ok: false, code: 'ACCEPTANCE_READ_FAILED', error: 'manager acceptance read failed' });
    }
  });

  router.get('/api/workspace/acceptances/:acceptanceId', (req: Request, res: Response) => {
    try {
      const result = service.get({
        actor: actorFromRequest(req),
        acceptanceId: String(req.params.acceptanceId),
      });
      if (!result.ok) {
        sendFailure(res, result);
        return;
      }
      res.status(200).json({ ok: true, data: result.data });
    } catch (err: unknown) {
      log.warn({ err: err instanceof Error ? err.message : String(err) }, 'ManagerAcceptance 单条异常');
      res.status(500).json({ ok: false, code: 'ACCEPTANCE_READ_FAILED', error: 'manager acceptance read failed' });
    }
  });

  return router;
}
