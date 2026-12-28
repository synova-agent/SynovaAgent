/**
 * routes/import.ts — 数据导入 API (D231)
 *
 * POST /api/import/csv — 接收 CSV 内容 → CsvImportConnector → GraphStore
 * JWT 认证保护。
 *
 * V5-2 租户归属：租户只从验签身份（resolveRequestOrgId：身份优先，实例配置兜底）解析；
 * body/query 的 orgId 只作一致性声明，冲突 ⇒ 403 fail-closed，绝不作为写入租户。
 *
 * 降级: CsvImportConnector 不可用 → 500 + degraded
 */
import { Router, type Request, type Response } from 'express';
import { createLogger } from '@synova/logger';
import { jwtAuthMiddleware, resolveRequestOrgId, type JwtPayload } from '../middleware/auth';
import { CsvImportConnector, type GraphBridgeLike } from '../connectors/csv-import';
import { loadConfig } from '../config';

const log = createLogger('routes/import');
const router = Router();

let graphBridge: GraphBridgeLike | null = null;

export function setGraphBridge(bridge: GraphBridgeLike): void {
  graphBridge = bridge;
}

/** 允许的 body 字段（content 必填；orgId 仅作一致性声明） */
const ALLOWED_BODY_FIELDS = new Set(['content', 'orgId']);
const ORG_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,63}$/;

router.post('/api/import/csv', jwtAuthMiddleware, async (req: Request, res: Response) => {
  try {
    if (!graphBridge) {
      return res.status(500).json({ ok: false, error: 'GraphStore not ready', degraded: true });
    }
    const rawBody: unknown = req.body;
    if (typeof rawBody !== 'object' || rawBody === null || Array.isArray(rawBody)) {
      return res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'body 必须是对象' });
    }
    const body = rawBody as Record<string, unknown>;
    const unknownFields = Object.keys(body).filter((key) => !ALLOWED_BODY_FIELDS.has(key));
    if (unknownFields.length > 0) {
      return res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: '存在未知字段', fields: unknownFields });
    }
    const { content } = body;
    if (!content || typeof content !== 'string') {
      return res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'content 必填' });
    }

    // 租户来自身份（请求值只作声明）：校验 body.orgId 与 query.orgId 的形状与一致性。
    const declaredBody = body.orgId;
    if (declaredBody !== undefined && (typeof declaredBody !== 'string' || !ORG_ID_PATTERN.test(declaredBody))) {
      return res.status(400).json({ ok: false, code: 'INVALID_ORG_ID', message: 'orgId 形态不合法' });
    }
    const declaredQuery = req.query.orgId;
    if (declaredQuery !== undefined && (typeof declaredQuery !== 'string' || !ORG_ID_PATTERN.test(declaredQuery))) {
      return res.status(400).json({ ok: false, code: 'INVALID_ORG_ID', message: 'orgId 形态不合法' });
    }
    let orgId: string | undefined;
    for (const declared of [declaredBody, declaredQuery]) {
      if (declared === undefined || declared === '') continue;
      const requestOrg = resolveRequestOrgId(
        req as Request & { auth?: JwtPayload },
        declared,
        loadConfig().orgId,
      );
      if (!requestOrg.ok) {
        log.warn(
          { code: requestOrg.code, reason: requestOrg.reason, path: req.path },
          '安全判据: 被拒绝 — 声明 orgId 与组织来源不一致（HTTP 403 fail-closed）',
        );
        return res.status(403).json({ ok: false, code: requestOrg.code, reason: requestOrg.reason });
      }
      orgId = requestOrg.orgId;
    }
    if (orgId === undefined) {
      const requestOrg = resolveRequestOrgId(
        req as Request & { auth?: JwtPayload },
        undefined,
        loadConfig().orgId,
      );
      if (!requestOrg.ok) {
        return res.status(403).json({ ok: false, code: requestOrg.code, reason: requestOrg.reason });
      }
      orgId = requestOrg.orgId;
    }

    const connector = new CsvImportConnector(graphBridge, 'enterprise', orgId);
    const result = connector.importData(content);

    log.info({ imported: result.imported, warnings: result.warnings.length, orgId }, 'CSV 导入完成');
    res.json({ ok: true, imported: result.imported, warnings: result.warnings, degraded: result.degraded });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error({ err: msg }, 'CSV 导入异常');
    res.status(500).json({ ok: false, error: msg, degraded: true });
  }
});

export default router;
