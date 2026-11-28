import { Router, type Request, type Response } from 'express';
import { createLogger } from '@synova/logger';
import { extractAuthFromRequest } from '../middleware/auth';
import type { RbacContext } from '../middleware/rbac';
import {
  getThresholdPort,
  type Actor,
  type PortResult,
  type ProposalInput,
  type ThresholdPort,
} from '../agent/threshold-service';

const log = createLogger('routes/thresholds');
const router = Router();

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function numberValue(value: unknown): number {
  return typeof value === 'number' ? value : Number.NaN;
}

function sourceTypeValue(value: unknown): ProposalInput['sourceType'] | null {
  switch (value) {
    case 'customer_target':
    case 'customer_measured':
    case 'calibrated':
    case 'manual_approved':
      return value;
    default:
      return null;
  }
}

function readRbac(req: Request): RbacContext | undefined {
  return (req as Request & { rbac?: RbacContext }).rbac;
}

function requireIdentity(req: Request, res: Response): { orgId: string; actor: Actor } | null {
  const auth = extractAuthFromRequest(req);
  const rbac = readRbac(req);
  if (!auth || rbac?.authenticated !== true) {
    res.status(401).json({ ok: false, code: 'UNAUTHORIZED', message: 'Bearer token required' });
    return null;
  }
  const orgId = typeof auth.orgId === 'string' ? auth.orgId.trim() : '';
  if (!orgId) {
    log.warn({ code: 'ORG_ID_MISSING', userId: auth.userId, degraded: true }, '阈值请求缺少租户');
    res.status(403).json({ ok: false, code: 'ORG_ID_MISSING', error: 'access denied' });
    return null;
  }
  return { orgId, actor: { id: auth.userId, role: auth.role } };
}

function requireAdmin(req: Request, res: Response): boolean {
  const rbac = readRbac(req);
  if (rbac?.role === 'admin' && rbac.authenticated === true) return true;
  log.warn({ code: 'RBAC_DENIED', userId: rbac?.userId, role: rbac?.role }, '阈值写操作被拒绝');
  res.status(403).json({ ok: false, code: 'RBAC_DENIED', error: 'access denied' });
  return false;
}

function requireIdempotencyKey(req: Request, res: Response): string | null {
  const header = req.headers['idempotency-key'];
  const key = typeof header === 'string' ? header.trim() : '';
  if (key) return key;
  res.status(400).json({ ok: false, code: 'IDEMPOTENCY_KEY_REQUIRED', error: 'Idempotency-Key 必填' });
  return null;
}

function requirePort(res: Response): ThresholdPort | null {
  const port = getThresholdPort();
  if (port) return port;
  log.error({ code: 'THRESHOLD_PORT_NOT_WIRED', degraded: true }, '阈值端口未装配');
  res.status(503).json({ ok: false, code: 'THRESHOLD_PORT_NOT_WIRED', error: '阈值端口未装配', degraded: true });
  return null;
}

function respond<T>(res: Response, result: PortResult<T>): void {
  if (!result.ok) {
    res.status(result.status).json({
      ok: false,
      code: result.code,
      error: result.message,
      ...(result.value !== undefined ? { resolution: result.value } : {}),
      ...(result.status >= 500 ? { degraded: true } : {}),
    });
    return;
  }
  res.json({ ok: true, ...result.value });
}

function handle(handler: (req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      await handler(req, res);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      log.error({ err: message, degraded: true }, '阈值路由未预期失败');
      if (!res.headersSent) {
        res.status(503).json({ ok: false, code: 'THRESHOLD_STORE_UNAVAILABLE', error: message, degraded: true });
      }
    }
  };
}

router.post('/thresholds/proposals', handle(async (req, res) => {
  const identity = requireIdentity(req, res);
  if (!identity || !requireAdmin(req, res)) return;
  const idempotencyKey = requireIdempotencyKey(req, res);
  const port = requirePort(res);
  if (!idempotencyKey || !port) return;
  const body = req.body as Record<string, unknown>;
  const sourceType = sourceTypeValue(body.sourceType);
  if (!sourceType) {
    res.status(400).json({ ok: false, code: 'THRESHOLD_SOURCE_INVALID', error: 'sourceType 非法' });
    return;
  }
  const result = await port.createProposal({
    orgId: identity.orgId,
    sentinelId: stringValue(body.sentinelId),
    metricKey: stringValue(body.metricKey),
    period: stringValue(body.period),
    warning: numberValue(body.warning),
    critical: numberValue(body.critical),
    ...(body.enhance !== undefined ? { enhance: numberValue(body.enhance) } : {}),
    ...(body.unit !== undefined ? { unit: stringValue(body.unit) } : {}),
    sourceType,
    sourceId: stringValue(body.sourceId),
    defVersion: stringValue(body.defVersion),
    ...(body.reason !== undefined ? { reason: stringValue(body.reason) } : {}),
    actor: identity.actor,
    idempotencyKey,
  });
  respond(res, result);
}));

router.post('/thresholds/proposals/:id/approve', handle(async (req, res) => {
  const identity = requireIdentity(req, res);
  if (!identity || !requireAdmin(req, res)) return;
  const idempotencyKey = requireIdempotencyKey(req, res);
  const port = requirePort(res);
  if (!idempotencyKey || !port) return;
  const result = await port.approveProposal({
    orgId: identity.orgId,
    proposalId: Number(req.params.id),
    actor: identity.actor,
    idempotencyKey,
  });
  respond(res, result);
}));

router.post('/thresholds/:id/revoke', handle(async (req, res) => {
  const identity = requireIdentity(req, res);
  if (!identity || !requireAdmin(req, res)) return;
  const idempotencyKey = requireIdempotencyKey(req, res);
  const port = requirePort(res);
  if (!idempotencyKey || !port) return;
  const result = await port.revokeEffective({
    orgId: identity.orgId,
    effectiveId: Number(req.params.id),
    actor: identity.actor,
    reason: stringValue((req.body as Record<string, unknown>).reason),
    idempotencyKey,
  });
  respond(res, result);
}));

router.get('/thresholds/resolved', handle(async (req, res) => {
  const identity = requireIdentity(req, res);
  const port = requirePort(res);
  if (!identity || !port) return;
  const result = await port.resolve({
    orgId: identity.orgId,
    sentinelId: stringValue(req.query.sentinelId),
    period: stringValue(req.query.period),
  });
  if (!result.ok) {
    respond(res, result);
    return;
  }
  res.json({ ok: true, orgId: result.value.orgId, resolution: result.value });
}));

router.get('/thresholds/proposals', handle(async (req, res) => {
  const identity = requireIdentity(req, res);
  const port = requirePort(res);
  if (!identity || !port) return;
  const result = await port.listProposals({ orgId: identity.orgId });
  if (!result.ok) {
    respond(res, result);
    return;
  }
  res.json({ ok: true, orgId: identity.orgId, proposals: result.value });
}));

router.post('/thresholds/import-customer-file', handle(async (req, res) => {
  const identity = requireIdentity(req, res);
  if (!identity || !requireAdmin(req, res)) return;
  const idempotencyKey = requireIdempotencyKey(req, res);
  const port = requirePort(res);
  if (!idempotencyKey || !port) return;
  const result = await port.importCustomerFile({ orgId: identity.orgId, actor: identity.actor });
  respond(res, result);
}));

export default router;
