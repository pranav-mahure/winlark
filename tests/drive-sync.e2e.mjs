// Run with playwright-core on NODE_PATH and CHROME_PATH pointing at Chromium.
// The only upstream services simulated here are Google Identity and Drive.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
const { chromium } = createRequire(import.meta.url)('playwright-core');
const root = new URL('../', import.meta.url);
const mime = { js: 'text/javascript', css: 'text/css', html: 'text/html', json: 'application/json' };
let configured = false;
const server = createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'http://localhost').pathname.slice(1) || 'index.html';
    if (!/^(index\.html|manifest\.json|service-worker\.js|(js|css|assets)\/[\w./-]+)$/.test(path)) throw Error();
    let body = await readFile(fileURLToPath(new URL(path, root)));
    if (path === 'index.html') {
      const id = configured ? 'fixture.apps.googleusercontent.com' : '';
      body = body.toString().replace(/(name="google-drive-client-id" content=")[^"]*/, (_, prefix) => prefix + id);
    }
    res.writeHead(200, { 'Content-Type': mime[path.split('.').pop()] || 'application/octet-stream' }).end(body);
  } catch { res.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = 'http://127.0.0.1:' + server.address().port + '/#/settings';
const files = new Map();
let writes = 0, uploadsFailed = 0, failNext = false, wrongAccount = false;
async function google(route) {
  const req = route.request();
  const u = new URL(req.url());
  if (u.hostname === 'accounts.google.com') {
    assert.equal(u.pathname, '/gsi/client');
    return route.fulfill({ contentType: 'application/javascript', body: `
      window.google = {accounts:{oauth2:{
        initTokenClient: config => ({ requestAccessToken({prompt}) {
          if (config.scope !== 'https://www.googleapis.com/auth/drive.appdata') throw Error('scope');
          (window.authRequests ||= []).push({hint:config.login_hint, prompt});
          if (window.dismissGoogle) { config.error_callback({type:'popup_closed'}); return; }
          config.callback({access_token:'mock-token',expires_in:3600});
        }}), hasGrantedAllScopes: () => true
      }}};` });
  }
  assert.equal(req.headers().authorization, 'Bearer mock-token');
  const match = u.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/);
  if (u.pathname === '/drive/v3/about') return route.fulfill({ json: { user: {
    permissionId: wrongAccount ? 'other' : 'owner', emailAddress: 'tester@example.com',
  } } });
  if (u.pathname === '/drive/v3/files') {
    assert.equal(u.searchParams.get('spaces'), 'appDataFolder');
    return route.fulfill({ json: { files: [...files].map(([id, f]) => ({ id, version: f.version })) } });
  }
  if (match) return route.fulfill({ json: files.get(match[1]).body });
  if (u.pathname.startsWith('/upload/drive/v3/files')) {
    assert.equal(u.searchParams.get('uploadType'), 'resumable');
    const id = req.method() === 'POST' ? crypto.randomUUID() : u.pathname.split('/').pop();
    if (req.method() === 'POST') assert.deepEqual(req.postDataJSON().parents, ['appDataFolder']);
    else { assert.equal(req.method(), 'PATCH'); assert.ok(files.has(id)); }
    return route.fulfill({ headers: { Location: 'https://www.googleapis.com/session/' + id,
      'Access-Control-Expose-Headers': 'Location' }, body: '' });
  }
  if (u.pathname.startsWith('/session/')) {
    assert.equal(req.method(), 'PUT');
    if (failNext) {
      failNext = false; uploadsFailed++;
      return route.fulfill({ status: 503, json: { error: { message: 'Drive unavailable' } } });
    }
    const id = u.pathname.split('/').pop();
    const version = String(++writes);
    files.set(id, { body: req.postDataJSON(), version });
    return route.fulfill({ json: { id, version } });
  }
  throw Error('Unexpected request ' + u.pathname);
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
const errors = [];
async function device({ clock = false } = {}) {
  const ctx = await browser.newContext({ serviceWorkers: 'block' });
  await ctx.route(/^https:\/\/(accounts\.google\.com|www\.googleapis\.com)\//, google);
  const page = await ctx.newPage();
  if (clock) await page.clock.install();
  page.on('pageerror', err => errors.push(err.message));
  await page.goto(url);
  await page.waitForFunction(() => window.__pomofocus?.state.ready);
  return page;
}
const btn = p => p.locator('[data-action="drive-sync"]');
const status = p => p.locator('[data-drive-controls] [role="status"]');
async function manual(p) {
  await btn(p).click();
  await p.waitForFunction(() => document.querySelector('[data-drive-controls] [role="status"]')?.textContent.includes('Automatic sync is on.'));
}
async function add(p, title) {
  return p.evaluate(async title => (await (await import('./js/features/tasks.js')).createTask({ title })).id, title);
}
async function until(check, timeout = 12000) {
  const end = Date.now() + timeout;
  while (!await check()) {
    if (Date.now() > end) throw Error('Timed out: ' + check.toString());
    await wait(50);
  }
}
const uploaded = (store, id, deleted = false) => [...files.values()].some(f => f.body.entries.some(
  e => e.store === store && e.id === id && (e.value === null) === deleted));
try {
  const a = await device();
  const first = await add(a, 'Existing laptop task');
  assert.ok(await btn(a).isDisabled());
  assert.equal(files.size, 0);
  configured = true;
  await a.reload();
  await a.goto(url.replace('#/settings', '#/today'));
  const todaySync = a.locator('[data-today-sync]');
  await todaySync.click();
  await until(async () => (await todaySync.textContent()).includes('Synced'));
  await todaySync.click();
  await until(async () => (await todaySync.textContent()).includes('Synced'));
  console.log('PASS connect and manual sync directly from Today');
  await a.goto(url);
  assert.ok(uploaded('tasks', first));
  const b = await device({ clock: true });
  const second = await add(b, 'Existing phone task');
  await manual(b);
  await manual(a);
  for (const p of [a, b]) assert.equal(await p.evaluate(() => window.__pomofocus.state.tasks.size), 2);
  console.log('PASS first connect preserves both planners and merges in both directions');

  failNext = true;
  const [left, right] = await Promise.all([add(a, 'Laptop edit'), add(b, 'Phone edit')]);
  await until(() => uploaded('tasks', left) && uploaded('tasks', right));
  assert.equal(uploadsFailed, 1);
  await Promise.all([manual(a), manual(b)]);
  for (const p of [a, b]) assert.equal(await p.evaluate(() => window.__pomofocus.state.tasks.size), 4);
  console.log('PASS automatic sync, concurrent edits and retry after a failed upload');

  await a.context().setOffline(true);
  await a.evaluate(async id => (await import('./js/features/tasks.js')).deleteTask(id), first);
  await wait(3300);
  assert.match(await status(a).textContent(), /Offline/);
  await a.context().setOffline(false);
  await until(() => uploaded('tasks', first, true));
  await manual(b);
  assert.equal(await b.evaluate(id => window.__pomofocus.state.tasks.has(id), first), false);
  console.log('PASS offline deletion reaches a stale device after reconnect');

  // Drive the real focus timer to completion without waiting 25 minutes.
  await a.evaluate(() => {
    const timer = window.__pomofocus.timer;
    timer.start();
    const clock = Date.now;
    Date.now = () => clock() + 26 * 60000;
    try { timer.check(); } finally { Date.now = clock; }
  });
  await until(() => [...files.values()].some(f => f.body.entries.some(e => e.store === 'sessions' && e.value?.completed)), 2500);
  await b.clock.fastForward(61000);
  await b.waitForFunction(() => window.__pomofocus.state.sessions.size === 1);
  await manual(b);
  assert.equal(await b.evaluate(() => window.__pomofocus.state.sessions.size), 1);
  assert.equal(await b.evaluate(() => window.__pomofocus.timer.timerView().status), 'idle');
  console.log('PASS completed Pomodoro synced automatically on both devices, manual repeat kept one session, timer stayed local');

  await a.locator('[data-action="drive-disconnect"]').click();
  const pending = await add(a, 'Pending after disconnect');
  await a.reload();
  await btn(a).waitFor();
  wrongAccount = true;
  await a.locator('#h-data').click();
  assert.equal(await a.evaluate(() => window.authRequests?.length || 0), 0);
  await btn(a).click();
  await until(async () => (await status(a).textContent()).includes('original account'));
  assert.equal(uploaded('tasks', pending), false);
  wrongAccount = false;
  await manual(a);
  assert.ok(uploaded('tasks', pending));
  assert.deepEqual(errors, []);
  console.log('PASS disconnect, reload, wrong-account protection and recovery');

  // Expired tokens are renewed by a user gesture. Both the local edit and
  // the previous account binding must survive the reconnect.
  await a.clock.setFixedTime(new Date(Date.now() + 3700000));
  const expiredEdit = await add(a, 'Saved after token expiry');
  await a.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await until(async () => (await btn(a).textContent()).includes('Reconnect'));
  await a.locator('[data-nav="today"]:visible').first().click();
  await until(() => uploaded('tasks', expiredEdit));
  await a.waitForURL('**/#/today');
  assert.deepEqual(await a.evaluate(() => window.authRequests.at(-1)), {hint:'tester@example.com', prompt:''});
  await a.reload();
  await a.waitForFunction(() => window.__pomofocus && window.google?.accounts?.oauth2);
  assert.equal(await a.evaluate(() => window.authRequests?.length || 0), 0);
  await a.evaluate(() => { window.dismissGoogle = true; });
  await a.locator('.page-title').click();
  await until(async () => await a.evaluate(() => window.authRequests?.length === 1));
  await a.locator('.page-title').click();
  assert.equal(await a.evaluate(() => window.authRequests.length), 1);
  await a.evaluate(() => { window.dismissGoogle = false; });
  await a.locator('[data-today-sync]').click();
  await until(async () => (await a.locator('[data-today-sync]').textContent()).includes('Synced'));
  console.log('PASS ordinary click renews saved account and navigates; dismissed popup waits for explicit reconnect');

  const upgrade = await browser.newContext({ serviceWorkers: 'block' });
  const old = await upgrade.newPage();
  await old.goto(url.split('#')[0] + 'manifest.json');
  await old.evaluate(async () => {
    const { STORES, DB_NAME } = await import('./js/core/constants.js');
    await new Promise((resolve, reject) => {
      const open = indexedDB.open(DB_NAME, 1);
      open.onupgradeneeded = () => {
        for (const [name, spec] of Object.entries(STORES)) {
          if (name === 'driveSync') continue;
          const table = open.result.createObjectStore(name, { keyPath: 'id' });
          for (const index of spec.indexes) table.createIndex(index, index);
          if (name === 'tasks') table.put({ id: 'old-task', title: 'Before sync', updatedAt: 123, createdAt: 123 });
        }
      };
      open.onsuccess = () => { open.result.close(); resolve(); };
      open.onerror = () => reject(open.error);
    });
  });
  await old.goto(url);
  await old.waitForFunction(() => window.__pomofocus?.state.ready);
  assert.equal(await old.evaluate(() => window.__pomofocus.state.tasks.get('old-task').title), 'Before sync');
  assert.equal(await old.evaluate(() => window.__pomofocus.state.repo.db.version), 3);
  await upgrade.close();
  console.log('PASS existing IndexedDB v1 task survives the sync upgrade');

  const offline = await browser.newContext();
  const p = await offline.newPage();
  await p.goto(url);
  await p.evaluate(() => navigator.serviceWorker.ready);
  await p.waitForFunction(() => !!navigator.serviceWorker.controller);
  await offline.setOffline(true);
  await p.reload();
  await p.waitForFunction(() => window.__pomofocus?.state.ready);
  assert.ok(await add(p, 'Created offline'));
  console.log('PASS installed service worker boots and saves tasks offline');
} finally {
  await browser.close();
  server.close();
}
