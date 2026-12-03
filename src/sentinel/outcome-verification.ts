import { createLogger } from '@synova/logger';

const log = createLogger('sentinel/outcome-verification');

export type OutcomeComparator = 'gte' | 'lte' | 'eq';
export type OutcomeVerdict = 'hit' | 'deviation' | 'reverse' | 'unknown';

export interface OutcomeExpectation {
  comparator: OutcomeComparator;
  target: number;
  tolerance: number;
}

export interface OutcomeBasis { value: number | null }
export interface OutcomeObserved { value: number | null }

export interface OutcomeComparison {
  delta: number | null;
  deltaPct: number | null;
}

export interface OutcomeVerdictResult {
  verdict: OutcomeVerdict;
  comparison: OutcomeComparison;
  gaps: string[];
}

export interface OutcomeVerification {
  verificationId: string;
  decisionRowId: string;
  orgId: string;
  verdict: OutcomeVerdict;
  metricId: string;
  period: string;
  expected: OutcomeExpectation & { metricId: string; period: string };
  basis: (OutcomeBasis & { metricId: string; period: string }) | null;
  observed: OutcomeObserved & {
    readingId: number | null;
    observedAt: string | null;
    evidenceRef: string | null;
  };
  comparison: OutcomeComparison;
  gaps: string[];
  alternativeExplanations: string[];
  verifiedBy: string;
  verifiedAt: string;
  attribution: 'not_established';
  computeVersion: 'outcome-verdict/v1';
}

interface OutcomeStore {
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
  ): Array<{ id: string; props?: Record<string, unknown> }>;
}

function assertFinite(value: number, field: string): void {
  if (!Number.isFinite(value)) throw new Error(`${field} must be finite（必须为有限数）`);
}

/**
 * @input 已校验的预期、可空基线与实际读数；缺失原因由调用方显式给出。
 * @output 确定性 hit/deviation/reverse/unknown、差值与缺口。
 * @degraded 不适用；缺失是 unknown 业务态，不补零、不伪装成功或失败。
 * @authority 只实现 outcome-verdict/v1，不判定因果、不调整阈值或目标。
 * @not-here 不读库、不取时钟、不生成回验 id。
 * @error 非有限数值输入抛出 Error，由 E4 校验层映射为 400。
 */
export function computeOutcomeVerdict(
  expected: OutcomeExpectation,
  basis: OutcomeBasis | null,
  observed: OutcomeObserved,
  initialGaps: readonly string[] = [],
): OutcomeVerdictResult {
  assertFinite(expected.target, 'expected.target');
  assertFinite(expected.tolerance, 'expected.tolerance');
  if (basis?.value !== null && basis?.value !== undefined) assertFinite(basis.value, 'basis.value');
  if (observed.value !== null) assertFinite(observed.value, 'observed.value');

  const gaps = [...initialGaps];
  if (basis?.value === null || basis?.value === undefined) {
    if (!gaps.includes('basis_missing')) gaps.push('basis_missing');
  }
  if (observed.value === null) {
    return { verdict: 'unknown', comparison: { delta: null, deltaPct: null }, gaps };
  }

  const actual = observed.value;
  const { target, tolerance, comparator } = expected;
  const delta = actual - target;
  const comparison = {
    delta,
    deltaPct: target !== 0 ? delta / Math.abs(target) * 100 : null,
  };
  const hit = comparator === 'gte'
    ? actual >= target - tolerance
    : comparator === 'lte'
      ? actual <= target + tolerance
      : Math.abs(actual - target) <= tolerance;
  if (hit) return { verdict: 'hit', comparison, gaps };

  let reverse = false;
  if (basis?.value !== null && basis?.value !== undefined) {
    if (comparator === 'gte') reverse = actual < basis.value;
    else if (comparator === 'lte') reverse = actual > basis.value;
    else reverse = Math.abs(actual - target) > Math.abs(basis.value - target);
  }
  return { verdict: reverse ? 'reverse' : 'deviation', comparison, gaps };
}

let verificationSeq = 0;

/**
 * @input 已判定回验所需的全部字段与注入时钟值。
 * @output 追加成功的④c行；verificationId 同刻按 epoch+六位序号可判定先后。
 * @degraded 不适用；createEdge 失败直接抛出，由组合根映射 VERIFICATION_WRITE_FAILED。
 * @authority 只追加记录型 OUTCOME_VERIFIED 边，不创建本体因果边。
 * @not-here 不计算判定、不读取系统时钟、不改写旧行。
 * @error 图存储异常原样抛出。
 */
export function recordOutcomeVerification(
  store: OutcomeStore,
  input: {
    goalId: string;
    decisionRowId: string;
    orgId: string;
    actorId: string;
    expected: OutcomeVerification['expected'];
    basis: OutcomeVerification['basis'];
    observed: OutcomeVerification['observed'];
    result: OutcomeVerdictResult;
    alternativeExplanations: string[];
    now: number;
    nowIso: string;
  },
): OutcomeVerification {
  verificationSeq += 1;
  const verification: OutcomeVerification = {
    verificationId: `verify-${input.now}-${String(verificationSeq).padStart(6, '0')}`,
    decisionRowId: input.decisionRowId,
    orgId: input.orgId,
    verdict: input.result.verdict,
    metricId: input.expected.metricId,
    period: input.expected.period,
    expected: input.expected,
    basis: input.basis,
    observed: input.observed,
    comparison: input.result.comparison,
    gaps: input.result.gaps,
    alternativeExplanations: input.alternativeExplanations,
    verifiedBy: input.actorId,
    verifiedAt: input.nowIso,
    attribution: 'not_established',
    computeVersion: 'outcome-verdict/v1',
  };
  store.createEdge('OUTCOME_VERIFIED', input.actorId, input.goalId, 1, {
    verification: JSON.stringify(verification),
  }, 'growth');
  return verification;
}

/**
 * @input 记录型边存储与 goalId。
 * @output 该目标的全部④c行；损坏行或查询失败进入 errors。
 * @degraded 部分行损坏时保留可读行并显式报错；查询失败不冒充空结果。
 * @authority 只读 OUTCOME_VERIFIED，不读取或推断因果边。
 * @not-here 不做租户授权（组合根逐行二次过滤）、不取最新行。
 * @error 异常汇入 errors，由组合根传播 degraded:true。
 */
export function listOutcomeVerifications(
  store: OutcomeStore,
  goalId: string,
  graph = 'growth',
): { rows: OutcomeVerification[]; errors: string[] } {
  const rows: OutcomeVerification[] = [];
  const errors: string[] = [];
  try {
    const edges = store.queryEdges('OUTCOME_VERIFIED', undefined, goalId, graph);
    for (const edge of edges) {
      const raw = edge.props?.verification;
      if (typeof raw !== 'string') {
        errors.push(`ROW_CORRUPT(edge=${edge.id}): 回验行缺失`);
        continue;
      }
      try {
        rows.push(JSON.parse(raw) as OutcomeVerification);
      } catch {
        errors.push(`ROW_CORRUPT(edge=${edge.id}): 回验行 JSON 损坏`);
      }
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    errors.push(`QUERY_FAILED(OUTCOME_VERIFIED): ${message}`);
  }
  if (errors.length > 0) log.warn({ goalId, errors }, '④c 回验读回降级');
  return { rows, errors };
}
