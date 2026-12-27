import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { createLogger } from '@synova/logger';
import type {
  ExperienceGoal,
  GoalAcceptanceContext,
  GoalDecisionInput,
  GoalDecisionRecord,
  GoalDecisionView,
  GoalExperience,
  GoalNavigationPort,
  GoalNavResult,
  GoalReading,
  GoalReadingInput,
  GoalReadingRecord,
  GoalRecallEntry,
  GoalVerification,
} from '../agent/goal-navigation-service';
import type { Clock } from '../services/clock';
import type {
  DecisionInput,
  DecisionLedgerRow,
  DecisionResult,
} from '../l4/decision-capture';
import type { DecisionLedgerReaderPort } from '../l4/decision-ledger-readback';
import {
  getMetricObservation,
  listMetricObservations,
  type MetricObservationRow,
} from '../sentinel/metric-observations-reader';
import {
  MetricObservationError,
  writeMetricObservation,
} from '../sentinel/metric-observations-writer';
import {
  computeOutcomeVerdict,
  listOutcomeVerifications,
  recordOutcomeVerification,
} from '../sentinel/outcome-verification';
import {
  goalContentVersionOf,
  isGoalContentVersion,
} from '../services/manager-acceptance/goal-content-version';

const log = createLogger('deploy/goal-navigation-port');
const GRAPH = 'growth';
const READING_LIMIT = 1000;

export interface GoalNavigationStore {
  queryNodesStrict(
    type: string,
    filters?: Record<string, unknown>,
    graph?: string,
  ): Array<{ id: string; type: string; props: Record<string, unknown> }>;
  createEdge(
    type: string,
    from: string,
    to: string,
    weight?: number,
    props?: Record<string, unknown>,
    graph?: string,
  ): string;
  queryEdges(
    type?: string,
    from?: string,
    to?: string,
    graph?: string,
  ): Array<{ id: string; type: string; from: string; to: string; weight: number; props: Record<string, unknown> }>;
}

type DecisionCapture = (graph?: string) => (decision: DecisionInput) => Promise<DecisionResult>;

export interface GoalNavigationPortDeps {
  store?: GoalNavigationStore;
  db: Database.Database;
  clock: Clock;
  decisionCapture?: DecisionCapture;
  ledgerReader?: DecisionLedgerReaderPort;
}

type Failure = Extract<GoalNavResult<unknown>, { ok: false }>;

function fail(code: string, message: string, httpStatus: number): Failure {
  log.warn({ code, httpStatus, message }, '目标导航端口请求失败');
  return { ok: false, code, message, httpStatus, errors: [message] };
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface ExperienceGoalProps extends Record<string, unknown> {
  goalId: string;
  orgId: string;
  title: string;
  status: string;
  priority: string;
  ownerDeptId: string;
  deadline: string;
  createdAt: string;
  metrics: Array<Record<string, unknown>>;
}

function isExperienceGoalShape(props: Record<string, unknown>): props is ExperienceGoalProps {
  return typeof props.goalId === 'string'
    && typeof props.orgId === 'string'
    && typeof props.title === 'string'
    && typeof props.status === 'string'
    && typeof props.priority === 'string'
    && typeof props.ownerDeptId === 'string'
    && typeof props.deadline === 'string'
    && typeof props.createdAt === 'string'
    && Array.isArray(props.metrics);
}

/**
 * #610：从 GOAL props 解析负责人接受只读上下文。
 *
 * - `responsibleUserId`: string trim 非空 → trim 值；缺失/空 → null
 * - `responsibleAssignmentVersion`: 合法非负整数 → 该值；否则 null
 * - `viewerIsResponsible`: 仅当验签 viewerUserId 与负责人相等且负责人版本合法时 true；其余 false。
 *   不得用 role / department / displayName / assignedTo 兜底。
 */
function acceptanceContextOf(
  props: Record<string, unknown>,
  viewerUserId: string | undefined,
): GoalAcceptanceContext {
  const rawResponsibleUserId = props.responsibleUserId;
  const responsibleUserId = typeof rawResponsibleUserId === 'string' && rawResponsibleUserId.trim().length > 0
    ? rawResponsibleUserId.trim()
    : null;
  const rawResponsibleVersion = props.responsibleAssignmentVersion;
  const responsibleAssignmentVersion = typeof rawResponsibleVersion === 'number'
    && Number.isInteger(rawResponsibleVersion)
    && rawResponsibleVersion >= 0
    ? rawResponsibleVersion
    : null;
  const viewerIsResponsible = responsibleUserId !== null
    && responsibleAssignmentVersion !== null
    && typeof viewerUserId === 'string'
    && viewerUserId.length > 0
    && viewerUserId === responsibleUserId;
  return { responsibleUserId, responsibleAssignmentVersion, viewerIsResponsible };
}

interface ExperienceGoalRead {
  goal: ExperienceGoal;
  acceptanceContext: GoalAcceptanceContext;
}

function readGoal(
  store: GoalNavigationStore | undefined,
  orgId: string,
  goalId: string,
  viewerUserId?: string,
): GoalNavResult<ExperienceGoalRead> {
  if (!store) return fail('GRAPH_UNAVAILABLE', '数据服务不可用', 503);
  let nodes: Array<{ props: Record<string, unknown> }>;
  try {
    nodes = store.queryNodesStrict('GOAL', { goalId }, GRAPH);
  } catch (err: unknown) {
    return fail('GRAPH_UNAVAILABLE', describeError(err), 503);
  }
  if (nodes.length === 0) return fail('GOAL_NOT_FOUND', 'goal not found', 404);
  const props = nodes[0]?.props;
  if (!props || !isExperienceGoalShape(props)) {
    return fail('GOAL_SHAPE_INVALID', '目标读模型必填字段缺失', 500);
  }
  if (props.orgId !== orgId) return fail('GOAL_NOT_FOUND', 'goal not found', 404);
  const goalContentVersion = goalContentVersionOf(props);
  if (!isGoalContentVersion(goalContentVersion)) {
    return fail('GOAL_SHAPE_INVALID', '目标内容版本非法', 500);
  }
  const goal: ExperienceGoal = {
    goalId: props.goalId,
    orgId: props.orgId,
    title: props.title,
    status: props.status,
    priority: props.priority,
    ownerDeptId: props.ownerDeptId,
    assignedTo: typeof props.assignedTo === 'string' ? props.assignedTo : null,
    deadline: props.deadline,
    createdAt: props.createdAt,
    metrics: props.metrics.map(metric => ({
      metricId: typeof metric.metricId === 'string' && metric.metricId.length > 0 ? metric.metricId : null,
      metricName: typeof metric.metricName === 'string' ? metric.metricName : '',
      unit: typeof metric.unit === 'string' ? metric.unit : '',
      targetValue: typeof metric.targetValue === 'number' ? metric.targetValue : 0,
      computeContractId: typeof metric.computeContractId === 'string' ? metric.computeContractId : null,
    })),
    goalContentVersion,
  };
  return {
    ok: true,
    data: {
      goal,
      acceptanceContext: acceptanceContextOf(props, viewerUserId),
    },
  };
}

function toReading(row: MetricObservationRow): GoalReading {
  return {
    readingId: row.id,
    metricId: row.metric_id,
    period: row.period,
    value: row.value,
    valueState: row.value === null ? 'missing' : 'observed',
    unit: row.unit,
    sourceType: row.source_type,
    observedAt: row.observed_at,
    evidenceRef: row.evidence_ref,
    degraded: row.degraded !== 0,
  };
}

function isDecisionKind(value: unknown): value is DecisionLedgerRow['decisionKind'] {
  return value === 'adjust_action' || value === 'adjust_target' || value === 'stop' || value === 'observe';
}

function hasGoalDecisionShape(row: DecisionLedgerRow): boolean {
  return typeof row.rowId === 'string'
    && isDecisionKind(row.decisionKind)
    && Array.isArray(row.actions)
    && row.expected !== undefined
    && typeof row.reviewAt === 'string';
}

function verificationOrder(a: GoalVerification, b: GoalVerification): number {
  const at = Date.parse(a.verifiedAt);
  const bt = Date.parse(b.verifiedAt);
  if (at !== bt) return at - bt;
  const match = /^verify-(\d+)-(\d+)$/;
  const am = match.exec(a.verificationId);
  const bm = match.exec(b.verificationId);
  if (am && bm) {
    const epochDifference = Number(am[1]) - Number(bm[1]);
    if (epochDifference !== 0) return epochDifference;
    return Number(am[2]) - Number(bm[2]);
  }
  return a.verificationId.localeCompare(b.verificationId);
}

function latestByDecision(verifications: readonly GoalVerification[]): Map<string, GoalVerification> {
  const latest = new Map<string, GoalVerification>();
  for (const verification of verifications) {
    const previous = latest.get(verification.decisionRowId);
    if (!previous || verificationOrder(verification, previous) > 0) {
      latest.set(verification.decisionRowId, verification);
    }
  }
  return latest;
}

function toDecisionView(
  row: DecisionLedgerRow,
  edgeId: string,
  latest: GoalVerification | undefined,
  now: number,
): GoalDecisionView {
  const gaps = row.basis === undefined ? ['basis_missing'] : [];
  const reviewAt = row.reviewAt ?? '';
  return {
    rowId: row.rowId,
    edgeId,
    decidedAt: row.at,
    decidedBy: row.who,
    decisionKind: row.decisionKind ?? 'observe',
    actions: row.actions ?? [],
    expected: row.expected ?? { metricId: '', period: '', comparator: 'eq', target: 0, tolerance: 0 },
    ...(row.basis !== undefined ? { basis: row.basis } : {}),
    reviewAt,
    status: latest ? 'verified' : now > Date.parse(reviewAt) ? 'overdue' : 'pending_review',
    gaps,
    ...(latest ? { latestVerification: { verificationId: latest.verificationId, verdict: latest.verdict } } : {}),
  };
}

function recallSummary(
  decision: GoalDecisionView,
  verification: GoalVerification,
  goal: ExperienceGoal,
): string {
  const verdictText = { hit: '命中', deviation: '偏离', reverse: '反向', unknown: '未知' }[verification.verdict];
  const unit = goal.metrics.find(metric => metric.metricId === verification.metricId)?.unit ?? '';
  const actual = verification.observed.value === null ? '缺失' : String(verification.observed.value);
  return `${decision.decidedAt.slice(0, 10)} ${decision.decisionKind} → ${verdictText}；`
    + `预期 ${decision.expected.comparator} ${decision.expected.target}${unit}@${decision.expected.period}；实际 ${actual}`;
}

function buildRecall(
  decisions: readonly GoalDecisionView[],
  latest: ReadonlyMap<string, GoalVerification>,
  goal: ExperienceGoal,
): GoalExperience['recall'] {
  const recall: GoalExperience['recall'] = { positive: [], negative: [], counterExamples: [] };
  for (const decision of decisions) {
    const verification = latest.get(decision.rowId);
    if (!verification || verification.verdict === 'unknown') continue;
    const entry: GoalRecallEntry = {
      decisionRowId: decision.rowId,
      verificationId: verification.verificationId,
      summary: recallSummary(decision, verification, goal),
    };
    if (verification.verdict === 'hit') recall.positive.push(entry);
    else {
      recall.negative.push(entry);
      if (verification.verdict === 'reverse') recall.counterExamples.push(entry);
    }
  }
  const sortEntries = (a: GoalRecallEntry, b: GoalRecallEntry): number => {
    const av = latest.get(a.decisionRowId);
    const bv = latest.get(b.decisionRowId);
    if (!av || !bv) return 0;
    const byTime = Date.parse(bv.verifiedAt) - Date.parse(av.verifiedAt);
    return byTime !== 0 ? byTime : bv.verificationId.localeCompare(av.verificationId);
  };
  recall.positive.sort(sortEntries);
  recall.negative.sort(sortEntries);
  recall.counterExamples.sort(sortEntries);
  return recall;
}

function validateDecision(goal: ExperienceGoal, decision: GoalDecisionInput, now: number): Failure | null {
  if (!decision || typeof decision !== 'object') return fail('VALIDATION_ERROR', '决定请求体必填', 400);
  if (!isDecisionKind(decision.decisionKind)) return fail('VALIDATION_ERROR', 'decisionKind 非法', 400);
  if (!Array.isArray(decision.actions) || decision.actions.length === 0
    || decision.actions.some(action => typeof action?.text !== 'string' || action.text.trim() === ''
      || typeof action?.owner !== 'string' || action.owner.trim() === '')) {
    return fail('ACTIONS_REQUIRED', '至少一条行动，且 text/owner 非空', 400);
  }
  if (goal.metrics.length === 0 || goal.metrics.every(metric => metric.metricId === null)) {
    return fail('METRIC_IDENTITY_MISSING', '该目标未绑定指标身份', 400);
  }
  const expected = decision.expected;
  if (!expected || typeof expected !== 'object') return fail('EXPECTATION_INVALID', 'expected 必填', 400);
  if (!goal.metrics.some(metric => metric.metricId === expected.metricId)) {
    return fail('METRIC_NOT_ON_GOAL', 'expected.metricId 不在目标上', 400);
  }
  if (typeof expected.period !== 'string' || expected.period.trim() === ''
    || !['gte', 'lte', 'eq'].includes(expected.comparator)
    || typeof expected.target !== 'number' || !Number.isFinite(expected.target)
    || typeof expected.tolerance !== 'number' || !Number.isFinite(expected.tolerance)
    || expected.tolerance < 0) {
    return fail('EXPECTATION_INVALID', '预期期间、比较方式、目标值或容差非法', 400);
  }
  if (decision.basis !== undefined
    && (typeof decision.basis.value !== 'number' && decision.basis.value !== null
      || typeof decision.basis.value === 'number' && !Number.isFinite(decision.basis.value))) {
    return fail('EXPECTATION_INVALID', 'basis.value 必须为有限数或 null', 400);
  }
  const reviewAt = Date.parse(decision.reviewAt);
  if (!Number.isFinite(reviewAt) || reviewAt <= now) {
    return fail('WINDOW_INVALID', 'reviewAt 必须可解析且晚于当前时刻', 400);
  }
  if (typeof decision.reason !== 'string' || decision.reason.trim() === '') {
    return fail('VALIDATION_ERROR', 'reason 必填且非空', 400);
  }
  return null;
}

function validateReading(goal: ExperienceGoal, reading: GoalReadingInput, now: number): Failure | null {
  if (!reading || typeof reading !== 'object') return fail('VALIDATION_ERROR', '读数请求体必填', 400);
  if (goal.metrics.length === 0 || goal.metrics.every(metric => metric.metricId === null)) {
    return fail('METRIC_IDENTITY_MISSING', '该目标未绑定指标身份', 400);
  }
  if (!goal.metrics.some(metric => metric.metricId === reading.metricId)) {
    return fail('METRIC_NOT_ON_GOAL', 'metricId 不在目标上', 400);
  }
  if (typeof reading.period !== 'string' || reading.period.trim() === '') {
    return fail('VALIDATION_ERROR', 'period 必填且非空', 400);
  }
  if (reading.value !== null && (typeof reading.value !== 'number' || !Number.isFinite(reading.value))) {
    return fail('VALIDATION_ERROR', 'value 必须为有限数或 null', 400);
  }
  const observedAt = Date.parse(reading.observedAt);
  if (!Number.isFinite(observedAt) || observedAt > now + 5 * 60 * 1000) {
    return fail('WINDOW_INVALID', 'observedAt 不可解析或晚于当前时刻五分钟以上', 400);
  }
  if (typeof reading.evidenceRef !== 'string' || reading.evidenceRef.trim() === '') {
    return fail('EVIDENCE_REQUIRED', 'evidenceRef 必填且非空', 400);
  }
  return null;
}

/**
 * @input 真图存储、④a数据库、注入时钟及既有④b读写端口。
 * @output E1–E4 的 L2 进程端口；所有业务失败均为带 HTTP 映射的显式结果。
 * @degraded E1 分读数/决定/回验返回 errors，写路径失败绝不返回成功。
 * @authority ④b只经既有 captureDecision 工厂，④c只追加记录型边。
 * @not-here 不持系统时钟、不直写路由、不定义③服务化语义、不改阈值。
 * @error 严格目标读取失败为 GRAPH_UNAVAILABLE，非法输入为对应 400/409。
 */
export function createGoalNavigationPort(deps: GoalNavigationPortDeps): GoalNavigationPort {
  return {
    now: () => deps.clock.now(),
    nowIso: () => deps.clock.nowIso(),

    async readExperience({ orgId, goalId, viewerUserId }) {
      const goalResult = readGoal(deps.store, orgId, goalId, viewerUserId);
      if (!goalResult.ok) return goalResult;
      const { goal, acceptanceContext } = goalResult.data;
      const errors: string[] = [];
      let readings: GoalReading[] = [];
      const latestByMetric: GoalExperience['evidence']['latestByMetric'] = {};

      try {
        for (const metric of goal.metrics) {
          if (metric.metricId === null) continue;
          const rows = listMetricObservations(deps.db, {
            orgId, objectId: goalId, metricId: metric.metricId, limit: READING_LIMIT,
          });
          readings.push(...rows.map(toReading));
        }
        readings.sort((a, b) => b.period.localeCompare(a.period));
        for (const reading of readings) {
          if (!latestByMetric[reading.metricId]) {
            latestByMetric[reading.metricId] = { period: reading.period, value: reading.value };
          }
        }
      } catch (err: unknown) {
        readings = [];
        errors.push(`READINGS_READ_FAILED: ${describeError(err)}`);
      }

      const decisionEntries: Array<{ edgeId: string; row: DecisionLedgerRow }> = [];
      try {
        if (!deps.ledgerReader) throw new Error('决策读端口未装配');
        const result = deps.ledgerReader(GRAPH)({ nodeId: goalId });
        decisionEntries.push(...result.entries);
        for (const error of result.errors ?? []) errors.push(`DECISIONS_READ_FAILED: ${error}`);
      } catch (err: unknown) {
        errors.push(`DECISIONS_READ_FAILED: ${describeError(err)}`);
      }

      const rows: DecisionLedgerRow[] = [];
      for (const entry of decisionEntries) {
        if (entry.row.orgId !== orgId) {
          errors.push(`TENANT_MISMATCH_DROPPED:${entry.row.rowId}`);
          continue;
        }
        if (!hasGoalDecisionShape(entry.row)) {
          errors.push(`DECISIONS_READ_FAILED: ROW_SHAPE_INVALID:${entry.row.rowId}`);
          continue;
        }
        rows.push(entry.row);
      }
      const edgeByRowId = new Map(decisionEntries.map(entry => [entry.row.rowId, entry.edgeId]));

      let verifications: GoalVerification[] = [];
      if (deps.store) {
        const outcome = listOutcomeVerifications(deps.store, goalId, GRAPH);
        for (const error of outcome.errors) errors.push(`VERIFICATIONS_READ_FAILED: ${error}`);
        for (const verification of outcome.rows) {
          if (verification.orgId !== orgId) {
            errors.push(`TENANT_MISMATCH_DROPPED:${verification.verificationId}`);
            continue;
          }
          verifications.push(verification);
        }
      }
      verifications.sort((a, b) => verificationOrder(b, a));
      const latest = latestByDecision(verifications);
      const decisions = rows.map(row => toDecisionView(
        row, edgeByRowId.get(row.rowId) ?? '', latest.get(row.rowId), deps.clock.now(),
      ));
      const recall = buildRecall(decisions, latest, goal);

      const missingLinks: string[] = [];
      if (goal.metrics.some(metric => metric.metricId === null)) missingLinks.push('metric_identity');
      for (const decision of decisions) {
        const key = `${decision.expected.metricId}@${decision.expected.period}`;
        if (!readings.some(reading => `${reading.metricId}@${reading.period}` === key)
          && !missingLinks.includes(`reading:${key}`)) {
          missingLinks.push(`reading:${key}`);
        }
      }
      if (decisions.length === 0) {
        for (const metric of goal.metrics) {
          if (metric.metricId !== null && !readings.some(reading => reading.metricId === metric.metricId)) {
            missingLinks.push(`reading:${metric.metricId}@any`);
          }
        }
      }
      missingLinks.push('sentinel_binding_not_wired', 'goal_decomposition_not_wired');

      return {
        ok: true,
        degraded: errors.length > 0,
        errors,
        data: {
          goal,
          evidence: { asOf: deps.clock.nowIso(), readings, latestByMetric },
          decisions,
          verifications,
          recall,
          missingLinks,
          notes: ['reference_replayable_causality_not_established', 'no_threshold_or_cycle_change'],
          acceptanceContext,
        },
      };
    },

    async recordDecision({ orgId, goalId, actor, decision }) {
      const goalResult = readGoal(deps.store, orgId, goalId);
      if (!goalResult.ok) return goalResult;
      const invalid = validateDecision(goalResult.data.goal, decision, deps.clock.now());
      if (invalid) return invalid;
      if (!deps.decisionCapture) return fail('DECISION_WRITE_FAILED', '决策写端口未装配', 503);
      const ref = `goal-decision:${goalId}:${deps.clock.now()}:${Math.random().toString(36).slice(2, 10)}`;
      const result = await deps.decisionCapture(GRAPH)({
        nodeId: goalId,
        userId: actor.userId,
        role: actor.role,
        action: 'confirmed',
        reason: decision.reason,
        context: { orgId, goalId, summary: decision.reason },
        output: { kind: 'goal-decision', ref },
        goalId,
        orgId,
        decisionKind: decision.decisionKind,
        actions: decision.actions,
        expected: decision.expected,
        ...(decision.basis !== undefined ? { basis: decision.basis } : {}),
        reviewAt: decision.reviewAt,
      });
      if (!result.recorded || !result.row) {
        if (result.silentModification === true) {
          return fail('DECISION_SILENT_MODIFICATION_REJECTED', result.error ?? '静默修改拒绝', 409);
        }
        return fail('DECISION_WRITE_FAILED', result.error ?? '决定未落账', 503);
      }
      const view = toDecisionView(result.row, result.edgeId ?? '', undefined, deps.clock.now());
      const data: GoalDecisionRecord = {
        rowId: result.row.rowId,
        edgeId: result.edgeId ?? '',
        decision: view,
      };
      return { ok: true, data };
    },

    async recordReading({ orgId, goalId, actor, reading }) {
      const goalResult = readGoal(deps.store, orgId, goalId);
      if (!goalResult.ok) return goalResult;
      const invalid = validateReading(goalResult.data.goal, reading, deps.clock.now());
      if (invalid) return invalid;
      try {
        // object_id=goalId；period 来自人工输入；source_type=manual；null 表示确认缺失。
        const written = writeMetricObservation(deps.db, {
          orgId,
          objectId: goalId,
          metricId: reading.metricId,
          period: reading.period,
          value: reading.value,
          unit: reading.unit,
          sourceType: 'manual',
          sourceId: `manual:${actor.userId}`,
          evidenceRef: reading.evidenceRef,
          observedAt: reading.observedAt,
          runId: `manual-${randomUUID()}`,
          defVersion: 'manual/v1',
        });
        const row = getMetricObservation(deps.db, {
          orgId, objectId: goalId, metricId: reading.metricId, period: reading.period,
        });
        if (!row) return fail('READING_WRITE_FAILED', '读数写入后读回失败', 503);
        const data: GoalReadingRecord = { ...written, reading: toReading(row) };
        return { ok: true, data };
      } catch (err: unknown) {
        if (err instanceof MetricObservationError && err.code === 'VALIDATION') {
          return fail('VALIDATION_ERROR', err.message, 400);
        }
        return fail('READING_WRITE_FAILED', describeError(err), 503);
      }
    },

    async verifyDecision({ orgId, goalId, rowId, actor, explanation }) {
      const goalResult = readGoal(deps.store, orgId, goalId);
      if (!goalResult.ok) return goalResult;
      if (!Array.isArray(explanation) || explanation.length === 0
        || explanation.some(item => typeof item !== 'string' || item.trim() === '')) {
        return fail('VALIDATION_ERROR', 'alternativeExplanations 至少一条非空字符串', 400);
      }
      if (!deps.ledgerReader) return fail('VERIFICATION_WRITE_FAILED', '决策读端口未装配', 503);
      let decision: DecisionLedgerRow | undefined;
      try {
        const result = deps.ledgerReader(GRAPH)({ nodeId: goalId });
        if (!result.ok) return fail('VERIFICATION_WRITE_FAILED', (result.errors ?? ['决策读回失败']).join('; '), 503);
        decision = result.entries.find(entry => entry.row.rowId === rowId && entry.row.orgId === orgId)?.row;
      } catch (err: unknown) {
        return fail('VERIFICATION_WRITE_FAILED', describeError(err), 503);
      }
      if (!decision) return fail('DECISION_ROW_NOT_FOUND', 'decision row not found', 404);
      if (!decision.expected) return fail('EXPECTATION_INVALID', '决策行缺 expected', 400);
      const reviewAt = Date.parse(decision.reviewAt ?? '');
      if (!Number.isFinite(reviewAt)) return fail('WINDOW_INVALID', '决策行 reviewAt 非法', 400);
      if (deps.clock.now() < reviewAt) return fail('WINDOW_NOT_REACHED', '未到观察窗口', 409);

      let observed: GoalVerification['observed'];
      const gaps: string[] = [];
      try {
        const reading = getMetricObservation(deps.db, {
          orgId,
          objectId: goalId,
          metricId: decision.expected.metricId,
          period: decision.expected.period,
        });
        if (!reading) {
          observed = { value: null, readingId: null, observedAt: null, evidenceRef: null };
          gaps.push('no_reading');
        } else {
          observed = {
            value: reading.value,
            readingId: reading.id,
            observedAt: reading.observed_at,
            evidenceRef: reading.evidence_ref,
          };
          if (reading.value === null) gaps.push('value_missing');
        }
      } catch (err: unknown) {
        return fail('VERIFICATION_WRITE_FAILED', describeError(err), 503);
      }

      try {
        const result = computeOutcomeVerdict(
          decision.expected,
          decision.basis ?? null,
          observed,
          gaps,
        );
        if (!deps.store) return fail('GRAPH_UNAVAILABLE', '数据服务不可用', 503);
        const verification = recordOutcomeVerification(deps.store, {
          goalId,
          decisionRowId: rowId,
          orgId,
          actorId: actor.userId,
          expected: decision.expected,
          basis: decision.basis ?? null,
          observed,
          result,
          alternativeExplanations: explanation,
          now: deps.clock.now(),
          nowIso: deps.clock.nowIso(),
        });
        return { ok: true, data: verification };
      } catch (err: unknown) {
        if (err instanceof Error && err.message.includes('finite')) {
          return fail('EXPECTATION_INVALID', err.message, 400);
        }
        return fail('VERIFICATION_WRITE_FAILED', describeError(err), 503);
      }
    },
  };
}
