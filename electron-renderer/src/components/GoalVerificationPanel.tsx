import React, { useEffect, useState } from 'react';
import { systemClock, type Clock } from '../lib/clock';
import type {
  GoalApiResult,
  GoalDecision,
  GoalMetric,
  GoalRecallEntry,
  GoalVerification,
  GoalVerdict,
} from '../lib/goal-experience';

export interface VerificationWindow {
  enabled: boolean;
  reason: string | null;
}

export function canVerifyDecision(decision: Pick<GoalDecision, 'reviewAt'>, now: number): VerificationWindow {
  const reviewAt = Date.parse(decision.reviewAt);
  if (!Number.isFinite(reviewAt)) return { enabled: false, reason: '回验时间无效' };
  if (now < reviewAt) return { enabled: false, reason: `未到回验窗口（reviewAt: ${decision.reviewAt}）` };
  return { enabled: true, reason: null };
}

export const verdictLabels: Record<GoalVerdict, string> = {
  hit: '命中',
  deviation: '偏离预期',
  reverse: '反向',
  unknown: '无法判定',
};

const decisionKindLabels: Record<GoalDecision['decisionKind'], string> = {
  adjust_action: '调整行动',
  adjust_target: '调整目标',
  stop: '停止',
  observe: '继续观察',
};

const statusLabels: Record<GoalDecision['status'], string> = {
  pending_review: '待回看',
  verified: '已回验',
  overdue: '已到回验窗口',
};

const comparatorLabels: Record<GoalDecision['expected']['comparator'], string> = {
  gte: '≥',
  lte: '≤',
  eq: '=',
};

function metricName(metrics: GoalMetric[], metricId: string): string {
  return metrics.find((metric) => metric.metricId === metricId)?.metricName ?? '未绑定指标名称';
}

function gapText(gap: string): string {
  if (gap === 'no_reading') return '本期无读数';
  if (gap === 'value_missing') return '读数值缺失';
  if (gap === 'basis_missing') return '依据读数缺失';
  return gap;
}

interface VerificationCardProps {
  verification: GoalVerification;
  metrics: GoalMetric[];
}

const VerificationCard: React.FC<VerificationCardProps> = ({ verification, metrics }) => (
  <article className="dsh-event" data-testid={`goal-verification-${verification.verificationId}`} data-verdict={verification.verdict}>
    <strong>回验结果：{verdictLabels[verification.verdict]}</strong>
    <div>期间：{verification.period}；指标：{metricName(metrics, verification.metricId)}</div>
    <div>
      预期 {comparatorLabels[verification.expected.comparator]} {verification.expected.target}（容差 {verification.expected.tolerance}）；
      实际 {verification.observed.value === null ? '本期无读数或已登记缺失' : verification.observed.value}
    </div>
    <div data-testid={`goal-verification-delta-${verification.verificationId}`}>
      差值：{verification.comparison.delta === null ? '无法计算' : verification.comparison.delta}；
      差值百分比：{verification.comparison.deltaPct === null ? '无法计算' : `${verification.comparison.deltaPct}%`}
    </div>
    <div>缺口：{verification.gaps.length === 0 ? '暂无缺口' : verification.gaps.map(gapText).join('、')}</div>
    <div>替代解释：{verification.alternativeExplanations.length === 0 ? '暂无' : verification.alternativeExplanations.join('；')}</div>
    {verification.attribution === 'not_established' ? <div><strong>引用可回放 ≠ 因果</strong>，本次回验不构成因果结论。</div> : null}
  </article>
);

interface DecisionVerificationCardProps {
  decision: GoalDecision;
  verifications: GoalVerification[];
  metrics: GoalMetric[];
  now: number;
  onVerify: (rowId: string, alternativeExplanations: string[]) => Promise<GoalApiResult<GoalVerification>>;
}

const DecisionVerificationCard: React.FC<DecisionVerificationCardProps> = ({
  decision,
  verifications,
  metrics,
  now,
  onVerify,
}) => {
  const [explanation, setExplanation] = useState('');
  const [pending, setPending] = useState(false);
  const [validation, setValidation] = useState<string | null>(null);
  const [result, setResult] = useState<GoalApiResult<GoalVerification> | null>(null);
  const window = canVerifyDecision(decision, now);
  const related = verifications
    .filter((verification) => verification.decisionRowId === decision.rowId)
    .sort((left, right) => right.verifiedAt.localeCompare(left.verifiedAt));

  const submit = async (): Promise<void> => {
    if (pending || !window.enabled) return;
    if (!explanation.trim()) {
      setValidation('请至少填写一条替代解释');
      return;
    }
    setValidation(null);
    setPending(true);
    const nextResult = await onVerify(decision.rowId, [explanation.trim()]);
    setResult(nextResult);
    setPending(false);
  };

  return (
    <article className="dsh-event" data-testid={`goal-decision-${decision.rowId}`}>
      <strong>{decisionKindLabels[decision.decisionKind]}</strong>
      <div>决定编号：{decision.rowId}</div>
      <div>决定时间：{decision.decidedAt}；状态：{statusLabels[decision.status]}</div>
      {decision.actions.map((action, index) => (
        <div key={`${action.text}-${index}`}>行动：{action.text}；负责人：{action.owner}{action.dueAt ? `；截止：${action.dueAt}` : ''}</div>
      ))}
      <div data-testid={`goal-decision-expected-${decision.rowId}`}>
        预期：{metricName(metrics, decision.expected.metricId)} / {decision.expected.period} /
        {comparatorLabels[decision.expected.comparator]} {decision.expected.target} / 容差 {decision.expected.tolerance}
      </div>
      <div>
        依据：{decision.basis ? `${decision.basis.period} / ${decision.basis.value === null ? '已登记缺失' : decision.basis.value}` : '依据读数缺失'}
      </div>
      <div>复审时间：{decision.reviewAt}；缺口：{decision.gaps.length === 0 ? '暂无' : decision.gaps.map(gapText).join('、')}</div>

      <label className="dsh-input-label" htmlFor={`goal-explanation-${decision.rowId}`}>替代解释（必填）</label>
      <textarea id={`goal-explanation-${decision.rowId}`} className="dsh-input" rows={2} value={explanation}
        onChange={(event) => setExplanation(event.target.value)} />
      {window.reason ? <div className="dsh-status" data-testid={`goal-window-${decision.rowId}`}>{window.reason}</div> : null}
      {validation ? <div className="dsh-input-error" role="alert">{validation}</div> : null}
      {result && !result.ok ? <div className="dsh-error" role="alert" data-error-code={result.code}>回验未保存：{result.message}</div> : null}
      {result?.ok ? <div className="dsh-status" role="status">回验已追加：{verdictLabels[result.data.verdict]}</div> : null}
      <div className="dsh-actions">
        <button className="dsh-btn" data-testid={`goal-verify-${decision.rowId}`} type="button"
          disabled={!window.enabled || pending} title={window.reason ?? '回验该决定'}
          onClick={() => { void submit(); }}>
          {pending ? '正在回验…' : '回验该决定'}
        </button>
      </div>
      {related.map((verification) => <VerificationCard key={verification.verificationId} verification={verification} metrics={metrics} />)}
    </article>
  );
};

interface GoalVerificationPanelProps {
  decisions: GoalDecision[];
  verifications: GoalVerification[];
  metrics: GoalMetric[];
  clock?: Clock;
  onVerify: (rowId: string, alternativeExplanations: string[]) => Promise<GoalApiResult<GoalVerification>>;
}

const GoalVerificationPanel: React.FC<GoalVerificationPanelProps> = ({
  decisions,
  verifications,
  metrics,
  clock = systemClock,
  onVerify,
}) => {
  const ordered = [...decisions].sort((left, right) => right.decidedAt.localeCompare(left.decidedAt));
  const [now, setNow] = useState(() => clock.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(clock.now()), 1000);
    return () => window.clearInterval(timer);
  }, [clock]);
  return (
    <section className="goal-verification-panel" data-testid="goal-verification-panel">
      <h3>决定与回验</h3>
      {ordered.length === 0 ? <p>暂无决定</p> : null}
      {ordered.map((decision) => (
        <DecisionVerificationCard key={decision.rowId} decision={decision} verifications={verifications}
          metrics={metrics} now={now} onVerify={onVerify} />
      ))}
    </section>
  );
};

export interface GoalRecallGroupsProps {
  positive: GoalRecallEntry[];
  negative: GoalRecallEntry[];
  counterExamples: GoalRecallEntry[];
}

export const GoalRecallGroups: React.FC<GoalRecallGroupsProps> = ({ positive, negative, counterExamples }) => {
  const groups = [
    { key: 'positive', title: '过去成功经验', entries: positive },
    { key: 'negative', title: '过去失败经验', entries: negative },
    { key: 'counterExamples', title: '反例', entries: counterExamples },
  ];
  return (
    <section className="goal-recall" data-testid="goal-recall">
      <h3>过去经验</h3>
      {groups.map((group) => (
        <section key={group.key} data-recall={group.key} data-testid={`goal-recall-${group.key}`}>
          <h4>{group.title}</h4>
          {group.entries.length === 0 ? <p>暂无</p> : (
            <ul>{group.entries.map((entry) => <li key={entry.verificationId}>{entry.summary}</li>)}</ul>
          )}
        </section>
      ))}
    </section>
  );
};

export default GoalVerificationPanel;
