import React, { useState } from 'react';
import type {
  GoalApiResult,
  GoalComparator,
  GoalDecisionInput,
  GoalDecisionKind,
  GoalDecisionRecord,
  GoalMetric,
} from '../lib/goal-experience';

interface GoalDecisionFormProps {
  metrics: GoalMetric[];
  latestByMetric: Record<string, { period: string; value: number | null }>;
  onSubmit: (input: GoalDecisionInput) => Promise<GoalApiResult<GoalDecisionRecord>>;
}

const kindLabels: Record<GoalDecisionKind, string> = {
  adjust_action: '调整行动',
  adjust_target: '调整目标',
  stop: '停止',
  observe: '继续观察',
};

const comparatorLabels: Record<GoalComparator, string> = {
  gte: '至少达到（≥）',
  lte: '至多不超过（≤）',
  eq: '等于（=）',
};

const GoalDecisionForm: React.FC<GoalDecisionFormProps> = ({ metrics, latestByMetric, onSubmit }) => {
  const boundMetrics = metrics.filter((metric) => metric.metricId !== null);
  const [decisionKind, setDecisionKind] = useState<GoalDecisionKind>('adjust_action');
  const [actionText, setActionText] = useState('');
  const [owner, setOwner] = useState('');
  const [dueAt, setDueAt] = useState('');
  const [metricId, setMetricId] = useState(boundMetrics[0]?.metricId ?? '');
  const [period, setPeriod] = useState('');
  const [comparator, setComparator] = useState<GoalComparator>('gte');
  const [target, setTarget] = useState('');
  const [tolerance, setTolerance] = useState('0');
  const [reviewAt, setReviewAt] = useState('');
  const [reason, setReason] = useState('');
  const [useBasis, setUseBasis] = useState(true);
  const [pending, setPending] = useState(false);
  const [validation, setValidation] = useState<string | null>(null);
  const [result, setResult] = useState<GoalApiResult<GoalDecisionRecord> | null>(null);

  const basis = latestByMetric[metricId];
  const submit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (pending) return;
    if (!actionText.trim() || !owner.trim()) {
      setValidation('行动与负责人必填');
      return;
    }
    if (!metricId || !period.trim() || target.trim() === '' || tolerance.trim() === '' || !reviewAt || !reason.trim()) {
      setValidation('预期指标、期间、目标值、容差、复审时间与理由均必填');
      return;
    }
    const targetNumber = Number(target);
    const toleranceNumber = Number(tolerance);
    if (!Number.isFinite(targetNumber) || !Number.isFinite(toleranceNumber)) {
      setValidation('目标值与容差必须是有效数字');
      return;
    }
    setValidation(null);
    setPending(true);
    const input: GoalDecisionInput = {
      decisionKind,
      actions: [{ text: actionText.trim(), owner: owner.trim(), dueAt: dueAt || null }],
      expected: {
        metricId,
        period: period.trim(),
        comparator,
        target: targetNumber,
        tolerance: toleranceNumber,
      },
      reviewAt,
      reason: reason.trim(),
    };
    if (useBasis && basis) {
      input.basis = { metricId, period: basis.period, value: basis.value };
    }
    const nextResult = await onSubmit(input);
    setResult(nextResult);
    setPending(false);
  };

  return (
    <form className="goal-decision-form" data-testid="goal-decision-form" onSubmit={(event) => { void submit(event); }}>
      <h3>作出决定</h3>
      {boundMetrics.length === 0 ? <p role="alert">该目标未绑定指标身份，不能作出决定</p> : null}
      <label className="dsh-input-label" htmlFor="goal-decision-kind">决定类型</label>
      <select id="goal-decision-kind" className="dsh-input" value={decisionKind}
        onChange={(event) => setDecisionKind(event.target.value as GoalDecisionKind)}>
        {Object.entries(kindLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>

      <label className="dsh-input-label" htmlFor="goal-action-text">行动（必填）</label>
      <input id="goal-action-text" className="dsh-input" value={actionText} onChange={(event) => setActionText(event.target.value)} />
      <label className="dsh-input-label" htmlFor="goal-action-owner">负责人（必填）</label>
      <input id="goal-action-owner" className="dsh-input" value={owner} onChange={(event) => setOwner(event.target.value)} />
      <label className="dsh-input-label" htmlFor="goal-action-due">行动截止（可选）</label>
      <input id="goal-action-due" className="dsh-input" type="datetime-local" value={dueAt} onChange={(event) => setDueAt(event.target.value)} />

      <label className="dsh-input-label" htmlFor="goal-expected-metric">预期指标</label>
      <select id="goal-expected-metric" className="dsh-input" value={metricId}
        onChange={(event) => setMetricId(event.target.value)}>
        {boundMetrics.map((metric) => <option key={metric.metricId} value={metric.metricId ?? ''}>{metric.metricName}</option>)}
      </select>
      <label className="dsh-input-label" htmlFor="goal-expected-period">观察期间</label>
      <input id="goal-expected-period" className="dsh-input" value={period} onChange={(event) => setPeriod(event.target.value)} />
      <label className="dsh-input-label" htmlFor="goal-expected-comparator">比较方式</label>
      <select id="goal-expected-comparator" className="dsh-input" value={comparator}
        onChange={(event) => setComparator(event.target.value as GoalComparator)}>
        {Object.entries(comparatorLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
      <label className="dsh-input-label" htmlFor="goal-expected-target">目标值</label>
      <input id="goal-expected-target" className="dsh-input" type="number" value={target} onChange={(event) => setTarget(event.target.value)} />
      <label className="dsh-input-label" htmlFor="goal-expected-tolerance">容差</label>
      <input id="goal-expected-tolerance" className="dsh-input" type="number" value={tolerance} onChange={(event) => setTolerance(event.target.value)} />

      <label>
        <input type="checkbox" checked={useBasis} onChange={(event) => setUseBasis(event.target.checked)} /> 使用当期读数作为依据
      </label>
      <p data-testid="goal-decision-basis">
        {useBasis ? basis ? `依据读数：${basis.period} / ${basis.value === null ? '已登记缺失' : basis.value}` : '依据读数缺失' : '不使用依据读数'}
      </p>
      <label className="dsh-input-label" htmlFor="goal-review-at">复审时间（必填）</label>
      <input id="goal-review-at" className="dsh-input" type="datetime-local" value={reviewAt} onChange={(event) => setReviewAt(event.target.value)} />
      <label className="dsh-input-label" htmlFor="goal-decision-reason">理由（必填）</label>
      <textarea id="goal-decision-reason" className="dsh-input" rows={3} value={reason} onChange={(event) => setReason(event.target.value)} />

      {validation ? <div className="dsh-input-error" role="alert">{validation}</div> : null}
      {result && !result.ok ? <div className="dsh-error" role="alert" data-error-code={result.code}>决定未保存：{result.message}</div> : null}
      {result?.ok ? <div className="dsh-status" role="status">决定已登记：{result.data.rowId}</div> : null}
      <div className="dsh-actions">
        <button className="dsh-btn" data-testid="goal-decision-submit" type="submit" disabled={pending || boundMetrics.length === 0}>
          {pending ? '正在保存…' : '保存决定'}
        </button>
      </div>
    </form>
  );
};

export default GoalDecisionForm;
