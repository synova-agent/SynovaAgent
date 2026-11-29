import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { SqliteGraphStore } from '../../src/adapters/sqlite-graph-store';

const dbs: Database.Database[] = [];
function fixture() {
  const db = new Database(':memory:');
  dbs.push(db);
  const store = new SqliteGraphStore(db, { standardKeyGuard: false });
  return { db, store };
}
afterEach(() => {
  while (dbs.length > 0) dbs.pop()?.close();
});

describe('#1537 queryNodesStrict', () => {
  it('与 queryNodes 使用相同图、类型和 props 过滤语义', () => {
    const { store } = fixture();
    store.createNode('GOAL', { goalId: 'g1', orgId: 'org-a' }, 'growth');
    store.createNode('GOAL', { goalId: 'g1', orgId: 'org-b' }, 'growth');
    store.createNode('GOAL', { goalId: 'g1', orgId: 'org-a' }, 'other');
    expect(store.queryNodesStrict('GOAL', { goalId: 'g1', orgId: 'org-a' }, 'growth'))
      .toEqual(store.queryNodes('GOAL', { goalId: 'g1', orgId: 'org-a' }, 'growth'));
    expect(store.queryNodesStrict('GOAL', { goalId: 'missing' }, 'growth')).toEqual([]);
  });

  it('SQL 失败与损坏 JSON 均抛错，不伪装成空结果', () => {
    const { db, store } = fixture();
    store.createNode('GOAL', { goalId: 'g1' }, 'growth');
    db.exec('DROP TABLE graph_nodes');
    expect(() => store.queryNodesStrict('GOAL', { goalId: 'g1' }, 'growth')).toThrow();

    const broken = fixture();
    broken.store.createNode('GOAL', { goalId: 'g1' }, 'growth');
    broken.db.prepare('UPDATE graph_nodes SET props = ?').run('{broken');
    expect(() => broken.store.queryNodesStrict('GOAL', { goalId: 'g1' }, 'growth')).toThrow();
  });

  it('既有 queryNodes 保持失败返 [] 的兼容语义', () => {
    const { db, store } = fixture();
    db.exec('DROP TABLE graph_nodes');
    expect(store.queryNodes('GOAL', { goalId: 'g1' }, 'growth')).toEqual([]);
  });
});
