import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { promisify } from 'node:util';
import {
  bearer, executable, freePort, getHealth, privateTempDir, stopDaemon, TestClient,
} from '../../dist/tests/backend.js';

// Build a full search and review window offline. Empty snapshots deliberately
// make any dependency on task recovery fail. Only start receipts name a source.
function populate(dataDir) {
  const db = new DatabaseSync(join(dataDir, 'sitrepd.sqlite'));
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
    db.exec(`
      WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<129)
      INSERT INTO tasks SELECT 'batch-'||i,'stamp','{}' FROM ids;
      WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n<400)
      INSERT INTO events SELECT task_id,n,'e'||n,printf('2026-05-01T00:%02d:00.%03dZ',rowid%60,n),
        json_patch(json_object('v',1,'task_id',task_id,'event_id','e'||n,'base_version',n-1,
          'actor','worker','next','verify','text',
          CASE WHEN n=350 THEN 'Bound retry queue delays' ELSE 'Review delivery reports' END,
          'type',CASE WHEN n=1 THEN 'start' WHEN n=350 THEN 'decision' ELSE 'progress' END),
          CASE WHEN n=1 THEN json_object('project',CASE WHEN rowid<=32 THEN 'Orders' ELSE 'Other' END)
               WHEN rowid<=32 THEN json_object('detail',replace(hex(zeroblob(160)), '00', 'check '))
               ELSE '{}' END)
      FROM tasks CROSS JOIN numbers WHERE rowid>32 OR n<=350;`);
    assert.equal(db.prepare('SELECT count(*) AS total FROM events').get().total, 50_000);
  } finally {
    db.close();
  }
}

test('revoking a source invalidates searches in flight across 50,000 receipts', async t => {
  const dataDir = await realpath(privateTempDir());
  const port = await freePort();
  const target = { dataDir, port };
  const { url } = new TestClient(target);
  const up = () => promisify(execFile)(executable,
    ['up', '--enable-recall', '--port', String(port), '--data-dir', dataDir], {
      cwd: dataDir, windowsHide: true, timeout: 15000,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        HOME: dataDir, USERPROFILE: dataDir, TEMP: dataDir, TMP: dataDir, TMPDIR: dataDir },
    });
  t.after(async () => {
    if (await getHealth(target)) await stopDaemon(target);
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
  });
  await up();
  await stopDaemon(target);
  populate(dataDir);
  await up();
  const post = async (route, scope, body) => {
    const res = await fetch(url + route, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { ...bearer(dataDir, scope), 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const reply = await res.json();
    if (res.ok && scope === 'read') {
      assert.equal(res.headers.get('x-sitrepd-policy-revision'), String(reply.policy_revision));
    }
    return { status: res.status, reply };
  };
  const change = async op => {
    const result = await post('api/privacy/recall', 'admin', { op, project: 'Orders' });
    assert.deepEqual(result, { status: 200, reply: { ok: true, configured: op === 'grant' } });
  };
  const search = () => post('api/recall', 'read', { query: 'retry queue' });
  assert.deepEqual((await search()).reply.items, []);
  await change('grant');
  const start = performance.now();
  const baseline = await search();
  t.diagnostic(`50,000 receipts, single search ${(performance.now() - start).toFixed(1)} ms`);
  assert.equal(baseline.status, 200);
  assert.deepEqual(baseline.reply.items, [{ kind: 'decision', conclusion: 'Bound retry queue delays',
    acceptance: 'implicit_trunk', review: 'no_flag_in_window' }]);

  assert.equal((await getHealth(target)).recall.configured, true);
  const [first, second, third] = await Promise.all([search(), search(), search(), change('revoke')]);
  const after = await search();
  assert.equal(after.status, 200);
  assert.equal(after.reply.policy_revision, baseline.reply.policy_revision + 1);
  assert.deepEqual(after.reply.items, []);
  assert.equal((await getHealth(target)).recall.configured, false);

  // HTTP completion order cannot establish when each search read the policy.
  // The store test revocation_after_window_load_aborts_in_flight_searches
  // uses a barrier to require RECALL_UNAVAILABLE for that exact ordering.
  for (const response of [first, second, third]) {
    const { status, reply } = response;
    if (status === 503) {
      assert.ok(['RECALL_UNAVAILABLE', 'STORE_BUSY'].includes(reply.error.code));
      assert.ok(!('items' in reply));
    } else {
      assert.deepEqual(response, reply.policy_revision === baseline.reply.policy_revision ? baseline : after);
    }
  }
});
