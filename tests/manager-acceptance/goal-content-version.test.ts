/**
 * Synova 权威 goalContentVersion V1（A13）— 纯函数 + 重启稳定 + 六字段必变。
 */
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteGraphStore } from '../../src/adapters/sqlite-graph-store';
import {
  canonicalGoalContentJson,
  goalContentVersionOf,
  isGoalContentVersion,
} from '../../src/services/manager-acceptance/goal-content-version';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function baseProps(): Record<string, unknown> {
  return {
    title: '提升到岗人数',
    description: '合成目标描述',
    priority: 'P0',
    ownerDeptId: 'dept-hr',
    assignedTo: '王负责人',
    deadline: '2027-03-31T00:00:00.000Z',
    metrics: [{
      metricId: 'hiring.headcount_ontime',
      metricName: '到岗人数',
      unit: '人',
      targetValue: 50,
      computeContractId: null,
    }],
    successCriteria: [{ description: '到岗 50 人', done: false }],
    dependsOn: [],
    conflictsWith: [],
    plannedDurationDays: 90,
  };
}

describe('A13 goalContentVersion 形状与稳定性', () => {
  it('gcv_ 前缀 + 64 hex，可被 isGoalContentVersion 识别；不是 COS 的 sha256- 指纹', () => {
    const version = goalContentVersionOf(baseProps());
    expect(version).toMatch(/^gcv_[0-9a-f]{64}$/);
    expect(version.startsWith('sha256-')).toBe(false);
    expect(isGoalContentVersion(version)).toBe(true);
    expect(isGoalContentVersion('sha256-' + '0'.repeat(64))).toBe(false);
    expect(isGoalContentVersion('gcv_short')).toBe(false);
    expect(isGoalContentVersion('')).toBe(false);
  });

  it('同内容跨读同值；key 顺序/嵌套 key 顺序不影响；跨重启同值（文件 SQLite 重开）', () => {
    const a = goalContentVersionOf(baseProps());
    const reordered = Object.fromEntries(Object.entries(baseProps()).reverse());
    expect(goalContentVersionOf(reordered)).toBe(a);
    expect(canonicalGoalContentJson(baseProps())).toBe(canonicalGoalContentJson(reordered));

    const dir = mkdtempSync(join(tmpdir(), 'synova-gcv-'));
    dirs.push(dir);
    const file = join(dir, 'gcv.sqlite');
    let db = new Database(file);
    let store = new SqliteGraphStore(db, { standardKeyGuard: false });
    const goalId = 'goal-restart-1';
    store.createNode('GOAL', { ...baseProps(), goalId, orgId: 'org-a' }, 'growth');
    const v1 = goalContentVersionOf(store.queryNodesStrict('GOAL', { goalId }, 'growth')[0].props);
    db.close();

    db = new Database(file);
    store = new SqliteGraphStore(db, { standardKeyGuard: false });
    const v2 = goalContentVersionOf(store.queryNodesStrict('GOAL', { goalId }, 'growth')[0].props);
    db.close();
    expect(v2).toBe(v1);
  });

  it('缺省/空值稳定归一（缺字段 == 显式空值）', () => {
    const minimal = goalContentVersionOf({ title: '只有标题' });
    const explicit = goalContentVersionOf({
      title: '只有标题',
      description: '',
      priority: '',
      ownerDeptId: '',
      assignedTo: null,
      deadline: '',
      metrics: [],
      successCriteria: [],
      dependsOn: [],
      conflictsWith: [],
      plannedDurationDays: null,
    });
    expect(minimal).toBe(explicit);
    expect(goalContentVersionOf({ title: '只有标题', assignedTo: '' })).toBe(minimal); // 空串 == 缺省 null
  });

  it('非内容元数据不入版本：status/createdAt/lastModifiedAt/goalId/orgId 变化不改版本', () => {
    const base = goalContentVersionOf(baseProps());
    const withMeta = {
      ...baseProps(),
      status: 'paused',
      createdAt: '2020-01-01T00:00:00.000Z',
      lastModifiedAt: '2030-01-01T00:00:00.000Z',
      goalId: 'goal-other',
      orgId: 'org-other',
      proposalId: 'proposal-other',
      reDiagnosisCount: 99,
    };
    expect(goalContentVersionOf(withMeta)).toBe(base);
  });

  it('title/ownerDeptId/assignedTo/deadline/priority/metrics 任一变化必换版本', () => {
    const base = goalContentVersionOf(baseProps());
    const mutations: Array<[string, (p: Record<string, unknown>) => void]> = [
      ['title', p => { p.title = '新标题'; }],
      ['ownerDeptId', p => { p.ownerDeptId = 'dept-finance'; }],
      ['assignedTo', p => { p.assignedTo = '李负责人'; }],
      ['deadline', p => { p.deadline = '2027-04-01T00:00:00.000Z'; }],
      ['priority', p => { p.priority = 'P1'; }],
      ['metrics.targetValue', p => {
        p.metrics = [{ metricId: 'hiring.headcount_ontime', metricName: '到岗人数', unit: '人', targetValue: 60, computeContractId: null }];
      }],
    ];
    for (const [label, mutate] of mutations) {
      const props = baseProps();
      mutate(props);
      expect(goalContentVersionOf(props), `${label} 变化必须换版本`).not.toBe(base);
    }

    const extras: Array<[string, (p: Record<string, unknown>) => void]> = [
      ['description', p => { p.description = '改了'; }],
      ['successCriteria', p => { p.successCriteria = [{ description: '改了', done: false }]; }],
      ['dependsOn', p => { p.dependsOn = ['goal-2']; }],
      ['conflictsWith', p => { p.conflictsWith = ['goal-3']; }],
      ['plannedDurationDays', p => { p.plannedDurationDays = 120; }],
    ];
    for (const [label, mutate] of extras) {
      const props = baseProps();
      mutate(props);
      expect(goalContentVersionOf(props), `${label} 变化必须换版本`).not.toBe(base);
    }
  });
});
