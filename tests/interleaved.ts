import { parseEvent, type ReportEvent } from '../src/protocol.js';

// An anonymized replay of the 25-report timeline. Preserve arrival order,
// parent/ref links and changes of topic, including the late fourth result.
const baseline = '项目基线', parallel = '并行开发', reports = '语义上报', service = '守护进程', checks = '全量验收';
const rows = [
  { type: 'start', subtopic: baseline, text: '准备发布新版任务面板' },
  { type: 'progress', subtopic: baseline, text: '已记录发布前基线' },
  { type: 'decision', subtopic: parallel, text: '派发四项并行检查' },
  { type: 'progress', subtopic: parallel, text: '核对服务启停', parent_id: 'e03', subagent: '服务' },
  { type: 'progress', subtopic: parallel, text: '核对任务恢复', parent_id: 'e03', subagent: '交接' },
  { type: 'progress', subtopic: parallel, text: '核对消息展示', parent_id: 'e03', subagent: '界面' },
  { type: 'progress', subtopic: parallel, text: '核对发布指南', parent_id: 'e03', subagent: '文档' },
  { type: 'progress', subtopic: reports, text: '完成消息校验' },
  { type: 'progress', subtopic: parallel, text: '消息展示验证通过', parent_id: 'e06', subagent: '界面', outcome: 'adopted' },
  { type: 'progress', subtopic: parallel, text: '交接记录完整', parent_id: 'e05', subagent: '交接', outcome: 'adopted' },
  { type: 'progress', subtopic: reports, text: '完成客户端验证' },
  { type: 'problem', subtopic: service, text: '发现并发启动冲突', parent_id: 'e04', subagent: '服务' },
  { type: 'decision', subtopic: service, text: '放弃提前返回', parent_id: 'e12', outcome: 'dropped' },
  { type: 'progress', subtopic: service, text: '确认已有任务保留' },
  { type: 'resolve', subtopic: service, text: '修复并发冲突', parent_id: 'e12', ref: 'e12',
    subagent: '服务', outcome: 'adopted', evidence: '并发启动只保留一个实例' },
  { type: 'progress', subtopic: reports, text: '客户端按需启动成功' },
  { type: 'problem', subtopic: service, text: '发现多端口同时写入' },
  { type: 'decision', subtopic: service, text: '尝试独占数据库', parent_id: 'e17', subagent: '服务' },
  { type: 'progress', subtopic: reports, text: '命令行交接成功' },
  { type: 'resolve', subtopic: service, text: '已限制多个写入端', parent_id: 'e18', ref: 'e17',
    subagent: '服务', outcome: 'adopted', evidence: '同时写入请求被拒绝' },
  { type: 'progress', subtopic: reports, text: '上报命令验证通过' },
  { type: 'progress', subtopic: checks, text: '完整测试通过' },
  { type: 'progress', subtopic: checks, text: '两份指南核对完毕', parent_id: 'e07',
    subagent: '文档', outcome: 'adopted', detail: '指南已更新。发布前已逐项检查全部示例。' },
  { type: 'progress', subtopic: checks, text: '完成发布前复核' },
  { type: 'finish', subtopic: checks, text: '新版发布完成', result: 'done', evidence: '发布后验证通过' },
];

export const interleaved: ReportEvent[] = rows.map((row, i) => parseEvent({
  v: 1, task_id: 'parallel-release', event_id: 'e' + String(i + 1).padStart(2, '0'),
  actor: 'lead', base_version: i, ...(row.type === 'finish' ? {} : { next: '继续核验' }), ...row,
}));
