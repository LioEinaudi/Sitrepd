import type { ReportEvent } from '../web/types.js';

// A project tracking rollout followed by a long tail of release chores and CI polls.
// Use the same reports over HTTP and MCP, including real links and branch outcomes.
export function noiseEvents(task: string): ReportEvent[] {
  const events: ReportEvent[] = [];
  const fields = (subtopic: string, text: string) => ({
    v: 1 as const, task_id: task, actor: 'lead', base_version: events.length,
    event_id: 'e' + String(events.length + 1).padStart(2, '0'), text, subtopic,
    next: 'Verify host support before release',
  });
  const setup = (text: string) => fields('Tracking', text);
  const verify = (text: string) => fields('Verification', text);
  const review = (text: string) => fields('Review', text);
  events.push({ ...setup('Enable project tracking without duplicate tasks'), type: 'start', project: 'Tracking' });
  events.push({ ...setup('Make tracking opt-in'), type: 'decision', files: ['config.rs'],
    detail: 'A missing switch must leave ordinary projects untouched.' });
  events.push({ ...setup('Concurrent starts create duplicates'), type: 'problem' });
  events.push({ ...setup('A time window loses independent starts'), type: 'progress',
    parent_id: 'e03', outcome: 'dropped' });
  events.push({ ...setup('Serialize workspace changes'), type: 'progress', parent_id: 'e03' });
  events.push({ ...setup('Lock before checking the binding'), type: 'resolve', ref: 'e03', parent_id: 'e05',
    evidence: 'Six starts returned one task', detail: 'The check and write share a lock.' });
  events.push({ ...setup('Keep hooks read-only'), type: 'decision', files: ['hooks.rs'],
    detail: 'A session reminder cannot infer user intent.' });
  events.push({ ...setup('Existing hooks disappear on upgrade'), type: 'problem' });
  events.push({ ...setup('Merge managed entries by marker'), type: 'resolve', ref: 'e08',
    evidence: 'Both custom hooks survived' });
  events.push({ ...setup('Retry after timeout changes the task ID'), type: 'problem' });
  events.push({ ...setup('Reuse the request ID'), type: 'resolve', ref: 'e10',
    evidence: 'Lost receipt replay returned the same ID' });
  events.push({ ...verify('Host trust still needs manual verification'), type: 'problem' });
  events.push({ ...verify('Dispatch upgrade checks'), type: 'progress' });
  events.push({ ...verify('Old bindings still work'), type: 'progress', actor: 'tester',
    parent_id: 'e13', subagent: 'compat', outcome: 'adopted' });
  events.push({ ...verify('Verified upgrade paths'), type: 'progress', detail: 'All three fixtures passed.' });
  events.push({ ...verify('Updated examples'), type: 'progress', files: ['examples.md'] });
  events.push({ ...verify('Accepted the compatibility report'), type: 'progress', outcome: 'adopted' });
  events.push({ ...verify('Checked release build'), type: 'progress', detail: 'Build succeeded offline.' });
  for (let i = 1; i <= 15; i++) events.push({ ...verify('Sync branch ' + i), type: 'progress' });
  events.push({ ...review('Verified both host integrations'), type: 'progress', detail: 'Two clean installs passed.' });
  events.push({ ...review('Reviewed setup guide'), type: 'progress', files: ['docs/hosts.md'] });
  for (let poll = 1; poll <= 15; poll++) {
    events.push({ ...review(JSON.stringify({ check: 'ci', state: 'pending', poll })), type: 'progress' });
  }
  return events;
}
