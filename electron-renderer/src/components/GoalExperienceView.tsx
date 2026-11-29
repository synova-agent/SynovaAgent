import React, { useEffect, useState } from 'react';
import { systemClock, type Clock } from '../lib/clock';
import {
  fetchExperience,
  fetchGoals,
  postDecision,
  postReading,
  postVerification,
  type GoalApiError,
  type GoalApiResult,
  type GoalDecisionInput,
  type GoalDecisionRecord,
  type GoalExperience,
  type GoalReading,
  type GoalReadingInput,
  type GoalReadingRecord,
  type GoalSummary,
  type GoalVerification,
} from '../lib/goal-experience';
import { useAppStore } from '../stores/app-store';
import GoalDecisionForm from './GoalDecisionForm';
import GoalReadingForm from './GoalReadingForm';
import GoalVerificationPanel, { GoalRecallGroups } from './GoalVerificationPanel';

interface GoalExperienceViewProps {
  clock?: Clock;
}

function missingLinkText(link: string): string {
  if (link === 'metric_identity') return '未绑定指标身份';
  if (link === 'sentinel_binding_not_wired') return '哨兵未绑定';
  if (link === 'goal_decomposition_not_wired') return '目标分解未接入';
  if (link.startsWith('reading:')) {
    const period = link.split('@')[1];
    return period === 'any' ? '尚未登记任何读数' : `决定对应期间 ${period ?? ''} 尚无读数`;
  }
  return link;
}

function readingValue(reading: GoalReading): string {
  if (reading.valueState === 'missing' || reading.value === null) return '本期无读数（已登记缺失）';
  return `${reading.value}${reading.unit ? ` ${reading.unit}` : ''}`;
}

const ApiError: React.FC<{ error: GoalApiError; onRetry: () => void }> = ({ error, onRetry }) => (
  <div className="dsh-error" role="alert" data-error-code={error.code}>
    <strong>{error.httpStatus === 0 || error.httpStatus >= 500 ? '服务不可用' : '操作失败'}</strong>
    <div>{error.message}</div>
    <div>错误码：{error.code}</div>
    <button className="dsh-btn" type="button" onClick={onRetry}>重试</button>
  </div>
);

const GoalExperienceView: React.FC<GoalExperienceViewProps> = ({ clock = systemClock }) => {
  const activeOrgId = useAppStore((state) => state.activeOrgId);
  const [deptId, setDeptId] = useState(activeOrgId ?? '');
  const [goals, setGoals] = useState<GoalSummary[]>([]);
  const [listDegraded, setListDegraded] = useState(false);
  const [listErrors, setListErrors] = useState<string[]>([]);
  const [listError, setListError] = useState<GoalApiError | null>(null);
  const [listLoading, setListLoading] = useState(false);
  const [listLoaded, setListLoaded] = useState(false);
  const [selectedGoalId, setSelectedGoalId] = useState('');
  const [experience, setExperience] = useState<GoalExperience | null>(null);
  const [experienceDegraded, setExperienceDegraded] = useState(false);
  const [experienceErrors, setExperienceErrors] = useState<string[]>([]);
  const [experienceError, setExperienceError] = useState<GoalApiError | null>(null);
  const [experienceLoading, setExperienceLoading] = useState(false);

  useEffect(() => {
    setDeptId(activeOrgId ?? '');
  }, [activeOrgId]);

  const loadGoals = async (): Promise<void> => {
    const id = deptId.trim();
    if (!id) {
      setListError({ ok: false, code: 'DEPT_REQUIRED', message: '请先填写部门或企业标识', httpStatus: 400 });
      setListLoaded(false);
      return;
    }
    setListLoading(true);
    setListError(null);
    const result = await fetchGoals(id);
    setListLoading(false);
    setListLoaded(true);
    if (!result.ok) {
      setGoals([]);
      setListError(result);
      setListDegraded(false);
      setListErrors([]);
      return;
    }
    setGoals(result.data.goals);
    setListDegraded(result.degraded);
    setListErrors(result.errors);
  };

  const loadExperience = async (goalId: string): Promise<void> => {
    if (!goalId) return;
    setSelectedGoalId(goalId);
    setExperienceLoading(true);
    setExperienceError(null);
    const result = await fetchExperience(goalId);
    setExperienceLoading(false);
    if (!result.ok) {
      setExperience(null);
      setExperienceError(result);
      setExperienceDegraded(false);
      setExperienceErrors([]);
      return;
    }
    setExperience(result.data);
    setExperienceDegraded(result.degraded);
    setExperienceErrors(result.errors);
  };

  const submitDecision = async (input: GoalDecisionInput): Promise<GoalApiResult<GoalDecisionRecord>> => {
    const result = await postDecision(selectedGoalId, input);
    if (result.ok) await loadExperience(selectedGoalId);
    return result;
  };

  const submitReading = async (input: GoalReadingInput): Promise<GoalApiResult<GoalReadingRecord>> => {
    const result = await postReading(selectedGoalId, input);
    if (result.ok) await loadExperience(selectedGoalId);
    return result;
  };

  const submitVerification = async (rowId: string, alternativeExplanations: string[]): Promise<GoalApiResult<GoalVerification>> => {
    const result = await postVerification(selectedGoalId, rowId, { alternativeExplanations });
    if (result.ok) await loadExperience(selectedGoalId);
    return result;
  };

  return (
    <section className="dsh-run-panel goal-experience-view" data-testid="goal-experience-view" style={{ padding: 24, overflow: 'auto' }}>
      <header>
        <h2>目标</h2>
        <p>查看目标与真实读数，作出决定，登记结果并回验；缺失与降级会明确标出。</p>
      </header>

      <label className="dsh-input-label" htmlFor="goal-dept-id">部门或企业标识</label>
      <input id="goal-dept-id" className="dsh-input" data-testid="goal-dept-id" value={deptId}
        placeholder="由当前客户或用户输入" onChange={(event) => setDeptId(event.target.value)} />
      <div className="dsh-actions">
        <button className="dsh-btn" data-testid="goal-list-load" type="button" disabled={listLoading}
          onClick={() => { void loadGoals(); }}>
          {listLoading ? '正在加载…' : '加载目标'}
        </button>
      </div>
      {listError ? <ApiError error={listError} onRetry={() => { void loadGoals(); }} /> : null}
      {listDegraded ? <div className="dsh-error" role="status">目标列表已降级，数据可能不完整</div> : null}
      {listErrors.map((error) => <div className="dsh-error" key={error}>{error}</div>)}
      {listLoaded && !listError && goals.length === 0 ? <div className="empty-state"><div className="empty-state-text">当前部门没有目标</div></div> : null}
      {goals.length > 0 ? (
        <>
          <label className="dsh-input-label" htmlFor="goal-selector">选择目标</label>
          <select id="goal-selector" className="dsh-input" data-testid="goal-selector" value={selectedGoalId}
            onChange={(event) => { void loadExperience(event.target.value); }}>
            <option value="">请选择</option>
            {goals.map((goal) => <option key={goal.goalId} value={goal.goalId}>{goal.title}</option>)}
          </select>
        </>
      ) : null}

      {experienceLoading ? <div className="dsh-status" role="status">正在读取目标详情…</div> : null}
      {experienceError ? <ApiError error={experienceError} onRetry={() => { void loadExperience(selectedGoalId); }} /> : null}
      {experience ? (
        <div data-testid={`goal-experience-${experience.goal.goalId}`}>
          {experienceDegraded ? <div className="dsh-error" data-testid="goal-degraded" role="status">数据不完整（降级）</div> : null}
          {experienceErrors.map((error) => <div className="dsh-error" data-testid="goal-degraded-error" key={error}>{error}</div>)}

          <section data-testid="goal-summary">
            <h3>{experience.goal.title}</h3>
            <p>状态：{experience.goal.status}；优先级：{experience.goal.priority}</p>
            <p>负责人：{experience.goal.assignedTo ?? experience.goal.ownerDeptId}；截止：{experience.goal.deadline}</p>
          </section>

          <section data-testid="goal-metrics">
            <h3>关键结果与当期读数</h3>
            {experience.goal.metrics.map((metric) => {
              const latest = metric.metricId === null ? undefined : experience.evidence.latestByMetric[metric.metricId];
              const latestReading = latest && metric.metricId !== null
                ? experience.evidence.readings.find((reading) => reading.metricId === metric.metricId && reading.period === latest.period)
                : undefined;
              return (
                <article className="dsh-event" data-testid={`goal-metric-${metric.metricName}`} key={`${metric.metricName}-${metric.metricId ?? 'unbound'}`}>
                  <strong>{metric.metricName}</strong>
                  {metric.metricId === null ? <span>（未绑定）</span> : null}
                  <div>目标值：{metric.targetValue}{metric.unit ? ` ${metric.unit}` : ''}</div>
                  <div data-testid={`goal-latest-${metric.metricName}`}>
                    当期读数：{latest ? latest.value === null ? `本期无读数（${latest.period}，已登记缺失）` : `${latest.value}${metric.unit ? ` ${metric.unit}` : ''}（${latest.period}）` : '本期无读数'}
                  </div>
                  <div>来源：{latestReading?.sourceType ?? '未提供'}；观测时间：{latestReading?.observedAt ?? '未提供'}</div>
                </article>
              );
            })}
          </section>

          <section data-testid="goal-readings">
            <h3>读数与证据</h3>
            {experience.evidence.readings.length === 0 ? <p>本期无读数</p> : null}
            {experience.evidence.readings.map((reading) => (
              <article className="dsh-event" data-testid={`goal-reading-${reading.readingId}`} key={reading.readingId}>
                <div>{reading.period}：{readingValue(reading)}</div>
                <div>来源：{reading.sourceType}；观测时间：{reading.observedAt}</div>
                <div>证据引用：{reading.evidenceRef ?? '未提供'}</div>
                {reading.degraded ? <div className="dsh-error">该读数已降级，数据不完整</div> : null}
              </article>
            ))}
          </section>

          <section data-testid="goal-missing-links">
            <h3>未绑定与缺失</h3>
            {experience.missingLinks.length === 0 ? <p>暂无</p> : (
              <ul>{experience.missingLinks.map((link) => <li key={link}>{missingLinkText(link)}</li>)}</ul>
            )}
          </section>

          <GoalDecisionForm key={`decision-${experience.goal.goalId}`} metrics={experience.goal.metrics}
            latestByMetric={experience.evidence.latestByMetric} onSubmit={submitDecision} />
          <GoalReadingForm key={`reading-${experience.goal.goalId}`} metrics={experience.goal.metrics} onSubmit={submitReading} />
          <GoalVerificationPanel decisions={experience.decisions} verifications={experience.verifications}
            metrics={experience.goal.metrics} clock={clock} onVerify={submitVerification} />
          <GoalRecallGroups positive={experience.recall.positive} negative={experience.recall.negative}
            counterExamples={experience.recall.counterExamples} />
        </div>
      ) : null}
    </section>
  );
};

export default GoalExperienceView;
