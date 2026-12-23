import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TaskSummary } from '../web/types.js';
import { layoutProject } from '../web/project.js';

function summary(id: string, start: number, parent_task?: string, status: TaskSummary['status'] = 'done'): TaskSummary {
  return {
    task_id: id, project: 'docs', parent_task, goal: id, actor: 'test', status, version: 2,
    started_at: new Date(start).toISOString(), updated_at: new Date(1000).toISOString(),
    stage_count: 1, open_problems: 0, closed_problems: 0, next: null,
  };
}

test('任务树按开工时间连接未指定父任务的节点，不因最近汇报排序或并行实验变动', () => {
  const tasks = [summary('publish', 3), summary('import', 1), summary('verify', 2)];
  const { tiles, edges, bounds } = layoutProject(tasks);
  assert.deepEqual([...tiles.keys()], ['import', 'verify', 'publish']);
  assert.deepEqual(tasks.map(t => t.task_id), ['publish', 'import', 'verify']);
  assert.deepEqual(edges.map(e => [e.from.task.task_id, e.to.task.task_id]),
    [['import', 'verify'], ['verify', 'publish']]);
  for (const tile of tiles.values()) assert.equal(tile.height, bounds.height);
  assert.equal(layoutProject([]).bounds.width, 0);
  assert.equal(layoutProject([]).latest, undefined);
});

test('项目树聚焦最近更新的任务，包括失败和取消的分支', () => {
  for (const status of ['running', 'waiting', 'done', 'failed', 'cancelled'] as const) {
    const branch = summary('branch', 2, 'root', status);
    branch.updated_at = new Date(2000).toISOString();
    const tasks = [summary('root', 1), branch, summary('next', 3, 'root')];
    for (const input of [tasks, tasks.toReversed()]) {
      const { latest, tiles } = layoutProject(input);
      assert.equal(latest?.task, branch);
      assert.equal(latest, tiles.get('branch'));
    }
  }
});

test('项目树更新时间相同时优先较晚开工的任务，再按任务 ID 升序选择', () => {
  const tasks = [summary('first', 1), summary('second', 2)];
  assert.equal(layoutProject(tasks).latest?.task.task_id, 'second');
  tasks.push(summary('A', 2), summary('a', 2));
  for (const input of [tasks, tasks.toReversed()]) {
    assert.equal(layoutProject(input).latest?.task.task_id, 'A');
  }
});

test('显式父任务优先于时间顺序，失败和取消的实验没有出边，缺失前置任务的分支仍可见', () => {
  const tasks = [
    summary('cancelled', 4, 'start', 'cancelled'), summary('main', 1, 'start'),
    summary('failed', 5, undefined, 'failed'), summary('next', 6),
    summary('start', 2), summary('outside', 7, 'hidden'), summary('retry', 8, 'failed'),
  ];
  for (const narrow of [false, true]) {
    const { tiles, edges, bounds } = layoutProject(tasks, narrow);
    assert.equal(tiles.size, tasks.length);
    assert.deepEqual(edges.map(e => [e.from.task.task_id, e.to.task.task_id]), [
      ['start', 'main'], ['start', 'cancelled'], ['start', 'failed'], ['start', 'next'],
    ]);
    for (const { from, to } of edges) assert.ok(from.x + from.width < to.x);
    const visible = [...tiles.values()];
    for (const [i, a] of visible.entries()) {
      assert.ok(a.x >= 0 && a.y >= 0 && a.x + a.width <= bounds.width && a.y + a.height <= bounds.height);
      for (const b of visible.slice(i + 1)) {
        assert.ok(Math.abs(a.x - b.x) > a.width || Math.abs(a.y - b.y) > a.height);
      }
    }
  }
});

test('深层接续保持主干水平，连续分叉复用同一行而不叠加高度', () => {
  const tasks = [summary('0', 0)];
  for (let i = 1; i <= 1000; i++) {
    const parent = String(i - 1);
    tasks.push(summary('branch-' + i, 2 * i - 1, parent, 'cancelled'), summary(String(i), 2 * i, parent));
  }
  const { tiles, bounds, edges } = layoutProject(tasks);
  assert.equal(edges.length, tasks.length - 1);
  assert.ok(bounds.height < 3 * tiles.get('0')!.height);
  for (const tile of tiles.values()) {
    assert.equal(tile.y === 0, tile.task.status === 'done');
  }
});
