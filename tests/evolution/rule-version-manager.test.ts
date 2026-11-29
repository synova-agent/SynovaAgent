import { describe, it, expect, vi } from 'vitest';
import { RuleVersionManager, type SnapshotEntry, type GradualRolloutInput } from '@synova/evolution';

/**
 * 模拟 AgentMemoryStore — 真实模拟 orgId+key 复合主键。
 * recall/list 都正确过滤 orgId，防止测试误报绿。
 */
function makeMemoryStore() {
  // key = `${orgId}:${key}`
  const store = new Map<string, { orgId: string; key: string; value: string; tags: string[]; type: string }>();
  const mapKey = (orgId: string, key: string) => `${orgId}:${key}`;
  return {
    remember: (entry: { orgId: string; key: string; value: string; type: string; tags: string[]; confidence: number; source: string; expiresAt: string | null }) => {
      store.set(mapKey(entry.orgId, entry.key), { orgId: entry.orgId, key: entry.key, value: entry.value, tags: entry.tags, type: entry.type });
      return entry;
    },
    recall: (orgId: string, key: string) => {
      const item = store.get(mapKey(orgId, key));
      return item ? { value: item.value } : null;
    },
    list: (query: { orgId: string; type?: string; tags?: string[]; limit?: number }) => {
      return Array.from(store.values())
        .filter(item => item.orgId === query.orgId)
        .filter(item => query.type ? item.type === query.type : true)
        .filter(item => query.tags && query.tags.length > 0 ? query.tags.every(t => item.tags.includes(t)) : true)
        .slice(0, query.limit || 50)
        .map(r => ({ value: r.value, tags: r.tags, type: r.type }));
    },
    forget: (orgId: string, key: string) => {
      return store.delete(mapKey(orgId, key));
    },
  };
}

function makeThresholdPort() {
  const createProposal = vi.fn(async (input: Record<string, unknown>) => {
    return { ok: true as const, value: { proposalId: createProposal.mock.calls.length, idempotent: false } };
  });
  return { createProposal };
}

describe('RuleVersionManager', () => {
  describe('createSnapshot', () => {
    it('无 memoryStore → 返回 null', async () => {
      const mgr = new RuleVersionManager(null);
      const id = await mgr.createSnapshot('test-snapshot');
      expect(id).toBeNull();
    });

    it('空存储 → 创建快照成功（阈值0）', async () => {
      const mem = makeMemoryStore();
      const mgr = new RuleVersionManager(mem);
      const id = await mgr.createSnapshot('空数据测试');
      expect(id).not.toBeNull();
      expect(typeof id).toBe('string');
    });

    it('有阈值调整 → 快照包含它们（fixture 构造生产不可达状态）', async () => {
      const mem = makeMemoryStore();
      mem.remember({
        orgId: 'global', key: 'threshold_F1',
        value: JSON.stringify({ sentinelId: 'F1', orgId: 'org1', newThreshold: { warning: 1.0, critical: 0.5 }, reason: '用户纠错' }),
        type: 'enterprise_fact', confidence: 0.8, source: 'org_adapter',
        tags: ['threshold_adjustment', 'F1'], expiresAt: null,
      });

      const mgr = new RuleVersionManager(mem);
      const id = await mgr.createSnapshot('含阈值测试');
      expect(id).not.toBeNull();

      const snapshots = mgr.listSnapshots();
      expect(snapshots.length).toBeGreaterThanOrEqual(1);
      const latest = snapshots[snapshots.length - 1];
      expect(latest.thresholdCount).toBe(1);
    });
  });

  describe('listSnapshots', () => {
    it('无快照 → 返回空数组', () => {
      const mem = makeMemoryStore();
      const mgr = new RuleVersionManager(mem);
      expect(mgr.listSnapshots()).toEqual([]);
    });

    it('无 memoryStore → 返回空数组', () => {
      const mgr = new RuleVersionManager(null);
      expect(mgr.listSnapshots()).toEqual([]);
    });
  });

  describe('rollbackTo', () => {
    it('不存在的快照 → 返回 errors', async () => {
      const mem = makeMemoryStore();
      const mgr = new RuleVersionManager(mem, makeThresholdPort());
      const result = await mgr.rollbackTo('snap_does_not_exist');
      expect(result.errors.length).toBeGreaterThanOrEqual(1);
      expect(result.degraded).toBe(true);
    });

    it('创建然后回滚（fixture 构造生产不可达状态）→ 阈值经端口生成 proposal，不写 threshold_* 记忆', async () => {
      const mem = makeMemoryStore();

      mem.remember({
        orgId: 'global', key: 'threshold_F1',
        value: JSON.stringify({ sentinelId: 'F1', orgId: 'org1', newThreshold: { warning: 1.0, critical: 0.5 }, reason: '用户纠错' }),
        type: 'enterprise_fact', confidence: 0.8, source: 'org_adapter',
        tags: ['threshold_adjustment', 'F1'], expiresAt: null,
      });

      const port = makeThresholdPort();
      const mgr = new RuleVersionManager(mem, port);
      const snapId = await mgr.createSnapshot('回滚测试');
      expect(snapId).not.toBeNull();
      mem.forget('global', 'threshold_F1');

      const result = await mgr.rollbackTo(snapId!);
      expect(result.thresholdsRestored).toBe(1);
      expect(result.errors).toEqual([]);
      expect(result.degraded).toBe(false);
      expect(port.createProposal).toHaveBeenCalledTimes(1);
      expect(port.createProposal.mock.calls[0][0]).toMatchObject({
        orgId: 'org1',
        sentinelId: 'F1',
        warning: 1.0,
        critical: 0.5,
        sourceType: 'manual_approved',
        sourceId: `rollback:${snapId}:F1`,
      });
      expect(String(port.createProposal.mock.calls[0][0].reason)).toContain('periodSource=clock');
      expect(mem.recall('org1', 'threshold_F1')).toBeNull();
    });

    it('端口缺失 → degraded + THRESHOLD_PORT_NOT_WIRED，计数 0 且零 threshold_* 写', async () => {
      const mem = makeMemoryStore();
      const mgr = new RuleVersionManager(mem);
      const snapId = await mgr.createSnapshot('缺端口回滚');

      const result = await mgr.rollbackTo(snapId!);

      expect(result.degraded).toBe(true);
      expect(result.errors).toContain('THRESHOLD_PORT_NOT_WIRED');
      expect(result.thresholdsRestored).toBe(0);
      expect(mem.recall('org1', 'threshold_F1')).toBeNull();
    });
  });

  describe('gradualRollout', () => {
    it('orgPool + percentage → 目标组织各生成 proposal，零 threshold_* 记忆写', async () => {
      const mem = makeMemoryStore();
      const port = makeThresholdPort();
      const mgr = new RuleVersionManager(mem, port);

      const input: GradualRolloutInput = {
        snapshotId: 'snap-gradual-40',
        orgPool: ['orgA', 'orgB', 'orgC', 'orgD', 'orgE'],
        percentage: 40,
        thresholds: [{ sentinelId: 'F1', warning: 1.0, critical: 0.5 }],
      };

      const affected = await mgr.gradualRollout(input);
      expect(affected.orgs).toEqual(['orgA', 'orgB']);
      expect(affected.proposalsCreated).toBe(2);
      expect(port.createProposal).toHaveBeenCalledTimes(2);
      for (const [index, orgId] of ['orgA', 'orgB'].entries()) {
        expect(port.createProposal.mock.calls[index][0]).toMatchObject({
          orgId,
          sentinelId: 'F1',
          sourceType: 'manual_approved',
          sourceId: 'gradual:snap-gradual-40:F1',
        });
        expect(String(port.createProposal.mock.calls[index][0].reason)).toContain('periodSource=clock');
        expect(mem.recall(orgId, 'threshold_F1')).toBeNull();
      }
    });

    it('percentage=100 → 所有组织经端口生成 proposal', async () => {
      const mem = makeMemoryStore();
      const port = makeThresholdPort();
      const mgr = new RuleVersionManager(mem, port);

      const input: GradualRolloutInput = {
        snapshotId: 'snap-gradual-100',
        orgPool: ['orgA', 'orgB', 'orgC'],
        percentage: 100,
        thresholds: [{ sentinelId: 'F1', warning: 0.8, critical: 0.4 }],
      };

      const affected = await mgr.gradualRollout(input);
      expect(affected.orgs).toEqual(['orgA', 'orgB', 'orgC']);
      expect(affected.proposalsCreated).toBe(3);
      expect(port.createProposal).toHaveBeenCalledTimes(3);
      expect(port.createProposal.mock.calls.every(call => call[0].sourceId === 'gradual:snap-gradual-100:F1')).toBe(true);
      expect(mem.recall('orgA', 'threshold_F1')).toBeNull();
    });

    it('端口缺失 → 返回空数组且不写 threshold_* 记忆', async () => {
      const mem = makeMemoryStore();
      const mgr = new RuleVersionManager(mem);
      const result = await mgr.gradualRollout({
        snapshotId: 'snap-no-port',
        orgPool: ['orgA'],
        percentage: 100,
        thresholds: [{ sentinelId: 'F1', warning: 0.8, critical: 0.4 }],
      });
      expect(result).toEqual({ orgs: [], proposalsCreated: 0 });
      expect(mem.recall('orgA', 'threshold_F1')).toBeNull();
    });
  });

  describe('cleanupSnapshots', () => {
    it('无 memoryStore → 返回 0', async () => {
      const mgr = new RuleVersionManager(null);
      const r = await mgr.cleanupSnapshots(10);
      expect(r).toBe(0);
    });

    it('无快照 → 返回 0', async () => {
      const mem = makeMemoryStore();
      const mgr = new RuleVersionManager(mem);
      const r = await mgr.cleanupSnapshots(10);
      expect(r).toBe(0);
    });

    it('3 个快照保留 2 个 → 删除 1 个', async () => {
      const mem = makeMemoryStore();
      const mgr = new RuleVersionManager(mem);
      // 加延迟确保唯一的时间戳 ID
      await mgr.createSnapshot('第一次');
      await new Promise(r => setTimeout(r, 5));
      await mgr.createSnapshot('第二次');
      await new Promise(r => setTimeout(r, 5));
      await mgr.createSnapshot('第三次');
      const deleted = await mgr.cleanupSnapshots(2);
      expect(deleted).toBe(1);
      const remaining = mgr.listSnapshots();
      expect(remaining.length).toBe(2);
    });

    it('maxAgeDays=0 → 不受时间影响', async () => {
      const mem = makeMemoryStore();
      const mgr = new RuleVersionManager(mem);
      await mgr.createSnapshot('s1');
      const deleted = await mgr.cleanupSnapshots(10, 0);
      expect(deleted).toBe(0);
    });
  });
});
