export type GoalDecisionKind = 'adjust_action' | 'adjust_target' | 'stop' | 'observe';
export type GoalComparator = 'gte' | 'lte' | 'eq';
export type GoalVerdict = 'hit' | 'deviation' | 'reverse' | 'unknown';

export interface GoalAction {
  text: string;
  owner: string;
  dueAt?: string | null;
}

export interface GoalExpectation {
  metricId: string;
  period: string;
  comparator: GoalComparator;
  target: number;
  tolerance: number;
}

export interface GoalBasis {
  metricId: string;
  period: string;
  value: number | null;
}

export interface GoalDecisionInput {
  decisionKind: GoalDecisionKind;
  actions: GoalAction[];
  expected: GoalExpectation;
  basis?: GoalBasis;
  reviewAt: string;
  reason: string;
}

export interface GoalReadingInput {
  metricId: string;
  period: string;
  value: number | null;
  unit?: string;
  observedAt: string;
  evidenceRef: string;
}

export interface GoalExperienceMetric {
  metricId: string | null;
  metricName: string;
  unit: string;
  targetValue: number;
  computeContractId: string | null;
}

export interface ExperienceGoal {
  goalId: string;
  orgId: string;
  title: string;
  status: string;
  priority: string;
  ownerDeptId: string;
  assignedTo: string | null;
  deadline: string;
  createdAt: string;
  metrics: GoalExperienceMetric[];
  /** Synova 权威 goalContentVersion V1（`gcv_…`，见 services/manager-acceptance）。 */
  goalContentVersion: string;
}

export interface GoalReading {
  readingId: number;
  metricId: string;
  period: string;
  value: number | null;
  valueState: 'observed' | 'missing';
  unit: string | null;
  sourceType: string;
  observedAt: string;
  evidenceRef: string | null;
  degraded: boolean;
}

export interface LatestVerification {
  verificationId: string;
  verdict: GoalVerdict;
}

export interface GoalDecisionView {
  rowId: string;
  edgeId: string;
  decidedAt: string;
  decidedBy: string;
  decisionKind: GoalDecisionKind;
  actions: GoalAction[];
  expected: GoalExpectation;
  basis?: GoalBasis;
  reviewAt: string;
  status: 'pending_review' | 'verified' | 'overdue';
  gaps: string[];
  latestVerification?: LatestVerification;
}

export interface GoalVerification {
  verificationId: string;
  decisionRowId: string;
  orgId: string;
  verdict: GoalVerdict;
  metricId: string;
  period: string;
  expected: GoalExpectation;
  basis: GoalBasis | null;
  observed: {
    value: number | null;
    readingId: number | null;
    observedAt: string | null;
    evidenceRef: string | null;
  };
  comparison: { delta: number | null; deltaPct: number | null };
  gaps: string[];
  alternativeExplanations: string[];
  verifiedBy: string;
  verifiedAt: string;
  attribution: 'not_established';
  computeVersion: 'outcome-verdict/v1';
}

export interface GoalRecallEntry {
  decisionRowId: string;
  verificationId: string;
  summary: string;
}

/**
 * #610 负责人接受只读上下文：COS 右栏「负责人接受」UI 的能力提示。
 *
 * - `responsibleUserId`: GOAL props.responsibleUserId（trim 非空后的值）；缺失/空 → null
 * - `responsibleAssignmentVersion`: 合法非负整数；缺失/非法 → null
 * - `viewerIsResponsible`: 仅当验签 caller 与当前负责人相同且负责人版本合法时 true。
 *   这是只读提示，不是写授权；真正的 ManagerAcceptance 授权仍只在服务层。
 */
export interface GoalAcceptanceContext {
  responsibleUserId: string | null;
  responsibleAssignmentVersion: number | null;
  viewerIsResponsible: boolean;
}

export interface GoalExperience {
  goal: ExperienceGoal;
  evidence: {
    asOf: string;
    readings: GoalReading[];
    latestByMetric: Record<string, { period: string; value: number | null }>;
  };
  decisions: GoalDecisionView[];
  verifications: GoalVerification[];
  recall: {
    positive: GoalRecallEntry[];
    negative: GoalRecallEntry[];
    counterExamples: GoalRecallEntry[];
  };
  missingLinks: string[];
  notes: string[];
  /** #610 负责人接受只读上下文（成功读取的响应中始终存在）。 */
  acceptanceContext: GoalAcceptanceContext;
}

export interface GoalDecisionRecord {
  rowId: string;
  edgeId: string;
  decision: GoalDecisionView;
}

export interface GoalReadingRecord {
  written: boolean;
  duplicate: boolean;
  reading: GoalReading;
}

export type GoalNavResult<T> =
  | { ok: true; data: T; degraded?: boolean; errors?: string[] }
  | { ok: false; code: string; message: string; httpStatus: number; errors?: string[] };

export interface GoalNavigationPort {
  now(): number;
  nowIso(): string;
  readExperience(input: {
    orgId: string;
    goalId: string;
    /** 验签 caller 的 userId（req.auth.sub / rbac.userId）；只用于只读 viewerIsResponsible 提示。 */
    viewerUserId?: string;
  }): Promise<GoalNavResult<GoalExperience>>;
  recordDecision(input: {
    orgId: string;
    goalId: string;
    actor: { userId: string; role: string };
    decision: GoalDecisionInput;
  }): Promise<GoalNavResult<GoalDecisionRecord>>;
  recordReading(input: {
    orgId: string;
    goalId: string;
    actor: { userId: string };
    reading: GoalReadingInput;
  }): Promise<GoalNavResult<GoalReadingRecord>>;
  verifyDecision(input: {
    orgId: string;
    goalId: string;
    rowId: string;
    actor: { userId: string };
    explanation: string[];
  }): Promise<GoalNavResult<GoalVerification>>;
}

let goalNavigationPort: GoalNavigationPort | null = null;

export function setGoalNavigationPort(port: GoalNavigationPort): void {
  goalNavigationPort = port;
}

export function getGoalNavigationPort(): GoalNavigationPort | null {
  return goalNavigationPort;
}
