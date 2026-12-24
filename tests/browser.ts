import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { chromium, type Locator, type Page, type Response } from 'playwright';
import { interleaved } from './interleaved.js';
import { mcpFixture, readTask } from './mcp-fixture.js';
import { noiseEvents } from './noise.js';
import { bearer, executable, launch as launchService } from './backend.js';
import { buildTree } from '../web/tree.js';
import { layoutTree } from '../web/layout.js';
import { composeProject, layoutProject } from '../web/project.js';
import { projectTreeFingerprint } from '../web/sidebar.js';
import type { ReportEvent, TaskSummary } from '../web/types.js';

const fixture = (path: string): ReportEvent[] => readFileSync(path, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
const sample = fixture('demo/fusion.ndjson');
const taskId = sample[0].task_id;
const topics = [sample[0].subtopic!, sample[2].subtopic!, sample[7].subtopic!];
const forks = [
  { root: 'e03', next: 'e08', lanes: [['e04', 'e05'], ['e06', 'e07']] },
  { root: 'e08', next: 'e15', lanes: [['e09', 'e10'], ['e11', 'e12'], ['e13', 'e14']] },
];
const merges = [['e07', 'e08'], ['e10', 'e15'], ['e12', 'e15']];
const node = (page: Page, id: string) => page.locator(`#canvas-stage .node[data-event-id="${id}"]`);
const frame = (page: Page, id: string) => page.locator(`.stage-frame[data-subtopic="${id}"]`);
const edge = (page: Page, from: string, to: string) => page.locator(`#canvas-edges path[data-from="${from}"][data-to="${to}"]`);
const moduleButton = (page: Page, id: string) => page.locator(`#hud-top-right [data-module="${id}"]`);
const moduleIds = (page: Page) => page.locator('#hud-top-right [data-module]:visible').evaluateAll(els => els.map(el => el.getAttribute('data-module')));
const mark = (page: Page) => page.locator('#hud-top-left button#unread');
const unread = (page: Page, count: number) => mark(page).filter({ hasText: `+${count} 新节点` }).waitFor();
const settled = (page: Page) => page.locator('#canvas-stage[data-zoom]:not([data-moving])').waitFor();
const projectSettled = (page: Page) =>
  page.locator('#canvas-stage[data-zoom]:not([data-moving]):not([data-project-animating])').waitFor();
const lod = (page: Page, level: 'far' | 'mid' | 'near') => page.locator(`#canvas-stage[data-lod="${level}"]:not([data-moving])`).waitFor();
const escape = (page: Page) => page.keyboard.press('Escape');

async function launch() {
  if (process.env.SITREPD_BROWSER) return chromium.launch({ channel: process.env.SITREPD_BROWSER });
  try {
    return await chromium.launch();
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("Executable doesn't exist")) throw error;
    return chromium.launch({ channel: 'chrome' });
  }
}

async function setup(t: TestContext, staleSeconds = 1800, demo = true) {
  const { port, clients: [client], restart, dataDir } = await mcpFixture(t, 1, { staleSeconds, demo });
  const browser = await launch();
  const errors: string[] = [];
  const url = 'http://127.0.0.1:' + port;
  const detailRequests: string[] = [];
  async function approve(page: Page) {
    const code = page.locator('#pair-code');
    await code.waitFor();
    const value = await code.innerText();
    assert.match(value, /^[0-9A-HJKMNP-TV-Z]{3}-[0-9A-HJKMNP-TV-Z]{3}$/);
    await promisify(execFile)(executable, ['pair', value.toLowerCase().replace('-', ''), '--port', String(port), '--data-dir', dataDir],
      { cwd: dataDir, windowsHide: true, timeout: 15_000, env: {
        HOME: dataDir, USERPROFILE: dataDir, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      } });
    await page.locator('#lock').waitFor();
  }
  async function newPage(width = 1440, hasTouch = false, path = '/', locale?: string,
      beforeLoad?: (page: Page) => Promise<void>) {
    // Existing Chinese interaction scenarios start with a saved choice.
    const context = await browser.newContext({
      viewport: { width, height: 900 }, hasTouch, locale: locale ?? 'zh-CN',
      storageState: locale ? undefined : {
        cookies: [], origins: [{ origin: url, localStorage: [{ name: 'sitrepd:lang', value: 'zh' }] }],
      },
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8500);
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {
      const target = new URL(request.url());
      if (target.pathname.startsWith('/api/tasks/')) detailRequests.push(target.pathname);
      const pairing = request.method() === 'POST' && /^\/api\/web-auth\/(start|poll|logout)$/.test(target.pathname);
      if (target.origin !== url || (request.method() !== 'GET' && !pairing) || ['/no-such-file', '/missing/not-a-file'].includes(target.pathname)) {
        errors.push('浏览器请求超出只读范围或尝试加载报告中的路径');
      }
    });
    await beforeLoad?.(page);
    await page.goto(url + path);
    await approve(page);
    return page;
  }
  async function submit(...events: ReportEvent[]) {
    for (const event of events) {
      const ack = await client.callTool({ name: 'report_event', arguments: event });
      assert.equal(ack.isError, false, JSON.stringify(ack.structuredContent));
    }
  }
  async function replay(file: string, ...range: [] | ['--from' | '--to', number]) {
    await promisify(execFile)(executable, [
      'replay', file, ...range.map(String), '--port', String(port), '--data-dir', dataDir,
    ], { windowsHide: true, timeout: 15_000, env: {
      HOME: dataDir, USERPROFILE: dataDir, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    } });
  }
  t.after(async () => {
    await browser.close();
    assert.deepEqual(errors, []);
  });
  return { browser, url, newPage, client, restart, submit, replay, dataDir, detailRequests, approve };
}

async function box(locator: Locator) {
  const rect = await locator.boundingBox();
  assert.ok(rect && rect.width > 0 && rect.height > 0, String(locator));
  return { ...rect, right: rect.x + rect.width, bottom: rect.y + rect.height };
}

type Rect = Awaited<ReturnType<typeof box>>;
const separate = (a: Rect, b: Rect) => a.right <= b.x || b.right <= a.x || a.bottom <= b.y || b.bottom <= a.y;
const approx = (a: number, b: number, epsilon = 1) => assert.ok(Math.abs(a - b) <= epsilon, `${a} ≈ ${b}`);

async function checkViewport(page: Page) {
  const { width, height } = page.viewportSize()!;
  const stage = await box(page.locator('#canvas-stage'));
  assert.deepEqual([stage.x, stage.y, stage.width, stage.height], [0, 0, width, height]);
  const dims = await page.evaluate(() => [document.documentElement, document.body].map(el =>
    [el.scrollWidth, el.scrollHeight, getComputedStyle(el).overflow]));
  assert.deepEqual(dims, [[width, height, 'hidden'], [width, height, 'hidden']]);
  const docks: Rect[] = [];
  for (const hud of await page.locator('#hud-top-left, #hud-top-right, #hud-bottom-left, #hud-bottom-right').all()) {
    const b = await box(hud);
    assert.ok(b.x >= 0 && b.y >= 0 && b.right <= width && b.bottom <= height, String(hud));
    assert.ok(docks.every(other => separate(b, other)), '四角控件不可重叠');
    docks.push(b);
  }
}

async function inspector(page: Page, id: string) {
  const panel = page.locator(`#node-inspector[data-event-id="${id}"]`);
  await panel.waitFor();
  await settled(page);
  assert.equal(await page.locator('.node.selected').getAttribute('data-event-id'), id);
  const target = await box(node(page, id));
  const card = await box(panel);
  const { width, height } = page.viewportSize()!;
  for (const b of [target, card]) assert.ok(b.x >= 0 && b.y >= 0 && b.bottom <= height && b.right <= width);
  assert.ok(separate(target, card), '详情卡遮挡选中节点');
  return panel;
}

async function camera(page: Page) {
  await settled(page);
  return page.locator('#canvas-world').evaluate(world => {
    const { a, e, f } = new DOMMatrix(getComputedStyle(world).transform);
    return { zoom: a, x: e, y: f };
  });
}

async function fitOverview(page: Page) {
  await page.locator('#fit').click();
  return camera(page);
}

async function assertLatestCentered(page: Page, target: Locator) {
  await target.waitFor();
  const view = await camera(page);
  const tile = await box(target);
  const { width, height } = page.viewportSize()!;
  const top = width < 760 ? 110 : 82;
  approx(view.zoom, 1, .001);
  approx(tile.x + tile.width / 2, width / 2);
  approx(tile.y + tile.height / 2, (top + height - 82) / 2);
  assert.equal(await page.locator('#zoom-value').innerText(), '100%');
  await lod(page, 'mid');
}

async function checkTree(page: Page) {
  await lod(page, 'mid');
  const bounds = new Map<string, Rect>();
  assert.equal(await page.locator('.stage-frame').count(), 3);
  for (const name of topics) {
    const f = frame(page, name);
    const title = await f.innerText();
    assert.equal(await f.locator('.stage-label b').innerText(), name);
    assert.doesNotMatch(title, /Session|子主题|Subtopic|Topic ·/);
    assert.equal(title.match(/\d{2}\/\d{2} \d{2}:\d{2}(?!:)/g)?.length, 2);
    const outline = f.locator('svg rect');
    assert.equal(await outline.getAttribute('stroke-dasharray'), '7 7');
    assert.equal(await outline.getAttribute('vector-effect'), 'non-scaling-stroke');
    assert.equal(await outline.getAttribute('rx'), '20');
    const r = await box(f);
    assert.ok(r.x >= 0 && r.y >= 0 && r.right <= 1440 && r.bottom <= 900);
    for (const prev of bounds.values()) assert.ok(prev.right < r.x, '阶段按连续出现的顺序排列');
    bounds.set(name, r);
  }
  assert.equal(await page.locator('#canvas-stage .node').count(), 15);
  assert.equal(await page.locator('.cluster-toggle').count(), 0);
  const boxes = new Map<string, Rect>();
  for (const [index, event] of sample.entries()) {
    const id = event.event_id;
    const n = node(page, id);
    const b = await box(n);
    const s = bounds.get(event.subtopic!)!;
    assert.ok(s.x < b.x && s.right > b.right && s.y < b.y && s.bottom > b.bottom, id + ' 所属阶段');
    for (const [other, r] of boxes) assert.ok(separate(b, r), `${id} 与 ${other} 重叠`);
    boxes.set(id, b);

    assert.ok(await n.evaluate(el => parseFloat(getComputedStyle(el).borderRadius) > 0));
    assert.equal(await n.locator('.seq').innerText(), '#' + (index + 1));
    const time = n.locator('time');
    assert.ok(await time.isVisible());
    assert.match(await time.innerText(), /^\d{2}\/\d{2} \d{2}:\d{2}$/);
    const style = await time.evaluate(el => {
      const { fontFamily, fontVariantNumeric } = getComputedStyle(el);
      return { fontFamily, fontVariantNumeric };
    });
    assert.match(style.fontFamily, /mono|Consolas/i);
    assert.match(style.fontVariantNumeric, /tabular-nums/);
    if ('subagent' in event && event.subagent) {
      assert.equal(await n.getAttribute('data-subagent'), event.subagent);
      const badge = n.locator('.subagent');
      assert.ok(await badge.isVisible());
      assert.ok((await badge.innerText()).includes(event.subagent));
    }
    if ('outcome' in event && event.outcome) {
      assert.equal(await n.getAttribute('data-outcome'), event.outcome);
      const badge = n.locator('.outcome');
      assert.ok(await badge.isVisible());
      if (event.outcome === 'dropped') {
        assert.match(await badge.innerText(), /✕\s*(?:已舍弃|未采纳)/);
        assert.ok(await n.evaluate(el => {
          const css = getComputedStyle(el);
          return css.borderTopStyle === 'dashed' || Number(css.opacity) < 1;
        }));
        assert.equal(await page.locator(`#links path[data-from="${id}"]`).count(), 0, id + ' 被弃用后必须断头');
      } else {
        assert.match(await badge.innerText(), /✓\s*(?:已)?采纳/);
      }
    }
  }

  // Verify actual SVG geometry against screen coordinates, independently of the data attributes.
  assert.equal(await page.locator('#links path').count(), 15);
  async function checkEdge(from: string, to: string, kind: 'spine' | 'fork' | 'step' | 'merge') {
    const path = edge(page, from, to);
    assert.equal(await path.count(), 1, `${from} → ${to}`);
    const line = await path.evaluate(p => {
      const svg = p as SVGPathElement;
      const matrix = svg.getScreenCTM()!;
      const start = svg.getPointAtLength(0).matrixTransform(matrix);
      const end = svg.getPointAtLength(svg.getTotalLength()).matrixTransform(matrix);
      return {
        classes: [...p.classList], x1: start.x, x2: end.x, y1: start.y, y2: end.y,
        arrow: getComputedStyle(svg).markerEnd,
      };
    });
    assert.ok(line.classes.includes(kind), `${from} → ${to} 应为 ${kind}`);
    assert.notEqual(line.arrow, 'none');
    const a = boxes.get(from)!, b = boxes.get(to)!;
    assert.ok(a.right < b.x && line.x1 < line.x2);
    approx(line.x1, a.right);
    approx(line.x2, b.x);
    assert.ok(line.y1 > a.y && line.y1 < a.bottom && line.y2 > b.y && line.y2 < b.bottom);
    if (kind === 'fork' || kind === 'merge') {
      assert.match((await path.getAttribute('d'))!, /C/i);
    } else {
      approx(line.y1, line.y2);
      approx(a.y, b.y);
    }
  }
  await checkEdge('e01', 'e02', 'spine');
  await checkEdge('e02', 'e03', 'spine');
  for (const { root, next, lanes } of forks) {
    assert.equal(await edge(page, root, next).count(), 0, '展开已采纳的分支时必须断开直连');
    const toggle = node(page, root).locator('.branch-toggle');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    assert.ok((await toggle.innerText()).includes(String(lanes.length)));
    const badge = node(page, root).locator('.duration');
    assert.ok(await badge.isVisible());
    assert.match(await badge.innerText(), /⏱\uFE0F?\s*<?\d+s/);
    for (const [index, [branch, result]] of lanes.entries()) {
      const first = boxes.get(branch)!;
      approx(first.x, boxes.get(lanes[0][0])!.x);
      if (index) assert.ok(first.y > boxes.get(lanes[index - 1][0])!.bottom);
      assert.ok(boxes.get(result)!.right < boxes.get(next)!.x, '下游主节点应留出整个分支的宽度');
      await checkEdge(root, branch, 'fork');
      await checkEdge(branch, result, 'step');
    }
  }
  for (const [from, to] of merges) await checkEdge(from, to, 'merge');
  const inputs = await page.locator('#links .merge[data-to="e15"]').evaluateAll(paths => paths.map(path => {
    const line = path as SVGPathElement;
    return line.getPointAtLength(line.getTotalLength()).y;
  }));
  assert.equal(new Set(inputs).size, 2, '两个采纳箭头分别落入汇总节点');
}

function openProblem() {
  const dispatch = sample[7];
  assert.ok(dispatch.type === 'decision');
  // Exercise a second, still-open problem without altering the seeded demo.
  return [
    ...sample.slice(0, 7), { ...dispatch, type: 'problem' as const, text: '全文索引尚未更新' },
    { ...sample[1], type: 'progress' as const, event_id: 'e09', base_version: 8,
      subtopic: topics[2], parent_id: 'e08', text: '尝试重建索引', next: '检查样本' },
    { ...sample[10], event_id: 'alternate', base_version: 9 },
  ];
}

test('seeded temporary demo opens directly on the canvas', async t => {
  const { url } = await launchService(t, 'zh');
  const browser = await launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  let paired = false;
  page.on('request', req => { if (req.url().includes('/api/web-auth/')) paired = true; });
  await page.goto(url + '/?task=' + taskId);
  await node(page, 'e15').waitFor();
  assert.equal(await page.locator('.node').count(), 15);
  assert.ok(await page.locator('#demo').isVisible());
  assert.ok(await page.locator('#pairing, #lock').evaluateAll(items => items.every(el => el.hasAttribute('hidden'))));
  assert.equal(paired, false);
});

test('pairing explains custom data directories without disclosing the host path', async t => {
  const { url, port, dataDir, env } = await launchService(t, false);
  const browser = await launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ colorScheme: 'light' });
  page.setDefaultTimeout(8500);
  const start = page.waitForResponse(url + '/api/web-auth/start');
  const poll = page.waitForResponse(url + '/api/web-auth/poll');
  await page.goto(url);
  const hint = page.locator('#pair-challenge > .pair-terminal + #pair-dir-hint');
  await hint.waitFor();
  const challenge = await (await start).json();
  const health = await page.evaluate(async () => (await fetch('/api/health')).json());
  const publicData = JSON.stringify([await page.content(), health, challenge, await (await poll).json()]);
  assert.ok(!publicData.includes(basename(dataDir)) && !publicData.includes('custom_data_dir'));

  for (const [theme, text] of [
    ['light', 'If Sitrepd uses a custom data directory, append --data-dir "<dir>" with the same path on the service host.'],
    ['dark', '如果 Sitrepd 使用自定义数据目录，请在服务主机上追加 --data-dir "<目录>"（填写启动服务时的相同路径）。'],
  ]) {
    if (theme === 'dark') {
      await page.locator('#lang-toggle').click();
      await page.locator('#theme-toggle').click();
    }
    await page.locator('html[data-theme=' + theme + ']').waitFor();
    assert.equal(await hint.innerText(), text);
    for (const [width, height] of [[1440, 900], [320, 675]]) {
      await page.setViewportSize({ width, height });
      const card = page.locator('#pairing');
      const bounds = await box(card);
      assert.ok(bounds.x >= 0 && bounds.y >= 0 && bounds.right <= width && bounds.bottom <= height);
      assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight));
    }
  }

  const args = ['pair', challenge.code, '--port', port];
  assert.equal(await page.locator('#pair-command').textContent(), 'sitrepd ' + args.join(' '));
  const pair = (...extra: string[]) => promisify(execFile)(executable, [...args, ...extra],
    { cwd: dataDir, env, windowsHide: true, timeout: 15_000 });
  await assert.rejects(pair(), { code: 1 });
  const pending = await page.waitForResponse(url + '/api/web-auth/poll');
  assert.equal((await pending.json()).status, 'pending');
  assert.ok(await hint.isVisible());
  await pair('--data-dir', dataDir);
  await page.locator('#lock').waitFor();
  assert.ok(await hint.isHidden());
});

test('private canvas requires CLI approval, rotates both factors and forgets the task on logout', async t => {
  const { browser, url, submit, approve } = await setup(t, 1800, false);
  await submit(...sample.slice(0, 2));
  const page = await browser.newPage({ viewport: { width: 320, height: 675 } });
  page.setDefaultTimeout(8500);
  const requests: string[] = [];
  page.on('request', req => requests.push(req.url()));
  const port = new URL(url).port;
  const start = page.waitForResponse(url + '/api/web-auth/start');
  await page.goto(url + '/?task=' + taskId);
  const code = page.locator('#pair-code');
  await code.waitFor();
  const pending = await (await start).json();
  assert.equal(await code.innerText(), pending.code);
  assert.equal(await page.locator('#pair-title').innerText(), 'Canvas locked');
  assert.ok(await page.locator('#offline').isHidden());
  assert.equal(await page.locator('.node').count(), 0);
  assert.match(await page.locator('#pair-time').innerText(), /^[12]:\d{2}$/);
  const card = await box(page.locator('#pairing'));
  assert.ok(card.x >= 0 && card.right <= 320 && card.bottom <= 675);
  await page.locator('#lang-toggle').click();
  assert.equal(await page.locator('#pair-title').innerText(), '画布已锁定');
  const cookie = async (name: string) => (await page.context().cookies()).find(c => c.name === 'sitrepd_' + name + '_' + port);
  const first = await cookie('pair');
  assert.ok(first?.httpOnly && first.sameSite === 'Strict' && first.path === '/api/web-auth');
  const fresh = page.waitForResponse(url + '/api/web-auth/start');
  await page.locator('#pair-refresh').click();
  const challenge = await (await fresh).json();
  await code.filter({ hasText: challenge.code }).waitFor();
  assert.equal(await code.innerText(), challenge.code);
  const pair = await cookie('pair');
  assert.ok(pair?.httpOnly && pair.value !== first.value && pending.tab_proof !== challenge.tab_proof);
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (value: string) => sessionStorage.setItem('test:command', value) },
    });
  });
  await page.locator('#pair-copy').click();
  const command = 'sitrepd pair ' + challenge.code + ' --port ' + port;
  assert.equal(await page.locator('#pair-command').textContent(), command);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('test:command')), command);
  for (let i = 0; i < 3; i++) await page.waitForResponse(url + '/api/web-auth/poll');
  assert.equal(requests.filter(path => path.includes('/api/tasks')).length, 1);

  const detail = page.waitForRequest(url + '/api/tasks/' + taskId + '?after_seq=0');
  await approve(page);
  await unread(page, 2);
  const proof = await (await detail).headerValue('x-sitrepd-tab');
  const ro = await cookie('ro');
  assert.ok(proof && /^[0-9a-f]{64}$/.test(proof) && proof !== challenge.tab_proof);
  assert.ok(ro?.httpOnly && ro.sameSite === 'Strict' && ro.path === '/api' && ro.value !== pair.value);
  assert.ok(!(await cookie('pair')));
  assert.ok(!requests.some(path => /[0-9a-f]{64}/.test(path)));
  assert.ok(await page.evaluate(() => !/[0-9a-f]{64}/.test(JSON.stringify([localStorage, sessionStorage, document.body.innerHTML]))));
  assert.deepEqual(await page.evaluate(async () => {
    const missing = await fetch('/api/tasks');
    const fake = await fetch('/api/tasks', { headers: { 'X-Sitrepd-Tab': '0'.repeat(64) } });
    const write = await fetch('/api/events', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    return [missing.status, fake.status, write.status, (await write.json()).error.code];
  }), [401, 401, 403, 'READ_ONLY']);

  await node(page, 'e01').click();
  await page.locator('#node-inspector').waitFor();
  const logout = page.waitForResponse(url + '/api/web-auth/logout');
  await page.locator('#lock').click();
  assert.ok((await logout).ok());
  await code.waitFor();
  assert.ok(!(await cookie('ro')));
  const stale = await fetch(url + '/api/tasks', { headers: { cookie: ro.name + '=' + ro.value, 'X-Sitrepd-Tab': proof } });
  assert.equal(stale.status, 401);
  assert.equal(await page.locator('.node, .task, .archive, .stage-frame').count(), 0);
  assert.ok(!(await page.content()).includes(sample[0].text));
  assert.equal(new URL(page.url()).searchParams.has('task'), false);
  const restart = page.waitForRequest(url + '/api/tasks/' + taskId + '?after_seq=0');
  await approve(page);
  await restart;
  await unread(page, 2);
});

test('a second tab pairs independently and both tabs keep reading after cookie rotation', async t => {
  const { newPage, url, submit, approve } = await setup(t, 1800, false);
  await submit(sample[0]);
  const first = await newPage();
  await node(first, 'e01').waitFor();
  const profile = first.context();
  const cookie = async () => (await profile.cookies()).find(c => c.name === 'sitrepd_ro_' + new URL(url).port);
  const old = await cookie();
  assert.ok(old?.httpOnly);

  const second = await profile.newPage();
  second.setDefaultTimeout(8500);
  const read = second.waitForResponse(url + '/api/tasks');
  await second.goto(url);
  assert.equal((await read).status(), 401);
  await second.locator('#pair-code').waitFor();
  assert.ok(!(await second.content()).includes(sample[0].text));
  await approve(second);
  await node(second, 'e01').waitFor();
  const rotated = await cookie();
  assert.ok(rotated?.httpOnly && rotated.value !== old.value);
  await submit(sample[1]);
  for (const page of [first, second]) {
    await node(page, 'e02').waitFor();
    assert.ok(await page.locator('#pairing').isHidden());
  }
  await second.locator('#lock').click();
  await first.locator('#pairing').waitFor();
  assert.ok(!(await first.content()).includes(sample[0].text));
});

test('同源健康检查与独立窗口清单可从浏览器读取，安装图标可解码', async t => {
  const { newPage } = await setup(t);
  const page = await newPage();
  const { health, locked, manifest, mime, icon } = await page.evaluate(async () => {
    const health = await (await fetch('/api/health')).json();
    const locked = await fetch('/api/tasks');
    const link = document.querySelector<HTMLLinkElement>('link[rel=manifest]')!;
    const response = await fetch(link.href);
    const manifest = await response.json();
    const image = new Image();
    image.src = new URL(manifest.icons[0].src, link.href).href;
    await image.decode();
    return { health, locked: locked.status, manifest, mime: response.headers.get('content-type'),
      icon: { src: image.src, width: image.naturalWidth, height: image.naturalHeight } };
  });
  const url = new URL(page.url());
  assert.equal(health.ok, true);
  assert.deepEqual(Object.keys(health).sort(), ['auth_v', 'build', 'demo', 'ok', 'read_auth', 'version']);
  assert.equal(health.auth_v, 2);
  assert.equal(health.read_auth, true);
  assert.equal(locked, 401);
  assert.equal(await page.locator('link[rel=manifest]').getAttribute('href'), '/manifest.webmanifest');
  assert.match(mime ?? '', /^application\/manifest\+json/);
  assert.equal(manifest.name, 'Sitrepd · 任务画布');
  assert.equal(manifest.short_name, 'Sitrepd');
  assert.equal(manifest.id, '/');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(icon.src, url.origin + '/icon.svg');
  assert.equal(icon.width, icon.height);
  assert.ok(icon.width >= 192);
});

test('深链接优先选中指定任务并居中最新节点，切换任务替换 URL 且不重载', async t => {
  const { newPage, submit, approve } = await setup(t);
  const active = 'docs:active';
  await submit(...sample, { ...sample[0], task_id: active });
  const page = await newPage(1440, false, '/?source=cli&task=' + taskId + '#canvas');
  const task = page.locator('#task-name .mono');
  await unread(page, 15);
  assert.equal(await task.innerText(), taskId);
  await assertLatestCentered(page, node(page, 'e15'));
  assert.ok((await fitOverview(page)).zoom < 1);
  const documentState = () => page.evaluate(() => [performance.timeOrigin, history.length]);
  const before = await documentState();
  await page.locator('#sidebar-toggle').click();
  await page.locator('#sidebar .task').filter({ hasText: active }).click();
  await unread(page, 1);
  assert.equal(await task.innerText(), active);
  await assertLatestCentered(page, node(page, 'e01'));
  assert.deepEqual(await documentState(), before);
  const switched = new URL(page.url());
  assert.equal(switched.searchParams.get('task'), active);
  assert.equal(switched.searchParams.get('source'), 'cli');
  assert.equal(switched.hash, '#canvas');
  await page.reload();
  await approve(page);
  await unread(page, 1);
  assert.equal(await task.innerText(), active);
  await page.goto(switched.origin + '/?task=unknown');
  await approve(page);
  await unread(page, 1);
  assert.equal(new URL(page.url()).searchParams.get('task'), active);
});

test('CLI 续播 v14 → v15，阶段内并列试错与派发，舍弃断头、采纳合流，无捷径或重叠', async t => {
  const { newPage, replay } = await setup(t);
  await replay('demo/fusion.ndjson', '--to', 14);
  const page = await newPage();
  await unread(page, 14);
  await checkViewport(page);
  assert.equal(await page.locator('h1, .overview, .focus, .ledger, .topbar, #mark').count(), 0);
  assert.equal(await page.locator('.node').count(), 14);
  assert.equal(await page.locator('.stage-frame').count(), 3);
  assert.equal(await page.locator('#demo').innerText(), '模拟数据');
  assert.equal(await page.locator('#links .merge').count(), 1);
  assert.equal(await edge(page, 'e07', 'e08').count(), 1);
  assert.equal(await page.locator('#links path[data-to="e15"]').count(), 0);
  await assertLatestCentered(page, node(page, 'e14'));
  await replay('demo/fusion.ndjson', '--from', 15);
  await unread(page, 15);
  await assertLatestCentered(page, node(page, 'e15'));
  await fitOverview(page);
  await checkTree(page);
  assert.match(await moduleButton(page, 'problems').innerText(), /0\s*\/\s*1/);
  assert.match(await moduleButton(page, 'decisions').innerText(), /6/);
  for (const width of [320, 390, 461, 540, 560, 561, 639, 640, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 760 });
    await page.waitForFunction(() => {
      const frames = document.querySelectorAll('.stage-frame');
      return frames[0].getBoundingClientRect().left >= 0 && frames[2].getBoundingClientRect().right <= innerWidth;
    });
    await page.locator('#minimap').waitFor({ state: width < 640 ? 'hidden' : 'visible' });
    await checkViewport(page);
    assert.ok(await page.locator('.node').evaluateAll(nodes => {
      const rects = nodes.map(n => n.getBoundingClientRect());
      return rects.length === 15 && rects.every((a, i) => rects.slice(i + 1).every(b =>
        a.right <= b.x || b.right <= a.x || a.bottom <= b.y || b.bottom <= a.y));
    }), '窄屏节点重叠 ' + width);
  }
});

for (const width of [1440, 320]) {
  test(`方法回放 · ${width}px 精简与聚焦保留不同方法、实测结果和跳转`, async t => {
    const { newPage, replay, submit } = await setup(t);
    const file = 'demo/method.ndjson';
    const [start] = fixture(file);
    await replay(file);
    const touch = width === 320;
    const page = await newPage(width, touch);
    const activate = (item: Locator) => touch ? item.tap() : item.click();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await unread(page, 7);
    await checkViewport(page);
    await assertLatestCentered(page, node(page, 'fix'));
    await fitOverview(page);
    assert.equal(await page.locator('#view-mode [data-mode=condensed]').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('#tiles .node').count(), 7);
    assert.match(await moduleButton(page, 'decisions').innerText(), /0/);
    const spot = page.locator('#spotlight');
    assert.match((await spot.getAttribute('aria-label'))!, /方法/);
    assert.equal(await node(page, 'm1').locator('.type').textContent(), '方法');
    assert.equal(await node(page, 'r1').locator('.type').textContent(), '结果');
    assert.ok((await box(node(page, 'm1'))).bottom < (await box(node(page, 'm2'))).y);
    for (const [id, result, outcome] of [['m1', 'r1', 'dropped'], ['m2', 'r2', 'adopted']]) {
      const method = node(page, id);
      assert.equal(await method.locator('.branch-toggle, .outcome').count(), 0);
      assert.ok(await node(page, result).locator(`.outcome[data-outcome=${outcome}]`).isVisible());
      assert.ok((await box(method)).right < (await box(node(page, result))).x);
      assert.match((await edge(page, 'p1', id).getAttribute('class'))!, /fork/);
      assert.match((await edge(page, id, result).getAttribute('class'))!, /step/);
      if (touch) {
        await lod(page, 'far');
        assert.equal(await method.locator('.node-short').innerText(), await method.locator('.node-title').textContent());
      }
    }

    // An independent investigation has a measurement but no disposition yet.
    const base = { v: 1, task_id: start.task_id, actor: start.actor, subtopic: start.subtopic, next: 'Retest' } as const;
    await submit(
      { ...base, type: 'progress', base_version: 7, event_id: 'dispatch', text: 'Check cold starts' },
      { ...base, type: 'method', base_version: 8, event_id: 'cold', parent_id: 'dispatch', text: 'Flush the cache' },
      { ...base, type: 'progress', base_version: 9, event_id: 'sample', parent_id: 'cold', text: 'Cold p95 is 380 ms' });
    await unread(page, 10);
    assert.equal(await node(page, 'sample').getAttribute('data-outcome'), null);
    assert.equal(await node(page, 'sample').locator('.type').textContent(), '结果');
    await activate(page.locator('#lang-toggle'));
    assert.match((await spot.getAttribute('aria-label'))!, /methods/);
    await activate(spot);
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.node[data-type=start]')!).opacity === '0.24');
    const opacity = (item: Locator) => item.evaluate(el => getComputedStyle(el).opacity);
    for (const [colorScheme, rgb] of [['light', 'rgb(162, 28, 175)'], ['dark', 'rgb(232, 121, 249)']] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
      await page.locator(`html[data-theme=${colorScheme}]`).waitFor();
      const colors = await node(page, 'm2').locator('.point, .type').evaluateAll(els => els.map(el => getComputedStyle(el).color));
      assert.deepEqual(colors, [rgb, rgb]);
      assert.equal(await opacity(edge(page, 'r2', 'fix')), '1');
      for (const [root, method, result] of [['p1', 'm1', 'r1'], ['p1', 'm2', 'r2'], ['dispatch', 'cold', 'sample']]) {
        for (const item of [node(page, method), node(page, result), edge(page, root, method), edge(page, method, result)]) {
          assert.equal(await opacity(item), '1', String(item));
        }
      }
    }

    await activate(node(page, 'p1').locator('.node-open'));
    const problem = await inspector(page, 'p1');
    assert.deepEqual(await problem.locator('.evolution-step .step-type').allTextContents(), ['Method', 'Method']);
    await activate(problem.locator('.branch-result[data-jump=r2]'));
    const result = await inspector(page, 'r2');
    assert.equal(await result.locator('.archive-head .tag').innerText(), 'Result');
    await activate(result.locator('.lineage [data-jump=m2]'));
    const method = await inspector(page, 'm2');
    assert.equal(await method.locator('.archive-head .tag').innerText(), 'Method');
    assert.ok(await method.locator('.branch-result[data-jump=fix] .outcome.adopted').isVisible());
    await activate(method.locator('.evolution-step[data-jump=r2]'));
    await inspector(page, 'r2');
  });
}

test('方法详情把后续结论标在终点，保留首次测量的未标记状态', async t => {
  const { newPage, submit } = await setup(t);
  const [start, problem, method] = fixture('demo/method.ndjson');
  const base = { v: 1, task_id: start.task_id, actor: start.actor, next: 'Verify' } as const;
  await submit(start, problem, method,
    { ...base, type: 'progress', event_id: 'sample', parent_id: 'm1', base_version: 3, text: 'Warm p95 280 ms' },
    { ...base, type: 'progress', event_id: 'end', parent_id: 'sample', base_version: 4,
      text: 'Cold p95 736 ms', outcome: 'dropped' });
  const page = await newPage();
  await unread(page, 5);
  await node(page, 'm1').locator('.node-open').click();
  const panel = await inspector(page, 'm1');
  const sample = panel.locator('.evolution-step[data-jump=sample]');
  assert.equal(await sample.locator('.step-type').textContent(), '结果');
  assert.equal(await sample.locator('.outcome').count(), 0);
  assert.ok(await panel.locator('.branch-result[data-jump=end] .outcome.dropped').isVisible());
});

test('跨年时节点和阶段带年份，已修复与排障中的耗时均按接收时间计算', async t => {
  const { newPage, submit, approve } = await setup(t);
  await submit(...openProblem());
  const page = await newPage();
  await unread(page, 10);

  // Simulate a long New Year's Eve run in this browser only. Leave SQLite,
  // event order and payloads unchanged. The final attempt is not a resolution.
  const dates = await page.evaluate(() => [0, 1, 2, 6, 65, 68, 70, 71, 72, 5118].map(seconds =>
    new Date(2025, 11, 31, 23, 59, seconds).toISOString()));
  await page.route('**/api/tasks**', async route => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const json = await response.json();
    const task = json.tasks ? json.tasks[0] : json;
    task.started_at = dates[0];
    task.updated_at = dates.at(-1);
    if (json.tasks) json.server_time = Date.parse(task.updated_at);
    else {
      for (const e of [...json.events, ...json.open_problems, json.last_event]) e.received_at = dates[e.seq - 1];
    }
    await route.fulfill({ response, json });
  });
  await page.reload();
  await approve(page);
  await unread(page, 10);
  assert.match(await moduleButton(page, 'problems').innerText(), /1\s*\/\s*2/);
  const range = ['2026/01/01 00:00', '2026/01/01 01:24'];
  assert.deepEqual(await frame(page, topics[2]).locator('time').allInnerTexts(), range);
  assert.equal(await node(page, 'e01').locator('time').innerText(), '2025/12/31 23:59');
  assert.deepEqual(await frame(page, topics[1]).locator('time').allInnerTexts(), ['2025/12/31 23:59', range[0]]);
  assert.equal(await node(page, 'alternate').locator('time').innerText(), range[1]);
  assert.match(await node(page, 'e03').locator('.duration').innerText(), /⏱\s*1m$/);
  const issue = node(page, 'e08');
  const duration = issue.locator('.duration');
  assert.match(await duration.innerText(), /⏱\s*1h 24m$/);
  assert.ok(separate(await box(duration), await box(issue.locator('.branch-toggle'))));
  await issue.click();
  const panel = await inspector(page, 'e08');
  assert.match(await panel.locator('.elapsed').innerText(), /排障历时\s*1h 24m 7s/);
  assert.ok(await panel.locator('.resolution').isHidden());
  await page.setViewportSize({ width: 320, height: 720 });
  await page.waitForFunction(() => document.querySelector('.node.selected')!.getBoundingClientRect().right <= innerWidth);
  await inspector(page, 'e08');
  assert.ok(separate(await box(issue.locator('time')), await box(issue.locator('.node-title'))));
  assert.ok(separate(await box(duration), await box(issue.locator('.type'))));
  assert.ok(separate(await box(duration), await box(issue.locator('.branch-toggle'))));
  await page.locator('#fit').click();
  await lod(page, 'far');
  assert.ok(separate(await box(issue.locator('time')), await box(issue.locator('.node-short'))));
  assert.ok(separate(await box(duration), await box(issue.locator('.node-short'))));
});

test('亮暗主题先跟随系统，手动选择后持久化，节点图标和标签同步着色', async t => {
  const { newPage, submit, approve } = await setup(t);
  await submit(...openProblem());
  const page = await newPage();
  await unread(page, 10);
  const toggle = page.locator('#hud-top-right #theme-toggle');
  assert.equal(await toggle.getAttribute('aria-label'), '切换暗夜模式');
  const themed = (scheme: 'light' | 'dark') => page.locator(`html[data-theme="${scheme}"]`).waitFor();
  const saved = () => page.evaluate(() => localStorage.getItem('sitrepd:theme'));
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await themed('dark');
  assert.equal(await page.locator('meta[name="theme-color"]').getAttribute('content'), '#0d1117');
  assert.equal(await saved(), null);
  const sun = await toggle.locator('svg').innerHTML();
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await themed('light');
  assert.equal(await page.locator('meta[name="theme-color"]').getAttribute('content'), '#f4f6f8');
  assert.notEqual(await toggle.locator('svg').innerHTML(), sun);
  await page.evaluate(() => Promise.all(document.getAnimations()
    .filter(animation => animation instanceof CSSTransition)
    .map(animation => animation.finished)));

  async function palette(expected: string[]) {
    const tones = ['start', 'progress', 'closed', 'attempt', 'decision', 'resolve', 'problem'];
    const ids = ['e01', 'e02', 'e03', 'e09', 'e04', 'e07', 'e08'];
    for (const [i, tone] of tones.entries()) {
      const card = node(page, ids[i]);
      assert.equal(await card.getAttribute('data-tone'), tone);
      const colors = await card.locator('.point, .type').evaluateAll(items => items.map(el => getComputedStyle(el).color));
      const rgb = expected[i].match(/../g)!.map(hex => parseInt(hex, 16));
      const color = `rgb(${rgb.join(', ')})`;
      assert.deepEqual(colors, [color, color], tone);
      if (tone === 'problem') assert.equal(await card.evaluate(el => getComputedStyle(el).borderTopColor), color);
    }
  }
  await palette(['4338ca', '0369a1', '047857', 'b45309', '6d28d9', '059669', 'be123c']);
  await toggle.click();
  await themed('dark');
  assert.equal(await saved(), 'dark');
  await page.reload();
  await approve(page);
  await unread(page, 10);
  await themed('dark');
  assert.equal(await page.locator('#canvas-stage').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(13, 17, 23)');
  assert.equal(await node(page, 'e01').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(22, 27, 34)');
  await palette(['818cf8', '38bdf8', '34d399', 'fbbf24', 'a78bfa', '34d399', 'fb7185']);
  await toggle.click();
  assert.equal(await saved(), 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.reload();
  await approve(page);
  await unread(page, 10);
  await themed('light');
});

test('聚焦排障与决策时普通节点和主干变淡，合流弧线保留，画布不重排', async t => {
  const { newPage, submit } = await setup(t);
  await submit(...sample);
  const page = await newPage();
  await unread(page, 15);
  const spot = page.locator('#spotlight');
  const initial = await camera(page);
  const position = await box(node(page, 'e04'));
  const opacity = (item: Locator) => item.evaluate(el => Number(getComputedStyle(el).opacity));
  for (const on of [true, false]) {
    await spot.click();
    assert.equal(await spot.getAttribute('aria-pressed'), String(on));
    const target = on ? .24 : 1;
    await page.waitForFunction(value => Number(getComputedStyle(document.querySelector('.node[data-tone=start]')!).opacity) === value, target);
    approx(await opacity(node(page, 'e02')), target, .001);
    approx(await opacity(edge(page, 'e01', 'e02')), target, .001);
    for (const id of ['e03', 'e04', 'e06', 'e07', 'e08', 'e09', 'e11', 'e13']) assert.equal(await opacity(node(page, id)), 1);
    for (const [from, to] of merges) assert.equal(await opacity(edge(page, from, to)), 1);
    assert.deepEqual(await camera(page), initial);
    assert.deepEqual(await box(node(page, 'e04')), position);
  }
  await unread(page, 15);
});

test('56 节点长任务的小地图按阶段和语义缩略，点击及拖动取景框驱动镜头', async t => {
  const { newPage, submit } = await setup(t);
  const extension = Array.from({ length: 41 }, (_, i): ReportEvent => ({
    ...sample[1], event_id: 'iteration-' + i, subtopic: topics[2], base_version: 14 + i, text: '验证批次 ' + i,
  }));
  await submit(...sample.slice(0, 14), ...extension, { ...sample[14], base_version: 55 });
  const page = await newPage(1200);
  await unread(page, 56);
  const map = page.locator('#minimap');
  const view = map.locator('.map-viewport');
  const toggle = page.locator('#minimap-toggle');
  assert.equal(await map.locator('.map-frame').count(), 3);
  // The first update after the subagent handoff stays visible, the remaining 40 share one marker.
  assert.equal(await page.locator('.cluster-toggle[data-count="40"]').count(), 1);
  assert.equal(await map.locator('.map-node').count(), 17);
  const condensed = await camera(page);
  await page.locator('#view-mode [data-mode=full]').click();
  assert.deepEqual(await camera(page), condensed);
  assert.equal(await map.locator('.map-node').count(), 56);
  assert.equal(await map.locator('.map-node[data-outcome=adopted]').count(), 3);
  assert.equal(await map.locator('.map-node[data-outcome=dropped]').count(), 2);
  const lanes = await map.locator('.map-node[data-outcome]').evaluateAll(ns => ns.slice(-3).map(el => {
    const { x, y } = el.getBoundingClientRect();
    return { x, y };
  }));
  assert.ok(lanes[0].y < lanes[1].y && lanes[1].y < lanes[2].y);
  approx(lanes[0].x, lanes[1].x, .1);
  approx(lanes[1].x, lanes[2].x, .1);
  const fills = await map.locator('.map-node').evaluateAll(ns => ns.map(n => getComputedStyle(n).fill));
  assert.ok(new Set(fills).size >= 5, '小地图的迷你节点应保留类型颜色');
  const overview = await fitOverview(page);
  const bounds = await box(map);
  const viewport = await box(view);
  assert.ok(viewport.width < bounds.width / 2);
  await page.mouse.click(bounds.x + bounds.width * .65, bounds.y + bounds.height / 2);
  const moved = await camera(page);
  const after = await box(view);
  assert.ok(moved.x < overview.x && after.x > viewport.x);
  assert.equal(moved.zoom, overview.zoom);
  const x = after.x + after.width / 2, y = after.y + after.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 24, y, { steps: 6 });
  await page.mouse.up();
  const dragged = await camera(page);
  assert.ok(dragged.x > moved.x);
  assert.equal(dragged.zoom, overview.zoom);
  approx((await box(view)).x, after.x - 24, 2);
  await toggle.click();
  await map.waitFor({ state: 'hidden' });
  await toggle.click();
  await map.waitFor();
  assert.deepEqual(await camera(page), dragged);
  assert.deepEqual(await fitOverview(page), overview);
  await unread(page, 56);
});

async function checkHistoryLayout(page: Page, count: number) {
  await settled(page);
  await checkViewport(page);
  assert.equal(await page.locator('#minimap .map-node').count(), count);
  const rects = (selector: string): Promise<Rect[]> => page.locator(selector).evaluateAll(els =>
    els.map(el => el.getBoundingClientRect().toJSON()));
  const tiles = await rects('#tiles > *');
  assert.equal(tiles.length, count);
  const controls = await rects('#help, #view-mode button, #node-types, #spotlight, #topic-rail, #minimap:visible, .zoom-controls');
  const { width, height } = page.viewportSize()!;
  for (const r of controls) assert.ok(r.x >= 0 && r.y >= 0 && r.right <= width && r.bottom <= height);
  for (const group of [tiles, controls]) {
    for (const [i, r] of group.entries()) {
      assert.ok(r.width > 0 && r.height > 0 && group.slice(i + 1).every(other => separate(r, other)),
        `${width}px ${group === tiles ? '节点' : '控件'} #${i + 1} 不可见或重叠`);
    }
  }
  // Compare world widths, independent of the camera's zoom and viewport.
  return Number(await page.locator('#canvas-edges').getAttribute('width'));
}

test('精简视图保留三条不同成果，轮询簇直接展示最新标题并可原地展开与收起', async t => {
  const { newPage, submit } = await setup(t);
  const goals = ['完成 Pattern Rewrite', '通过 50 项正确性测试', '测得 1.8× 加速'];
  const polls = [1, 2, 3].map(i => `等待 CI 第 ${i} 轮`);
  await submit(...['优化重写性能', ...goals, ...polls].map((text, i): ReportEvent => ({
    v: 1, task_id: 'rewrite', actor: 'lead', event_id: 'e' + (i + 1), base_version: i,
    text, type: i ? 'progress' : 'start', next: '检查 CI',
  })));
  const page = await newPage();
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' });
  await unread(page, 7);
  const titles = page.locator('.node[data-type=progress] :is(.node-title, .node-short):visible');
  const group = page.locator('.cluster-toggle[data-first=e5]');
  const preview = group.locator('.cluster-title');
  assert.deepEqual(await titles.allTextContents(), goals);
  assert.equal(await preview.innerText(), polls[2]);
  assert.equal(await group.locator('.unread').innerText(), '3');
  assert.equal(await group.getAttribute('aria-label'), '展开 3 条细节 · #5–#7 · 3 条未读 · ' + polls[2]);
  const initial = await camera(page);
  await group.click();
  assert.deepEqual(await camera(page), initial);
  assert.deepEqual(await titles.allTextContents(), [...goals, ...polls]);
  assert.equal(await group.getAttribute('aria-expanded'), 'true');
  await group.click();
  assert.deepEqual(await camera(page), initial);
  assert.equal(await preview.innerText(), polls[2]);
  await page.locator('#lang-toggle').click();
  await page.emulateMedia({ colorScheme: 'dark' });
  assert.equal(await group.getAttribute('aria-label'), 'Expand 3 details · #5–#7 · 3 unread · ' + polls[2]);
  for (const width of [1440, 1024, 760, 561, 560, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    // Both resize and the narrow breakpoint can replace the card. Let
    // those listeners run before measuring all three rows in one frame.
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    await page.locator('#canvas-stage[data-layout=' + (width <= 560 ? 'compact' : 'desktop') + ']').waitFor();
    await checkHistoryLayout(page, 5);
    assert.deepEqual(await titles.allTextContents(), goals);
    const [caption, title, range] = await group.evaluate(button =>
      ['.line', '.cluster-title', '.cluster-range'].map(selector => {
        const { x, y, width, height, right, bottom } = button.querySelector(selector)!.getBoundingClientRect();
        return { x, y, width, height, right, bottom };
      }));
    for (const rect of [caption, title, range]) {
      assert.ok(rect.width > 0 && rect.height > 0, width + 'px ' + JSON.stringify(rect));
    }
    assert.ok(separate(title, caption));
    assert.ok(separate(title, range));
  }
});

for (const width of [320, 390, 1440]) {
  test(`50 条汇报 · ${width}px 精简视图仅合并常规更新，可逐簇展开或还原完整历史`, async t => {
    const { newPage, submit } = await setup(t);
    const events = noiseEvents('tracking');
    await submit(...events);
    const touch = width < 640;
    const page = await newPage(width, touch);
    const activate = (control: Locator) => touch ? control.tap() : control.click();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await unread(page, 50);
    const mode = page.locator('#view-mode button');
    const active = page.locator('#view-mode [aria-pressed=true]');
    const clusters = page.locator('.cluster-toggle[aria-expanded=false]');
    const polls = page.locator('.cluster-toggle[data-first=e36]');
    const latestGroup = page.locator('.cluster[data-capsule-id="@d:e36"]');
    await assertLatestCentered(page, latestGroup);
    const ids = () => page.locator('.node').evaluateAll(ns => ns.map(n => n.getAttribute('data-event-id')));
    const original = events.map(e => e.event_id);
    const retained = [...original.slice(0, 18), 'e34', 'e35'];
    assert.deepEqual(await mode.allInnerTexts(), ['精简', '完整']);
    assert.equal(await active.innerText(), '精简');
    assert.deepEqual(await ids(), retained);
    assert.deepEqual(await clusters.evaluateAll(cs => cs.map(c => c.getAttribute('data-count'))), ['15', '15']);
    assert.deepEqual(await clusters.locator('.unread').allInnerTexts(), ['15', '15']);
    assert.deepEqual(await clusters.locator('.cluster-title').allTextContents(), [events[32].text, events[49].text]);
    assert.equal(await page.locator('.node .unread-dot').count(), 20);
    if (touch) await activate(page.locator('#minimap-toggle'));
    const condensedWidth = await checkHistoryLayout(page, 22);
    await activate(page.locator('.subtopic-go[data-subtopic=Review]'));
    await activate(polls);
    assert.equal(await polls.getAttribute('aria-expanded'), 'true');
    assert.deepEqual(await ids(), [...retained, ...original.slice(35)]);
    assert.deepEqual(await clusters.locator('.unread').allInnerTexts(), ['15']);
    await checkHistoryLayout(page, 36);
    await activate(node(page, 'e36').locator('.node-open'));
    const panel = await inspector(page, 'e36');
    assert.equal(await panel.locator('.original').textContent(), events[35].text);
    await escape(page);
    await activate(polls);
    assert.deepEqual(await ids(), retained);
    assert.equal(await checkHistoryLayout(page, 22), condensedWidth);

    await activate(page.locator('#lang-toggle'));
    assert.deepEqual(await mode.allInnerTexts(), ['Compact', 'Full']);
    await activate(page.locator('#spotlight'));
    assert.equal(await active.innerText(), 'Compact');
    const view = await camera(page);
    await activate(page.locator('#view-mode [data-mode=full]'));
    assert.equal(await active.innerText(), 'Full');
    assert.deepEqual(await camera(page), view);
    assert.equal(await page.locator('#spotlight').getAttribute('aria-pressed'), 'true');
    assert.deepEqual(await ids(), original);
    assert.equal(await page.locator('.cluster-toggle').count(), 0);
    const fullWidth = await checkHistoryLayout(page, 50);
    assert.ok(condensedWidth < fullWidth * .6, `${condensedWidth} / ${fullWidth}`);
    await activate(page.locator('#view-mode [data-mode=condensed]'));
    assert.deepEqual(await camera(page), view);
    assert.deepEqual(await ids(), retained);
    assert.equal(await mark(page).innerText(), '+50 new ✓');
    await activate(mark(page));
    assert.ok(await mark(page).isHidden());
    assert.equal(await page.locator('#tiles .unread, #tiles .unread-dot').count(), 0);
    // Chromium records the initial locked read as a network error.
    const errors = (await page.consoleMessages()).filter(m => m.type() === 'error');
    assert.ok(errors.length <= 1);
    if (errors.length) {
      assert.equal(errors[0].location().url, new URL('/api/tasks', page.url()).href);
      assert.match(errors[0].text(), /\b401\b/);
    }
  });
}

test('精简视图漫游自动展开目标，迟到的分支拆开原簇并保留未读边界', async t => {
  const { newPage, submit } = await setup(t);
  const events = noiseEvents('tracking');
  await submit(...events.slice(0, 45));
  const page = await newPage();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await unread(page, 45);
  await page.locator('.subtopic-go[data-subtopic=Review]').click();
  await node(page, 'e34').click();
  await page.keyboard.press('ArrowLeft');
  await inspector(page, 'e33');
  assert.equal(await page.locator('.cluster-toggle[data-first=e19]').getAttribute('aria-expanded'), 'true');
  await page.keyboard.press('ArrowRight');
  await inspector(page, 'e34');
  await moduleButton(page, 'problems').click();
  await page.locator('#hud-panel [data-jump=e06]').click();
  await inspector(page, 'e06');
  await page.keyboard.press('ArrowLeft');
  await inspector(page, 'e05');
  await page.keyboard.press('ArrowUp');
  await inspector(page, 'e04');
  await page.keyboard.press('ArrowDown');
  await inspector(page, 'e05');
  await moduleButton(page, 'decisions').click();
  await page.locator('#hud-panel [data-jump=e07]').click();
  await inspector(page, 'e07');
  await mark(page).click();
  const progress = (seq: number) => ({
    v: 1 as const, task_id: 'tracking', actor: 'lead', type: 'progress' as const, subtopic: 'Release',
    base_version: seq - 1, event_id: 'e' + seq, text: 'Sync branch', next: 'Verify',
  });
  await submit(...events.slice(45), progress(51), progress(52), progress(53),
    { ...progress(54), parent_id: 'e43', subagent: 'qa' });
  await unread(page, 9);
  await inspector(page, 'e07');
  assert.equal(await edge(page, 'e43', 'e54').count(), 1);
  assert.deepEqual(await page.locator('.cluster-toggle[aria-expanded=false]').evaluateAll(cs => cs.map(c =>
    [c.getAttribute('data-first'), c.getAttribute('data-count'), c.querySelector('.unread')?.textContent ?? '0'])),
    [['e36', '7', '0'], ['e44', '7', '5'], ['e51', '3', '3']]);
  assert.equal(await page.locator('.node .unread-dot').count(), 1);
  assert.ok(await node(page, 'e54').locator('.unread-dot').isVisible());
});

test('空白拖拽阈值、光标锚点滚轮缩放、三级 LOD、缩放控件与双击还原', async t => {
  const { newPage, submit } = await setup(t);
  await submit(...sample);
  const page = await newPage();
  await unread(page, 15);
  await assertLatestCentered(page, node(page, 'e15'));
  const overview = await fitOverview(page);
  await lod(page, 'mid');
  const n = node(page, 'e03');
  assert.ok(await n.locator('.node-title').isVisible());
  assert.ok(await n.locator('.node-short').isHidden());

  const x = 350, y = 140;
  assert.equal(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.id, [x, y]), 'canvas-stage');
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 2, y + 2);
  assert.deepEqual(await camera(page), overview);
  await page.mouse.move(x + 83, y + 37, { steps: 5 });
  await page.mouse.up();
  const moved = await camera(page);
  approx(moved.x - overview.x, 83);
  approx(moved.y - overview.y, 37);
  await page.mouse.move(x, y);
  await page.mouse.wheel(0, 1200);
  await lod(page, 'far');
  const far = await camera(page);
  approx(far.zoom, .22, .001);
  approx(far.x, x + (moved.x - x) * far.zoom / moved.zoom);
  approx(far.y, y + (moved.y - y) * far.zoom / moved.zoom);
  assert.ok(await n.locator('.node-title').isHidden());
  assert.ok(await n.locator('.node-short').isVisible());
  assert.ok(await n.locator('.duration').isVisible());
  for (const index of [1, 9, 11]) {
    const short = await node(page, sample[index].event_id).locator('.node-short').innerText();
    assert.ok(short.includes(sample[index].text.match(/\d+/)![0]), '远景不应截断数字');
  }
  assert.ok(await n.locator('time').isVisible());

  await page.mouse.wheel(0, -750);
  await lod(page, 'mid');
  await page.mouse.wheel(0, -1200);
  await lod(page, 'near');
  approx((await camera(page)).zoom, 2.2, .001);
  await page.locator('#zoom-out').click();
  assert.ok((await camera(page)).zoom < 2.2);
  await page.locator('#zoom-in').click();
  approx((await camera(page)).zoom, 2.2, .001);
  assert.equal(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.id, [x, y]), 'canvas-stage');
  await page.mouse.dblclick(x, y);
  assert.deepEqual(await camera(page), overview);
  const origin = await box(n);
  await page.mouse.move(origin.x + 24, origin.y + 28);
  await page.mouse.down();
  await page.mouse.move(origin.x + 42, origin.y + 28, { steps: 4 });
  await page.mouse.up();
  approx((await camera(page)).x - overview.x, 18);
  assert.ok(await page.locator('#node-inspector').isHidden(), '拖动节点时不得误开详情');
});

test('详情保留原文与证据，签名精确到秒，排障与派发清单均可对比、跳转', async t => {
  const { newPage, submit, client } = await setup(t);
  await submit(...sample);
  const page = await newPage();
  await unread(page, 15);
  const overview = await fitOverview(page);
  await node(page, 'e07').click();
  await lod(page, 'near');
  const panel = await inspector(page, 'e07');
  const event = (await readTask(client, taskId)).events[6];
  assert.ok(event.type === 'resolve');
  assert.ok(event.detail && event.files?.length);
  assert.equal(await panel.locator('.summary h2').innerText(), '总结');
  assert.equal(await panel.locator('.summary .original').innerText(), event.text);
  assert.equal(await panel.locator('.description h2').innerText(), '详细描述');
  assert.equal(await panel.locator('.detail').textContent(), event.detail);
  assert.deepEqual(await panel.locator('.file-chip').allTextContents(), event.files);
  assert.ok(!(await node(page, 'e07').textContent())!.includes(event.detail));
  const text = await panel.innerText();
  for (const field of [event.text, event.next, '#7', '所属问题', '#3', '距上一步']) {
    assert.ok(text.includes(field), field);
  }
  const local = await page.evaluate(iso => {
    const d = new Date(iso);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${d.toTimeString().slice(0, 8)}`;
  }, event.received_at);
  assert.equal(await panel.locator('.signature').textContent(), local + ' · ' + topics[1] + ' · codex · Agent 自报');
  const protocol = /\b(?:UTC|event_id|parent_id|ref|result|outcome|adopted|dropped|e\d{2})\b/;
  assert.doesNotMatch(text, protocol);
  assert.ok((await panel.locator('.evidence').innerText()).includes(event.evidence));
  // Observe only the test page's Clipboard API argument. Leave the system clipboard alone.
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (value: string) => sessionStorage.setItem('test:copy', value) },
    });
  });
  await panel.getByRole('button', { name: '复制验证依据' }).click();
  assert.equal(await page.evaluate(() => sessionStorage.getItem('test:copy')), event.evidence);

  const before = await camera(page);
  await panel.locator('.lineage [data-jump="e03"]').click();
  const parent = await inspector(page, 'e03');
  const problem = await parent.innerText();
  assert.doesNotMatch(problem, protocol);
  assert.match(problem, /排障历时/);
  assert.equal(await parent.locator('.original').innerText(), sample[2].text);
  assert.ok((await parent.locator('.resolution').innerText()).includes(event.text));
  assert.equal(await parent.locator('.evidence').innerText(), event.evidence);
  assert.notDeepEqual(await camera(page), before);

  const ids = (list: Locator) => list.evaluateAll(items => items.map(item => item.getAttribute('data-jump')));
  async function compare(card: Locator, branches: string[][]) {
    const steps = card.locator('.evolution-step[data-jump]');
    assert.deepEqual(await ids(steps), branches.map(([id]) => id));
    assert.deepEqual(await ids(card.locator('.branch-result[data-jump]')), branches.map(([, id]) => id));
    for (const [i, [, id]] of branches.entries()) {
      const adopted = merges.some(([from]) => from === id);
      assert.match(await steps.nth(i).locator('.outcome').innerText(), adopted ? /✓\s*采纳/ : /✕\s*舍弃/);
    }
    return steps;
  }
  const paths = await compare(parent, forks[0].lanes);
  await paths.last().click();
  const winner = await inspector(page, 'e06');
  assert.equal(await winner.locator('.original').innerText(), sample[5].text);
  await winner.locator('.siblings [data-jump="e04"]').click();
  await inspector(page, 'e04');
  const inspected = await camera(page);
  await escape(page);
  await page.locator('#node-inspector').waitFor({ state: 'hidden' });
  assert.deepEqual(await camera(page), inspected);
  await escape(page);
  assert.deepEqual(await camera(page), overview);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await node(page, 'e08').click();
  const dispatch = await inspector(page, 'e08');
  assert.doesNotMatch(await dispatch.innerText(), protocol);
  assert.match(await dispatch.locator('.elapsed').innerText(), /分支历时/);
  const agents = await compare(dispatch, forks[1].lanes);
  await agents.nth(1).click();
  const choice = await inspector(page, 'e11');
  assert.equal(await choice.locator('.original').innerText(), sample[10].text);
  const agent = sample[10];
  assert.ok('subagent' in agent && agent.subagent);
  assert.ok((await choice.locator('.signature').innerText()).endsWith(
    ' · ' + topics[2] + ' · codex · ' + agent.subagent + ' · Agent 自报'));
  const steps = choice.locator('.siblings [data-jump]');
  assert.deepEqual(await ids(steps), ['e09', 'e13']);
  await steps.first().click();
  const attempt = await inspector(page, 'e09');
  await attempt.locator('.lineage [data-jump="e08"]').click();
  await inspector(page, 'e08');
  await dispatch.locator('.branch-result[data-jump="e14"]').click();
  const dropped = await inspector(page, 'e14');
  assert.doesNotMatch(await dropped.innerText(), protocol);
  await dropped.getByRole('button', { name: '关闭详情' }).click();
  assert.ok(await dropped.isHidden());
  assert.deepEqual(await fitOverview(page), overview);
  await node(page, 'e06').click();
  await inspector(page, 'e06');
  assert.equal(await page.evaluate(() => document.elementFromPoint(40, 120)?.id), 'canvas-stage');
  await page.mouse.click(40, 120);
  assert.ok(await page.locator('#node-inspector').isHidden());
  await unread(page, 15);
});

test('左右按序号跨过折叠分支和阶段，上下在同级方案和结果间漫游', async t => {
  const { newPage, submit } = await setup(t);
  await submit(...sample);
  const page = await newPage();
  await unread(page, 15);
  await node(page, 'e08').locator('.branch-toggle').click();
  await settled(page);
  assert.ok(await node(page, 'e14').isHidden());
  await node(page, 'e15').click();
  const last = await inspector(page, 'e15');
  assert.ok(await last.getByRole('button', { name: '下一节点' }).isDisabled());
  assert.doesNotMatch(await last.innerText(), /\b(?:result|done|event_id|e15)\b/);
  const go = async (direction: string, expected: string) => {
    await page.keyboard.press('Arrow' + direction);
    return inspector(page, expected);
  };
  await go('Right', 'e15');
  const lastResult = await go('Left', 'e14');
  assert.ok(await node(page, 'e09').isVisible());
  await lastResult.getByRole('button', { name: '上一节点' }).click();
  await inspector(page, 'e13');
  await go('Up', 'e11');
  await go('Up', 'e09');
  await go('Down', 'e11');
  await go('Down', 'e13');
  await go('Right', 'e14');
  await go('Up', 'e12');
  await go('Up', 'e10');
  await go('Down', 'e12');
  await page.locator('#fit').click();
  await settled(page);
  await node(page, 'e08').click();
  await inspector(page, 'e08');
  const fix = await go('Left', 'e07');
  assert.ok((await fix.locator('.signature').innerText()).includes(topics[1]));
  await fix.getByRole('button', { name: '下一节点' }).click();
  await inspector(page, 'e08');
  await page.locator('#fit').click();
  await settled(page);
  await node(page, 'e01').click();
  const first = await inspector(page, 'e01');
  assert.ok(await first.getByRole('button', { name: '上一节点' }).isDisabled());
  await go('Left', 'e01');
  await unread(page, 15);
});

test('展开和收起分支保留镜头、操作节点和点阵位置，只有显式全图才重置', async t => {
  const { newPage, submit } = await setup(t);
  await submit(...sample);
  const page = await newPage();
  await unread(page, 15);
  const root = node(page, 'e08');
  const toggle = root.locator('.branch-toggle');
  const overview = await fitOverview(page);
  await page.locator('.subtopic-go').last().click();
  await settled(page);
  await page.mouse.move(720, 150);
  await page.mouse.down();
  await page.mouse.move(799, 184, { steps: 5 });
  await page.mouse.up();
  const before = await camera(page);
  assert.ok(before.zoom > overview.zoom);
  const position = await box(root);
  const grid = () => page.locator('#canvas-stage').evaluate(el => el.style.backgroundPosition);
  const origin = await grid();
  for (const expanded of [false, true]) {
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-expanded'), String(expanded));
    assert.equal(await page.locator('#canvas-stage[data-moving]').count(), 0);
    assert.deepEqual(await camera(page), before);
    assert.deepEqual(await box(root), position);
    assert.equal(await grid(), origin);
    assert.equal(await page.locator('#minimap .map-node').count(), expanded ? 15 : 9);
    const map = await box(page.locator('#minimap'));
    const frame = await box(page.locator('#minimap .map-frame').first());
    approx(frame.y + frame.height / 2, map.y + map.height / 2, 1);
    await page.locator('#lang-toggle').click();
    assert.deepEqual(await camera(page), before);
    assert.deepEqual(await box(root), position);
  }
  assert.deepEqual(await fitOverview(page), overview);
  // Interrupt a flight in the same frame, before the browser can advance it.
  await page.evaluate(() => {
    document.querySelector<HTMLButtonElement>('#zoom-in')!.click();
    document.querySelector<HTMLButtonElement>('[data-event-id="e08"] .branch-toggle')!.click();
  });
  assert.deepEqual(await camera(page), overview);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
});

test('分支折叠、模块悬浮窗开合及定位、阶段导航联动镜头', async t => {
  const { newPage, submit } = await setup(t);
  await submit(...sample);
  const page = await newPage();
  await unread(page, 15);
  const overview = await fitOverview(page);
  assert.deepEqual(await moduleIds(page), ['problems', 'decisions']);
  const panel = page.locator('#hud-panel');
  assert.ok(await panel.isHidden());
  const problems = moduleButton(page, 'problems');
  await problems.click();
  await panel.waitFor();
  assert.ok((await panel.innerText()).includes(sample[2].text));
  await problems.click();
  await panel.waitFor({ state: 'hidden' });
  await problems.click();
  await escape(page);
  await panel.waitFor({ state: 'hidden' });
  await problems.click();
  await panel.locator('[data-jump="e03"]').click();
  await inspector(page, 'e03');
  assert.ok(await panel.isHidden());
  assert.ok((await camera(page)).zoom > overview.zoom);
  assert.deepEqual(await fitOverview(page), overview);
  assert.ok(await page.locator('#node-inspector').isHidden());

  for (const { root, next, lanes } of forks) {
    const toggle = node(page, root).locator('.branch-toggle');
    const position = await box(node(page, root));
    const gap = async () => (await box(node(page, next))).x - (await box(node(page, root))).right;
    const initialGap = await gap();
    for (const collapsed of [true, false]) {
      await toggle.click();
      assert.deepEqual(await camera(page), overview);
      assert.deepEqual(await box(node(page, root)), position);
      const count = collapsed ? 15 - lanes.flat().length : 15;
      assert.equal(await toggle.getAttribute('aria-expanded'), String(!collapsed));
      assert.equal(await page.locator('.node:visible').count(), count);
      assert.equal(await page.locator('#minimap .map-node').count(), count);
      assert.equal(await edge(page, root, next).count(), Number(collapsed));
      for (const [from, to] of merges) {
        assert.equal(await edge(page, from, to).count(), Number(!collapsed || to !== next));
      }
      for (const id of lanes.flat()) assert.equal(await node(page, id).isHidden(), collapsed);
      if (collapsed) {
        assert.ok(await gap() < initialGap);
        assert.match((await edge(page, root, next).getAttribute('class'))!, /\bspine\b/);
        approx((await box(node(page, root))).y, (await box(node(page, next))).y);
      } else approx(await gap(), initialGap);
    }
  }
  // Both shortcuts must coexist when both forks are closed. A decision opened
  // through the HUD should reveal only its own branch.
  for (const { root } of forks) {
    await node(page, root).locator('.branch-toggle').click();
    await settled(page);
  }
  assert.equal(await page.locator('#links .merge').count(), 0);
  assert.equal(await page.locator('.node:visible').count(), 5);
  for (const { root, next } of forks) assert.equal(await edge(page, root, next).count(), 1);
  await moduleButton(page, 'decisions').click();
  await panel.locator('[data-jump="e04"]').click();
  await inspector(page, 'e04');
  assert.ok(await panel.isHidden());
  assert.equal(await page.locator('.node:visible').count(), 9);
  assert.equal(await edge(page, 'e08', 'e15').count(), 1);
  await moduleButton(page, 'decisions').click();
  await panel.locator('[data-jump="e11"]').click();
  await inspector(page, 'e11');
  assert.equal(await page.locator('.node:visible').count(), 15);
  assert.deepEqual(await page.locator('#subtopics .subtopic-go').allInnerTexts(), topics);
  for (const name of [...topics].reverse()) {
    const button = page.locator(`#subtopics .subtopic-go[data-subtopic="${name}"]`);
    await button.click();
    assert.notDeepEqual(await camera(page), overview);
    assert.equal(await button.getAttribute('aria-pressed'), 'true');
    assert.ok(await page.locator('#node-inspector').isHidden());
    const f = await box(frame(page, name));
    assert.ok(f.x >= 0 && f.right <= 1440 && f.y >= 0 && f.bottom <= 900);
  }
  assert.deepEqual(await fitOverview(page), overview);
  await unread(page, 15);
});

test('项目与任务抽屉支持 Ctrl/Cmd+B 和持久化，模块设置显隐、排序与恢复默认', async t => {
  const { newPage, submit, approve } = await setup(t);
  await submit(...sample);
  const page = await newPage();
  await unread(page, 15);
  const sidebar = page.locator('#sidebar');
  const toggle = page.locator('#sidebar-toggle');
  const checkDrawer = async (open: boolean) => {
    assert.equal(await toggle.getAttribute('aria-expanded'), String(open));
    assert.equal(await sidebar.evaluate(el => (el as HTMLElement).inert), !open);
    await sidebar.waitFor({ state: open ? 'visible' : 'hidden' });
  };
  await checkDrawer(false);
  await page.keyboard.press('Control+b');
  await checkDrawer(true);
  assert.match(await sidebar.innerText(), /已完成/);
  assert.doesNotMatch(await sidebar.innerText(), /待处理/);
  await page.reload();
  await approve(page);
  await unread(page, 15);
  await checkDrawer(true);
  await page.keyboard.press('Meta+b');
  await checkDrawer(false);
  await toggle.click();
  await checkDrawer(true);
  await toggle.click();
  await checkDrawer(false);
  const settings = page.locator('#settings');
  await settings.click();
  const requests = page.getByRole('checkbox', { name: '问答', exact: true });
  assert.ok(!await requests.isChecked());
  await requests.check();
  await page.getByRole('checkbox', { name: '问题', exact: true }).uncheck();
  await page.getByLabel('上移问答').click();
  await page.locator('#apply').click();
  assert.deepEqual(await moduleIds(page), ['requests', 'decisions']);
  await page.reload();
  await approve(page);
  await unread(page, 15);
  assert.deepEqual(await moduleIds(page), ['requests', 'decisions']);
  await settings.click();
  await page.locator('#reset').click();
  await page.locator('#apply').click();
  assert.deepEqual(await moduleIds(page), ['problems', 'decisions']);
});

test('目标、操作指南和镜头控件可收起，不更改镜头或已读状态', async t => {
  const { newPage, submit } = await setup(t);
  await submit(...sample);
  const page = await newPage();
  await unread(page, 15);
  const initial = await camera(page);
  await page.locator('#task-summary').click();
  const details = await page.locator('#task-popover').innerText();
  assert.ok(details.includes(sample[0].text));
  assert.match(details, /已完成/);
  assert.match(details, /最后汇报/);
  await page.locator('#help').click();
  assert.ok(await page.locator('#task-popover').isHidden());
  assert.ok(await page.locator('#guide').isVisible());
  await escape(page);
  assert.ok(await page.locator('#guide').isHidden());
  const toggle = page.locator('#camera-toggle');
  await toggle.click();
  assert.ok(await page.locator('#fit').isHidden());
  for (const id of ['subtopics', 'spotlight', 'minimap']) assert.ok(await page.locator('#' + id).isHidden());
  await toggle.click();
  for (const id of ['subtopics', 'spotlight', 'minimap']) assert.ok(await page.locator('#' + id).isVisible());
  assert.ok(await page.locator('#fit').isVisible());
  assert.deepEqual(await camera(page), initial);
  await unread(page, 15);
});

test('基础 v1 使用默认阶段，ask/answer 单独展示于可选问答模块', async t => {
  const { newPage, submit } = await setup(t);
  const legacy = fixture('tests/fixtures/legacy.ndjson');
  await submit(...legacy.slice(0, 6));
  const page = await newPage();
  await unread(page, 6);
  assert.equal(await page.locator('.stage-frame').count(), 1);
  assert.match(await page.locator('.stage-frame').innerText(), /默认阶段/);
  assert.equal(await page.locator('.focus.waiting').count(), 0);
  await page.locator('#sidebar-toggle').click();
  assert.equal(await page.locator('#sidebar .task, .featured-project').count(), 0);
  await page.locator('#view-all').click();
  assert.match(await page.locator('#sidebar').innerText(), /待处理|待我处理/);
  await page.locator('#sidebar-toggle').click();
  await page.locator('#settings').click();
  await page.getByRole('checkbox', { name: '问答', exact: true }).check();
  await page.locator('#apply').click();
  const requests = moduleButton(page, 'requests');
  await requests.click();
  const panel = page.locator('#hud-panel');
  assert.ok((await panel.innerText()).includes(legacy[5].text));
  await escape(page);
  await submit(...legacy.slice(6));
  await unread(page, 8);
  assert.equal(await edge(page, 'e03', 'e04').count(), 1);
  assert.equal(await edge(page, 'e06', 'e07').count(), 1);
  assert.equal(await edge(page, 'e05', 'e06').count(), 1);
  assert.equal(await edge(page, 'e03', 'e06').count(), 0);
  await requests.click();
  assert.ok((await panel.innerText()).includes(legacy[6].text));
  await panel.locator('[data-jump="e07"]').click();
  const legacyPanel = await inspector(page, 'e07');
  assert.equal(await legacyPanel.locator('.summary .original').innerText(), legacy[6].text);
  assert.equal(await legacyPanel.locator('.description, .files').count(), 0);
});

test('主任务待答时，画布增量显示子代理的已采纳成果并保留原提问', async t => {
  const { newPage, submit } = await setup(t);
  const common = { v: 1 as const, task_id: 'waiting', actor: 'lead', subtopic: '发布' };
  await submit(
    { ...common, type: 'start', event_id: 'dispatch', base_version: 0, text: '检查发布包', next: '确认发布时间' },
    { ...common, type: 'ask', event_id: 'when', base_version: 1, text: '何时发布？', next: '等待答复' });
  const page = await newPage();
  await unread(page, 2);
  await page.locator('#task-summary').click();
  const pending = page.locator('#task-popover .pending');
  assert.match(await pending.innerText(), /何时发布/);
  await submit({ ...common, type: 'progress', event_id: 'verified', base_version: 2, actor: 'qa',
    subagent: '验证组', parent_id: 'dispatch', outcome: 'adopted', subtopic: '校验',
    text: '安装包校验通过', next: '提交校验清单' });
  await unread(page, 3);
  assert.match(await pending.innerText(), /何时发布/);
  assert.ok(await page.locator('#task-popover .waiting').isVisible());
  await escape(page);
  const result = node(page, 'verified');
  assert.equal(await result.getAttribute('data-subagent'), '验证组');
  assert.equal(await result.getAttribute('data-outcome'), 'adopted');
  assert.equal(await edge(page, 'dispatch', 'verified').count(), 1);
  assert.equal(await page.locator('.stage-frame').count(), 1);
  await result.click();
  const panel = await inspector(page, 'verified');
  assert.equal(await panel.locator('.summary .original').innerText(), '安装包校验通过');
});

test('嵌套方案按父节点分叉，跨层修复按原问题闭环，设置同步后仍保留选择', async t => {
  const { newPage, submit } = await setup(t);
  const variant = sample.slice(0, 8).map((event, i): ReportEvent => {
    if (i === 5 && event.type === 'decision') return { ...event, parent_id: 'e04' };
    if (event.type === 'progress' || event.type === 'resolve') {
      const { outcome, ...implicit } = event;
      return implicit;
    }
    return event;
  });
  await submit(...variant);
  const page = await newPage();
  await unread(page, 8);
  await settled(page);
  assert.equal(await edge(page, 'e04', 'e05').count(), 1);
  assert.equal(await edge(page, 'e04', 'e06').count(), 1);
  assert.equal(await edge(page, 'e05', 'e06').count(), 0);
  assert.equal(await node(page, 'e05').getAttribute('data-outcome'), 'dropped');
  assert.equal(await page.locator('#links path[data-from="e05"]').count(), 0);
  assert.equal(await edge(page, 'e06', 'e07').count(), 1);
  assert.equal(await node(page, 'e07').getAttribute('data-outcome'), 'adopted');
  assert.equal(await edge(page, 'e07', 'e08').count(), 1);
  assert.equal(await edge(page, 'e03', 'e08').count(), 0);
  await node(page, 'e07').click();
  await page.evaluate(() => window.dispatchEvent(new StorageEvent('storage', { key: 'sitrepd:modules' })));
  const panel = await inspector(page, 'e07');
  assert.equal(await panel.locator('.lineage [data-jump="e03"]').count(), 1);
  await panel.locator('.lineage [data-jump="e06"]').click();
  await inspector(page, 'e06');
});

test('首报、任务已读游标及浏览器隔离，飞行中的续接事件不被标为已读', async t => {
  const { newPage, submit, approve } = await setup(t);
  const page = await newPage();
  await page.getByText('等待第一条简报').waitFor();
  assert.ok(await page.locator('#node-types').isHidden());
  await submit(...sample.slice(0, 3));
  await unread(page, 3);
  assert.equal(await mark(page).innerText(), '+3 新节点 ✓');
  await mark(page).click();
  assert.ok(await mark(page).isHidden());
  assert.ok(await page.locator('#task-popover').isHidden());
  assert.equal(await page.locator('.node .unread-dot').count(), 0);
  await submit(...sample.slice(3, 8));
  await unread(page, 5);
  assert.equal(await page.locator('.node .unread-dot').count(), 5);
  assert.ok(await node(page, 'e03').locator('.unread-dot').isHidden());
  await node(page, 'e03').locator('.branch-toggle').click();
  await settled(page);
  assert.ok(await node(page, 'e03').locator('.unread-dot').isVisible(), '折叠后仍能看出分支有未读');
  await node(page, 'e03').locator('.branch-toggle').click();
  await settled(page);
  const other = await newPage(390);
  await unread(other, 8);

  // Let the index reach v9 but hold the detail request until the visible v8 is marked.
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/tasks/${taskId}?after_seq=8`, async route => {
    await gate;
    await route.continue();
  }, { times: 1 });
  const inflight = page.waitForRequest(req => req.url().endsWith('after_seq=8'));
  await submit(sample[8]);
  try {
    await inflight;
    await mark(page).click();
    assert.ok(await node(page, 'e09').isHidden());
    assert.equal(await page.locator('.node .unread-dot').count(), 0);
  } finally {
    release();
  }
  await unread(page, 1);
  assert.ok(await node(page, 'e09').locator('.unread-dot').isVisible());
  await unread(other, 9);
  await page.reload();
  await approve(page);
  await unread(page, 1);
  await submit(sample[9], sample[10], sample[10]);
  await unread(page, 3);
  assert.equal(await page.locator('.node .unread-dot').count(), 3);
  await unread(other, 11);
});

test('静默与断线分开提示，保留最后画布，恢复后补齐事件，终态不报静默', async t => {
  const { newPage, submit, restart, client, approve } = await setup(t, 1);
  await submit(...sample.slice(0, 8));
  const page = await newPage();
  await unread(page, 8);
  const silent = page.locator('#silent');
  const offline = page.locator('#offline');
  await silent.waitFor();
  assert.match(await silent.innerText(), /状态未知，最后汇报于/);
  assert.ok(await offline.isHidden());
  assert.equal((await readTask(client, taskId)).status, 'running');
  await restart(async () => {
    await offline.waitFor();
    assert.match(await offline.innerText(), /服务连接中断/);
    assert.equal(await page.locator('.node').count(), 8);
  });
  await submit(...sample.slice(8));
  await approve(page);
  await unread(page, 15);
  await offline.waitFor({ state: 'hidden' });
  await page.waitForResponse(res => res.url().endsWith('/api/tasks'));
  assert.ok(await silent.isHidden());
  assert.equal(await page.locator('.node').count(), 15);
  assert.equal((await readTask(client, taskId)).status, 'done');
});

test('冷备回退后可重新标为已读，同序号的新分支不会混入旧简报', async t => {
  const { newPage, submit, restart, dataDir, approve } = await setup(t);
  const db = join(dataDir, 'sitrepd.sqlite');
  const backup = join(dataDir, 'test-backup');
  await submit(...sample.slice(0, 2));
  await restart(() => copyFile(db, backup));
  await submit(...sample.slice(2, 5));
  const page = await newPage(1280);
  await unread(page, 5);
  await mark(page).click();
  await page.context().setOffline(true);
  await restart(() => copyFile(backup, db));
  await submit(...sample.slice(2, 6).map(event => ({ ...event, text: '恢复后重新提交' + event.event_id })));
  await page.context().setOffline(false);
  await approve(page);
  await unread(page, 6);
  await node(page, 'e04').click();
  const panel = await inspector(page, 'e04');
  assert.equal(await panel.locator('.original').innerText(), '恢复后重新提交e04');
  assert.ok(!(await page.locator('#canvas-stage').innerText()).includes(sample[2].text.split('，')[0]));
  await page.locator('#fit').click();
  await mark(page).click();
  await restart(() => copyFile(backup, db));
  await approve(page);
  await unread(page, 2);
  await mark(page).click();
  await page.reload();
  await approve(page);
  await node(page, 'e02').waitFor();
  assert.equal(await page.locator('.node .unread-dot').count(), 0);
  assert.ok(await mark(page).isHidden());
});

test('320px 触摸平移、抽屉搜索与多任务隔离，超长文本和 HTML 原样展示', async t => {
  const { newPage, submit } = await setup(t);
  const html = '<img src="/no-such-file" onerror="throw 1"> /missing/not-a-file';
  const detail = (html + '\n' + 'a'.repeat(4000)).slice(0, 4000);
  const files = [html, 'missing/not-a-file', 'x'.repeat(256)];
  const task_id = 'x'.repeat(128);
  await submit({ ...sample[0], type: 'start', next: html },
    { ...sample[0], type: 'start', task_id, actor: 'z'.repeat(64), text: '中'.repeat(990), next: 'a'.repeat(990) },
    { ...sample[1], task_id, subagent: html, type: 'progress', next: '核对' },
    { ...sample[14], task_id, subtopic: html, base_version: 2, type: 'finish', result: 'done', text: html, evidence: html, detail, files });
  const page = await newPage(320, true, '/?task=' + taskId);
  await unread(page, 1);
  const original = await camera(page);
  const touch = await page.context().newCDPSession(page);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 60, y: 200 }] });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 130, y: 220 }] });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await touch.detach();
  approx((await camera(page)).x, original.x + 70);
  await page.locator('#fit').tap();
  await settled(page);
  await node(page, 'e01').tap();
  const first = await inspector(page, 'e01');
  assert.ok((await first.innerText()).includes(html));
  await page.locator('#fit').tap();
  await mark(page).tap();

  const toggle = page.locator('#sidebar-toggle');
  const query = page.locator('#query');
  await toggle.tap();
  await query.fill(task_id);
  const tasks = page.locator('#sidebar .task');
  assert.equal(await tasks.count(), 1);
  await tasks.first().tap();
  await unread(page, 3);
  await checkViewport(page);
  await node(page, 'e02').tap();
  const branch = await inspector(page, 'e02');
  assert.ok((await branch.locator('.signature').textContent())!.includes(html));
  assert.equal(await page.locator('img').count(), 0);
  await page.locator('#fit').tap();
  await node(page, 'e15').tap();
  const panel = await inspector(page, 'e15');
  assert.equal(await panel.locator('.original').innerText(), html);
  assert.equal(await panel.locator('.evidence').innerText(), html);
  assert.equal(await panel.locator('.detail').textContent(), detail);
  assert.deepEqual(await panel.locator('.file-chip').allTextContents(), files);
  assert.equal(await panel.locator('.detail *, .file-chip *, .files a').count(), 0);
  assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.ok((await page.locator('.stage-frame').last().textContent())!.includes(html));
  assert.ok((await panel.locator('.signature').textContent())!.includes(html));
  assert.equal(await page.locator('img').count(), 0);
  await checkViewport(page);
  await page.locator('#fit').tap();
  await toggle.tap();
  await query.fill(taskId);
  await tasks.first().tap();
  await node(page, 'e15').waitFor({ state: 'hidden' });
  await node(page, 'e01').waitFor();
  assert.ok(await mark(page).isHidden());
  assert.equal(await page.locator('.node .unread-dot').count(), 0);
});

test('连续阶段优先于会话分段，缺少阶段时可回退旧会话名', async t => {
  const { newPage, submit } = await setup(t);
  const events = sample.slice(0, 3).map((event, i) =>
    ({ ...event, session: 'legacy-' + i, actor: 'agent-' + i, subtopic: i < 2 ? topics[0] : undefined }));
  await submit(...events, { ...sample[1], base_version: 3, event_id: 'resume', session: 'legacy-2' });
  const page = await newPage();
  await unread(page, 4);
  const expected = [topics[0], 'legacy-2', topics[0]];
  assert.deepEqual(await page.locator('.stage-frame').evaluateAll(els => els.map(el => el.getAttribute('data-subtopic'))), expected);
  const buttons = page.locator('#subtopics .subtopic-go');
  assert.deepEqual(await buttons.allInnerTexts(), expected);
  await buttons.first().click();
  const first = await camera(page);
  await buttons.last().click();
  assert.ok((await camera(page)).x < first.x, '同名阶段的两个入口应分别定位到各段');
  assert.equal(await buttons.first().getAttribute('aria-pressed'), 'false');
  assert.equal(await buttons.last().getAttribute('aria-pressed'), 'true');
  await page.locator('#replay-stage').click();
  await checkReplay(page, 4, 4, false);
});

test('live updates follow late branches, preserve manual and stage views, and refit an explicit overview', async t => {
  const { newPage, submit } = await setup(t);
  const reports = interleaved.slice();
  reports[21] = { ...reports[21], detail: 'Checked the release notes.\n'.repeat(50) };
  await submit(...reports.slice(0, 8));
  const page = await newPage();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const advance = async (from: number, to: number) => {
    await submit(...reports.slice(from, to));
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await unread(page, to);
  };
  await assertLatestCentered(page, node(page, 'e08'));
  await advance(8, 9);
  await assertLatestCentered(page, node(page, 'e09'));
  assert.ok((await box(node(page, 'e09'))).x < (await box(node(page, 'e08'))).x);
  await page.locator('#zoom-in').click();
  const manual = await camera(page);
  await advance(9, 11);
  assert.deepEqual(await camera(page), manual);
  const first = page.locator('.subtopic-go').first();
  await first.click();
  const stage = frame(page, interleaved[0].subtopic!);
  const before = await box(stage);
  await advance(11, 15);
  assert.equal(await first.getAttribute('aria-pressed'), 'true');
  const after = await box(stage);
  approx(after.x, before.x);
  approx(after.y, before.y);
  approx(after.width, before.width);
  const overview = await fitOverview(page);
  await advance(15, 22);
  const updated = await camera(page);
  assert.ok(updated.zoom < overview.zoom);
  assert.deepEqual(updated, await fitOverview(page));
  await page.locator('#view-mode [data-mode=full]').click();
  assert.deepEqual(await camera(page), updated);
  await node(page, 'e22').locator('.node-open').click();
  const panel = await inspector(page, 'e22');
  const inspecting = await box(node(page, 'e22'));
  await panel.evaluate(el => { el.scrollTop = 60; });
  await advance(22, 23);
  await inspector(page, 'e22');
  assert.deepEqual(await box(node(page, 'e22')), inspecting);
  assert.equal(await panel.evaluate(el => el.scrollTop), 60);
});

test('25 条交错汇报仅按主干分框，异步节点紧贴所属阶段且保留原始主题', async t => {
  const { newPage, submit } = await setup(t);
  await submit(...interleaved);
  const page = await newPage();
  await unread(page, 25);
  const groups = [
    [1, 2], [3, 4, 5, 6, 7, 9, 10, 12, 13, 15, 23], [8, 11], [14], [16], [17, 18, 20], [19, 21], [22, 24, 25],
  ];
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.locator(`#canvas-stage[data-layout="${width <= 560 ? 'compact' : 'desktop'}"]`).waitFor();
    await settled(page);
    const frames = page.locator('.stage-frame');
    const labels = groups.map(([n]) => interleaved[n - 1].subtopic);
    assert.deepEqual(await frames.evaluateAll(els => els.map(el => el.getAttribute('data-subtopic'))), labels);
    assert.deepEqual(await page.locator('.subtopic-go').allTextContents(), labels);
    const nodes: Rect[] = [];
    for (const [i, group] of groups.entries()) {
      const f = await box(frames.nth(i));
      const h = await frames.nth(i).evaluate(el => (el as HTMLElement).offsetHeight);
      if (i !== 1) approx(h, width === 1440 ? 230 : 176);
      if (group.length === 1) {
        assert.ok((await box(frames.nth(1))).height > f.height * 3);
        const label = frames.nth(i).locator('.stage-label b');
        assert.equal(await label.getAttribute('title'), labels[i]);
        assert.equal(await label.innerText(), labels[i]);
      }
      for (const seq of group) {
        const b = await box(node(page, interleaved[seq - 1].event_id));
        assert.ok(f.x < b.x && f.right > b.right && f.y < b.y && f.bottom > b.bottom, '#' + seq);
        assert.ok(nodes.every(other => separate(other, b)), '节点重叠 #' + seq);
        nodes.push(b);
      }
    }
    if (width === 1440) {
      await page.locator('.subtopic-go').nth(1).click();
      await settled(page);
      await node(page, 'e23').click();
      const card = await inspector(page, 'e23');
      assert.match(await card.locator('.signature').innerText(), /全量验收/);
      await page.locator('#fit').click();
      await settled(page);
    }
  }
});

test('溢出快捷条支持滚轮、拖拽与箭头，滚动不会缩放或定位画布', async t => {
  const { newPage, submit } = await setup(t);
  await submit(...interleaved);
  const page = await newPage();
  await unread(page, 25);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const rail = page.locator('#subtopics');
  const prev = page.locator('#topic-prev');
  const next = page.locator('#topic-next');
  const start = await camera(page);
  await next.waitFor();
  assert.ok(await prev.isDisabled());
  const left = () => rail.evaluate(el => el.scrollLeft);
  await rail.hover();
  await page.mouse.wheel(0, 60);
  await page.waitForFunction(() => document.querySelector('#subtopics')!.scrollLeft >= 59);
  await page.mouse.wheel(-60, 0);
  await page.waitForFunction(() => document.querySelector('#subtopics')!.scrollLeft === 0);
  const first = await box(rail.locator('button').first());
  const x = first.right - 12, y = first.y + first.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 40, y, { steps: 4 });
  await page.mouse.up();
  approx(await left(), 40);
  const max = await rail.evaluate(el => el.scrollWidth - el.clientWidth);
  for (const [arrow, end] of [[next, max], [prev, 0]] as const) {
    while (Math.abs(await left() - end) > 1) {
      const distance = Math.abs(await left() - end);
      await arrow.click();
      assert.ok(Math.abs(await left() - end) < distance);
    }
    await arrow.and(page.locator(':disabled')).waitFor();
  }
  approx(await left(), 0);
  assert.deepEqual(await camera(page), start);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 2, y);
  await page.mouse.up();
  assert.notDeepEqual(await camera(page), start);
  assert.equal(await rail.locator('button').first().getAttribute('aria-pressed'), 'true');
});

test('切换中英文保留镜头、折叠、选中、浮窗和设置草稿，刷新沿用偏好', async t => {
  const { newPage, submit, approve } = await setup(t);
  await submit(...sample);
  const page = await newPage(1440, false, '/', 'en-US');
  await mark(page).filter({ hasText: '+15 new' }).waitFor();
  await settled(page);
  const language = page.locator('#lang-toggle');
  assert.equal(await language.innerText(), '中');
  assert.equal(await page.title(), 'Task Canvas · Sitrepd');
  assert.equal(await page.locator('#help .mono').innerText(), 'Sitrepd');
  assert.equal(await page.locator('#demo').innerText(), 'Demo');
  assert.equal(await page.locator('#connection').getAttribute('aria-label'), 'Service online');
  assert.equal(await page.locator('#fit').innerText(), 'Fit');
  assert.equal(await page.locator('#minimap').getAttribute('aria-label'), 'Canvas minimap');
  assert.equal(await page.locator('#topic-prev').getAttribute('aria-label'), 'Scroll stages left');
  assert.ok(await page.locator('#topic-prev').isHidden());
  assert.ok(await page.locator('#topic-next').isHidden());
  assert.match(await frame(page, topics[1]).innerText(), /^修复失效链接/);
  const toggle = node(page, 'e08').locator('.branch-toggle');
  assert.match(await toggle.innerText(), /3 lanes/);
  assert.match(await node(page, 'e03').locator('.branch-toggle').innerText(), /2 options/);
  for (const [id, label] of [['e01', 'Start'], ['e02', 'Progress'], ['e03', 'Resolved'], ['e07', 'Fix'], ['e15', 'Done']]) {
    assert.equal(await node(page, id).locator('.type').textContent(), label);
  }
  await fitOverview(page);
  await toggle.click();
  await settled(page);
  await node(page, 'e07').click();
  const card = await inspector(page, 'e07');
  const selected = await camera(page);
  assert.deepEqual(await card.locator('h2').allInnerTexts(), ['Summary', 'Description']);
  assert.equal(await card.locator('.original').innerText(), sample[6].text);
  assert.equal(await card.locator('.detail').textContent(), sample[6].detail);
  await language.click();
  await unread(page, 15);
  assert.equal(await language.innerText(), 'EN');
  assert.equal(await page.title(), '任务画布 · Sitrepd');
  assert.equal(await page.locator('#help .mono').innerText(), 'Sitrepd');
  assert.deepEqual(await camera(page), selected);
  await inspector(page, 'e07');
  assert.deepEqual(await card.locator('h2').allInnerTexts(), ['总结', '详细描述']);
  assert.equal(await card.locator('.detail').textContent(), sample[6].detail);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.ok(await node(page, 'e09').isHidden());
  await moduleButton(page, 'problems').click();
  await language.click();
  assert.match(await page.locator('#hud-panel').innerText(), /Problems/);
  await escape(page);
  await page.locator('#sidebar-toggle').click();
  await page.locator('#query').fill(taskId);
  await language.click();
  assert.equal(await page.locator('#query').inputValue(), taskId);
  assert.match(await page.locator('#sidebar').innerText(), /项目与任务/);
  await page.locator('#sidebar-toggle').click();
  await page.locator('#settings').click();
  await page.getByRole('checkbox', { name: '问答', exact: true }).check();
  await language.click();
  assert.equal(await page.locator('#settings-title').innerText(), 'Canvas Settings');
  assert.ok(await page.getByRole('checkbox', { name: 'Q&A', exact: true }).isChecked());
  await page.locator('#apply').click();
  await checkViewport(page);
  await language.click();
  assert.equal(await page.evaluate(() => localStorage.getItem('sitrepd:lang')), 'zh');
  await page.reload();
  await approve(page);
  await unread(page, 15);
  assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN');
  await language.click();
  for (const width of [1101, 931, 760, 541, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await checkViewport(page);
  }
  // Reproduce wide macOS font metrics even on runners with narrower fonts.
  await page.locator('#help .source').evaluate((label: HTMLElement) => { label.style.letterSpacing = '3px'; });
  for (const width of [1101, 931]) {
    await page.setViewportSize({ width, height: 900 });
    await checkViewport(page);
    const help = await box(page.locator('#help'));
    assert.ok(help.right < (await box(page.locator('#hud-bottom-right'))).x);
  }
});

const projectCard = (page: Page, id: string) => page.locator('.project-node[data-task-id="' + id + '"]');

async function projectSettings(page: Page, projectExpansion: 'none' | 'remember' = 'none', entryCamera: 'latest' | 'fit' = 'latest') {
  await page.addInitScript(settings => localStorage.setItem('sitrepd:canvas-settings', JSON.stringify(settings)),
    { v: 1, projectExpansion, densityControl: 'global', entryCamera });
}

const projectSlot = (page: Page, id: string) => page.locator('#project-slots .project-slot[data-task-id="' + id + '"]');
const slotHeader = (page: Page, id: string) => page.locator('#project-headers .project-slot-header[data-task-id="' + id + '"]');
const expand = (page: Page, id: string) =>
  projectCard(page, id).locator('.project-expand').or(slotHeader(page, id).locator('.project-expand'));

async function applyCanvasOptions(page: Page, choices: Record<string, string | boolean>) {
  await page.locator('#settings').click();
  for (const [name, value] of Object.entries(choices)) {
    const control = page.locator('#setting-' + name);
    if (typeof value === 'boolean') await control.setChecked(value);
    else await control.selectOption(value);
  }
  await page.locator('#apply').click();
}

// Instrument the shipped modules in Chromium, keeping the production API unchanged.
async function instrumentProject(page: Page) {
  await projectSettings(page);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.route(/\/(layout|project)\.js$/, async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace(/function (placeTree|composeProject)\([^{]+\{/,
      '$& performance.mark("$1");');
    await route.fulfill({ response, body });
  });
}

async function traceExpansion(page: Page, fullWidth: number, reverseAt?: number) {
  return page.evaluate(async ({ fullWidth, reverseAt }) => {
    const byId = (id: string) => document.getElementById(id)!;
    const stage = byId('canvas-stage'), world = byId('canvas-world');
    const owner = document.querySelector<HTMLElement>('.project-node[data-task-id=middle]')!;
    const upstream = document.querySelector('.project-node[data-task-id=before] .project-open')!;
    const downstream = document.querySelector<HTMLElement>('.project-node[data-task-id=next]')!;
    const unaffected = document.querySelector('.task-tiles[data-task-id=next] .node')!;
    const path = document.querySelector('.project-link[data-from=middle]')!;
    const toggle = () => document.querySelector<HTMLButtonElement>(
      ':is(.project-node, .project-slot-header)[data-task-id=middle] .project-expand')!.click();
    const count = (name: string) => performance.getEntriesByName(name).length;
    const layouts = () => count('placeTree') + count('composeProject');
    const initial = count('placeTree');
    const frame = window.requestAnimationFrame.bind(window);
    const work: number[] = [];
    let placements = 0, replacements = 0, moving = false;
    const observer = new MutationObserver(() => { moving = true; });
    observer.observe(stage, { attributes: true, attributeFilter: ['data-moving'] });
    const restore = ['tiles', 'frames', 'links', 'project-slots'].map(id => {
      const layer = byId(id);
      const replace = layer.replaceChildren.bind(layer);
      layer.replaceChildren = (...args) => { replacements++; replace(...args); };
      return () => { layer.replaceChildren = replace; };
    });
    window.requestAnimationFrame = cb => frame(now => {
      const before = layouts(), start = performance.now();
      const active = !!stage.dataset.projectAnimating;
      cb(now);
      if (active) {
        owner.getBoundingClientRect();
        work.push(performance.now() - start);
        placements += layouts() - before;
      }
    });
    const sample = () => {
      const { x, y, width, height } = owner.getBoundingClientRect();
      const group = document.querySelector('.task-edges[data-task-id=middle]');
      const clip = group?.getAttribute('clip-path')?.match(/#([^)]+)/)?.[1];
      const rect = clip && byId(clip).querySelector('rect');
      return {
        time: performance.now(), matrix: getComputedStyle(world).transform,
        active: stage.dataset.projectAnimating === 'true', state: owner.dataset.state,
        moving: !!stage.dataset.moving, x, y, width, height, top: downstream.getBoundingClientRect().top,
        clipWidth: rect ? rect.width.baseVal.value : 0, clipHeight: rect ? rect.height.baseVal.value : 0,
        path: path.getAttribute('d'), retained: owner.isConnected && path.isConnected && upstream.isConnected && unaffected.isConnected,
      };
    };
    let ready: { time: number; path: string | null } | undefined;
    const arrival = new MutationObserver(() => {
      if (owner.dataset.state === 'ready') ready ??= { time: performance.now(), path: path.getAttribute('d') };
    });
    arrival.observe(owner, { attributes: true, attributeFilter: ['data-state'] });
    const samples = [sample()];
    const expanding = !owner.matches('.project-slot');
    let reversal = -1;
    toggle();
    const deadline = performance.now() + 6000;
    do {
      await new Promise(frame);
      const pose = sample();
      samples.push(pose);
      if (reverseAt && reversal < 0 && pose.state === 'ready' &&
          parseFloat(owner.style.width) >= fullWidth * reverseAt) {
        reversal = samples.length - 1;
        toggle();
        samples.push(sample());
        continue;
      }
      if (!pose.active && (!expanding || reversal >= 0 || pose.state === 'ready')) break;
    } while (performance.now() < deadline);
    arrival.disconnect();
    observer.disconnect();
    window.requestAnimationFrame = frame;
    restore.forEach(fn => fn());
    return {
      samples, reversal, placements, replacements, moving, ready,
      measured: initial > 0 && count('composeProject') > 0, newLayouts: count('placeTree') - initial,
      p95: work.sort((a, b) => a - b)[Math.ceil(work.length * .95) - 1],
    };
  }, { fullWidth, reverseAt });
}

test('vertical project animates shell, clips and handoffs independently of the camera and reverses in flight', async t => {
  const { submit, newPage, client } = await setup(t, 1800, false);
  const reports = Array.from({ length: 100 }, (_, i): ReportEvent => ({
    v: 1, task_id: 'middle', actor: 'lead', type: 'progress', text: 'Check ' + i,
    event_id: 'check-' + i, base_version: i + 1, next: 'Verify', subtopic: 'Checks',
  }));
  await submit(noiseEvents('before')[0], noiseEvents('middle')[0], ...reports, noiseEvents('next')[0]);
  const detail = await readTask(client, 'middle');
  const skeleton = layoutProject([{ ...detail, open_problems: 0, closed_problems: 0, stage_count: 2 }]);
  const { width, height } = composeProject(skeleton,
    new Map([['middle', layoutTree(buildTree(detail.events)).bounds]])).slots.get('middle')!;
  const page = await newPage(1440, false, '/?project=Tracking', 'en-US', instrumentProject);
  await projectCard(page, 'next').waitFor();
  await settled(page);
  await expand(page, 'next').click();
  await page.locator('.project-slot[data-state=ready]').waitFor();
  await projectSettled(page);
  await page.locator('#view-mode [data-mode=full]').click();
  await projectSettled(page);
  const view = await fitOverview(page);
  // Let the loading placeholder finish before delivering the first real layout.
  await page.route('**/api/tasks/middle?after_seq=0', async route => {
    const response = await route.fetch();
    await page.locator('.project-slot[data-state=loading]').waitFor();
    await projectSettled(page);
    await route.fulfill({ response });
  }, { times: 1 });
  for (const action of ['expand', 'collapse', .25, .5, .75]) {
    const reverse = typeof action === 'number';
    const trace = await traceExpansion(page, width, reverse ? action : undefined);
    const { samples, reversal, placements, replacements, p95 } = trace;
    const first = samples[0], last = samples.at(-1)!;
    // Detail arrival starts at the settled placeholder. Collapse continues
    // past that height all the way to the smaller summary card.
    const loading = samples.find(s => s.state === 'loading' && !s.active);
    const lower = action === 'collapse' ? last : loading ?? first;
    const upper = reverse ? samples[reversal] ?? first : action === 'collapse' ? first : last;
    const middle = samples.filter(s => s.active && s.width > lower.width + .1 && s.width < upper.width - .1 &&
      s.height > lower.height + .1 && s.height < upper.height - .1);
    const widths = new Set(middle.map(s => s.width)).size;
    const paths = new Set(middle.map(s => s.path)).size;
    const matrices = new Set(samples.map(s => s.matrix)).size;
    const clips = new Set(middle.map(s => s.clipWidth)).size;
    const started = action === 'expand' ? trace.ready! : first;
    const duration = Math.round(last.time - started.time);
    t.diagnostic('Project motion ' + JSON.stringify({ action, widths, clips, paths, matrices, duration, p95, placements, replacements }));
    assert.ok(trace.measured && !trace.moving && !last.active);
    assert.equal(matrices, 1);
    assert.equal(placements, 0);
    assert.equal(replacements, 0);
    assert.ok(trace.newLayouts <= (action === 'collapse' ? 0 : 1));
    assert.ok(samples.every(s => s.retained && !s.moving && s.x === first.x && s.y === first.y));
    assert.deepEqual(await camera(page), view);
    if (reverse) {
      assert.ok(reversal > 0 && samples[reversal].active);
      const peak = samples[reversal];
      assert.ok(peak.width > first.width && peak.width < width * view.zoom);
      assert.equal(peak.width, samples[reversal + 1].width);
      assert.equal(peak.height, samples[reversal + 1].height);
      assert.ok(samples.slice(reversal).every(s => s.width <= peak.width + .1));
    } else {
      assert.ok(widths >= 4 && clips >= 4 && paths >= 4 && duration >= 200);
      assert.ok(new Set(middle.map(s => s.height)).size >= 4);
      assert.ok(new Set(middle.map(s => s.clipHeight)).size >= 4);
      const sign = action === 'expand' ? 1 : -1;
      for (const key of ['width', 'height', 'top', 'clipWidth', 'clipHeight'] as const) {
        const sequence = key.startsWith('clip') ? middle : samples;
        for (const [i, s] of sequence.entries()) if (i) {
          assert.ok(sign * (s[key] - sequence[i - 1][key]) >= -.1, key + ' must be monotonic');
        }
      }
    }
    if (action === 'expand') {
      assert.ok(loading);
      assert.equal(trace.ready?.path, loading.path);
      assert.equal(last.state, 'ready');
      assert.equal(await page.locator('.task-tiles[data-task-id=middle] .node').count(), 101);
      approx(last.width, width * view.zoom);
      approx(last.height, height * view.zoom);
      approx(last.top - first.top, last.height - first.height);
    } else {
      approx(last.width, 320 * view.zoom);
      approx(last.height, 216 * view.zoom);
      assert.equal(await page.locator(':is(.task-tiles, .task-frames, .task-edges)[data-task-id=middle]').count(), 0);
    }
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const instant = await traceExpansion(page, width);
  assert.ok(instant.samples.every(s => !s.active));
  approx(instant.samples.at(-1)!.width, width * view.zoom);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  // Delay a different task until after collapse. Its loading notice has no
  // execution layer to cross-fade with the restored task summary.
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/tasks/before?after_seq=0', async route => {
    await pending;
    await route.continue();
  }, { times: 1 });
  try {
    await expand(page, 'before').evaluate((button: HTMLElement) => button.click());
    await page.locator('.project-node[data-task-id=before][data-state=loading]').waitFor();
    await projectSettled(page);
    const summaryOpacity = await expand(page, 'before').evaluate((button: HTMLElement) => {
      button.click();
      return getComputedStyle(document.querySelector('.project-node[data-task-id=before] .project-open')!).opacity;
    });
    assert.equal(summaryOpacity, '1');
  } finally { release(); }
  await projectSettled(page);
  assert.equal(await page.evaluate(() => {
    document.querySelector<HTMLButtonElement>('.project-slot-header[data-task-id=middle] .project-expand')!.click();
    const animating = document.querySelector('[data-project-animating]') !== null;
    document.getElementById('lock')!.click();
    return animating && !document.querySelector(
      '[data-project-animating], .project-node, .project-slot-header, .task-edges, clipPath, .task-tiles, .task-frames');
  }), true);
});

async function checkHandoff(page: Page, from: string, to: string, exit?: string, entry?: string) {
  const route = edge(page, from, to);
  assert.equal(await route.count(), 1);
  const geometry = await route.evaluate((el, { from, to, exit, entry }) => {
    const path = el as SVGPathElement;
    const target = (task: string, event?: string) => document.querySelector(event
      ? '.node[data-task-id="' + task + '"][data-event-id="' + event + '"]'
      : '.project-node[data-task-id="' + task + '"]')!;
    const source = target(from, exit), dest = target(to, entry);
    const blocked = [...document.querySelectorAll('.project-node, .node, .cluster, .stage-label')]
      .filter(n => n !== source && n !== dest && !(n.matches('.project-node') &&
        [from, to].includes(n.getAttribute('data-task-id')!)))
      .map(n => n.getBoundingClientRect());
    const matrix = path.getScreenCTM()!;
    const at = (d: number) => path.getPointAtLength(d).matrixTransform(matrix);
    const length = path.getTotalLength();
    const start = at(0), end = at(length);
    const a = source.getBoundingClientRect(), b = dest.getBoundingClientRect();
    let hits = 0;
    for (let distance = 1; distance < length; distance += 2) {
      const p = at(distance);
      if (blocked.some(r => p.x > r.left && p.x < r.right && p.y > r.top && p.y < r.bottom)) hits++;
    }
    return {
      deltas: [start.x - a.left - a.width / 2, start.y - a.bottom,
        end.x - b.left - (entry ? 0 : b.width / 2), end.y - b.top - (entry ? b.height / 2 : 0)],
      marker: path.getAttribute('marker-end'), hits,
    };
  }, { from, to, exit, entry });
  assert.equal(geometry.marker, 'url(#handoff-arrow)');
  assert.equal(geometry.hits, 0, from + ' → ' + to);
  for (const delta of geometry.deltas) approx(delta, 0);
}

test('project handoffs join visible endpoints across folding, filtered terminals, branches and explicit recovery', async t => {
  const { submit, newPage } = await setup(t, 1800, false);
  const tasks = [
    ['upstream', undefined, 'done'], ['active', 'upstream'], ['failed', 'active', 'failed'],
    ['cancelled', 'active', 'cancelled'], ['retry', 'failed'], ['resume', 'cancelled'],
  ] as const;
  for (const [task_id, parent_task, result] of tasks) {
    const base = { task_id, v: 1, actor: 'lead', text: 'Review', next: 'Verify' } as const;
    await submit({ ...base, type: 'start', event_id: 'open', project: 'Routing', parent_task, base_version: 0 },
      { ...base, type: 'progress', event_id: 'check', base_version: 1 });
    if (result) await submit({ task_id, v: 1, actor: 'lead', type: 'finish', text: 'Complete',
      result, evidence: 'Verified', event_id: 'terminal', base_version: 2 });
    if (task_id === 'active') await submit(
      { ...base, type: 'decision', event_id: 'trunk', base_version: 2 },
      { ...base, type: 'progress', event_id: 'late', parent_id: 'check', subagent: 'peer', base_version: 3 });
  }
  const page = await newPage(1440, false, '/?project=Routing', 'en-US', async tab => {
    await projectSettings(tab, 'none', 'fit');
    await tab.emulateMedia({ reducedMotion: 'reduce' });
  });
  await projectCard(page, 'resume').waitFor();
  const toggle = async (id: string) => {
    const opening = !await projectSlot(page, id).count();
    await expand(page, id).evaluate((button: HTMLElement) => button.click());
    if (opening) await page.locator('.project-slot[data-task-id=' + id + '][data-state=ready]').waitFor();
    assert.equal(await page.locator('[data-project-animating]').count(), 0);
  };
  assert.equal(await page.locator('#links > .project-handoffs:not([clip-path]) > path.project-link').count(), 5);
  const check = (exit?: string, entry?: string) => checkHandoff(page, 'upstream', 'active', exit, entry);
  await check();
  await toggle('upstream');
  await check('terminal');
  await toggle('active');
  await check('terminal', 'open');
  await toggle('upstream');
  await check(undefined, 'open');
  await toggle('upstream');
  for (const id of ['failed', 'cancelled', 'retry', 'resume']) await toggle(id);
  await fitOverview(page);
  await check('terminal', 'open');
  for (const [dead, child] of [['failed', 'retry'], ['cancelled', 'resume']]) {
    await checkHandoff(page, 'active', dead, 'trunk', 'open');
    await checkHandoff(page, dead, child, 'terminal', 'open');
    assert.match((await edge(page, 'active', dead).getAttribute('class'))!, /dead-end/);
    assert.match((await edge(page, dead, child).getAttribute('class'))!, /recovery/);
  }
  const left = await box(slotHeader(page, 'failed')), right = await box(slotHeader(page, 'cancelled'));
  assert.ok(separate(left, right));
  approx(left.y, right.y);
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
    await page.locator('html[data-theme=' + colorScheme + ']').waitFor();
    const appearance = await page.evaluate(() => {
      const style = (selector: string) => getComputedStyle(document.querySelector(selector)!);
      const outer = style('.project-node.project-slot'), inner = style('.stage-frame > svg rect');
      const link = style('.project-link[data-from=upstream]'), recovery = style('.project-link.recovery');
      return {
        border: [outer.borderTopStyle, outer.borderTopWidth, outer.borderRadius], shadow: outer.boxShadow,
        stage: [inner.strokeWidth, inner.strokeDasharray, inner.boxShadow], color: link.stroke, width: parseFloat(link.strokeWidth),
        recovery: [recovery.stroke, recovery.strokeDasharray],
      };
    });
    assert.deepEqual(appearance.border, ['solid', '2px', '24px']);
    assert.notEqual(appearance.shadow, 'none');
    assert.deepEqual(appearance.stage, ['1px', '4px, 5px', 'none']);
    assert.ok(appearance.width >= 2.6 && appearance.width <= 3);
    assert.equal(appearance.color, colorScheme === 'light' ? 'rgb(67, 56, 202)' : 'rgb(129, 140, 248)');
    assert.deepEqual(appearance.recovery, [colorScheme === 'light' ? 'rgb(180, 83, 9)' : 'rgb(251, 191, 36)', '8px, 6px']);
  }
  await typeButton(page).click();
  await typeOption(page, 'start').uncheck();
  await typeOption(page, 'finish').uncheck();
  await escape(page);
  await check('check', 'check');
  await checkHandoff(page, 'active', 'failed', 'trunk', 'check');
  assert.equal(await page.locator('#minimap .map-slot').count(), tasks.length);
  assert.equal(await page.locator('#minimap .map-node').count(), await page.locator('.node').count());
  await checkViewport(page);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.locator('#canvas-stage[data-layout=compact]').waitFor();
  await fitOverview(page);
  await checkViewport(page);
  await check('check', 'check');
  await checkHandoff(page, 'active', 'cancelled', 'trunk', 'check');
});

async function stableFold(page: Page, button: Locator) {
  // A detail capsule changes identity to the card of its first member.
  const card = button.locator('..');
  const before = await camera(page);
  const anchor = await box(card);
  const state = await button.getAttribute('aria-expanded');
  await button.press('Enter');
  await projectSettled(page);
  assert.notEqual(await button.getAttribute('aria-expanded'), state);
  const after = await box(card);
  approx(after.x, anchor.x);
  approx(after.y, anchor.y);
  assert.deepEqual(await camera(page), before);
}

test('project controls preserve latest, fit and manual views including a partial card at the edge', async t => {
  const { submit, newPage } = await setup(t, 1800, false);
  const owner = 'owner';
  const peer = { v: 1, actor: 'lead', task_id: 'peer', type: 'start', project: 'Tracking', parent_task: 'anchor',
    text: 'Check peer', next: 'Continue', event_id: 'open', base_version: 0 } as const;
  await submit(noiseEvents('anchor')[0], ...noiseEvents(owner), peer);
  const page = await newPage(1440, false, '/?project=Tracking', 'en-US', async tab => {
    await projectSettings(tab);
    await tab.emulateMedia({ reducedMotion: 'reduce' });
  });
  await assertLatestCentered(page, projectCard(page, 'peer'));
  const pan = async (dx: number) => {
    await page.mouse.move(1320, 220);
    await page.mouse.down();
    await page.mouse.move(1320 + dx, 220, { steps: 5 });
    await page.mouse.up();
  };
  const ready = page.locator('.project-slot[data-state=ready]');
  for (const view of ['latest', 'fit', 'manual']) {
    if (view === 'fit') await fitOverview(page);
    if (view === 'manual') {
      await page.locator('#zoom-in').click();
      await pan(-56);
    }
    const held = await camera(page);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/tasks/owner?after_seq=0', async route => {
      const response = await route.fetch();
      await gate;
      await route.fulfill({ response });
    }, { times: 1 });
    try {
      await expand(page, owner).press('Enter');
      await page.locator('.project-slot[data-state=loading]').waitFor();
      assert.deepEqual(await camera(page), held);
      assert.ok(await expand(page, owner).evaluate(el => el === document.activeElement));
    } finally { release(); }
    await ready.waitFor();
    assert.deepEqual(await camera(page), held);
    for (const toggle of [page.locator('.cluster-toggle[data-first=e36]'), node(page, 'e03').locator('.branch-toggle')]) {
      await stableFold(page, toggle);
      await stableFold(page, toggle);
    }
    if (view === 'latest') {
      await typeButton(page).click();
      await typeOption(page, 'start').uncheck();
      const frame = await box(page.locator('.task-frames .stage-frame').first());
      approx(frame.x - (await box(projectSlot(page, owner))).x, 32 * held.zoom);
      await typeOption(page, 'start').check();
      await escape(page);
      assert.deepEqual(await camera(page), held);
    }
    for (const density of ['global', 'per-task']) {
      if (density === 'per-task') await applyCanvasOptions(page, { 'density-control': density });
      const group = page.locator(density === 'global' ? '#view-mode' : '.slot-density');
      for (const mode of ['full', density === 'global' ? 'condensed' : 'compact']) {
        await group.locator('[data-mode=' + mode + ']').press('Enter');
        assert.equal(await page.locator('.cluster').count(), mode === 'full' ? 0 : 2);
        assert.deepEqual(await camera(page), held);
      }
    }
    await applyCanvasOptions(page, { 'density-control': 'global' });
    await slotHeader(page, owner).locator('.project-preview').click();
    await page.locator('#hud-panel[data-preview]').waitFor();
    await escape(page);
    await slotHeader(page, owner).click({ button: 'right' });
    await page.locator('#hud-panel[data-preview]').waitFor();
    await escape(page);
    await expand(page, owner).press('Enter');
    assert.deepEqual(await camera(page), held);
    assert.equal(await projectSlot(page, owner).count(), 0);
    assert.ok(await expand(page, owner).evaluate(el => el === document.activeElement));
    await checkViewport(page);
  }
  await page.locator('#zoom-value').click();
  const start = await camera(page);
  // Leave just six pixels of the sibling inside the safe viewport after collapse.
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const interrupted = await page.evaluate(() => {
    document.getElementById('zoom-in')!.click();
    const stage = document.getElementById('canvas-stage')!;
    const moving = !!stage.dataset.moving;
    document.querySelector<HTMLElement>('.project-node[data-task-id=owner] .project-expand')!.click();
    return moving && !stage.dataset.moving && !!stage.dataset.projectAnimating;
  });
  assert.ok(interrupted);
  await ready.waitFor();
  await projectSettled(page);
  assert.deepEqual(await camera(page), start);
  await pan(44 + 6 - (start.x + 368 + 320));
  const partial = await camera(page);
  await expand(page, owner).click();
  await projectSettled(page);
  assert.deepEqual(await camera(page), partial);
  approx((await box(projectCard(page, 'peer'))).right, 50, 2);
  assert.ok((await box(projectCard(page, owner))).right < 0);

  await expand(page, owner).evaluate((button: HTMLElement) => button.click());
  await ready.waitFor();
  await projectSettled(page);
  await node(page, 'e35').locator('.node-open').press('Enter');
  await page.locator('#node-inspector').waitFor();
  await settled(page);
  await escape(page);
  const deep = await camera(page);
  assert.ok(deep.x + 688 * deep.zoom < 0);
  const panFrames = await page.evaluate(async () => {
    const stage = document.getElementById('canvas-stage')!;
    const world = document.getElementById('canvas-world')!;
    document.querySelector<HTMLButtonElement>('.project-slot-header .project-expand')!.click();
    const frames = [];
    do {
      await new Promise(requestAnimationFrame);
      const { a, e } = new DOMMatrix(getComputedStyle(world).transform);
      frames.push({ zoom: a, x: e, moving: !!stage.dataset.moving, active: !!stage.dataset.projectAnimating });
    } while (stage.dataset.moving || stage.dataset.projectAnimating);
    return frames;
  });
  assert.ok(panFrames.every(s => s.zoom === deep.zoom && (!s.active || !s.moving && s.x === deep.x)));
  assert.ok(new Set(panFrames.filter(s => s.moving).map(s => s.x)).size > 1);
  assert.ok((await camera(page)).x > deep.x);
  assert.ok((await box(projectCard(page, owner))).right > 44);
  t.diagnostic('Stationary controls in 3 views, partial sibling 6px, recovery ' +
    JSON.stringify({ zoom: deep.zoom, panFrames: panFrames.filter(s => s.moving).length }));

  await expand(page, owner).press('Enter');
  await ready.waitFor();
  await projectSettled(page);
  await page.evaluate(() => {
    document.querySelector<HTMLElement>('.project-slot-header .project-expand')!.click();
    document.querySelector<HTMLElement>('.project-node[data-task-id=anchor] .project-open')!.click();
  });
  await page.locator('#canvas-stage[data-level=task] .node').waitFor();
  assert.equal(await page.locator('[data-project-animating], .project-node, .project-slot-header, .task-edges, .task-tiles').count(), 0);
});

test('remembered multi-task entry waits for earlier geometry once and releases camera control on interaction', async t => {
  const { submit, newPage, approve } = await setup(t, 1800, false);
  await submit(...noiseEvents('earlier').slice(0, 5), ...noiseEvents('current').slice(0, 8));
  for (const mode of ['latest', 'fit'] as const) {
    const page = await newPage(1440, false, '/?project=Tracking', 'en-US', async tab => {
      await projectSettings(tab, 'remember', mode);
      await tab.emulateMedia({ reducedMotion: 'reduce' });
    });
    await node(page, 'e08').waitFor();
    await expand(page, 'earlier').press('Enter');
    const earlier = page.locator('.project-slot[data-task-id=earlier]');
    await page.locator('.project-slot[data-task-id=earlier][data-state=ready]').waitFor();
    for (const action of ['entry', 'zoom', 'density']) {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      await page.route('**/api/tasks/earlier?after_seq=0', async route => {
        const response = await route.fetch();
        await gate;
        await route.fulfill({ response });
      }, { times: 1 });
      let held: Awaited<ReturnType<typeof camera>> | undefined;
      try {
        await page.reload();
        await approve(page);
        await node(page, 'e08').waitFor();
        assert.equal(await earlier.getAttribute('data-state'), 'loading');
        if (action === 'zoom') await page.locator('#zoom-in').click();
        if (action === 'density') await page.locator('#view-mode [data-mode=full]').click();
        if (action !== 'entry') held = await camera(page);
      } finally { release(); }
      await page.locator('.project-slot[data-task-id=earlier][data-state=ready]').waitFor();
      if (held) assert.deepEqual(await camera(page), held);
      else if (mode === 'latest') await assertLatestCentered(page, node(page, 'e08'));
      else assert.deepEqual(await camera(page), await fitOverview(page));
    }
    await page.context().close();
  }
});

test('a reversing project collapse accepts a new detail and live delta at the presented pose', async t => {
  const { submit, newPage } = await setup(t, 1800, false);
  const events = noiseEvents('active');
  await submit(...events.slice(0, 8), noiseEvents('later')[0]);
  const page = await newPage(1440, false, '/?project=Tracking', 'en-US', async tab => {
    await projectSettings(tab);
    await tab.emulateMedia({ reducedMotion: 'no-preference' });
    await tab.clock.install({ time: new Date('2026-01-01') });
  });
  const toggle = () => expand(page, 'active').evaluate((button: HTMLElement) => button.click());
  const width = () => projectCard(page, 'active').evaluate((shell: HTMLElement) => parseFloat(shell.style.width));
  const active = page.locator('[data-project-animating=true]');
  const collapsed = await width();
  await toggle();
  await node(page, 'e08').waitFor();
  await projectSettled(page);
  const full = await width();
  const view = await camera(page);
  // Freeze the presented pose while real requests finish, independent of network latency.
  await page.clock.pauseAt(new Date('2026-01-02'));
  const retained = await page.locator('.task-tiles').elementHandle();
  await toggle();
  await page.clock.runFor(96);
  const partial = await width();
  assert.ok(partial > collapsed && partial < full);
  assert.ok(await retained.evaluate(el => el.hasAttribute('inert')));
  await toggle();
  await node(page, 'e08').waitFor();
  assert.equal(await width(), partial);
  assert.ok(await retained.evaluate(el => el.isConnected && !el.hasAttribute('inert')));
  await page.clock.runFor(64);
  const reversing = await width();
  assert.ok(partial < reversing && reversing < full);
  // Insert a new offscreen row while the large-map animation is culling DOM writes.
  await page.route('**/api/tasks', async route => {
    const response = await route.fetch();
    const index = await response.json();
    const last = index.tasks.find((task: TaskSummary) => task.task_id === 'later');
    for (let i = 1; i <= 200; i++) {
      const started_at = new Date(Date.parse(last.started_at) + i * 1000).toISOString();
      index.tasks.push({ ...last, task_id: 'added-' + i, started_at, parent_task: i === 1 ? 'later' : 'added-' + (i - 1) });
    }
    await route.fulfill({ response, json: index });
  });
  await submit(...events.slice(8, 11));
  await page.evaluate(() => dispatchEvent(new Event('online')));
  await node(page, 'e11').waitFor();
  const added = projectCard(page, 'added-200');
  await added.waitFor({ state: 'attached' });
  assert.ok(await added.evaluate((el: HTMLElement) => parseFloat(el.style.top) > innerHeight));
  assert.equal(await width(), reversing);
  assert.equal(await active.count(), 1);
  await page.clock.runFor(80);
  const advanced = await width();
  assert.ok(advanced > reversing);
  // A single late frame must advance the clip without snapping to the end.
  await page.clock.fastForward(320);
  assert.ok(await width() > advanced);
  assert.equal(await active.count(), 1);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await projectSettled(page);
  assert.ok(await width() > full);
  assert.deepEqual(await camera(page), view);
  assert.equal(await page.locator('.task-tiles .node').count(), 11);
});

test('project density changes keep keyboard focus and seed only new slots from history preferences', async t => {
  const { submit, newPage, detailRequests } = await setup(t, 1800, false);
  const a = 'older', b = 'recent';
  await submit(noiseEvents(a)[0], ...noiseEvents(b));
  const page = await newPage(1440, false, '/?project=Tracking', 'en-US',
    tab => tab.emulateMedia({ reducedMotion: 'reduce' }));
  const last = () => page.evaluate(() => JSON.parse(localStorage.getItem('sitrepd:last-history-view')!));
  const mode = (task: string, value: string) => slotHeader(page, task).locator('.slot-density [data-mode=' + value + ']');
  const compact = page.locator('#view-mode [data-mode=condensed]');
  const full = page.locator('#view-mode [data-mode=full]');
  await assertLatestCentered(page, page.locator('.cluster[data-capsule-id="@d:e36"]'));
  assert.deepEqual(detailRequests, ['/api/tasks/recent']);
  const focusAcrossPoll = async (button: Locator, sibling: string) => {
    assert.equal(await button.getAttribute('aria-pressed'), 'false');
    await button.focus();
    await submit(noiseEvents(sibling)[0]);
    await page.evaluate(() => dispatchEvent(new Event('online')));
    await projectCard(page, sibling).waitFor();
    assert.ok(await button.evaluate(el => document.activeElement === el));
  };
  await focusAcrossPoll(full, 'global-peer');
  await page.locator('#zoom-in').click();
  const manual = await camera(page);
  await applyCanvasOptions(page, {
    'density-control': 'per-task', 'history-view': 'full', 'entry-camera': 'fit', 'project-expansion': 'none',
  });
  assert.deepEqual(await camera(page), manual);
  assert.ok(await compact.isHidden());
  assert.equal(await mode(b, 'compact').getAttribute('aria-pressed'), 'true');
  await expand(page, a).press('Enter');
  await page.locator('.project-slot[data-task-id=older][data-state=ready]').waitFor();
  assert.equal(await mode(a, 'full').getAttribute('aria-pressed'), 'true');
  assert.equal(await mode(b, 'compact').getAttribute('aria-pressed'), 'true');
  assert.deepEqual(await camera(page), manual);
  await focusAcrossPoll(mode(b, 'full'), 'task-peer');
  const overview = await fitOverview(page);
  for (const [value, key] of [['full', 'Enter'], ['compact', 'Space']]) {
    const button = mode(b, value);
    await button.press(key);
    assert.equal(await button.getAttribute('aria-pressed'), 'true');
    assert.ok(await button.evaluate(el => document.activeElement === el));
    assert.deepEqual(await camera(page), overview);
    assert.equal(await last(), null);
  }
  await applyCanvasOptions(page, { 'history-view': 'remember' });
  await mode(b, 'compact').press('Space');
  assert.equal(await last(), null);
  await mode(b, 'full').press('Enter');
  assert.deepEqual(await last(), { v: 1, mode: 'full' });
  assert.equal(await page.locator('.cluster').count(), 0);
  // Another tab can move the controls while a slot button has keyboard focus.
  await page.evaluate(() => {
    const key = 'sitrepd:canvas-settings';
    localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key)!), densityControl: 'global' }));
    dispatchEvent(new StorageEvent('storage', { key }));
  });
  assert.equal(await page.locator('.slot-density').count(), 0);
  assert.ok(await compact.evaluate(el => document.activeElement === el));
  assert.equal(await compact.getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('.cluster').count(), 2);
  assert.equal(detailRequests.length, 2);

  await slotHeader(page, b).locator('.project-open').press('Enter');
  await page.locator('#canvas-stage[data-level=task] .node[data-event-id=e50]').waitFor();
  assert.deepEqual(await camera(page), await fitOverview(page));
  assert.equal(await full.getAttribute('aria-pressed'), 'true');
  await compact.click();
  const remembered = { v: 1, mode: 'compact' };
  assert.deepEqual(await last(), remembered);
  await page.locator('#replay').click();
  assert.equal(await full.getAttribute('aria-pressed'), 'true');
  await compact.click();
  assert.equal(await compact.getAttribute('aria-pressed'), 'true');
  await full.click();
  assert.deepEqual(await last(), remembered);
  await returnLive(page).click();
  assert.equal(await compact.getAttribute('aria-pressed'), 'true');
  await applyCanvasOptions(page, { 'history-view': 'full' });
  assert.equal(await compact.getAttribute('aria-pressed'), 'true');
  await page.locator('#project-back').click();
  await projectCard(page, b).waitFor();
  assert.equal(await page.locator('.project-slot').count(), 0);
  assert.equal(detailRequests.length, 3);
  await applyCanvasOptions(page, { 'project-expansion': 'remember' });
  assert.equal(await page.locator('.project-slot').count(), 0);
  await expand(page, b).press('Enter');
  await node(page, 'e50').waitFor();
  assert.equal(await full.getAttribute('aria-pressed'), 'true');
  await compact.click();
  await full.click();
  assert.deepEqual(await last(), remembered);
});

test('remote remembered slots follow only the active project and preserve manual framing', async t => {
  const { submit, newPage, url, detailRequests } = await setup(t, 1800, false);
  await submit(...noiseEvents('recent').slice(0, 8));
  const page = await newPage(1440, false, '/?project=Tracking', 'en-US', async tab => {
    await projectSettings(tab, 'remember', 'fit');
    await tab.emulateMedia({ reducedMotion: 'reduce' });
  });
  await node(page, 'e08').waitFor();
  assert.deepEqual(await camera(page), await fitOverview(page));
  await expand(page, 'recent').press('Enter');
  const empty = await page.evaluate(() => localStorage.getItem('sitrepd:project-expanded')!);
  await expand(page, 'recent').press('Enter');
  await node(page, 'e08').waitFor();
  const expanded = await page.evaluate(() => localStorage.getItem('sitrepd:project-expanded')!);
  const peer = await page.context().newPage();
  await peer.goto(url + '/icon.svg');
  await page.bringToFront();
  await page.locator('#zoom-in').click();
  const manual = await camera(page);
  const sync = (raw: string) => peer.evaluate(value => localStorage.setItem('sitrepd:project-expanded', value), raw);
  await page.evaluate(() => window.addEventListener('storage', () => { document.body.dataset.synced = 'true'; }, { once: true }));
  await sync(JSON.stringify({ v: 1, projects: { ['p:' + 'a'.repeat(43)]: [] } }));
  await page.locator('body[data-synced]').waitFor();
  assert.ok(await node(page, 'e08').isVisible());
  await sync(empty);
  await projectSlot(page, 'recent').waitFor({ state: 'detached' });
  assert.deepEqual(await camera(page), manual);
  await sync(expanded);
  await node(page, 'e08').waitFor();
  assert.deepEqual(await camera(page), manual);
  assert.equal(detailRequests.length, 3);
});

test('an inspector respects manual zoom when a peer changes earlier slots', async t => {
  const { submit, newPage, url } = await setup(t, 1800, false);
  await submit(...noiseEvents('earlier').slice(0, 6), ...noiseEvents('later').slice(0, 8));
  const page = await newPage(1440, false, '/?project=Tracking', 'en-US', async tab => {
    await projectSettings(tab, 'remember', 'fit');
    await tab.emulateMedia({ reducedMotion: 'reduce' });
  });
  const saved = () => page.evaluate(() => localStorage.getItem('sitrepd:project-expanded')!);
  await node(page, 'e08').waitFor();
  await expand(page, 'later').press('Enter');
  await expand(page, 'later').press('Enter');
  const one = await saved();
  await expand(page, 'earlier').press('Enter');
  const both = await saved();
  const first = page.locator('.project-slot[data-task-id=earlier][data-state=ready]');
  await first.waitFor();
  const peer = await page.context().newPage();
  await peer.goto(url + '/icon.svg');
  await page.bringToFront();
  await node(page, 'e08').locator('.node-open').press('Enter');
  await page.locator('#node-inspector[data-task-id=later]').waitFor();
  await page.locator('#zoom-out').click();
  const manual = await camera(page);
  const sync = (raw: string) => peer.evaluate(value => localStorage.setItem('sitrepd:project-expanded', value), raw);
  await sync(one);
  await first.waitFor({ state: 'detached' });
  assert.deepEqual(await camera(page), manual);
  await sync(both);
  await first.waitFor();
  assert.deepEqual(await camera(page), manual);
});

test('temporary minimap choices survive redraw and replay until the policy or auto breakpoint changes', async t => {
  const { newPage, submit } = await setup(t);
  await submit(...sample.slice(0, 2));
  const page = await newPage(640, false, '/', 'en-US');
  const map = page.locator('#minimap');
  const toggle = page.locator('#minimap-toggle');
  const saved = () => page.evaluate(() => localStorage.getItem('sitrepd:canvas-settings'));
  const resize = (width: number) => page.setViewportSize({ width, height: 900 });
  await map.waitFor();
  await toggle.click();
  assert.equal(await saved(), null);
  await resize(639);
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await resize(640);
  await map.waitFor();
  await applyCanvasOptions(page, { 'minimap-mode': 'hidden' });
  assert.ok(await map.isHidden());
  assert.equal(await map.locator('.map-node').count(), 2);
  const settings = await saved();
  await toggle.click();
  await resize(390);
  await page.locator('#lang-toggle').click();
  await submit(sample[2]);
  await node(page, 'e03').waitFor();
  assert.ok(await map.isVisible());
  await page.locator('#replay').click();
  assert.ok(await map.isVisible());
  await returnLive(page).click();
  assert.equal(await saved(), settings);
  await applyCanvasOptions(page, { 'minimap-mode': 'always' });
  assert.ok(await map.isVisible());
  await toggle.click();
  await resize(1440);
  assert.ok(await map.isHidden());
  await applyCanvasOptions(page, { 'minimap-mode': 'auto' });
  assert.ok(await map.isVisible());
  await toggle.click();
  await page.locator('#settings').click();
  await page.locator('#reset').click();
  await page.locator('#apply').click();
  assert.ok(await map.isVisible());
});

test('inline project keeps slow reads alive across index polls and fetches deltas only for expanded tasks', async t => {
  const { submit, newPage, detailRequests } = await setup(t, 1800, false);
  const id = 'cache:live';
  const events = noiseEvents(id);
  await submit(noiseEvents('idle')[0], ...events.slice(0, 3), noiseEvents('closed')[0],
    { v: 1, actor: 'lead', task_id: 'closed', type: 'finish', result: 'done',
      base_version: 1, event_id: 'done', text: 'Complete', evidence: 'Verified' });
  const path = '/api/tasks/cache%3Alive';
  const reads: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const page = await newPage(1440, false, '/?project=Tracking', 'en-US', async tab => {
    tab.on('request', request => {
      const { pathname, search } = new URL(request.url());
      if (pathname === path) reads.push(search);
    });
    await tab.route('**' + path + '?after_seq=0', async route => {
      const response = await route.fetch();
      await gate;
      await route.fulfill({ response });
    }, { times: 1 });
  });
  let manual: Awaited<ReturnType<typeof camera>>;
  try {
    await page.locator('.project-slot[data-state=loading]').waitFor();
    assert.equal(await expand(page, id).getAttribute('aria-expanded'), 'true');
    await page.locator('#zoom-in').click();
    manual = await camera(page);
    await applyCanvasOptions(page, { 'project-expansion': 'none' });
    assert.equal(await expand(page, id).getAttribute('aria-expanded'), 'true');
    await page.waitForResponse('**/api/tasks');
  } finally {
    release();
  }
  await node(page, 'e03').waitFor();
  assert.deepEqual(await camera(page), manual);
  assert.deepEqual(detailRequests, [path]);
  await submit(noiseEvents('idle')[1], events[3]);
  await node(page, 'e04').waitFor();
  assert.deepEqual(reads, ['?after_seq=0', '?after_seq=3']);
  assert.deepEqual(detailRequests, [path, path]);
  await expand(page, id).press('Enter');
  await submit(events[4]);
  await projectCard(page, id).locator('.project-unread').filter({ hasText: '+5' }).waitFor();
  assert.deepEqual(detailRequests, [path, path]);
  await page.route('**' + path + '?after_seq=0', route => route.fulfill({ status: 401 }), { times: 1 });
  await expand(page, id).press('Enter');
  await page.locator('#pair-code').waitFor();
  assert.equal(await page.locator('.project-slot, .project-slot-header, .node, .project-node').count(), 0);
});

test('inline project keeps newer details when a pending index returns an older snapshot', async t => {
  const { newPage, submit, detailRequests } = await setup(t);
  const events = noiseEvents('active');
  await submit(events[0]);
  const page = await newPage(1440, false, '/?project=Tracking', 'en-US', tab => projectSettings(tab));
  await expand(page, 'active').waitFor();
  await submit(noiseEvents('sibling')[0]);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let captured!: () => void;
  const ready = new Promise<void>(resolve => { captured = resolve; });
  await page.route('**/api/tasks', async route => {
    const response = await route.fetch();
    captured();
    await gate;
    await route.fulfill({ response });
  }, { times: 1 });
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  try {
    await ready;
    await submit(events[1]);
    await expand(page, 'active').press('Enter');
    await node(page, 'e02').waitFor();
  } finally {
    release();
  }
  await projectCard(page, 'sibling').waitFor();
  assert.equal(await node(page, 'e02').count(), 1);
  assert.deepEqual(detailRequests, ['/api/tasks/active']);
});

test('inline project discards a broken delta and rebuilds from zero on rollback or replacement', async t => {
  const { newPage, submit, client } = await setup(t);
  await submit(...sample.slice(0, 2));
  const early = await readTask(client, taskId);
  const page = await newPage(1440, false, '/?project=帮助中心迁移', 'en-US');
  await node(page, 'e02').waitFor();
  const request = '**/api/tasks/' + taskId + '?after_seq=';
  const refresh = () => page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.route(request + '2', async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.events[0].seq++;
    await route.fulfill({ response, json });
  }, { times: 1 });
  await submit(sample[2]);
  await refresh();
  await page.locator('.project-slot[data-state=error]').waitFor();
  assert.equal(await page.locator('.node').count(), 0);
  const retry = page.waitForRequest(request + '0');
  await refresh();
  await retry;
  await node(page, 'e03').waitFor();

  let snapshot = early;
  await page.route('**/api/tasks', async route => {
    const response = await route.fetch();
    const json = await response.json();
    const { started_at, updated_at, version } = snapshot;
    Object.assign(json.tasks[0], { started_at, updated_at, version });
    await route.fulfill({ response, json });
  });
  await page.route(request + '0', route => route.fulfill({ json: snapshot }));
  for (const started_at of [early.started_at, new Date(Date.parse(early.started_at) - 1000).toISOString()]) {
    await node(page, 'e01').locator('.node-open').press('Enter');
    snapshot = { ...early, started_at };
    const reload = page.waitForResponse(request + '0');
    await refresh();
    await reload;
    await page.locator('.project-slot[data-state=ready]').waitFor();
    assert.ok(await page.locator('#node-inspector').isHidden());
    assert.equal(await page.locator('.node').count(), 2);
  }
});

test('inline project keeps duplicate event, branch and capsule identities separate through folding, inspection and replay', async t => {
  const { submit, newPage, detailRequests, url } = await setup(t);
  const a = 'cache:trial', b = 'cache:live';
  await submit(...noiseEvents(a), ...noiseEvents(b));
  const page = await newPage(1440, false, '/?project=Tracking', 'en-US', async tab => {
    await projectSettings(tab);
    await tab.emulateMedia({ reducedMotion: 'reduce' });
    await tab.clock.install({ time: new Date('2026-01-01') });
  });
  await projectCard(page, b).waitFor();
  const controls = page.locator('#view-mode:visible, #node-filter:visible, #spotlight:visible');
  assert.equal(await controls.count(), 0);
  assert.deepEqual(detailRequests, []);
  const before = await fitOverview(page);
  const older = await box(projectCard(page, a)), recent = await box(projectCard(page, b));
  await projectCard(page, b).locator('.project-preview').click();
  await page.locator('#hud-panel[data-preview] .project-expand').click();
  const cluster = (id: string) => page.locator(`.cluster[data-task-id="${id}"][data-capsule-id="@d:e36"]`);
  await cluster(b).waitFor();
  assert.deepEqual(await camera(page), before);
  approx((await box(projectSlot(page, b))).x, recent.x);
  assert.equal(await controls.count(), 3);
  await expand(page, a).click();
  await cluster(a).waitFor();
  assert.deepEqual(await camera(page), before);
  assert.equal(await controls.count(), 3);
  for (const id of ['replay', 'replay-stage', 'topic-rail', 'unread', 'modules']) {
    assert.ok(await page.locator('#' + id).isHidden(), id);
  }
  assert.equal(await page.locator('#project-slots > article.project-node.project-slot').count(), 2);
  assert.equal(page.url(), url + '/?project=Tracking');
  const first = await box(projectSlot(page, a));
  const second = await box(projectSlot(page, b));
  approx(first.x, older.x);
  approx(first.y, older.y);
  approx(second.x, recent.x);
  approx(second.y - recent.y, first.height - older.height);
  assert.ok(first.bottom < second.y);
  assert.ok(first.width > 1440);
  assert.equal(await page.locator('.project-handoffs > .project-link.handoff').count(), 1);
  assert.equal(await edge(page, a, b).count(), 1);
  assert.equal(await page.locator('.stage-frame[data-task-id]').count(), 6);
  assert.deepEqual(await edge(page, 'e01', 'e02').evaluateAll(edges => edges.map(e => e.getAttribute('data-task-id')).sort()),
    [a, b].sort());
  await page.locator('#spotlight').click();
  assert.deepEqual(await page.locator('.spotlight .project-link').evaluateAll(links =>
    links.map(link => getComputedStyle(link).opacity)), ['1']);
  await page.locator('#spotlight').click();
  await page.locator('#view-mode [data-mode=full]').click();
  assert.equal(await page.locator('.cluster').count(), 0);
  await page.locator('#view-mode [data-mode=condensed]').click();
  assert.equal(await page.locator('.cluster').count(), 4);
  assert.deepEqual(await camera(page), before);
  const tab = await page.context().newPage();
  await tab.goto(url + '/icon.svg');
  await tab.evaluate(() => localStorage.setItem('sitrepd:canvas-settings',
    JSON.stringify({ v: 1, projectExpansion: 'none', densityControl: 'per-task', entryCamera: 'latest' })));
  await page.bringToFront();
  await page.locator('#view-mode').waitFor({ state: 'hidden' });
  await fitOverview(page);
  const density = slotHeader(page, a).locator('.slot-density button');
  await density.filter({ hasText: 'Full' }).click();
  assert.equal(await cluster(a).count(), 0);
  assert.equal(await cluster(b).count(), 1);
  await density.filter({ hasText: 'Compact' }).press('Enter');
  await cluster(a).locator('.cluster-toggle').press('Enter');
  assert.equal(await node(page, 'e36').getAttribute('data-task-id'), a);
  assert.equal(await cluster(b).count(), 1);
  const item = (task: string, event: string) => page.locator(`.node[data-task-id="${task}"][data-event-id="${event}"]`);
  await item(a, 'e03').locator('.branch-toggle').press('Enter');
  assert.equal(await node(page, 'e04').getAttribute('data-task-id'), b);
  const manual = await camera(page);
  await density.filter({ hasText: 'Compact' }).press('Enter');
  assert.deepEqual(await camera(page), manual);
  await item(b, 'e01').locator('.node-open').press('Enter');
  for (const [key, id] of [
    ['ArrowRight', 'e02'], ['ArrowRight', 'e03'], ['ArrowRight', 'e04'],
    ['ArrowDown', 'e05'], ['ArrowUp', 'e04'], ['ArrowLeft', 'e03'],
  ]) {
    await page.keyboard.press(key);
    assert.equal(await page.locator('.node.selected').getAttribute('data-task-id'), b);
    assert.equal(await page.locator('#node-inspector[data-task-id="' + b + '"]').getAttribute('data-event-id'), id);
  }
  await typeButton(page).click();
  await typeOption(page, 'decision').uncheck();
  await escape(page);
  await item(b, 'e03').locator('.node-open').press('Enter');
  await page.keyboard.press('ArrowLeft');
  await page.locator('#node-inspector .show-category').click();
  assert.ok(await item(b, 'e02').locator('.node-open:focus').isVisible());
  assert.equal(await node(page, 'e02').count(), 2);
  assert.equal(await node(page, 'e04').getAttribute('data-task-id'), b);
  assert.equal(detailRequests.length, 2);
  const selected = await box(item(b, 'e02'));
  const inspecting = await camera(page);
  await expand(page, a).evaluate((button: HTMLElement) => button.click());
  const moved = await box(item(b, 'e02'));
  assert.ok(moved.y < selected.y);
  assert.deepEqual(await camera(page), inspecting);
  assert.equal(await page.locator('#node-inspector').getAttribute('data-task-id'), b);
  await page.clock.pauseAt(new Date('2026-01-02'));
  await page.locator('#replay-node').click();
  await replayRange(page).waitFor();
  await checkReplay(page, 2, 50, true);
  assert.equal(new URL(page.url()).searchParams.get('task'), b);
  assert.equal(await page.locator('.project-slot-header, .project-slot, .project-node').count(), 0);
});

test('inline project remembers opaque selections and explicit collapse, recovers filtered slots and clears on lock', async t => {
  const { submit, newPage, approve, detailRequests } = await setup(t, 1800, false);
  const a = 'cache:trial', b = 'cache:live';
  const events = noiseEvents(a);
  await submit(events[0], events[1], noiseEvents(b)[0]);
  const page = await newPage(1440, false, '/?project=Tracking', 'en-US', async tab => {
    await projectSettings(tab, 'remember', 'fit');
    await tab.emulateMedia({ reducedMotion: 'reduce' });
  });
  const controls = page.locator('#view-mode:visible, #node-filter:visible, #spotlight:visible');
  const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem('sitrepd:project-expanded')!));
  await node(page, 'e01').waitFor();
  assert.equal(await node(page, 'e01').getAttribute('data-task-id'), b);
  assert.deepEqual(await camera(page), await fitOverview(page));
  await expand(page, a).click();
  await node(page, 'e02').waitFor();
  const { v, projects } = await saved();
  assert.equal(v, 1);
  const [key] = Object.keys(projects);
  assert.match(key, /^p:[\w-]{43}$/);
  assert.equal(projects[key].length, 2);
  for (const hash of projects[key]) assert.match(hash, /^e:[\w-]{43}$/);
  await typeButton(page).click();
  await typeOption(page, 'start').uncheck();
  await escape(page);
  await fitOverview(page);
  assert.equal(await page.locator('.project-node').count(), 2);
  assert.ok(await page.locator('#no-matches').isHidden());
  assert.equal(await node(page, 'e02').count(), 1);
  await projectSlot(page, b).locator('.slot-reset').click();
  assert.equal(await node(page, 'e01').count(), 2);
  await page.locator(`.node[data-task-id="${b}"] .node-open`).press('Enter');
  await slotHeader(page, b).locator('.project-expand').click();
  assert.ok(await page.locator('#node-inspector').isHidden());
  assert.ok(await expand(page, b).evaluate(el => el === document.activeElement));
  await page.reload();
  await approve(page);
  await node(page, 'e02').waitFor();
  assert.equal(await node(page, 'e01').getAttribute('data-task-id'), a);
  await slotHeader(page, a).locator('.project-expand').click();
  assert.equal(await controls.count(), 0);
  assert.deepEqual((await saved()).projects[key], []);
  const before = detailRequests.length;
  await page.reload();
  await approve(page);
  await projectCard(page, b).waitFor();
  assert.equal(await page.locator('.project-slot').count(), 0);
  assert.equal(detailRequests.length, before);
  await expand(page, b).click();
  await node(page, 'e01').locator('.node-open').click();
  assert.equal(await page.evaluate(() => {
    document.getElementById('lock')!.click();
    return !!document.querySelector('.project-node, .project-slot-header, .project-link, .task-edges, .node, #node-inspector[data-task-id]') ||
      /cache:live|cache:trial|Tracking|Enable project tracking/.test(document.body.innerHTML + JSON.stringify([localStorage, sessionStorage]));
  }), false);
});

test('inline project reclaims header space when the minimap hides on resize', async t => {
  const { newPage, submit } = await setup(t);
  await submit(...fixture('demo/project-en.ndjson'));
  const page = await newPage(1440, false, '/?project=Help+Center+Migration', 'en-US',
    tab => tab.emulateMedia({ reducedMotion: 'reduce' }));
  await page.locator('.project-slot[data-state=ready]').waitFor();
  await fitOverview(page);
  await expand(page, 'docs-move').click();
  await page.locator('.project-slot[data-task-id=docs-move][data-state=ready]').waitFor();
  await page.locator('.node[data-task-id=docs-move][data-event-id=e01] .node-open').press('Enter');
  await page.locator('#replay-node').focus();
  await page.setViewportSize({ width: 1350, height: 860 });
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.ok(await page.locator('#replay-node:focus').isVisible());
  await fitOverview(page);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.locator('#minimap').waitFor({ state: 'hidden' });
  const lower = slotHeader(page, 'docs-localize');
  await lower.waitFor();
  assert.ok(separate(await box(slotHeader(page, 'docs-move')), await box(lower)));
  await lower.locator('.project-expand').click();
  assert.equal(await page.locator('.project-slot').count(), 1);
});

test('inline project headers follow horizontal pans and stay clickable at desktop and mobile zoom levels', async t => {
  const { submit, newPage } = await setup(t);
  await submit(...noiseEvents(taskId).slice(0, 18));
  for (const width of [1440, 320]) {
    const touch = width === 320;
    const activate = (button: Locator) => touch ? button.tap() : button.click();
    const page = await newPage(width, touch, '/?project=Tracking', 'en-US', async tab => {
      if (touch) await tab.setViewportSize({ width, height: 568 });
      await tab.emulateMedia({ reducedMotion: 'reduce' });
    });
    await assertLatestCentered(page, node(page, 'e18'));
    await checkViewport(page);
    const header = slotHeader(page, taskId);
    const bar = await box(header);
    assert.ok((await box(projectSlot(page, taskId))).x < 0);
    for (const zoom of [1, 1.24]) {
      if (zoom > 1) await activate(page.locator('#zoom-in'));
      const before = await camera(page);
      approx(before.zoom, zoom, .001);
      await page.mouse.move(width / 4, 330);
      await page.mouse.down();
      await page.mouse.move(width / 4 + width / 3, 330, { steps: 6 });
      await page.mouse.up();
      approx((await camera(page)).x - before.x, width / 3);
      const rect = await box(header);
      assert.ok(rect.x >= 0 && rect.right <= width);
      approx(rect.height, bar.height);
      for (const dock of await page.locator('.dock').all()) assert.ok(separate(rect, await box(dock)));
    }
    await header.hover();
    await page.mouse.wheel(0, 240);
    await page.waitForFunction(() => Number(document.getElementById('canvas-stage')!.dataset.zoom) < 1);
    await activate(header.locator('.project-expand'));
    assert.equal(await projectSlot(page, taskId).count(), 0);
    assert.equal(await expand(page, taskId).getAttribute('aria-expanded'), 'false');
    const collapsed = await camera(page);
    await activate(expand(page, taskId));
    await node(page, 'e18').waitFor();
    assert.deepEqual(await camera(page), collapsed);
    const overview = await fitOverview(page);
    if (touch) {
      assert.ok(overview.zoom < .22);
      await activate(header.locator('.project-expand'));
      approx((await camera(page)).zoom, overview.zoom, .001);
      await activate(page.locator('#zoom-out'));
      assert.ok((await camera(page)).zoom <= overview.zoom);
      await expand(page, taskId).press('Enter');
      await node(page, 'e18').waitFor();
      await fitOverview(page);
    }
    await activate(header.locator('.project-open'));
    await page.locator('#canvas-stage[data-level=task]').waitFor();
    assert.equal(new URL(page.url()).searchParams.get('task'), taskId);
    assert.equal(await header.count(), 0);
    await page.context().close();
  }
});

const historicalMarkup = '<img src="/no-such-file" onerror="alert(1)">';

async function reminderWorkspace(t: TestContext) {
  const { newPage, submit, detailRequests } = await setup(t, 1800, false);
  const source = { v: 1, actor: 'lead', task_id: 'cache-trial', next: 'Measure again' } as const;
  const target = { ...source, task_id: 'cache:live' };
  const start = { type: 'start', event_id: 'start', base_version: 0, project: 'Cache', text: 'Cache retry latency' } as const;
  const problem = { type: 'problem', event_id: 'slow', base_version: 1, text: 'Cache retry timeout' } as const;
  await submit({ ...source, ...start }, { ...source, ...problem },
    { ...source, type: 'method', event_id: 'batch', base_version: 2, parent_id: 'slow', text: 'Batch requests' },
    { ...source, type: 'progress', event_id: 'dropped', base_version: 3, parent_id: 'batch', outcome: 'dropped',
      text: historicalMarkup, detail: 'Blocked ' + 'attempt'.repeat(13) },
    { ...target, ...start }, { ...target, ...problem });
  const requests: string[] = [];
  const page = await newPage(320, true, '/?project=Cache', 'en-US', async tab => {
    await projectSettings(tab);
    await tab.emulateMedia({ reducedMotion: 'reduce' });
    tab.on('request', request => {
      const { pathname, search } = new URL(request.url());
      if (pathname.startsWith('/api/reminders/')) requests.push(pathname + search);
    });
  });
  const open = projectCard(page, target.task_id).locator('.project-open');
  await open.waitFor();
  assert.deepEqual(requests, []);
  assert.deepEqual(detailRequests, []);
  await open.tap();
  await node(page, 'slow').waitFor();
  await settled(page);
  assert.deepEqual(requests, []);
  assert.deepEqual(detailRequests, ['/api/tasks/cache%3Alive']);
  return { page, requests, submit, source, target, detailRequests };
}

test('disabling historical hints aborts reads and re-enabling fetches once for the current live surface', async t => {
  const { page, requests, submit, target } = await reminderWorkspace(t);
  const problems = moduleButton(page, 'problems');
  const record = page.locator('#hud-panel .record[data-jump=slow]');
  const panel = page.locator('#node-inspector[data-event-id=slow]');
  const history = page.locator('.reminders');
  const enable = (value: boolean) => applyCanvasOptions(page, { 'show-reminders': value });
  const path = '/api/reminders/cache%3Alive?version=2';
  // Hold the first response until its AbortSignal fires, then deliver it anyway.
  await page.evaluate(() => {
    const send = window.fetch;
    window.fetch = async (url, init) => {
      if (!String(url).startsWith('/api/reminders/')) return send(url, init);
      window.fetch = send;
      const response = send(url, { ...init, signal: undefined });
      await new Promise(resolve => init!.signal!.addEventListener('abort', resolve, { once: true }));
      document.body.dataset.aborted = String(init!.signal!.reason.name);
      return response;
    };
  });
  const loading = page.waitForResponse('**/api/reminders/**');
  await problems.click();
  await loading;
  await enable(false);
  await page.locator('body[data-aborted=AbortError]').waitFor();
  assert.ok(await record.isVisible());
  assert.equal(await history.count(), 0);
  await record.click();
  await panel.waitFor();
  await problems.click();
  await record.waitFor();
  assert.deepEqual(requests, [path]);
  await enable(true);
  await page.locator('#hud-panel .reminders').waitFor();
  assert.deepEqual(requests, [path, path]);
  await enable(false);
  assert.equal(await history.count(), 0);
  await record.click();
  await panel.waitFor();
  await submit({ ...target, type: 'progress', event_id: 'retry', base_version: 2, text: 'Retry timeout' });
  await node(page, 'retry').waitFor();
  assert.deepEqual(requests, [path, path]);
  await enable(true);
  await panel.locator('.reminders').waitFor();
  assert.deepEqual(requests, [path, path, '/api/reminders/cache%3Alive?version=3&problem_seq=2']);
  await enable(false);
  assert.equal(await history.count(), 0);
  await escape(page);
  await enable(true);
  assert.equal(requests.length, 3);
  await problems.click();
  await history.waitFor();
  await page.locator('#settings').click();
  await page.getByRole('checkbox', { name: 'Problems', exact: true }).uncheck();
  await page.locator('#apply').click();
  assert.ok(await page.locator('#hud-panel').isHidden());
  assert.equal(await history.count(), 0);
  assert.equal(requests.length, 4);
});

test('320px Problems and problem inspection load untrusted history only on demand outside replay', async t => {
  const { page, requests, submit, target, detailRequests } = await reminderWorkspace(t);
  const button = moduleButton(page, 'problems');
  const path = '/api/reminders/cache%3Alive?version=2';
  const history = page.locator('.reminders');
  const record = page.locator('#hud-panel .record[data-jump=slow]');
  await button.tap();
  await history.waitFor();
  assert.match(await history.innerText(), /Untrusted historical reports/);
  assert.ok((await history.innerText()).includes(historicalMarkup));
  assert.equal(await history.locator('img, a, [data-jump]').count(), 0);
  assert.ok(await history.evaluate(el => el.scrollWidth === el.clientWidth));
  await page.locator('#lang-toggle').tap();
  assert.match(await history.innerText(), /同项目历史失败方案/);
  assert.deepEqual(requests, [path]);
  await record.tap();
  await page.locator('#node-inspector .reminders').waitFor();
  assert.match(await history.innerText(), /cache-trial · #4/);
  assert.ok(await history.evaluate(el => el.scrollWidth === el.clientWidth));
  assert.deepEqual(requests, [path, path + '&problem_seq=2']);
  assert.equal(detailRequests.length, 1);
  assert.equal(await page.evaluate(() => {
    document.getElementById('replay-node')!.click();
    return document.querySelectorAll('.reminders').length;
  }), 0);
  await checkReplay(page, 2, 2);
  await button.tap();
  await record.tap();
  await page.locator('#node-inspector[data-event-id=slow]').waitFor();
  await page.locator('#replay-prev').tap();
  await page.locator('#replay-next').tap();
  await submit({ ...target, type: 'progress', event_id: 'measure', base_version: 2, text: 'Measure latency' });
  await page.locator('#replay-live').waitFor();
  assert.equal(await history.count(), 0);
  assert.equal(requests.length, 2);
  await returnLive(page).tap();
  await button.tap();
  await history.waitFor();
  assert.equal(requests.at(-1), '/api/reminders/cache%3Alive?version=3');
  assert.equal(await page.evaluate(marker => {
    document.getElementById('lock')!.click();
    return !!document.querySelector('.reminders') || document.body.textContent!.includes(marker) ||
      JSON.stringify([localStorage, sessionStorage]).includes(marker);
  }, historicalMarkup), false);
});

test('live reminders track parallel drops and clear on policy changes, navigation or unauthorized reads', async t => {
  const { page, target, source, submit, requests, detailRequests } = await reminderWorkspace(t);
  const button = moduleButton(page, 'problems');
  await button.tap();
  await page.locator('.reminders').waitFor();
  await submit({ ...source, type: 'method', event_id: 'bypass', parent_id: 'slow', outcome: 'dropped',
    base_version: 4, text: 'Bypass retries' });
  await page.locator('.reminder').filter({ hasText: 'Bypass retries' }).waitFor();
  assert.deepEqual(requests, Array(2).fill('/api/reminders/cache%3Alive?version=2'));
  assert.equal(detailRequests.length, 1);
  // A missing revision means the daemon could not confirm its policy on disk.
  await page.route('**/api/tasks', async route => {
    await route.fulfill({ json: await (await route.fetch()).json() });
  }, { times: 1 });
  await page.locator('.reminders').waitFor({ state: 'detached' });
  assert.equal(requests.length, 2);
  await page.locator('.reminders').waitFor();
  const path = '**/api/reminders/**';
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(path, async route => {
    const response = await route.fetch();
    await gate;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    const reload = page.waitForRequest(path);
    await page.route('**/api/tasks', async route => {
      const response = await route.fetch();
      await route.fulfill({ response, headers: { ...response.headers(), 'x-sitrepd-policy-revision': '999' } });
    }, { times: 1 });
    await reload;
    assert.equal(await page.locator('.reminders').count(), 0);
    await page.locator('#project-back').tap();
    await projectCard(page, target.task_id).waitFor();
  } finally {
    release();
  }
  await projectCard(page, target.task_id).locator('.project-open').tap();
  await node(page, 'slow').waitFor();
  assert.ok(!(await page.locator('body').textContent())!.includes(historicalMarkup));
  await page.route(path, route => route.fulfill({ status: 401 }), { times: 1 });
  await button.tap();
  await page.locator('#pair-code').waitFor();
  assert.equal(await page.locator('.reminders, .task, .node').count(), 0);
});

const reviewPath = '**/api/decision-reviews/**';
const reviewMarkers = '.review-count, .review-pill, .decision-review';

for (const lang of ['en', 'zh']) {
  test(`decision reviews leave all six ${lang} demo decisions unmarked`, async t => {
    const { newPage, submit } = await setup(t);
    if (lang === 'zh') await submit(...sample);
    await submit(...fixture(`demo/project-${lang}.ndjson`));
    let loaded!: Promise<Response>;
    const page = await newPage(960, false, '/?task=docs-move', lang, async tab => {
      loaded = tab.waitForResponse(reviewPath);
    });
    assert.deepEqual((await (await loaded).json()).items, []);
    const button = moduleButton(page, 'decisions');
    assert.equal(await button.locator('.mono').innerText(), '6');
    await button.click();
    assert.equal(await page.locator('#hud-panel .record').count(), 6);
    assert.equal(await page.locator(reviewMarkers).count(), 0);
  });
}

test('320px decision reviews follow later project work on a closed task and stay out of replay', async t => {
  const { newPage, submit, detailRequests } = await setup(t, 1800, false);
  const source = { v: 1, actor: 'lead', task_id: 'redirects', next: 'Verify' } as const;
  const files = ['migration/redirects.ts'];
  await submit(...fixture('demo/project-en.ndjson'),
    { ...source, type: 'start', project: 'Help Center Migration', text: 'Revise routing', event_id: 'start', base_version: 0 });
  const requests: string[] = [];
  const page = await newPage(320, true, '/?project=Help+Center+Migration', 'en-US', async tab => {
    await projectSettings(tab);
    await tab.emulateMedia({ reducedMotion: 'reduce' });
    tab.on('request', request => {
      const { pathname, search } = new URL(request.url());
      if (pathname.startsWith('/api/decision-reviews/')) requests.push(pathname + search);
    });
  });
  const open = projectCard(page, 'docs-move').locator('.project-open');
  await open.waitFor();
  await fitOverview(page);
  assert.deepEqual([requests, detailRequests], [[], []]);
  await Promise.all([page.waitForResponse(reviewPath), open.tap()]);
  const button = moduleButton(page, 'decisions');
  const record = page.locator('#hud-panel [data-jump=e06]');
  const card = page.locator('#node-inspector[data-event-id=e06]');
  const advice = card.locator('.decision-review');
  await button.tap();
  await record.tap();
  await card.waitFor();
  assert.equal(await advice.count(), 0);
  const view = await camera(page);
  const top = await card.evaluate(el => { el.scrollTop = 32; return el.scrollTop; });
  await submit({ ...source, type: 'start', task_id: 'other', project: 'Other', text: 'Check reports', event_id: 'start', base_version: 0 });
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.locator('nav [data-task-id=other]').waitFor({ state: 'attached' });
  assert.equal(requests.length, 1);
  await submit({ ...source, type: 'progress', event_id: 'changed', base_version: 1, text: 'New redirect mapping', files });
  await advice.waitFor();
  assert.match(await advice.innerText(), /later task in this project reported a change to an associated file/);
  assert.equal(await card.evaluate(el => el.scrollTop), top);
  assert.deepEqual(await camera(page), view);
  assert.deepEqual(requests, Array(2).fill('/api/decision-reviews/docs-move?version=15'));
  assert.deepEqual(detailRequests, ['/api/tasks/docs-move']);
  assert.equal(await button.locator('.mono').textContent(), '6 · ⚠ 1');
  assert.ok(await page.locator('#modules').evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.equal(await card.locator('.original').innerText(), 'Match by article ID');
  assert.ok(await card.evaluate(el => el.scrollWidth === el.clientWidth));
  await checkViewport(page);
  await page.locator('#settings').click();
  await page.getByLabel('Q&A', { exact: true }).check();
  await page.locator('#apply').click();
  for (const language of ['en', 'zh-CN']) {
    assert.equal(await page.locator('html').getAttribute('lang'), language);
    for (const width of [2000, 1440, 1100, 930, 760, 759, 640, 540, 460, 390, 380, 320]) {
      await page.setViewportSize({ width, height: width === 320 ? 568 : 900 });
      await checkViewport(page);
      assert.equal(await page.locator('#hud-top-right > .square:visible').count(), 5);
      assert.deepEqual(await moduleIds(page), ['problems', 'decisions', 'requests']);
      assert.equal(await button.locator('.mono').textContent(), '6 · ⚠ 1');
      assert.ok(await page.locator('#modules').evaluate(el => el.scrollWidth <= el.clientWidth), language + width);
    }
    await page.locator('#lang-toggle').click();
  }
  await page.setViewportSize({ width: 320, height: 900 });
  await button.tap();
  assert.equal(await record.locator('.review-pill').innerText(), 'Needs review');
  assert.equal(await page.locator('#hud-panel .record').count(), 6);
  assert.ok(await page.locator('#hud-panel').evaluate(el => el.scrollWidth === el.clientWidth));
  await page.locator('#lang-toggle').tap();
  assert.equal(await record.locator('.review-pill').innerText(), '待复核');
  await record.tap();
  assert.match(await advice.innerText(), /待复核.*关联文件变更/s);
  assert.equal(await page.evaluate(() => {
    document.getElementById('replay-node')!.click();
    return document.querySelectorAll('.review-pill, .decision-review, .review-count').length;
  }), 0);
  await replayRange(page).fill('8');
  await button.tap();
  await record.tap();
  await card.waitFor();
  await replayRange(page).fill('13');
  await submit({ ...source, type: 'problem', event_id: 'broken', base_version: 2, text: 'Routing loop', files });
  await page.locator('nav [data-task-id=redirects] .unread').filter({ hasText: '3' }).waitFor({ state: 'attached' });
  assert.equal(await page.locator(reviewMarkers).count(), 0);
  assert.equal(requests.length, 2);
  await returnLive(page).tap();
  await button.tap();
  await record.locator('.review-pill').waitFor();
  await record.tap();
  assert.match(await advice.innerText(), /相关问题/);
  assert.equal(requests.length, 3);
  assert.equal(await page.evaluate(() => {
    document.getElementById('lock')!.click();
    return !!document.querySelector('.review-count, .review-pill, .decision-review') ||
      /later_problem|file_change|待复核/.test(JSON.stringify([localStorage, sessionStorage]));
  }), false);
});

test('decision reviews on demand reject malformed, obsolete and unauthorized batches', async t => {
  const { newPage, submit } = await setup(t, 1800, false);
  const task = { v: 1, actor: 'lead', task_id: 'cache:review', next: 'Check' } as const;
  await submit({ ...task, type: 'start', text: 'Cache checks', project: 'Cache', base_version: 0, event_id: 'start' },
    { ...task, type: 'decision', text: 'Use a cache', outcome: 'adopted', base_version: 1, event_id: 'cache' },
    { ...task, type: 'problem', text: 'Cache overflow', parent_id: 'cache', base_version: 2, event_id: 'overflow' });
  const requests: string[] = [];
  const page = await newPage(1200, false, '/?task=cache%3Areview', 'en-US', async tab => {
    await tab.addInitScript(() => localStorage.setItem('sitrepd:modules', JSON.stringify([{ id: 'decisions', visible: false }])));
    tab.on('request', request => {
      if (request.url().includes('/api/decision-reviews/')) requests.push(new URL(request.url()).search);
    });
  });
  await node(page, 'cache').waitFor();
  await fitOverview(page);
  assert.deepEqual(requests, []);
  await page.route(reviewPath, async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.items[0].text = historicalMarkup;
    await route.fulfill({ response, json });
  }, { times: 1 });
  const inspect = node(page, 'cache').locator('.node-open');
  const advice = page.locator('#node-inspector .decision-review');
  await Promise.all([page.waitForResponse(reviewPath), inspect.click()]);
  await settled(page);
  assert.equal(await advice.count(), 0);
  await submit({ ...task, type: 'progress', text: 'Measure impact', base_version: 3, event_id: 'impact' });
  await advice.waitFor();
  assert.deepEqual(requests, ['?version=3', '?version=4']);
  assert.match(await advice.innerText(), /related problem/);
  assert.equal(await node(page, 'cache').getAttribute('data-outcome'), 'adopted');
  await page.route('**/api/tasks', async route => {
    await route.fulfill({ json: await (await route.fetch()).json() });
  }, { times: 1 });
  await advice.waitFor({ state: 'detached' });
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route(reviewPath, async route => {
    const response = await route.fetch();
    await pending;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    await page.waitForRequest(reviewPath);
    await page.locator('#project-back').click();
    await projectCard(page, task.task_id).waitFor();
  } finally {
    release();
  }
  await slotHeader(page, task.task_id).locator('.project-open').click();
  await node(page, 'cache').waitFor();
  await fitOverview(page);
  assert.equal(await page.locator(reviewMarkers).count(), 0);
  await page.route(reviewPath, route => route.fulfill({ status: 401 }), { times: 1 });
  await inspect.click();
  await page.locator('#pair-code').waitFor();
  assert.equal(await page.locator(reviewMarkers + ', .task, .node').count(), 0);
});

test('mobile task and project entry centers the latest card below the controls at 100%', async t => {
  const { newPage, submit } = await setup(t);
  await submit(...sample, ...fixture('demo/project-zh.ndjson'));
  for (const width of [320, 390]) {
    const page = await newPage(width, true, '/?task=' + taskId, 'en-US', async tab => {
      await projectSettings(tab);
      await tab.emulateMedia({ reducedMotion: 'reduce' });
      await tab.setViewportSize({ width, height: width === 320 ? 568 : 800 });
    });
    await assertLatestCentered(page, node(page, 'e15'));
    const transition = await page.evaluate(async () => {
      const stage = document.getElementById('canvas-stage')!;
      const ready = () => stage.matches('[data-level=project][data-zoom="1"]:not([data-moving])');
      const changes: MutationRecord[] = [];
      const observer = new MutationObserver(records => changes.push(...records));
      observer.observe(stage, { attributes: true, attributeFilter: ['data-zoom', 'data-moving'], attributeOldValue: true });
      document.getElementById('project-back')!.click();
      const immediate = ready();
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      changes.push(...observer.takeRecords());
      observer.disconnect();
      const transient = changes.some(change => change.attributeName === 'data-moving' || change.oldValue !== '1');
      return { immediate, afterPaint: ready(), transient };
    });
    assert.deepEqual(transition, { immediate: true, afterPaint: true, transient: false });
    const latest = projectCard(page, 'docs-localize');
    await assertLatestCentered(page, latest);
    await latest.locator('.project-open').tap();
    await assertLatestCentered(page, node(page, 'e03'));
    for (const width of [561, 560]) {
      await page.setViewportSize({ width, height: 800 });
      await page.locator('#canvas-stage[data-layout=' + (width === 560 ? 'compact' : 'desktop') + ']').waitFor();
      await assertLatestCentered(page, node(page, 'e03'));
    }
    await page.context().close();
  }
});

test('short windows keep oversized project and report headers clickable at 100%', async t => {
  const { newPage, submit } = await setup(t);
  await submit(...sample);
  const page = await newPage(960, false, '/?project=帮助中心迁移', 'en-US', async tab => {
    await projectSettings(tab);
    await tab.setViewportSize({ width: 960, height: 290 });
  });
  for (const card of [projectCard(page, taskId), node(page, 'e15')]) {
    await card.waitFor();
    assert.equal((await camera(page)).zoom, 1);
    const rect = await box(card);
    approx(rect.y, 82);
    assert.ok(rect.height > 290 - 2 * 82);
    for (const hud of await page.locator('#hud-top-left, #hud-top-right').all()) {
      assert.ok((await box(hud)).bottom <= rect.y);
    }
    await card.locator('.project-open, .node-open').click({ position: { x: 24, y: 20 } });
  }
  await page.locator('#node-inspector[data-event-id=e15]').waitFor();
});

test('the project map follows a newly cancelled branch and respects manual zoom on later updates', async t => {
  const { newPage, submit } = await setup(t);
  const extra = fixture('demo/project-zh.ndjson');
  const branch = extra.filter(e => e.task_id === 'docs-suggest');
  const others = extra.filter(e => e.task_id !== 'docs-suggest');
  await submit(...sample, ...branch.slice(0, 2), ...others.slice(0, -1));
  const page = await newPage(1440, false, '/', undefined, projectSettings);
  await assertLatestCentered(page, projectCard(page, 'docs-localize'));
  await submit(branch[2]);
  const cancelled = projectCard(page, 'docs-suggest');
  await page.locator('.project-node[data-status=cancelled]').waitFor();
  await assertLatestCentered(page, cancelled);
  await page.locator('#zoom-in').click();
  const manual = await camera(page);
  await submit(others.at(-1)!);
  await projectCard(page, 'docs-localize').locator('.project-issues').waitFor();
  assert.deepEqual(await camera(page), manual);
});

test('project map follows a committed rollover, isolates case variants and survives reload', async t => {
  const { newPage, submit, dataDir, url, approve, detailRequests } = await setup(t, 1800, false);
  const first = { v: 1, actor: 'lead', type: 'start', task_id: 'importer', project: 'Catalog',
    text: 'Import products', next: 'Check totals', event_id: 'open', base_version: 0 } as const;
  await submit(first, { ...first, task_id: 'private', project: 'catalog', text: 'Unrelated project' });
  const page = await newPage(1440, false, '/?project=Catalog', 'en-US', projectSettings);
  const source = projectCard(page, first.task_id);
  await source.waitFor();
  // Only the native test client issues writes. The browser stays paired for reads.
  const rollover = (extra = {}) => fetch(url + '/api/rollover', {
    method: 'POST',
    headers: { ...bearer(dataDir, 'report'), 'content-type': 'application/json',
      'x-sitrepd-privacy': '{"policy":"strict","allow_detail":false}' },
    body: JSON.stringify({ v: 1, task_id: first.task_id, base_version: 1, actor: first.actor, request_id: 'index',
      summary: 'Imported products', evidence: 'Counts match', goal: 'Build search index', next: 'Check query latency', ...extra }),
  });
  const denied = await rollover({ detail: 'Restricted detail' });
  assert.equal((await denied.json()).error.code, 'PRIVACY_BLOCKED');
  const mismatch = await rollover({ project: 'catalog' });
  assert.equal((await mismatch.json()).error.code, 'INVALID_PARENT_TASK');
  await page.reload();
  await approve(page);
  await source.waitFor();
  assert.equal(await source.getAttribute('data-status'), 'running');
  assert.equal(await page.locator('.project-node').count(), 1);
  assert.equal(await page.locator('#links path').count(), 0);
  const response = await rollover();
  assert.equal(response.status, 200);
  const { start } = await response.json();
  const successor = projectCard(page, start.task_id);
  const verify = async () => {
    await successor.waitFor();
    assert.equal(await page.locator('.project-node').count(), 2);
    assert.equal(await source.getAttribute('data-status'), 'done');
    assert.match(await source.locator('.project-evidence').innerText(), /Counts match/);
    assert.equal(await successor.getAttribute('data-status'), 'running');
    assert.match(await successor.innerText(), /Build search index/);
    assert.equal(await edge(page, first.task_id, start.task_id).count(), 1);
    assert.equal(await projectCard(page, 'private').count(), 0);
    assert.doesNotMatch(await page.locator('#canvas-stage').innerText(), /Unrelated project|Restricted detail/);
    assert.deepEqual(detailRequests, []);
  };
  await verify();
  await page.reload();
  await approve(page);
  await verify();
  await successor.locator('.project-open').click();
  await node(page, start.event_id).waitFor();
  assert.ok(detailRequests.every(path => path === '/api/tasks/' + start.task_id));
});

test('项目树只读列表摘要，支持任务分叉、预览、下钻、面包屑、Esc 和跨层已读', async t => {
  const { newPage, submit, detailRequests, approve } = await setup(t);
  await submit(...sample, ...fixture('demo/project-zh.ndjson'));
  const page = await newPage(1440, false, '/?source=demo#canvas', undefined, projectSettings);
  const root = projectCard(page, 'docs-move');
  await root.waitFor();
  const url = () => new URL(page.url());
  const name = '帮助中心迁移';
  const active = projectCard(page, 'docs-localize');
  await assertLatestCentered(page, active);
  const initial = await camera(page);
  assert.equal(url().searchParams.get('project'), name);
  assert.equal(url().searchParams.get('task'), null);
  assert.equal(await page.locator('.project-node').count(), 4);
  assert.ok(await page.locator('#view-mode').isHidden());
  assert.ok(await page.locator('#node-types').isHidden());
  assert.equal(await page.locator('#minimap .map-node').count(), 4);
  assert.equal(await page.locator('#links path').count(), 3);
  assert.equal(await edge(page, 'docs-move', 'docs-index').count(), 1);
  assert.equal(await edge(page, 'docs-index', 'docs-localize').count(), 1);
  const abandoned = edge(page, 'docs-move', 'docs-suggest');
  assert.notEqual(await abandoned.evaluate(el => getComputedStyle(el).strokeDasharray), 'none');
  assert.equal(await page.locator('#links [data-from="docs-suggest"]').count(), 0);
  assert.match(await root.innerText(), /3 阶段 · 15 节点/);
  assert.match(await root.locator('.project-evidence').innerText(), /240/);
  assert.equal(await root.locator('.project-unread').innerText(), '+15');
  assert.match(await active.locator('.project-issues').innerText(), /1/);
  await active.locator('.project-preview').click();
  const preview = page.locator('#hud-panel[data-preview]');
  assert.match(await preview.innerText(), /docs-index/);
  await page.locator('#lang-toggle').click();
  assert.match(await preview.innerText(), /Next/);
  assert.match(await page.locator('#task-name').innerText(), /Task Map/);
  assert.deepEqual(await camera(page), initial);
  await escape(page);
  const overview = await fitOverview(page);
  assert.notDeepEqual(overview, initial);
  await root.click({ button: 'right' });
  assert.match(await preview.innerText(), /240/);
  await escape(page);
  await page.locator('#zoom-in').click();
  assert.ok((await camera(page)).zoom > overview.zoom);
  assert.deepEqual(await fitOverview(page), overview);
  assert.deepEqual(detailRequests, []);
  await root.locator('.project-open').click();
  await assertLatestCentered(page, node(page, 'e15'));
  assert.equal(url().searchParams.get('task'), taskId);
  assert.equal(url().searchParams.get('project'), name);
  assert.equal(await page.locator('.stage-frame').count(), 3);
  assert.equal(await page.locator('#minimap .map-node').count(), 15);
  await page.locator('#lang-toggle').click();
  for (const width of [320, 390, 541, 760, 768, 931, 1101, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await checkViewport(page);
    assert.ok((await box(page.locator('#project-back'))).width >= 40);
    assert.ok(await page.locator('#task-name b').evaluate(el => el.scrollWidth <= el.clientWidth),
      '面包屑保留短任务 ID，长项目名可截断 ' + width);
  }
  const taskOverview = await fitOverview(page);
  await node(page, 'e07').click();
  const panel = await inspector(page, 'e07');
  assert.equal(await panel.locator('.original').innerText(), sample[6].text);
  const inspecting = await camera(page);
  await escape(page);
  assert.ok(await panel.isHidden());
  assert.deepEqual(await camera(page), inspecting);
  await escape(page);
  assert.deepEqual(await camera(page), taskOverview);
  assert.equal(url().searchParams.get('task'), taskId);
  await escape(page);
  await root.waitFor();
  assert.equal(url().searchParams.get('task'), null);
  await assertLatestCentered(page, active);
  await fitOverview(page);
  await root.locator('.project-open').click();
  await mark(page).click();
  await page.locator('#project-back').click();
  await assertLatestCentered(page, active);
  assert.equal(await root.locator('.project-unread').count(), 0);
  assert.equal(url().searchParams.get('source'), 'demo');
  assert.equal(url().hash, '#canvas');
  await page.reload();
  await approve(page);
  await root.waitFor();
  assert.equal(await root.locator('.project-unread').count(), 0);
  assert.ok(detailRequests.every(path => path === '/api/tasks/docs-move'));
});

test('项目与独立任务可折叠搜索、直接定位，英文样例无阶段前缀，保留独立任务旧链接', async t => {
  const { newPage, submit } = await setup(t);
  const english = fixture('demo/project-en.ndjson');
  const old = fixture('tests/fixtures/legacy.ndjson');
  await submit(...english, ...old);
  const page = await newPage(1440, false, '/?task=' + old[0].task_id, 'en-US');
  await settled(page);
  assert.ok(await page.locator('#project-back').isHidden());
  const sidebar = page.locator('#sidebar');
  const drawer = page.locator('#sidebar-toggle');
  await drawer.click();
  await sidebar.locator('#show-current').click();
  assert.ok(await sidebar.locator('.standalone .task:focus').isVisible());
  assert.equal(await sidebar.locator('.standalone .task').count(), 1);
  assert.match(await sidebar.locator('.standalone h2').innerText(), /Standalone/);
  await sidebar.locator('.project-toggle').click();
  assert.equal(await sidebar.locator('.task:visible').count(), 1);
  await page.locator('#query').fill('Help Center Migration');
  assert.equal(await sidebar.locator('.task:visible').count(), 4);
  await sidebar.locator('.project-title').click();
  const card = projectCard(page, taskId);
  await card.waitFor();
  await settled(page);
  assert.ok(await sidebar.evaluate(el => (el as HTMLElement).inert));
  assert.match(await card.innerText(), /3 stages · 15 nodes/);
  assert.equal(new URL(page.url()).searchParams.get('project'), 'Help Center Migration');
  assert.doesNotMatch(await page.locator('#canvas-world').innerText(), /[\u4e00-\u9fff]/);
  await drawer.click();
  await sidebar.locator('.task[data-task-id="docs-move"]').click();
  await node(page, 'e01').waitFor();
  await settled(page);
  assert.deepEqual(await page.locator('.stage-label b').allInnerTexts(), ['Preparation', 'Link repair', 'QA and release']);
  assert.deepEqual(await page.locator('.subtopic-go').allInnerTexts(), ['Preparation', 'Link repair', 'QA and release']);
  await fitOverview(page);
  await node(page, 'e03').click();
  const panel = await inspector(page, 'e03');
  assert.equal(await panel.locator('.detail').textContent(), english[2].detail);
  assert.doesNotMatch(await panel.innerText(), /Subtopic|Topic ·|[\u4e00-\u9fff]/);
  await page.locator('#project-back').click();
  await card.waitFor();
  await page.setViewportSize({ width: 390, height: 800 });
  await checkViewport(page);
  await drawer.click();
  await page.locator('#query').clear();
  await sidebar.locator('.standalone .task').click();
  await page.locator('.stage-label b').filter({ hasText: 'Default stage' }).waitFor();
  assert.equal(new URL(page.url()).searchParams.has('project'), false);
  assert.ok(await page.locator('#project-back').isHidden());
});

const longProject = 'Planning'.repeat(8);
const longTask = 'x'.repeat(128);
const savedFeatured = (page: Page) => page.evaluate(() => localStorage.getItem('sitrepd:featured-trees'));

async function sidebarWorkspace(t: TestContext) {
  const workspace = await setup(t, 1800, false);
  const start = (task_id: string, project?: string): ReportEvent => ({
    v: 1, type: 'start', task_id, project, actor: 'lead', base_version: 0, event_id: 'begin',
    text: 'Review ' + task_id, next: 'Check',
  });
  await workspace.submit(...sample, start('release-docs', 'Release:QA'), start('release-tests', 'Release:QA'),
    start('plans', longProject), start('audit-readme'), start('verify-packages'), start('prepare-build'), start(longTask),
    { v: 1, type: 'ask', task_id: 'audit-readme', actor: 'lead', base_version: 1, event_id: 'question',
      text: 'Check the guide?', next: 'Wait for confirmation' });
  return workspace;
}

async function checkSidebarLocked(page: Page, lock = false) {
  // Sample in the logout click turn, before any response or subsequent poll.
  assert.deepEqual(await page.evaluate(lock => {
    const sidebar = document.getElementById('sidebar')!;
    if (lock) document.getElementById('lock')!.click();
    const values = [...document.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input, select')].map(el => el.value);
    return {
      privateContent: /release-docs|Release:QA|audit-readme|Review plans|PlanningPlanning|docs-move|帮助中心迁移|Forgotten/
        .test(document.documentElement.outerHTML + JSON.stringify(values)),
      rows: sidebar.querySelectorAll('nav > *, #featured-projects > *, input:checked').length,
      status: [...sidebar.querySelectorAll('.count, #featured-status, #show-current')].map(el => el.textContent).join(''),
      controls: [...sidebar.querySelectorAll<HTMLInputElement>('input, select')].map(el => el.value),
      hidden: [...sidebar.querySelectorAll<HTMLElement>('#featured-settings, #featured-bar, #show-current')].every(el => el.hidden),
      expanded: sidebar.querySelector('#featured-toggle')!.getAttribute('aria-expanded'),
      featured: sidebar.querySelector('#view-featured')!.getAttribute('aria-pressed'),
      scroll: [sidebar, ...sidebar.querySelectorAll('nav, #featured-projects')].map(el => el.scrollTop),
    };
  }, lock), {
    privateContent: false, rows: 0, status: '', controls: ['', ''], hidden: true,
    expanded: 'false', featured: 'true', scroll: [0, 0, 0],
  });
}

test('Featured chooses whole projects directly, preserves manual order and limits only automatic selection', async t => {
  const { newPage, approve, detailRequests } = await sidebarWorkspace(t);
  const page = await newPage(1440, false, '/?task=' + taskId, 'en-US');
  await node(page, 'e15').waitFor();
  const location = page.url();
  const drawer = page.locator('#sidebar');
  const toggle = drawer.locator('#featured-toggle');
  const limit = drawer.locator('#featured-limit');
  const status = drawer.locator('#featured-status');
  const query = drawer.locator('#query');
  const options = drawer.locator('.featured-project');
  const titles = drawer.locator('.project-title b');
  const counts = () => drawer.locator('#sidebar-views .count').allTextContents();
  await page.keyboard.press('Control+b');
  await drawer.waitFor();
  assert.ok(await drawer.locator('#query:focus').isVisible());
  assert.deepEqual(await counts(), ['3', '7']);
  assert.equal(await drawer.locator('#view-featured').getAttribute('aria-pressed'), 'true');
  assert.equal(await titles.count(), 3);
  assert.equal(await drawer.locator('.tree-pin, .standalone, .featured-project').count(), 0);
  assert.equal(await savedFeatured(page), null);
  assert.equal(await page.locator('#sidebar > #featured-bar + #featured-settings + nav').count(), 1);
  assert.equal(await toggle.getAttribute('aria-controls'), 'featured-settings');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  await toggle.press('Enter');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(await status.innerText(), 'Automatic selection');
  assert.equal(await limit.inputValue(), '5');
  assert.deepEqual(await limit.locator('option').allTextContents(), Array.from({ length: 20 }, (_, i) => String(i + 1)));
  await limit.selectOption('1');
  const automatic = await titles.allTextContents();
  assert.equal(automatic.length, 1);
  const names = await options.locator('.featured-name').allTextContents();
  assert.deepEqual([...names].sort(), [longProject, 'Release:QA', '帮助中心迁移'].sort());
  const markers = await options.locator('.featured-meta').allTextContents();
  assert.deepEqual(names.filter((_, i) => markers[i].includes('Auto')), automatic);
  assert.equal(await options.locator('input:checked').count(), 0);
  await query.fill('audit-readme');
  assert.ok(await drawer.locator('.standalone .task .waiting').isVisible());
  assert.equal(await drawer.locator('.tree-pin').count(), 0);
  assert.deepEqual(await options.locator('.featured-name').allTextContents(), names);
  assert.deepEqual(await options.locator('.featured-meta').allTextContents(), markers);
  assert.deepEqual(await counts(), ['1', '7']);
  await query.clear();

  const chosen = ['Release:QA', '帮助中心迁移', longProject];
  for (const [i, name] of chosen.entries()) {
    await options.filter({ hasText: name }).locator('input').check();
    assert.deepEqual(await counts(), [String(i + 1), '7']);
    assert.equal(await status.innerText(), String(i + 1) + ' selected');
    assert.deepEqual(await titles.allTextContents(), chosen.slice(0, i + 1).reverse());
    assert.equal(await options.locator('input:checked').count(), i + 1);
  }
  assert.equal(await drawer.locator('.task-list .task').count(), 4);
  assert.equal(page.url(), location);
  assert.deepEqual(detailRequests, ['/api/tasks/' + taskId]);
  const saved = (await savedFeatured(page))!;
  assert.deepEqual(JSON.parse(saved), { v: 1, maxTrees: 1, pins: chosen.map(projectTreeFingerprint).reverse() });
  await page.reload();
  await page.locator('#pair-code').waitFor();
  await checkSidebarLocked(page);
  await approve(page);
  await node(page, 'e15').waitFor();
  assert.equal(await savedFeatured(page), saved);
  assert.deepEqual(await titles.allTextContents(), [...chosen].reverse());
  await toggle.click();
  assert.equal(await options.locator('input:checked').count(), 3);
  await drawer.locator('#featured-auto').click();
  assert.ok(await drawer.locator('#featured-limit:focus, #featured-toggle:focus').isVisible());
  assert.deepEqual(await titles.allTextContents(), automatic);
  assert.deepEqual(JSON.parse((await savedFeatured(page))!), { v: 1, maxTrees: 1, pins: null });
  await page.reload();
  await approve(page);
  await node(page, 'e15').waitFor();
  assert.deepEqual(await titles.allTextContents(), automatic);
  await toggle.click();
  await options.first().locator('input').check();
  await options.last().locator('input').check();
  for (let i = 1; i >= 0; i--) {
    await drawer.locator('.tree-pin[aria-pressed=true]').first().press('Enter');
    assert.deepEqual(await counts(), [String(i), '7']);
    assert.ok(await drawer.evaluate(el => el.contains(document.activeElement)));
  }
  assert.equal(await status.innerText(), 'No projects selected');
  assert.deepEqual(JSON.parse((await savedFeatured(page))!), { v: 1, maxTrees: 1, pins: [] });
  assert.ok(await drawer.locator('.empty-group .restore-auto').isVisible());
  await drawer.locator('.empty-group .browse-all').click();
  assert.ok(await drawer.locator('#featured-bar').isHidden());
  assert.ok(await drawer.locator('#featured-settings').isHidden());
  assert.equal(await drawer.locator('.task').count(), 8);
  assert.equal(await drawer.locator('.project-row > .tree-pin').count(), 3);
  assert.equal(await drawer.locator('button button, .standalone .tree-pin').count(), 0);
});

test('global search and Show current reveal unselected deep links and retain project navigation', async t => {
  const { newPage } = await sidebarWorkspace(t);
  const page = await newPage(390, true, '/?task=release-docs', 'en-US');
  await node(page, 'begin').waitFor();
  const drawer = page.locator('#sidebar');
  const query = drawer.locator('#query');
  const jump = drawer.locator('#show-current');
  const release = drawer.locator('.group').filter({ hasText: 'Release:QA' });
  await page.locator('#sidebar-toggle').tap();
  await drawer.locator('#view-all').tap();
  await release.locator('.project-toggle').tap();
  await drawer.getByLabel('Pin project ' + longProject, { exact: true }).tap();
  const saved = await savedFeatured(page);
  await drawer.locator('#view-featured').tap();
  assert.equal(await jump.innerText(), 'Show current in All');
  await query.fill('RELEASE-DOCS');
  assert.equal(await drawer.locator('#searching-all').innerText(), 'Searching all');
  assert.ok(await jump.isHidden());
  assert.equal(await drawer.locator('.task:visible').count(), 1);
  assert.ok(await release.locator('.tree-pin[aria-pressed=false]').isVisible());
  await release.locator('.tree-pin').tap();
  assert.equal(JSON.parse((await savedFeatured(page))!).pins.length, 2);
  await release.locator('.tree-pin[aria-pressed=true]').tap();
  assert.equal(await savedFeatured(page), saved);
  await query.clear();
  assert.equal(await release.count(), 0);
  assert.equal(await drawer.locator('#view-featured').getAttribute('aria-pressed'), 'true');
  await drawer.locator('#view-all').tap();
  assert.equal(await release.locator('.project-toggle').getAttribute('aria-expanded'), 'false');
  await drawer.locator('#view-featured').tap();
  await jump.tap();
  assert.equal(await drawer.locator('#view-all').getAttribute('aria-pressed'), 'true');
  assert.ok(await release.locator('.task[data-task-id=release-docs]:focus').isVisible());
  assert.equal(new URL(page.url()).searchParams.get('task'), 'release-docs');

  await release.locator('.project-toggle').tap();
  assert.equal(await release.locator('.task:visible').count(), 0);
  await release.locator('.project-toggle').tap();
  assert.equal(await release.locator('.task:visible').count(), 2);
  await release.locator('.project-title').tap();
  await projectCard(page, 'release-docs').waitFor();
  await page.locator('#sidebar-toggle').tap();
  await drawer.locator('#view-featured').tap();
  await jump.tap();
  assert.ok(await release.locator('.project-title:focus').isVisible());
  assert.equal(new URL(page.url()).searchParams.get('project'), 'Release:QA');
});

test('an expanded picker clears on lock and 401 and rejects delayed reads even after unlock', async t => {
  const { newPage, approve } = await sidebarWorkspace(t);
  const page = await newPage(1440, false, '/?task=release-docs', 'en-US');
  await node(page, 'begin').waitFor();
  await page.locator('#sidebar-toggle').click();
  await page.locator('#featured-toggle').click();
  const option = page.locator('.featured-project').filter({ hasText: 'Release:QA' }).locator('input');
  await option.check();
  await page.locator('#query').fill('Release:QA');
  const previous = await option.elementHandle();
  const saved = await savedFeatured(page);

  // Model an index read that has finished receiving bytes and can no longer be cancelled.
  const pending = await page.evaluateHandle(async () => {
    const send = window.fetch;
    const state = { aborted: false, release: () => {} };
    await new Promise<void>(ready => {
      window.fetch = async (url, init) => {
        if (url !== '/api/tasks') return send(url, init);
        window.fetch = send;
        const data = await (await send(url, init)).json();
        data.tasks.push({ ...data.tasks[0], task_id: 'Forgotten-task', goal: 'Forgotten goal', project: 'Forgotten project' });
        init!.signal!.addEventListener('abort', () => { state.aborted = true; });
        ready();
        await new Promise<void>(resolve => { state.release = resolve; });
        return Response.json(data);
      };
      window.dispatchEvent(new Event('online'));
    });
    return state;
  });
  await checkSidebarLocked(page, true);
  assert.ok(await pending.evaluate(state => state.aborted));
  assert.ok(await previous.evaluate(el => !(el as HTMLInputElement).checked && !el.parentElement?.textContent?.includes('Release:QA')));
  await page.locator('#pair-code').waitFor();
  await page.evaluate(() => {
    for (const key of ['sitrepd:featured-trees', 'sitrepd:seen:release-docs', null])
      window.dispatchEvent(new StorageEvent('storage', { key, storageArea: localStorage }));
    window.dispatchEvent(new Event('online'));
  });
  await page.locator('#lang-toggle').click();
  await checkSidebarLocked(page);
  assert.equal(await savedFeatured(page), saved);
  await approve(page);
  await page.locator('.project-title').filter({ hasText: 'Release:QA' }).waitFor();
  assert.equal(await page.locator('#sidebar-toggle').getAttribute('aria-label'), '收起项目与任务栏');
  await page.locator('#featured-toggle').click();
  assert.ok(await option.isChecked());
  assert.ok(await previous.evaluate(el => !el.isConnected));
  await pending.evaluate(async state => {
    state.release();
    await new Promise(requestAnimationFrame);
  });
  assert.equal(await page.locator('.featured-project').count(), 3);
  assert.ok(!(await page.content()).includes('Forgotten'));
  await page.locator('#query').fill('audit-readme');
  await page.route('**/api/tasks', route => route.fulfill({ status: 401 }), { times: 1 });
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.locator('#pair-code').waitFor();
  await checkSidebarLocked(page);
});

test('project controls wrap, scroll and keep keyboard focus and edits through index reordering', async t => {
  const { submit, newPage, url } = await setup(t, 1800, false);
  await submit(...sample);
  const names = [longProject + 'A', longProject + 'B', 'Boundary', ' Boundary', 'Boundary ', '   ',
    ...Array.from({ length: 10 }, (_, i) => 'Candidate-' + i)];
  const order = names.map((_, i) => i);
  const page = await newPage(1440, true, '/?task=' + taskId, 'en-US', async tab => {
    await tab.emulateMedia({ reducedMotion: 'reduce' });
    await tab.addInitScript(pins => localStorage.setItem('sitrepd:featured-trees', JSON.stringify({ v: 1, maxTrees: 1, pins })),
      names.map(projectTreeFingerprint));
    // Supply exact raw names, including whitespace, and control order independently of the active task.
    await tab.route('**/api/tasks', async route => {
      const response = await route.fetch();
      if (!response.ok()) return route.fulfill({ response });
      const index = await response.json();
      const rows = order.map(i => ({ ...index.tasks[0], task_id: 'row-' + i, project: names[i] }));
      await route.fulfill({ response, json: { ...index, tasks: [...rows, ...index.tasks] } });
    });
  });
  await node(page, 'e15').waitFor();
  const drawer = page.locator('#sidebar');
  const options = drawer.locator('.featured-project');
  const inputs = options.locator('input');
  const limit = drawer.locator('#featured-limit');
  const scroll = () => drawer.evaluate(el => [el, ...el.querySelectorAll('#featured-projects, nav')].map(row => row.scrollTop));
  const reordered = (i: number) => page.waitForFunction(([index, name]) =>
    document.querySelectorAll('.featured-name')[index]?.textContent === name, [i, names[order[i]]] as const);
  await page.keyboard.press('Control+b');
  await drawer.locator('#featured-toggle').press('Enter');
  assert.equal(await options.count(), names.length + 1);
  assert.equal(await drawer.locator('.tree-pin').count(), names.length);
  assert.deepEqual((await options.locator('.featured-name').allTextContents()).slice(0, names.length), names);
  assert.ok(await drawer.evaluate((el, names) => {
    const scope = el.querySelectorAll('#featured-bar, #featured-bar *, #featured-settings, #featured-settings *');
    return [...scope].every(node => [...node.attributes].every(attr => !names.some(name => attr.value.includes(name)))) &&
      [...el.querySelectorAll<HTMLInputElement>('.featured-project input')].every(input => !input.hasAttribute('value') && input.value === 'on');
  }, names.filter(name => name.trim())));

  for (const width of [1440, 320]) {
    const small = width === 320;
    await page.setViewportSize({ width, height: small ? 568 : 900 });
    for (const lang of ['en', 'zh-CN']) {
      assert.equal(await page.locator('html').getAttribute('lang'), lang);
      assert.deepEqual(await drawer.evaluate(el => {
        const targets = el.querySelectorAll('#featured-toggle, #featured-limit, #featured-auto, .tree-pin, .featured-project');
        const areas = [el, ...el.querySelectorAll('#featured-projects, nav')];
        return {
          scroll: areas.map(area => area.scrollHeight > area.clientHeight && /auto|scroll/.test(getComputedStyle(area).overflowY)),
          fits: [...areas, ...el.querySelectorAll('#featured-bar, #featured-settings, .featured-project')]
            .every(area => area.scrollWidth <= area.clientWidth),
          touch: [...targets].every(target => {
            const { width, height } = target.getBoundingClientRect();
            return width >= 36 && height >= 36;
          }),
          edges: [...el.querySelectorAll('.featured-name.ws-edge')].filter(span => {
            const css = getComputedStyle(span);
            return css.whiteSpace === 'pre-wrap' && css.borderStyle === 'dashed' && span.clientWidth && span.clientHeight;
          }).map(span => span.textContent),
        };
      }), { scroll: [small, !small, !small], fits: true, touch: true, edges: names.slice(3, 6) });
      for (const i of [0, 1]) {
        const name = options.nth(i).locator('.featured-name');
        await name.scrollIntoViewIfNeeded();
        assert.ok(await name.evaluate(span => {
          const range = document.createRange();
          range.selectNodeContents(span);
          range.setStart(span.firstChild!, span.textContent!.length - 1);
          const suffix = range.getBoundingClientRect();
          return suffix.width > 0 && span.contains(document.elementFromPoint(
            suffix.left + suffix.width / 2, suffix.top + suffix.height / 2));
        }), 'Distinguishing suffix must be visible');
      }
      await options.last().tap({ trial: true });
      await drawer.locator('nav .task').last().tap({ trial: true });
      await page.locator('#lang-toggle').tap();
    }

    await inputs.nth(6).press('Tab');
    const watch = await inputs.nth(7).evaluateHandle(input => {
      const state = { input, blurred: false };
      input.addEventListener('blur', () => { state.blurred = true; });
      input.scrollIntoView({ block: 'center' });
      document.querySelector('nav')!.scrollTop = 96;
      return state;
    });
    const before = await scroll();
    assert.deepEqual(before.map(Boolean), [small, !small, !small]);
    const checked = await inputs.nth(7).isChecked();
    await page.keyboard.press('Space');
    assert.equal(await inputs.nth(7).isChecked(), !checked);
    assert.deepEqual(await scroll(), before);
    // Let the normal two-second poll move the focused option two places.
    [order[7], order[9]] = [order[9], order[7]];
    await reordered(9);
    assert.ok(await watch.evaluate(({ input, blurred }) => !blurred && document.activeElement === input));
    assert.deepEqual(await scroll(), before);
    await page.keyboard.press('Tab');
    assert.ok(await inputs.nth(10).evaluate(el => el === document.activeElement));
    const next = await inputs.nth(10).isChecked();
    await page.keyboard.press('Space');
    assert.equal(await inputs.nth(10).isChecked(), !next);
  }
  order.splice(10, 1);
  await reordered(10);
  assert.ok(await inputs.nth(10).evaluate(el => el === document.activeElement));
  const peer = await page.context().newPage();
  await peer.goto(url + '/icon.svg');
  await page.bringToFront();
  await limit.focus();
  await limit.evaluate(el => { (el as HTMLSelectElement).value = '17'; });
  order.reverse();
  await reordered(0);
  assert.equal(await limit.inputValue(), '17');
  const replace = (pins: string[] | null) => peer.evaluate(pins =>
    localStorage.setItem('sitrepd:featured-trees', JSON.stringify({ v: 1, maxTrees: 6, pins })), pins);
  await replace(null);
  await drawer.locator('#featured-auto').waitFor({ state: 'hidden' });
  assert.equal(await limit.inputValue(), '17');
  await limit.blur();
  assert.equal(await limit.inputValue(), '6');
  await limit.selectOption('3');
  assert.deepEqual(JSON.parse((await savedFeatured(page))!), { v: 1, maxTrees: 3, pins: null });
  const selected = projectTreeFingerprint(names[0]);
  await replace([selected, 't:' + 'a'.repeat(43)]);
  await drawer.locator('.featured-project input:checked').uncheck();
  assert.deepEqual(JSON.parse((await savedFeatured(page))!), { v: 1, maxTrees: 6, pins: [] });
  const full = [selected, ...Array.from({ length: 1023 }, (_, i) => 'p:' + String(i).padStart(43, '0'))];
  await replace(full);
  await drawer.locator('#featured-status').filter({ hasText: 'Capacity reached' }).waitFor();
  assert.equal(await options.locator('input:enabled').count(), 1);
  await options.locator('input:disabled').first().evaluate(input => {
    (input as HTMLInputElement).checked = true;
    input.dispatchEvent(new Event('change'));
  });
  assert.equal(await options.locator('input:checked').count(), 1);
  assert.deepEqual(JSON.parse((await savedFeatured(page))!).pins, full);
  assert.ok(await page.locator('#storage').isHidden());
});

test('mobile sidebar keeps replay, camera, read cursors and focus stable across tabs and languages', async t => {
  const { newPage, detailRequests, url } = await sidebarWorkspace(t);
  const page = await newPage(320, true, '/?task=' + taskId, 'en-US');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 320, height: 568 });
  await node(page, 'e15').waitFor();
  const tab = await page.context().newPage();
  await tab.goto(url + '/icon.svg');
  await page.bringToFront();
  await page.locator('#replay').tap();
  await replayRange(page).fill('3');
  await checkReplay(page, 3, 15);
  const view = await camera(page);
  const cursors = () => page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('sitrepd:seen:')));
  const before = await cursors();
  const drawer = page.locator('#sidebar');
  await page.locator('#sidebar-toggle').tap();
  await drawer.locator('#featured-toggle').tap();
  await drawer.locator('.featured-project').filter({ hasText: longProject }).tap();
  const option = drawer.locator('.featured-project').filter({ hasText: 'Release:QA' }).locator('input');
  const pin = drawer.locator('.project-row').filter({ hasText: longProject }).locator('.tree-pin');
  await option.press('Space');
  await page.keyboard.press('.');
  await checkReplay(page, 3, 15);
  await tab.evaluate(() => {
    const key = 'sitrepd:featured-trees';
    localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key)!), maxTrees: 1 }));
  });
  await page.waitForFunction(() => document.querySelector<HTMLSelectElement>('#featured-limit')!.value === '1');
  assert.ok(await option.evaluate(el => el === document.activeElement));
  await page.keyboard.press(',');
  await checkReplay(page, 3, 15);
  assert.deepEqual(await camera(page), view);
  assert.deepEqual(await cursors(), before);
  for (const language of ['en', 'zh']) {
    if (language === 'zh') await page.locator('#lang-toggle').tap();
    assert.equal(await drawer.locator('#featured-status').innerText(), language === 'en' ? '2 selected' : '已选 2 个项目');
    assert.equal(await drawer.locator('#featured-toggle svg').count(), 1);
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: width === 320 ? 568 : 800 });
      await drawer.locator('#featured-limit').tap({ trial: true });
      await pin.tap({ trial: true });
      const bounds = await box(drawer);
      assert.ok(bounds.x >= 0 && bounds.right <= width && bounds.bottom <= (await box(page.locator('#transport'))).y);
      assert.ok(await drawer.evaluate(el => [el, ...el.querySelectorAll('nav, .project-row, .standalone-row, .task')]
        .every(row => row.scrollWidth <= row.clientWidth)));
      const hit = await box(pin);
      assert.ok(hit.width >= 36 && hit.height >= 36 && hit.x >= bounds.x && hit.right <= bounds.right);
    }
  }
  await checkReplay(page, 3, 15);
  assert.deepEqual(detailRequests, ['/api/tasks/' + taskId]);
});

test('从任务返回项目树后，迟到的详情响应不能覆盖新视图', async t => {
  const { newPage, submit } = await setup(t);
  await submit(...sample, ...fixture('demo/project-zh.ndjson'));
  const page = await newPage(768, false, '/?task=docs-localize', undefined, projectSettings);
  const back = page.locator('#project-back');
  await back.waitFor();
  const path = '**/api/tasks/docs-localize?after_seq=3';
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(path, async route => {
    await gate;
    await route.continue();
  }, { times: 1 });
  const inflight = page.waitForRequest(path);
  await submit({ v: 1, task_id: 'docs-localize', event_id: 'follow-up', actor: 'codex',
    base_version: 3, type: 'progress', text: '翻译完成', next: '复核链接' });
  const card = projectCard(page, 'docs-localize');
  try {
    await inflight;
    await back.click();
    await card.waitFor();
  } finally {
    const received = page.waitForResponse(path);
    release();
    await received;
  }
  await settled(page);
  assert.equal(await card.locator('.project-unread').innerText(), '+4');
  assert.equal(await page.locator('.stage-frame').count(), 0);
  assert.equal(new URL(page.url()).searchParams.has('task'), false);
});

test('English shell and first load even on zh-CN, saved language syncs without translating reports', async t => {
  const { browser, url, newPage, submit, approve } = await setup(t);
  await submit(sample[0]);
  const shell = await browser.newPage({ javaScriptEnabled: false, locale: 'zh-CN' });
  await shell.goto(url);
  assert.equal(await shell.locator('html').getAttribute('lang'), 'en');
  assert.equal(await shell.title(), 'Task Canvas · Sitrepd');
  assert.equal(await shell.locator('#empty').textContent(), 'Loading agent reports…');
  assert.doesNotMatch((await shell.locator('body').textContent())!.replace('中', ''), /\p{Script=Han}/u);
  await shell.close();

  const page = await newPage(1440, false, '/?task=' + taskId, 'zh-CN');
  const lang = page.locator('#lang-toggle');
  const other = await page.context().newPage();
  await other.goto(url);
  await page.getByText(sample[0].text, { exact: true }).first().waitFor();
  assert.equal(await page.evaluate(() => navigator.language), 'zh-CN');
  assert.equal(await page.evaluate(() => localStorage.getItem('sitrepd:lang')), null);
  assert.equal(await lang.innerText(), '中');
  await lang.click();
  await other.locator('html[lang="zh-CN"]').waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem('sitrepd:lang')), 'zh');
  await page.reload();
  await approve(page);
  await page.locator('html[lang="zh-CN"]').waitFor();
  await page.getByText(sample[0].text, { exact: true }).first().waitFor();
  assert.equal(await lang.innerText(), 'EN');
  await lang.click();
  await other.locator('html[lang="en"]').waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem('sitrepd:lang')), 'en');
  await page.evaluate(() => localStorage.setItem('sitrepd:lang', 'invalid'));
  await page.reload();
  await approve(page);
  await page.getByText(sample[0].text, { exact: true }).first().waitFor();
  assert.equal(await page.locator('html').getAttribute('lang'), 'en');
});

const replayRange = (page: Page) => page.locator('#replay-range');
const playPause = (page: Page) => page.locator('#replay-play');
const returnLive = (page: Page) => page.locator('#replay-return');

async function checkReplay(page: Page, cursor: number, horizon: number, playing = false) {
  assert.equal(await replayRange(page).inputValue(), String(cursor));
  assert.equal(await replayRange(page).getAttribute('max'), String(horizon));
  assert.equal(await playPause(page).getAttribute('aria-pressed'), String(playing));
  assert.equal(await page.locator('#replay-count').textContent(), cursor + ' / ' + horizon);
  assert.equal(await page.locator('.node.playhead .seq').textContent(), '#' + cursor);
  assert.ok(await mark(page).isHidden() && await page.locator('#silent').isHidden());
}

async function checkDisposed(page: Page) {
  assert.ok(await page.locator('#transport').isHidden());
  assert.equal(await page.locator('#transport').innerHTML(), '');
  assert.equal(await page.locator('.playhead, #node-inspector[data-event-id], .archive').count(), 0);
}

test('replay stays within the inclusive prefix across controls, inspection, shortcuts and settings', async t => {
  const { newPage, submit } = await setup(t);
  await submit(...sample);
  const page = await newPage(1440, false, '/', 'en-US');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await node(page, 'e15').waitFor();
  const location = page.url();
  const receipt = await node(page, 'e15').locator('time').getAttribute('datetime');
  const storage = () => page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  const initial = await storage();
  const replay = page.locator('#replay');
  assert.match(await replay.innerText(), /Replay/);
  await replay.click();
  await checkReplay(page, 1, 15, true);
  await playPause(page).click();
  await checkReplay(page, 1, 15);
  await page.setViewportSize({ width: 820, height: 720 });
  await page.locator('#help').click();
  const guide = await box(page.locator('#guide'));
  assert.ok(guide.y >= 0 && guide.bottom <= (await box(page.locator('#transport'))).y);
  await escape(page);
  await page.locator('.subtopic-go').first().click();
  await page.setViewportSize({ width: 400, height: 720 });
  await page.locator('#canvas-stage[data-layout=compact]').waitFor();
  const focused = await box(page.locator('.stage-frame').first());
  assert.ok(focused.x >= -1 && focused.right <= 401);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('#canvas-stage[data-layout=desktop]').waitFor();
  await page.locator('#replay-center').click();
  const range = replayRange(page);
  assert.deepEqual(await range.evaluate((el: HTMLInputElement) => [el.type, el.min, el.step]), ['range', '1', '1']);
  assert.ok(await page.locator('#replay-prev').isDisabled());
  assert.equal(await page.locator('#minimap .map-node').count(), 1);
  await page.locator('#replay-next').press('Space'); // Native button activation.
  await checkReplay(page, 2, 15);
  await page.locator('#replay-prev').click();
  await range.press('ArrowRight');
  await checkReplay(page, 2, 15);
  await range.blur();
  await page.keyboard.press('.');
  await checkReplay(page, 3, 15);
  await page.keyboard.press(',');
  await page.keyboard.press('Space');
  await checkReplay(page, 2, 15, true);
  // Superseded drags should update the receipt immediately and lose to the final change.
  const pending = await range.evaluate((slider: HTMLInputElement) => {
    for (const value of ['9', '11', '15']) {
      slider.value = value;
      slider.dispatchEvent(new Event('input'));
    }
    const target = [document.getElementById('replay-count')!.textContent,
      document.getElementById('replay-time')!.getAttribute('datetime'),
      document.getElementById('replay-play')!.getAttribute('aria-pressed')];
    slider.value = '7';
    slider.dispatchEvent(new Event('change'));
    return target;
  });
  assert.deepEqual(pending, ['15 / 15', receipt, 'false']);
  await checkReplay(page, 7, 15);
  assert.equal(page.url(), location);
  assert.equal(await storage(), initial);
  assert.equal(await node(page, 'e03').getAttribute('data-tone'), 'closed');
  assert.equal(await page.locator('.branch-toggle:enabled').count(), 0);
  await moduleButton(page, 'problems').click();
  const panel = page.locator('#hud-panel');
  await panel.locator('[data-jump=e07]').waitFor();
  await escape(page);
  await range.fill('6');
  assert.equal(await node(page, 'e03').getAttribute('data-tone'), 'problem');
  await moduleButton(page, 'problems').click();
  assert.equal(await panel.locator('[data-jump=e07]').count(), 0);
  assert.ok(!(await page.locator('body').innerHTML()).includes(sample[6].text));
  await panel.locator('[data-jump=e03]').click();
  assert.equal(await page.locator('#node-inspector .resolution, #node-inspector .evidence').count(), 0);
  await escape(page);
  await playPause(page).click();
  await node(page, 'e06').locator('.node-open').click();
  await checkReplay(page, 6, 15);
  const card = await inspector(page, 'e06');
  assert.ok(await card.locator('.roam button').last().isDisabled());
  await page.keyboard.press('ArrowRight');
  await inspector(page, 'e06');
  await page.keyboard.press('ArrowUp');
  await inspector(page, 'e04');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowLeft');
  await inspector(page, 'e05');
  const selected = await camera(page);
  await page.locator('#lang-toggle').click();
  await inspector(page, 'e05');
  assert.deepEqual(await camera(page), selected);
  await page.setViewportSize({ width: 320, height: 800 });
  await page.locator('#canvas-stage[data-layout=compact]').waitFor();
  await inspector(page, 'e05');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('#canvas-stage[data-layout=desktop]').waitFor();
  await inspector(page, 'e05');
  await checkReplay(page, 6, 15);
  await range.fill('4');
  assert.ok(await page.locator('#node-inspector').isHidden());
  await page.keyboard.press('Control+b');
  const query = page.locator('#query');
  await query.pressSequentially('a .,');
  assert.equal(await query.inputValue(), 'a .,');
  await page.keyboard.press('Control+b');
  await page.locator('#settings').click();
  await page.keyboard.press('.');
  await page.locator('#apply').click();
  await page.evaluate(() => {
    for (const init of [{ isComposing: true }, { repeat: true }, { metaKey: true }]) {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '.', bubbles: true, ...init }));
    }
    window.dispatchEvent(new StorageEvent('storage', { key: 'sitrepd:modules' }));
  });
  await checkReplay(page, 4, 15);
  await page.locator('#zoom-in').click();
  const manual = await camera(page);
  await range.fill('15');
  assert.deepEqual(await camera(page), manual);
  await page.locator('#replay-center').click();
  assert.notEqual((await camera(page)).x, manual.x);
  assert.equal((await camera(page)).zoom, manual.zoom);
  await returnLive(page).click();
  await checkDisposed(page);
  await unread(page, 15);
  await assertLatestCentered(page, node(page, 'e15'));
  assert.equal(await page.locator('#view-mode [data-mode=condensed]').getAttribute('aria-pressed'), 'true');
  await page.locator('.subtopic-go').nth(1).click();
  await page.locator('#replay-stage').click();
  await checkReplay(page, 3, 15, true);
  await returnLive(page).click();
  await assertLatestCentered(page, node(page, 'e15'));
  await fitOverview(page);
  await node(page, 'e07').locator('.node-open').click();
  await page.locator('#replay-node').click();
  await checkReplay(page, 7, 15, true);
  await node(page, 'e08').waitFor();
  await page.locator('#project-back').click();
  await projectCard(page, taskId).waitFor();
  assert.ok(await replay.isHidden());
  await checkDisposed(page);
});

test('replay preserves elapsed fractions, compresses receipt gaps and pauses on hidden documents', async t => {
  const { newPage, submit } = await setup(t);
  await submit(...sample.slice(0, 4));
  const page = await newPage(1440, false, '/', 'en-US', async tab => {
    await tab.clock.install({ time: new Date('2026-01-01') });
    await tab.emulateMedia({ reducedMotion: 'reduce' });
    await tab.route('**/api/tasks/' + taskId + '?after_seq=0', async route => {
      const response = await route.fetch();
      const json = await response.json();
      // Keep the identity and final timestamp. Place a fourteen-minute gap before #3.
      const third = Date.parse(json.updated_at) - 1000;
      json.events[1].received_at = new Date(third - 840_000).toISOString();
      json.events[2].received_at = new Date(third).toISOString();
      await route.fulfill({ response, json });
    });
  });
  await node(page, 'e04').waitFor();
  await page.clock.pauseAt(new Date('2026-01-02'));
  await page.locator('#replay').click();
  const speed = page.locator('#replay-speed');
  const pacing = page.locator('#replay-pacing');
  const skip = page.locator('#replay-skip');
  assert.equal(await speed.inputValue(), '1');
  assert.equal(await pacing.inputValue(), 'event');
  assert.ok(await skip.isChecked());
  await page.clock.runFor(450);
  await playPause(page).click();
  await page.clock.runFor(1000);
  await playPause(page).click();
  await speed.selectOption('2');
  await page.clock.runFor(190);
  await checkReplay(page, 1, 4, true);
  await page.clock.runFor(60);
  await checkReplay(page, 2, 4, true);
  await pacing.selectOption('realtime');
  await skip.uncheck();
  await speed.selectOption('4');
  await page.clock.runFor(2000);
  await checkReplay(page, 2, 4, true);
  await skip.check();
  await page.clock.runFor(210);
  await checkReplay(page, 3, 4, true);
  const idle = page.locator('#replay-idle');
  assert.match(await idle.innerText(), /Skipped 14m idle/);
  await page.clock.runFor(1200);
  await checkReplay(page, 4, 4);
  await page.locator('#lang-toggle').click();
  assert.match(await idle.innerText(), /已跳过 14 分钟空闲/);
  await page.clock.runFor(1000);
  assert.ok(await idle.isHidden());
  await pacing.selectOption('event');
  await playPause(page).click();
  await checkReplay(page, 1, 4, true);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.clock.runFor(2000);
  await checkReplay(page, 1, 4);
});

test('in-flight and later reports stay buffered during replay without reading them', async t => {
  const { newPage, submit } = await setup(t, 1);
  await submit(...sample.slice(0, 8));
  const page = await newPage(1440, false, '/', 'en-US');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await mark(page).click();
  const read = () => page.evaluate(() => Object.keys(localStorage)
    .filter(key => key.startsWith('sitrepd:seen:')).map(key => JSON.parse(localStorage[key]).seq));
  assert.deepEqual(await read(), [8]);
  const [key, raw] = await page.evaluate(() => Object.entries(localStorage).find(([key]) => key.startsWith('sitrepd:seen:'))!);
  assert.match(key, /^sitrepd:seen:[\w-]{43}$/);
  const savedCursor = JSON.parse(raw);
  for (const value of [savedCursor.event, savedCursor.time, savedCursor.instance]) assert.match(value, /^[\w-]{43}$/);
  await page.locator('#silent').waitFor();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const path = '**/api/tasks/' + taskId + '?after_seq=8';
  await page.route(path, async route => {
    const response = await route.fetch();
    await gate;
    await route.fulfill({ response });
  }, { times: 1 });
  const inflight = page.waitForRequest(path);
  await submit(sample[8]);
  const scene = () => page.locator('#canvas-world, #node-inspector').evaluateAll(els => els.map(el => el.outerHTML));
  const badge = page.locator('#replay-live');
  try {
    await inflight;
    await page.locator('#replay').click();
    await replayRange(page).fill('3');
    await node(page, 'e03').locator('.node-open').click();
    await inspector(page, 'e03');
    const frozen = await scene();
    release();
    await badge.filter({ hasText: '+1 live' }).waitFor();
    assert.deepEqual(await scene(), frozen);
    await checkReplay(page, 3, 8);
  } finally {
    release();
  }
  await escape(page);
  await page.locator('#replay-speed').selectOption('0.5');
  await playPause(page).click();
  await submit(sample[9]);
  await badge.filter({ hasText: /\+2 live.*10/ }).waitFor();
  await playPause(page).click();
  const cursor = Number(await replayRange(page).inputValue());
  assert.ok(cursor >= 3 && cursor < 8);
  await page.route('**/api/tasks', route => route.abort(), { times: 1 });
  await page.locator('#offline').waitFor();
  await checkReplay(page, cursor, 8);
  await page.locator('#offline').waitFor({ state: 'hidden' });
  await checkReplay(page, cursor, 8);
  assert.equal(await mark(page).evaluate(el => el.onclick), null);
  await returnLive(page).click();
  await assertLatestCentered(page, node(page, 'e10'));
  assert.match(await mark(page).innerText(), /\+2 new/);
  assert.deepEqual(await read(), [8]);
  await page.locator('#silent').waitFor();
});

test('identity changes, rollback and disappearance invalidate a captured timeline independently of auth', async t => {
  const { newPage, submit, client } = await setup(t);
  await submit(...sample.slice(0, 3));
  const before = await readTask(client, taskId);
  await submit(...sample.slice(3, 8));
  const after = await readTask(client, taskId);
  const page = await newPage();
  await unread(page, 8);
  let history = after;
  // The list advertises a new receipt, but a restore before the detail
  // read leaves a different event at the same sequence.
  await page.route('**/api/tasks/' + taskId + '?after_seq=8', route => route.fulfill({ json: {
    ...after, last_event: { ...after.last_event, event_id: 'replacement' }, events: [],
  } }), { times: 1 });
  await page.route('**/api/tasks', async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.tasks[0].version++;
    await route.fulfill({ response, json });
  }, { times: 1 });
  await page.locator('#replay').click();
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.locator('#transport').waitFor({ state: 'hidden' });
  await checkDisposed(page);
  await unread(page, 8);
  let missing = false;
  await page.route('**/api/tasks', async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.instance = 'new-instance';
    const { version, started_at, updated_at } = history;
    Object.assign(json.tasks[0], { version, started_at, updated_at });
    if (missing) json.tasks = [];
    await route.fulfill({ response, json });
  });
  const path = '**/api/tasks/' + taskId + '?after_seq=0';
  await page.route(path, route => route.fulfill({ json: history }));
  const start = new Date(Date.parse(before.started_at) - 1000).toISOString();
  for (const replacement of [after, before, { ...before, started_at: start }]) {
    await page.locator('#replay').click();
    history = replacement;
    const reload = page.waitForResponse(path);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await reload;
    await unread(page, replacement.version);
    await checkDisposed(page);
    assert.equal(await page.locator('.node').count(), replacement.version);
  }
  await page.locator('#replay').click();
  missing = true;
  await page.locator('#empty').waitFor();
  await checkDisposed(page);
  assert.equal(await page.locator('.node').count(), 0);
});

test('320px replay stays touch accessible, disposes on switch and clears all private DOM on lock or 401', async t => {
  const { newPage, submit, approve } = await setup(t, 1800, false);
  await submit(...sample, { v: 1, task_id: 'single', type: 'start', actor: 'lead',
    base_version: 0, event_id: 'only', text: 'Single private event', next: 'Check' });
  const page = await newPage(320, true, '/?task=' + taskId);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await unread(page, 15);
  const replay = page.locator('#replay');
  assert.equal(await replay.getAttribute('aria-label'), '回放');
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await page.locator('html[data-theme=' + colorScheme + ']').waitFor();
    await replay.tap();
    await playPause(page).tap();
    await page.locator('#replay-next').tap();
    await checkReplay(page, 2, 15);
    const bar = await box(page.locator('#transport'));
    assert.ok(bar.x >= 0 && bar.right <= 320 && bar.bottom <= 900);
    await page.locator('#lock').tap({ trial: true });
    await page.locator('#replay-more').tap();
    await page.locator('#replay-pacing').selectOption('realtime');
    await page.locator('#replay-skip').tap();
    const more = page.locator('#replay-more');
    await page.touchscreen.tap(15, 158);
    assert.equal(await more.getAttribute('aria-expanded'), 'false');
    await more.tap();
    await page.locator('#task-summary').tap();
    assert.equal(await more.getAttribute('aria-expanded'), 'false');
    await more.tap();
    assert.ok(await page.locator('#task-popover').isHidden());
    await more.tap();
    await page.locator('.node.playhead .node-open').tap();
    assert.ok((await box(await inspector(page, 'e02'))).bottom <= bar.y);
    await returnLive(page).tap();
    await checkDisposed(page);
    await page.locator('#lang-toggle').tap();
  }
  await replay.tap();
  await page.locator('#sidebar-toggle').tap();
  await page.locator('#view-all').tap();
  await page.locator('.task[data-task-id=single]').tap();
  await node(page, 'only').waitFor();
  await checkDisposed(page);
  await replay.tap();
  await checkReplay(page, 1, 1);
  await node(page, 'only').tap();
  await inspector(page, 'only');
  const privateDOM = '.node, .task, .map-node, .stage-frame, .subtopic-go, #links path, #transport > *';
  // Check inside the click task, before asynchronous revocation can finish.
  assert.equal(await page.evaluate(selector => {
    document.getElementById('lock')!.click();
    return document.querySelectorAll(selector).length;
  }, privateDOM), 0);
  await checkDisposed(page);
  assert.ok(!(await page.content()).includes('Single private event'));
  await approve(page);
  await node(page, 'only').waitFor();
  await page.locator('#sidebar-toggle').tap();
  await page.locator('.task[data-task-id="' + taskId + '"]').tap();
  await unread(page, 15);
  await replay.tap();
  await page.route('**/api/tasks', route => route.fulfill({ status: 401 }), { times: 1 });
  await page.locator('#pair-code').waitFor();
  await checkDisposed(page);
  assert.equal(await page.locator(privateDOM).count(), 0);
  assert.ok(!(await page.content()).includes(sample[0].text));
});

test('replay cancels queued seeks across sessions, yields on simultaneous receipts and splits very long waits', async t => {
  const { newPage, submit } = await setup(t);
  await submit(...noiseEvents('burst'));
  const page = await newPage(1440, false, '/', 'en-US', async tab => {
    await tab.clock.install({ time: new Date('2026-01-01') });
    await tab.route('**/api/tasks/burst?after_seq=0', async route => {
      const response = await route.fetch();
      const json = await response.json();
      for (const e of json.events.slice(1, -1)) e.received_at = json.started_at;
      json.events.at(-1).received_at = new Date(Date.parse(json.started_at) + 5_000_000_000).toISOString();
      await route.fulfill({ response, json });
    });
  });
  await mark(page).waitFor();
  await page.clock.pauseAt(new Date('2026-01-02'));
  await page.evaluate(() => {
    const click = (id: string) => document.getElementById(id)!.click();
    for (let i = 0; i < 4; i++) {
      click('replay');
      const slider = document.querySelector<HTMLInputElement>('#replay-range')!;
      slider.value = '40';
      slider.dispatchEvent(new Event('input'));
      click('replay-return');
    }
    click('replay');
    click('replay-play');
  });
  await page.clock.runFor(1100);
  await checkReplay(page, 1, 50);
  assert.equal(await page.locator('#map-scene .map-node').count(), 1);
  assert.ok(await page.locator('#minimap').isVisible());
  await page.locator('#replay-pacing').selectOption('realtime');
  await page.locator('#replay-skip').uncheck();
  await playPause(page).click();
  await page.clock.runFor(17);
  await checkReplay(page, 33, 50, true);
  await page.clock.runFor(1200);
  await checkReplay(page, 49, 50, true);
  await returnLive(page).click();
  await checkDisposed(page);
});

test('Compact leaves all project and method demo cards visible', async t => {
  const { newPage, submit } = await setup(t);
  await submit(...fixture('demo/project-en.ndjson'), ...fixture('demo/method.ndjson'));
  for (const [task, count] of Object.entries({
    'docs-move': 15, 'docs-index': 3, 'docs-suggest': 3, 'docs-localize': 3, 'method-latency': 7,
  })) {
    const page = await newPage(1440, false, '/?task=' + task, 'en-US');
    await page.locator('#view-mode [data-mode=condensed][aria-pressed=true]').waitFor();
    assert.equal(await page.locator('.node').count(), count);
    assert.equal(await page.locator('.cluster').count(), 0);
    await page.context().close();
  }
});

test('detail capsules reconnect investigations, reveal decisions and keep live and replay expansion independent', async t => {
  const { newPage, submit } = await setup(t);
  const fields = (i: number) => ({
    v: 1 as const, task_id: 'detail', actor: 'lead', base_version: i - 1, event_id: 'd' + i,
    text: 'Check ' + i, next: 'Verify', detail: 'Measured ' + i,
  });
  await submit({ ...fields(1), type: 'start' },
    ...Array.from({ length: 7 }, (_, i): ReportEvent => ({ ...fields(i + 2), type: i % 2 ? 'decision' : 'progress' })),
    { ...fields(9), type: 'problem' },
    ...Array.from({ length: 5 }, (_, i): ReportEvent => ({ ...fields(i + 10), type: 'progress', parent_id: 'd' + (9 + i) })),
    { ...fields(15), type: 'resolve', ref: 'd9', parent_id: 'd14', evidence: 'Verified' });
  const page = await newPage(1440, false, '/', 'en-US');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const trunk = page.locator('.cluster-toggle[data-first=d2]');
  const chain = page.locator('.cluster-toggle[data-first=d11]');
  await trunk.waitFor();
  assert.match(await trunk.innerText(), /\+7 details/);
  assert.equal(await chain.locator('.unread').innerText(), '4');
  await page.locator('#spotlight').click();
  const opacity = (button: Locator) => button.evaluate(el => getComputedStyle(el.closest('.cluster')!).opacity);
  assert.equal(await opacity(trunk), '1');
  assert.equal(await opacity(chain), '0.24');
  await page.locator('#spotlight').click();
  assert.equal(await edge(page, 'd10', '@d:d11').count(), 1);
  assert.equal(await edge(page, '@d:d11', 'd15').count(), 1);
  const initial = await camera(page);
  await stableFold(page, trunk);
  assert.ok(await trunk.evaluate(el => document.activeElement === el));
  assert.deepEqual(await camera(page), initial);
  await trunk.press('Space');
  assert.ok(await trunk.evaluate(el => document.activeElement === el));
  await moduleButton(page, 'decisions').click();
  await page.locator('#hud-panel [data-jump=d5]').click();
  await inspector(page, 'd5');
  assert.ok(await node(page, 'd5').evaluate(el => el.contains(document.activeElement)));
  await escape(page);
  const mode = (key: string) => page.locator('#view-mode [data-mode=' + key + ']');
  await mode('full').click();
  assert.equal(await page.locator('.node').count(), 15);
  await mode('condensed').click();
  assert.equal(await trunk.getAttribute('aria-expanded'), 'true');
  await page.locator('#replay').click();
  await playPause(page).click();
  assert.equal(await mode('full').getAttribute('aria-pressed'), 'true');
  await replayRange(page).fill('6');
  const replayView = await camera(page);
  await mode('condensed').click();
  assert.deepEqual(await camera(page), replayView);
  await mode('full').click();
  assert.deepEqual(await camera(page), replayView);
  await mode('condensed').click();
  assert.equal(await page.locator('.cluster.playhead .cluster-title').innerText(), 'Check 6');
  assert.equal(await trunk.getAttribute('data-count'), '5');
  assert.equal(await page.locator('#replay-count').innerText(), '6 / 15');
  await stableFold(page, trunk);
  await checkReplay(page, 6, 15);
  await replayRange(page).fill('8');
  await replayRange(page).fill('6');
  await stableFold(page, trunk);
  await replayRange(page).fill('7');
  assert.equal(await trunk.getAttribute('aria-expanded'), 'false');
  await replayRange(page).fill('15');
  await chain.press('Enter');
  assert.equal(await chain.getAttribute('aria-expanded'), 'true');
  await returnLive(page).click();
  assert.equal(await trunk.getAttribute('aria-expanded'), 'true');
  assert.equal(await chain.getAttribute('aria-expanded'), 'false');
});

test('closing a rejoined replay capsule also closes both fragments on the next seek', async t => {
  const { newPage, submit } = await setup(t);
  const fields = (i: number) => ({
    v: 1 as const, task_id: 'split', actor: 'lead', base_version: i - 1, event_id: 'd' + i,
    text: 'Check ' + i, next: 'Verify', detail: 'Measured ' + i,
  });
  await submit({ ...fields(1), type: 'start' },
    ...Array.from({ length: 7 }, (_, i): ReportEvent => ({ ...fields(i + 2), type: 'progress' })),
    { ...fields(9), type: 'progress', parent_id: 'd5' });
  const page = await newPage(1440, false, '/', 'en-US');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.locator('#replay').click();
  await playPause(page).click();
  await replayRange(page).fill('8');
  await page.locator('#view-mode [data-mode=condensed]').click();
  const first = page.locator('.cluster-toggle[data-first=d2]');
  const second = page.locator('.cluster-toggle[data-first=d6]');
  // Expand only the later fragment, then rewind until just its head is
  // revealed. The rejoined group inherits and can close its entire tail.
  await replayRange(page).fill('9');
  await second.press('Enter');
  await replayRange(page).fill('6');
  assert.equal(await first.getAttribute('aria-expanded'), 'true');
  await first.press('Space');
  for (const cursor of ['7', '8', '9']) {
    await replayRange(page).fill(cursor);
    assert.equal(await first.getAttribute('aria-expanded'), 'false');
  }
  assert.equal(await second.getAttribute('aria-expanded'), 'false');
  for (const rewind of ['8', '4']) {
    await replayRange(page).fill('8');
    await first.press('Enter');
    await replayRange(page).fill('9');
    assert.equal(await second.getAttribute('aria-expanded'), 'true');
    await replayRange(page).fill(rewind);
    await first.press('Space');
    await replayRange(page).fill('6');
    assert.equal(await first.getAttribute('aria-expanded'), 'false');
    await replayRange(page).fill('9');
    assert.equal(await first.getAttribute('aria-expanded'), 'false');
    assert.equal(await second.getAttribute('aria-expanded'), 'false');
  }
  // Closing a fragment while the split is present leaves its sibling open.
  await replayRange(page).fill('8');
  await first.press('Enter');
  await replayRange(page).fill('9');
  await first.press('Space');
  assert.equal(await first.getAttribute('aria-expanded'), 'false');
  assert.equal(await second.getAttribute('aria-expanded'), 'true');
  await second.press('Space');
  await replayRange(page).fill('8');
  assert.equal(await first.getAttribute('aria-expanded'), 'false');
});

test('rewinding one investigation leaves a separately expanded parallel lane open', async t => {
  const { newPage, submit } = await setup(t);
  const fields = (i: number) => ({
    v: 1 as const, task_id: 'lanes', actor: 'lead', base_version: i - 1, event_id: 'd' + i,
    text: 'Check ' + i, next: 'Verify',
  });
  const chain = (start: number) => Array.from({ length: 5 }, (_, i): ReportEvent => ({
    ...fields(start + i), type: 'progress', parent_id: i ? 'd' + (start + i - 1) : 'd2',
  }));
  await submit({ ...fields(1), type: 'start' }, { ...fields(2), type: 'problem' },
    ...chain(3), ...chain(8), { ...fields(13), type: 'progress', parent_id: 'd7' });
  const page = await newPage(1440, false, '/', 'en-US');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.locator('#replay').click();
  await playPause(page).click();
  await replayRange(page).fill('13');
  await page.locator('#view-mode [data-mode=condensed]').click();
  const a = page.locator('.cluster-toggle[data-first=d4]');
  const b = page.locator('.cluster-toggle[data-first=d9]');
  // d13 resumes the first lane after the second one. It cannot join d4..d7.
  assert.equal(await a.getAttribute('data-count'), '4');
  await a.press('Enter');
  await b.press('Enter');
  await typeButton(page).click();
  await typeOption(page, 'attempt').uncheck();
  assert.equal(await page.locator('.cluster-toggle').count(), 0);
  await page.locator('#reset-types').click();
  await escape(page);
  for (const group of [a, b]) assert.equal(await group.getAttribute('aria-expanded'), 'true');
  for (const cursor of ['6', '10']) {
    await replayRange(page).fill(cursor);
    await a.press('Space');
    await replayRange(page).fill('13');
    assert.equal(await a.getAttribute('aria-expanded'), 'false');
    assert.equal(await b.getAttribute('aria-expanded'), 'true');
    await a.press('Enter');
  }
});

const typeButton = (page: Page) => page.locator('#node-types');
const typeOption = (page: Page, kind: string) => page.locator('#type-options input[value=' + kind + ']');
const savedKinds = (page: Page) => page.evaluate(() => localStorage.getItem('sitrepd:node-kinds'));

test('an empty task starts at a neutral zoom and follows the first matching report', async t => {
  const { newPage, submit } = await setup(t);
  await submit(...sample.slice(0, 2));
  const page = await newPage(1440, false, '/?project=帮助中心迁移', 'en-US', async tab => {
    await projectSettings(tab);
    await tab.addInitScript(() => {
      localStorage.setItem('sitrepd:node-kinds', JSON.stringify({ v: 1, hidden: ['start', 'progress'] }));
    });
  });
  await projectCard(page, taskId).waitFor();
  await page.locator('#zoom-in').click();
  assert.ok((await camera(page)).zoom > 1);
  await projectCard(page, taskId).locator('.project-open').click();
  await page.locator('#no-matches').waitFor();
  assert.deepEqual(await camera(page), { x: 0, y: 0, zoom: 1 });
  await submit(sample[2]);
  await assertLatestCentered(page, node(page, 'e03'));
  const moving = await page.evaluate(() => {
    document.querySelector<HTMLButtonElement>('.subtopic-go')!.click();
    document.querySelector<HTMLInputElement>('#type-options input[value=problem]')!.click();
    return document.getElementById('canvas-stage')!.hasAttribute('data-moving');
  });
  assert.equal(moving, false);
  await page.locator('#no-matches button').click();
  await page.locator('.subtopic-go[data-index="1"][aria-pressed=true]').waitFor();
  assert.ok((await camera(page)).zoom > 1);
});

test('saved filters focus the latest visible report and mode changes respect folds and missing stages', async t => {
  const { newPage, submit } = await setup(t);
  await submit(...sample);
  const page = await newPage(1440, false, '/', 'en-US', async tab => {
    await tab.addInitScript(() => {
      localStorage.setItem('sitrepd:node-kinds', JSON.stringify({ v: 1, hidden: ['finish'] }));
    });
  });
  await assertLatestCentered(page, node(page, 'e14'));
  const full = page.locator('#view-mode [data-mode=full]');
  const compact = page.locator('#view-mode [data-mode=condensed]');
  const initial = await camera(page);
  await full.click();
  assert.deepEqual(await camera(page), initial);
  await node(page, 'e08').locator('.branch-toggle').click();
  await compact.click();
  assert.deepEqual(await camera(page), initial);
  const stage = page.locator('.subtopic-go[data-index="0"]');
  await stage.click();
  const selected = await camera(page);
  await full.click();
  assert.equal(await stage.getAttribute('aria-pressed'), 'true');
  assert.deepEqual(await camera(page), selected);
  await typeButton(page).click();
  await typeOption(page, 'start').uncheck();
  await typeOption(page, 'progress').uncheck();
  assert.equal(await stage.count(), 0);
  assert.deepEqual(await camera(page), selected);
  await escape(page);
  await compact.click();
  assert.deepEqual(await camera(page), selected);
  assert.equal(await page.locator('.subtopic-go[aria-pressed=true]').count(), 0);
});

test('node types reconnect method results, retain selection and restore the category from the inspector', async t => {
  const { newPage, replay, approve } = await setup(t);
  await replay('demo/method.ndjson');
  const page = await newPage(1440, false, '/', 'en-US');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const trigger = typeButton(page);
  const panel = page.locator('#type-panel');
  await trigger.waitFor();
  assert.equal(await trigger.getAttribute('aria-label'), 'Node types · 11/11');
  assert.equal(await trigger.getAttribute('aria-controls'), 'type-panel');
  await trigger.press('Enter');
  assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
  assert.ok(await page.locator('#reset-types').isDisabled());
  assert.deepEqual(await panel.locator('label').allTextContents(), [
    'Start', 'Progress', 'Attempt', 'Result', 'Method', 'Problem',
    'Resolution', 'Decision', 'Question', 'Answer', 'Finish',
  ]);
  for (let i = 0; i < 4; i++) await page.keyboard.press('Tab');
  assert.ok(await typeOption(page, 'method').evaluate(input => input === document.activeElement));
  const before = await camera(page);
  await page.keyboard.press('Space');
  await escape(page);
  assert.ok(await trigger.evaluate(button => button === document.activeElement));
  assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(await trigger.getAttribute('aria-label'), 'Node types · 10/11');
  assert.equal(await savedKinds(page), '{"v":1,"hidden":["method"]}');
  assert.deepEqual(await camera(page), before);
  assert.equal(await page.locator('.map-node').count(), 5);
  assert.equal(await page.locator('.node[data-type=method]').count(), 0);
  for (const [from, to] of [['p1', 'r1'], ['p1', 'r2'], ['r2', 'fix']]) {
    assert.equal(await edge(page, from, to).count(), 1);
  }
  const fold = node(page, 'p1').locator('.branch-toggle');
  await fold.click();
  await node(page, 'p1').locator('.node-open').click();
  await page.keyboard.press('ArrowRight');
  const showMethod = page.locator('#node-inspector[data-event-id=m1] .show-category');
  assert.ok(await showMethod.evaluate(button => button === document.activeElement));
  assert.equal(await fold.getAttribute('aria-expanded'), 'false');
  assert.equal(await node(page, 'r1').count(), 0);
  await showMethod.click();
  assert.equal(await fold.getAttribute('aria-expanded'), 'true');
  assert.ok(await node(page, 'm1').locator('.node-open:focus').isVisible());
  assert.ok(await node(page, 'r1').isVisible());
  await trigger.click();
  await typeOption(page, 'method').uncheck();
  await page.reload();
  await approve(page);
  await node(page, 'fix').click();
  const fix = await inspector(page, 'fix');
  assert.equal(await fix.locator('.lineage [data-jump=p1]').count(), 1);
  await fix.locator('.lineage [data-jump=r2]').click();
  const result = await inspector(page, 'r2');
  const selected = await camera(page);
  await trigger.click();
  await typeOption(page, 'problem').uncheck();
  assert.deepEqual(await camera(page), selected);
  assert.equal(await page.locator('.node.selected').getAttribute('data-event-id'), 'r2');
  await typeOption(page, 'result').uncheck();
  await escape(page);
  assert.equal(await node(page, 'r2').count(), 0);
  assert.ok(await result.getByRole('button', { name: 'Show category' }).isVisible());
  await page.locator('#view-mode [data-mode=full]').click();
  assert.deepEqual(await camera(page), selected);
  await result.locator('.lineage [data-jump=m2]').click();
  assert.ok(await page.locator('#node-inspector[data-event-id=m2]').isVisible());
  await moduleButton(page, 'problems').click();
  assert.ok(await panel.isHidden());
  await page.locator('#hud-panel [data-jump=p1]').click();
  const problem = page.locator('#node-inspector[data-event-id=p1]');
  assert.ok(await problem.locator('.resolution').isVisible());
  assert.ok(await problem.locator('.show-category:focus').isVisible());
  await problem.getByRole('button', { name: 'Show category' }).click();
  await inspector(page, 'p1');
  assert.equal(await savedKinds(page), '{"v":1,"hidden":["result","method"]}');
  assert.equal(await trigger.getAttribute('aria-label'), 'Node types · 9/11');
  await trigger.click();
  assert.ok(await typeOption(page, 'problem').isChecked());
  assert.ok(!await typeOption(page, 'method').isChecked());
  await page.locator('#lang-toggle').click();
  assert.ok(await panel.isHidden());
  assert.equal(await trigger.getAttribute('aria-label'), '节点类型 · 9/11');
  await trigger.click();
  assert.deepEqual(await panel.locator('label').allTextContents(),
    ['开始', '进展', '尝试', '结果', '方法', '问题', '修复', '决策', '提问', '答复', '结束']);
});

test('sparse stage rails and a completely hidden history retain controls and recover all receipts', async t => {
  const { newPage, submit } = await setup(t);
  await submit(...sample);
  const page = await newPage(1440, false, '/', 'en-US');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.locator('#spotlight').click();
  await page.locator('#view-mode [data-mode=full]').click();
  await node(page, 'e08').locator('.branch-toggle').click();
  await typeButton(page).click();
  for (const input of await page.locator('#type-options input:not([value=finish])').all()) await input.uncheck();
  await escape(page);
  assert.equal(await page.locator('.subtopic-go').getAttribute('data-index'), '2');
  await page.locator('.subtopic-go').click();
  assert.equal(await page.locator('.subtopic-go').getAttribute('aria-pressed'), 'true');
  await typeButton(page).click();
  await typeOption(page, 'finish').uncheck();
  await escape(page);
  assert.equal(await page.locator('#tiles > *, #map-scene > *, #frames > *').count(), 0);
  assert.ok(await page.locator('#view-mode').isVisible());
  assert.ok(await page.locator('#topic-rail').isHidden());
  assert.equal(await typeButton(page).getAttribute('aria-label'), 'Node types · 0/11');
  assert.match(await page.locator('#no-matches').innerText(), /All node types are hidden/);
  assert.match(await moduleButton(page, 'decisions').innerText(), /6/);
  assert.equal(await mark(page).innerText(), '+15 new ✓');
  await page.locator('#replay').click();
  await replayRange(page).fill('12');
  assert.equal(await page.locator('#replay-hidden').innerText(), '#12 hidden');
  assert.equal(await page.locator('#tiles > *, #map-scene > *, #frames > *').count(), 0);
  assert.ok(await page.locator('#no-matches button').isVisible());
  await typeButton(page).click();
  // Change the filter in the same frame as a queued scrub. Only the
  // selected types should be presented at the new receipt.
  const updates = await typeOption(page, 'finish').evaluate((input: HTMLInputElement) => {
    const range = document.querySelector<HTMLInputElement>('#replay-range')!;
    const observer = new MutationObserver(() => {});
    observer.observe(document.getElementById('replay-hidden')!, { childList: true });
    range.value = '13';
    range.dispatchEvent(new Event('input'));
    input.click();
    const changes = observer.takeRecords();
    observer.disconnect();
    return changes.flatMap(change => [...change.addedNodes].map(n => n.textContent));
  });
  assert.deepEqual(updates, ['#13 hidden']);
  await typeOption(page, 'finish').uncheck();
  await escape(page);
  assert.equal(await page.locator('#replay-count').innerText(), '13 / 15');
  await returnLive(page).click();
  assert.deepEqual(await camera(page), { x: 0, y: 0, zoom: 1 });
  await page.locator('#no-matches button').click();
  await assertLatestCentered(page, node(page, 'e15'));
  assert.equal(await savedKinds(page), '{"v":1,"hidden":[]}');
  assert.equal(await page.locator('.node').count(), sample.length);
  assert.equal(await page.locator('.map-node').count(), sample.length);
  assert.equal(await page.locator('#view-mode [data-mode=full]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#spotlight').getAttribute('aria-pressed'), 'true');
  assert.ok(await page.locator('#no-matches').isHidden());
  assert.equal(await typeButton(page).getAttribute('aria-label'), 'Node types · 11/11');
});

test('320px live and replay filters sync across tabs without fetching or moving the raw cursor', async t => {
  const { newPage, submit, detailRequests, url } = await setup(t);
  await submit(...sample);
  const page = await newPage(320, true, '/', 'en-US');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 320, height: 568 });
  const trigger = typeButton(page);
  const panel = page.locator('#type-panel');
  const recovery = page.locator('#no-matches');
  const tab = await page.context().newPage();
  await tab.goto(url + '/icon.svg');
  await page.bringToFront();
  const hide = (...hidden: string[]) => tab.evaluate(hidden =>
    localStorage.setItem('sitrepd:node-kinds', JSON.stringify({ v: 1, hidden })), hidden);
  await trigger.tap();
  await hide('decision');
  await trigger.filter({ hasText: '10/11' }).waitFor();
  assert.ok(!await typeOption(page, 'decision').isChecked());
  assert.equal(await node(page, 'e08').count(), 0);
  assert.equal(await page.locator('.node').count(), 9);
  await page.locator('#reset-types').tap();
  await escape(page);
  await page.locator('#replay').tap();
  await replayRange(page).fill('3');
  await checkReplay(page, 3, 15);
  await node(page, 'e03').locator('.node-open').tap();
  await trigger.tap();
  const menu = await box(panel);
  const transport = await box(page.locator('#transport'));
  assert.ok(menu.x >= 0 && menu.right <= 320 && menu.y >= 0 && menu.bottom <= transport.y);
  assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight));
  assert.ok(separate(await box(page.locator('#stage-controls')), transport));
  await typeOption(page, 'problem').tap();
  assert.equal(await page.locator('#replay-hidden').innerText(), '#3 hidden');
  assert.equal(await page.locator('.playhead').count(), 0);
  assert.equal(await page.locator('.node').count(), 2);
  await hide('start', 'progress', 'problem');
  await recovery.waitFor();
  assert.match(await recovery.innerText(), /No visible nodes match/);
  assert.ok(await typeOption(page, 'decision').isChecked());
  assert.ok(!await typeOption(page, 'start').isChecked());
  assert.equal(await replayRange(page).inputValue(), '3');
  assert.equal(await replayRange(page).getAttribute('max'), '15');
  assert.equal(await page.locator('#replay-count').innerText(), '3 / 15');
  assert.equal(await page.locator('#tiles > *, #map-scene > *, #frames > *').count(), 0);
  assert.ok((await box(returnLive(page))).right <= 320);
  await page.locator('#replay-next').tap();
  assert.ok(await panel.isHidden());
  assert.ok(await page.locator('#node-inspector[data-event-id=e03]').isVisible());
  await checkReplay(page, 4, 15);
  await page.locator('#replay-prev').tap();
  assert.ok(separate(await box(recovery), await box(page.locator('#node-inspector'))));
  await recovery.locator('button').tap();
  await checkReplay(page, 3, 15);
  await hide('problem');
  await page.locator('#replay-hidden').waitFor();
  await tab.evaluate(() => localStorage.clear());
  await page.locator('#replay-hidden').waitFor({ state: 'hidden' });
  await checkReplay(page, 3, 15);
  assert.equal(await typeButton(page).getAttribute('aria-label'), 'Node types · 11/11');
  await returnLive(page).tap();
  await assertLatestCentered(page, node(page, 'e15'));
  assert.equal(await page.locator('.node').count(), 15);
  assert.deepEqual(detailRequests, ['/api/tasks/' + taskId]);
});

test('Chromium replay keeps 5k scrubs and 10k playback incremental within frame budgets', async t => {
  const { newPage } = await setup(t);
  for (const mode of ['full', 'condensed']) for (const size of [5000, 10000]) {
    const events = Array.from({ length: size }, (_, i) => {
      const row = interleaved[i % interleaved.length];
      const id = (key: string) => Math.floor(i / interleaved.length) + '-' + key;
      const type = (row.type === 'start' && i || row.type === 'finish' && i < size - 1) ? 'progress' : row.type;
      // Include a compressible run across the boundary between blocks.
      const detail = mode === 'condensed' && i > 1 && i < size - 1 &&
        [23, 24, 0, 1].includes(i % interleaved.length) ? { detail: 'Checked', subtopic: 'Checks' } : {};
      return { ...row, ...detail, type, event_id: id(row.event_id), seq: i + 1, base_version: i,
        ...('parent_id' in row && row.parent_id && { parent_id: id(row.parent_id) }),
        ...('ref' in row && { ref: id(row.ref) }),
        received_at: new Date(1_700_000_000_000 + i * 80).toISOString() };
    });
    const summary = {
      task_id: events[0].task_id, actor: 'lead', goal: events[0].text, status: 'done', version: size,
      started_at: events[0].received_at, updated_at: events[size - 1].received_at, next: null,
    };
    const page = await newPage(1440, false, '/', 'en-US', async tab => {
      tab.setDefaultTimeout(45_000);
      await tab.route('**/api/tasks', route => !route.request().headers()['x-sitrepd-tab'] ? route.continue() : route.fulfill({ json: {
        tasks: [summary], stale_seconds: 1800, server_time: Date.now(), demo: false, instance: 'synthetic',
      } }));
      await tab.route('**/api/tasks/*', route => route.fulfill({ json: {
        ...summary, last_event: events.at(-1), events, open_problems: [], pending_ask: null,
      } }));
      // Count full placement passes in the browser without a production debug API.
      await tab.route('**/layout.js', async route => {
        const response = await route.fetch();
        const body = (await response.text()).replace(/function placeTree\([^{]+\{/, '$& performance.mark("placement");');
        await route.fulfill({ response, body });
      });
    });
    await page.locator('#replay').click();
    await playPause(page).click();
    if (mode === 'condensed') await page.locator('#view-mode [data-mode=condensed]').click();
    const scrub = size === 5000;
    await replayRange(page).fill(String(size - (scrub ? 1000 : 100)));
    const result = await page.evaluate(async ({ size, scrub }) => {
      const byId = (id: string) => document.getElementById(id)!;
      const range = byId('replay-range') as HTMLInputElement;
      const head = () => document.querySelector('#tiles .playhead') as HTMLElement;
      const placements = () => performance.getEntriesByName('placement').length;
      const before = placements();
      const samples: number[] = [];
      let replacements = 0, maxTiles = 0, maxLinks = 0, maxMarkers = 0, grouped = false;
      const tiles = byId('tiles'), links = byId('links');
      for (const layer of [tiles, links]) {
        const replace = layer.replaceChildren.bind(layer);
        layer.replaceChildren = (...args) => { replacements++; replace(...args); };
      }
      const frame = window.requestAnimationFrame.bind(window);
      const wait = () => new Promise(frame);
      const measure = (action: () => void) => {
        const old = head();
        const start = performance.now();
        action();
        const current = head();
        current.getBoundingClientRect(); // Include synchronous style and layout work.
        const elapsed = performance.now() - start;
        if (old !== current) samples.push(elapsed);
        grouped ||= !!tiles.querySelector('.cluster');
        maxTiles = Math.max(maxTiles, tiles.childElementCount);
        maxLinks = Math.max(maxLinks, links.childElementCount);
        maxMarkers = Math.max(maxMarkers, byId('map-scene').childElementCount);
        return elapsed;
      };
      window.requestAnimationFrame = cb => frame(now => measure(() => cb(now)));
      if (scrub) {
        const end = performance.now() + 15_000;
        for (let i = 0; samples.length < 60 && performance.now() < end; i++) {
          await wait();
          range.value = String(size - 1 - Math.abs(1000 - (i * 16) % 2000));
          range.dispatchEvent(new Event('input'));
        }
      } else {
        const pacing = byId('replay-pacing') as HTMLSelectElement;
        pacing.value = 'realtime';
        pacing.dispatchEvent(new Event('change'));
        byId('replay-play').click();
        const end = performance.now() + 30_000;
        while (range.valueAsNumber < size && performance.now() < end) await wait();
      }
      window.requestAnimationFrame = frame;
      const reached = range.valueAsNumber;
      const count = samples.length;
      const p95 = samples.sort((a, b) => a - b)[Math.ceil(count * .95) - 1];
      range.value = String(size - 250);
      const final = measure(() => range.dispatchEvent(new Event('change')));
      return { count, reached, p95, final, grouped, maxTiles, maxLinks, maxMarkers, replacements, before, rebuilds: placements() - before };
    }, { size, scrub });
    t.diagnostic('Chromium ' + (mode === 'condensed' ? 'Compact' : 'Full') + ' ' + size + ' events (ms) ' + JSON.stringify(result));
    assert.ok(result.count >= (scrub ? 30 : 80));
    if (!scrub) assert.equal(result.reached, size);
    assert.ok(result.before > 0 && result.rebuilds === 0);
    assert.equal(result.replacements, 0);
    assert.equal(result.grouped, mode === 'condensed');
    assert.ok(result.maxTiles < 120 && result.maxLinks < 200 && result.maxMarkers < 500);
    assert.ok(result.p95 <= (scrub ? 33 : 50));
    assert.ok(result.final <= 100);
    await checkReplay(page, size - 250, size);
    await page.context().close();
  }
});

test('Canvas Settings stages all eight preferences across languages, cancels and resets only its own records', async t => {
  const { newPage, submit, approve, url } = await setup(t);
  await submit(...sample);
  const page = await newPage(1440, false, '/', 'en-US');
  const open = () => page.locator('#settings').click();
  const dialog = page.locator('#settings-dialog');
  const save = () => page.locator('#apply').click();
  const language = page.locator('#lang-toggle');
  const choices = () => dialog.locator('select').evaluateAll(rows => rows.map(row => (row as HTMLSelectElement).value));
  const modules = () => dialog.locator('#preferences input').evaluateAll(rows => rows.map(row => (row as HTMLInputElement).checked));
  const reminders = dialog.locator('#setting-show-reminders');
  const storage = () => page.evaluate(() => Object.fromEntries(Object.entries(localStorage)));
  const values = ['none', 'fit', 'remember', 'per-task', 'hidden', '20'];
  const baseline = ['latest', 'latest', 'compact', 'global', 'auto', '5'];
  await mark(page).click();
  await page.locator('#theme-toggle').click();
  await page.locator('#node-types').click();
  await typeOption(page, 'attempt').uncheck();
  await escape(page);
  await page.locator('#sidebar-toggle').click();
  await page.locator('#featured-toggle').click();
  await page.locator('.featured-project input').check();
  await page.locator('#featured-limit').selectOption('7');
  await page.locator('#sidebar-toggle').click();
  const before = await storage();
  await open();
  assert.equal(await dialog.locator('h2').innerText(), 'Canvas Settings');
  assert.equal(await dialog.locator('#setting-featured-limit option').count(), 20);
  assert.deepEqual(await choices(), [...baseline.slice(0, -1), '7']);
  assert.equal(await dialog.locator('#setting-featured-status').innerText(), '1 selected');
  for (const [i, value] of values.entries()) await dialog.locator('select').nth(i).selectOption(value);
  await dialog.locator('#setting-featured-auto').click();
  await page.getByLabel('Q&A', { exact: true }).check();
  await page.getByLabel('Move Q&A up').click();
  await dialog.getByLabel('Problems', { exact: true }).uncheck();
  await reminders.uncheck();
  assert.deepEqual(await storage(), before);
  assert.deepEqual(await moduleIds(page), ['problems', 'decisions']);
  await language.click();
  assert.equal(await dialog.locator('h2').innerText(), '画布设置');
  assert.equal(await dialog.locator('#setting-featured-status').innerText(), '自动精选');
  assert.deepEqual(await choices(), values);
  assert.deepEqual(await modules(), [false, true, true]);
  assert.deepEqual(await dialog.locator('#preferences label').allTextContents(), ['问题', '问答', '决策记录']);
  assert.ok(!await reminders.isChecked());
  await save();
  assert.deepEqual(await moduleIds(page), ['requests', 'decisions']);
  assert.equal(await page.locator('#featured-limit').inputValue(), '20');
  assert.equal(await page.locator('#featured-status').textContent(), '自动精选');
  await page.reload();
  await approve(page);
  await moduleButton(page, 'requests').waitFor();
  await page.evaluate(() => {
    localStorage.setItem('sitrepd:last-history-view', JSON.stringify({ v: 1, mode: 'full' }));
    localStorage.setItem('sitrepd:project-expanded', JSON.stringify({ v: 1, projects: { ['p:' + 'x'.repeat(43)]: [] } }));
  });
  const saved = await storage();
  for (const action of ['#cancel', '#close', 'Esc']) {
    await open();
    assert.deepEqual(await choices(), values);
    assert.ok(!await reminders.isChecked());
    await page.locator('#reset').click();
    assert.deepEqual(await choices(), baseline);
    assert.deepEqual(await modules(), [true, true, false]);
    assert.ok(await reminders.isChecked());
    if (action === 'Esc') await escape(page);
    else await page.locator(action).click();
    assert.ok(await dialog.isHidden());
    assert.equal(await page.locator('#lang-toggle + #theme-toggle').count(), 1);
    assert.deepEqual(await storage(), saved);
  }

  // Edit one setting and one module while a peer changes other fields and pins.
  const peer = await page.context().newPage();
  await peer.goto(url + '/icon.svg');
  await page.bringToFront();
  await open();
  await dialog.locator('#setting-featured-limit').selectOption('1');
  await dialog.locator('#setting-entry-camera').selectOption('latest');
  await dialog.locator('#preferences input').first().check();
  await peer.evaluate(pins => {
    const key = 'sitrepd:canvas-settings';
    localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key)!), minimapMode: 'always' }));
    localStorage.setItem('sitrepd:featured-trees', pins);
    localStorage.setItem('sitrepd:modules', JSON.stringify([{ id: 'decisions', visible: false }]));
  }, before['sitrepd:featured-trees']);
  await page.locator('#minimap').waitFor();
  await dialog.locator('#setting-featured-status').filter({ hasText: '已选 1' }).waitFor();
  assert.equal(await dialog.locator('#setting-featured-limit').inputValue(), '1');
  await save();
  const merged = await storage();
  assert.deepEqual(JSON.parse(merged['sitrepd:canvas-settings']),
    { ...JSON.parse(saved['sitrepd:canvas-settings']), entryCamera: 'latest', minimapMode: 'always' });
  assert.deepEqual(JSON.parse(merged['sitrepd:featured-trees']),
    { ...JSON.parse(before['sitrepd:featured-trees']), maxTrees: 1 });
  assert.deepEqual(await moduleIds(page), ['problems']);
  await open();
  await peer.evaluate(() => localStorage.setItem('sitrepd:featured-trees', JSON.stringify({ v: 1, maxTrees: 9, pins: null })));
  await dialog.locator('#setting-featured-status').filter({ hasText: '自动精选' }).waitFor();
  assert.equal(await dialog.locator('#setting-featured-limit').inputValue(), '9');
  assert.ok(await dialog.locator('#setting-featured-auto').isDisabled());
  await escape(page);
  assert.deepEqual(JSON.parse((await savedFeatured(page))!), { v: 1, maxTrees: 9, pins: null });
  await open();
  await page.locator('#reset').click();
  await save();
  const restored = await storage();
  assert.deepEqual(JSON.parse(restored['sitrepd:canvas-settings']), {
    v: 2, projectExpansion: 'latest', densityControl: 'global', entryCamera: 'latest',
    defaultHistoryView: 'compact', minimapMode: 'auto', showReminders: true,
  });
  assert.deepEqual(JSON.parse(restored['sitrepd:featured-trees']), { v: 1, maxTrees: 5, pins: null });
  assert.deepEqual(await moduleIds(page), ['problems', 'decisions']);
  for (const key of ['sitrepd:project-expanded', 'sitrepd:last-history-view']) assert.ok(!(key in restored));
  for (const key of ['lang', 'theme', 'node-kinds', 'sidebar', 'seen:']) {
    const entry = Object.keys(saved).find(k => k.startsWith('sitrepd:' + key));
    assert.ok(entry);
    assert.equal(restored[entry], saved[entry]);
  }
  assert.ok(!JSON.stringify(restored).includes(taskId));
});

test('the shared controls guide follows its trigger, respects text entry and clears on lock', async t => {
  const { newPage, submit, approve } = await setup(t);
  await submit(...sample);
  const page = await newPage(320, false, '/', 'en-US', tab => tab.setViewportSize({ width: 320, height: 568 }));
  await mark(page).waitFor();
  const tools = page.locator('#guide-toggle');
  const brand = page.locator('#help');
  const guide = page.locator('#guide');
  const ask = () => page.keyboard.press('Shift+Slash');
  const check = async (anchor?: 'tools' | 'brand') => {
    assert.equal(await guide.isVisible(), !!anchor);
    if (anchor) assert.equal(await guide.getAttribute('data-anchor'), anchor);
    assert.equal(await tools.getAttribute('aria-expanded'), String(anchor === 'tools'));
    assert.equal(await brand.getAttribute('aria-expanded'), String(anchor === 'brand'));
  };
  const original = await camera(page);
  await tools.click();
  await check('tools');
  assert.equal(await guide.locator('dt').count(), 8);
  assert.match(await guide.innerText(), /Compact.*routine updates/);
  assert.match(await guide.innerText(), /report.token authorizes writes/);
  assert.ok((await box(guide)).y > (await box(tools)).bottom);
  await brand.click();
  await check('brand');
  assert.ok((await box(guide)).bottom < (await box(brand)).y);
  await escape(page);
  await check();
  assert.ok(await brand.evaluate(el => el === document.activeElement));
  await ask();
  await check('tools');
  await page.locator('#guide-close').click();
  assert.ok(await tools.evaluate(el => el === document.activeElement));
  await ask();
  await ask();
  await check();
  assert.deepEqual(await camera(page), original);
  assert.ok(await mark(page).isVisible());
  await page.evaluate(() => {
    for (const init of [{ isComposing: true }, { repeat: true }, { metaKey: true }, { ctrlKey: true }, { altKey: true }]) {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '?', bubbles: true, ...init }));
      if (!document.getElementById('guide')!.hidden) throw new Error('Ignored key opened guide');
    }
  });
  await page.locator('#sidebar-toggle').click();
  await page.locator('#query').press('Shift+Slash');
  await check();
  await page.locator('#sidebar-toggle').click();
  await tools.click();
  await page.locator('#settings').click();
  await ask();
  await check();
  const modal = page.locator('#settings-dialog');
  const body = page.locator('#settings-body');
  for (const lang of ['en', 'zh-CN']) {
    assert.equal(await page.locator('html').getAttribute('lang'), lang);
    for (const section of [modal, body, modal.locator('footer'), modal.locator('header')]) {
      const rect = await box(section);
      assert.ok(rect.x >= 0 && rect.y >= 0 && rect.right <= 320 && rect.bottom <= 568);
      assert.ok(await section.evaluate(el => el.scrollWidth <= el.clientWidth));
    }
    if (lang === 'en') {
      await body.evaluate(el => { el.scrollTop = 150; });
      await page.locator('#lang-toggle').click();
      assert.equal(await body.evaluate(el => el.scrollTop), 150);
    }
  }
  await escape(page);
  assert.equal(await tools.getAttribute('aria-label'), '按键说明');
  assert.match(await tools.getAttribute('title') ?? '', /大白话/);
  await page.locator('#replay').click();
  for (const trigger of [tools, brand]) {
    await trigger.click();
    assert.match(await guide.innerText(), /精简视图/);
    assert.match(await guide.innerText(), /自报标签.*report.token.*服务端接收时间/);
    assert.ok((await box(guide)).bottom <= (await box(page.locator('#transport'))).y);
    assert.ok(await guide.evaluate(el => el.scrollWidth <= el.clientWidth));
  }
  await page.locator('#lock').click();
  await ask();
  await check();
  assert.ok(await tools.isHidden());
  await approve(page);
  await mark(page).waitFor();
  await page.locator('#settings').click();
  await page.locator('#setting-entry-camera').selectOption('fit');
  await page.route('**/api/tasks', route => route.fulfill({ status: 401 }));
  await page.evaluate(() => dispatchEvent(new Event('online')));
  await page.locator('body.locked').waitFor();
  assert.ok(await modal.isHidden());
  assert.equal(await page.locator('#lang-toggle + #theme-toggle').count(), 1);
  assert.equal(await page.evaluate(() => localStorage.getItem('sitrepd:canvas-settings')), null);
});
