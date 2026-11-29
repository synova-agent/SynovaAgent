import React, { useState } from 'react';
import type { GoalApiResult, GoalMetric, GoalReadingInput, GoalReadingRecord } from '../lib/goal-experience';

interface GoalReadingFormProps {
  metrics: GoalMetric[];
  onSubmit: (input: GoalReadingInput) => Promise<GoalApiResult<GoalReadingRecord>>;
}

const GoalReadingForm: React.FC<GoalReadingFormProps> = ({ metrics, onSubmit }) => {
  const boundMetrics = metrics.filter((metric) => metric.metricId !== null);
  const [metricId, setMetricId] = useState(boundMetrics[0]?.metricId ?? '');
  const [period, setPeriod] = useState('');
  const [value, setValue] = useState('');
  const [missing, setMissing] = useState(false);
  const [observedAt, setObservedAt] = useState('');
  const [evidenceRef, setEvidenceRef] = useState('');
  const [pending, setPending] = useState(false);
  const [validation, setValidation] = useState<string | null>(null);
  const [result, setResult] = useState<GoalApiResult<GoalReadingRecord> | null>(null);

  const metric = boundMetrics.find((item) => item.metricId === metricId);
  const submit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (pending) return;
    if (!metricId || !period.trim() || !observedAt || !evidenceRef.trim()) {
      setValidation('指标、期间、观测时间与证据引用均必填');
      return;
    }
    if (!missing && value.trim() === '') {
      setValidation('请填写读数；确认本期缺失时请勾选“本期确认缺失”');
      return;
    }
    const numericValue = missing ? null : Number(value);
    if (numericValue !== null && !Number.isFinite(numericValue)) {
      setValidation('读数必须是有效数字或显式缺失');
      return;
    }
    setValidation(null);
    setPending(true);
    const nextResult = await onSubmit({
      metricId,
      period: period.trim(),
      value: numericValue,
      unit: metric?.unit,
      observedAt,
      evidenceRef: evidenceRef.trim(),
    });
    setResult(nextResult);
    setPending(false);
  };

  return (
    <form className="goal-reading-form" data-testid="goal-reading-form" onSubmit={(event) => { void submit(event); }}>
      <h3>登记实际结果</h3>
      {boundMetrics.length === 0 ? <p role="alert">该目标未绑定指标身份，不能登记读数</p> : null}
      <label className="dsh-input-label" htmlFor="goal-reading-metric">指标</label>
      <select id="goal-reading-metric" className="dsh-input" value={metricId} onChange={(event) => setMetricId(event.target.value)}>
        {boundMetrics.map((item) => <option key={item.metricId} value={item.metricId ?? ''}>{item.metricName}</option>)}
      </select>
      <label className="dsh-input-label" htmlFor="goal-reading-period">期间</label>
      <input id="goal-reading-period" className="dsh-input" value={period} onChange={(event) => setPeriod(event.target.value)} />
      <label className="dsh-input-label" htmlFor="goal-reading-value">读数（可显式缺失）</label>
      <input id="goal-reading-value" className="dsh-input" type="number" value={value} disabled={missing}
        onChange={(event) => setValue(event.target.value)} />
      <label>
        <input data-testid="goal-reading-missing" type="checkbox" checked={missing}
          onChange={(event) => setMissing(event.target.checked)} /> 本期确认缺失（保存为 null，不补 0）
      </label>
      <label className="dsh-input-label" htmlFor="goal-reading-source">来源类型</label>
      <input id="goal-reading-source" className="dsh-input" value="manual（人工登记）" readOnly />
      <label className="dsh-input-label" htmlFor="goal-reading-observed-at">观测时间</label>
      <input id="goal-reading-observed-at" className="dsh-input" type="datetime-local" value={observedAt}
        onChange={(event) => setObservedAt(event.target.value)} />
      <label className="dsh-input-label" htmlFor="goal-reading-evidence">证据引用（必填）</label>
      <input id="goal-reading-evidence" className="dsh-input" value={evidenceRef} onChange={(event) => setEvidenceRef(event.target.value)} />

      {validation ? <div className="dsh-input-error" role="alert">{validation}</div> : null}
      {result && !result.ok ? <div className="dsh-error" role="alert" data-error-code={result.code}>读数未保存：{result.message}</div> : null}
      {result?.ok && result.data.duplicate ? <div className="dsh-status" data-testid="goal-reading-duplicate" role="status">该期已登记过，未覆盖原读数</div> : null}
      {result?.ok && !result.data.duplicate ? <div className="dsh-status" role="status">本期读数已登记</div> : null}
      <div className="dsh-actions">
        <button className="dsh-btn" data-testid="goal-reading-submit" type="submit" disabled={pending || boundMetrics.length === 0}>
          {pending ? '正在保存…' : '保存读数'}
        </button>
      </div>
    </form>
  );
};

export default GoalReadingForm;
