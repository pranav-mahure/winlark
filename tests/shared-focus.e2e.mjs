import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// Exercise the real PWA and IndexedDB in isolated Chromium profiles.
// OAuth and Drive are simulated so no Google account or application data is needed.
const root = new URL('../', import.meta.url);
const files = new Map();
let nextFile = 0;
let newRelease = false;
const metadata = ({ id, name, version }) => ({ id, name, version: String(version) });
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const json = (data, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
  try {
    if (url.pathname.startsWith('/mock/')) {
      const path = url.pathname.slice('/mock/'.length);
      const fileId = path.split('/').at(-1);
      if (path === 'drive/v3/about') return json({ user: { permissionId: req.headers.authorization.slice(7), emailAddress: 'test@example.test' } });
      if (path === 'drive/v3/files/generateIds') return json({ ids: [`file-${++nextFile}`] });
      if (path === 'drive/v3/files') return json({ files: [...files.values()].map(metadata) });
      if (req.method === 'GET') {
        const file = files.get(fileId);
        if (!file) return json({}, 404);
        return json(url.searchParams.get('alt') === 'media' ? file.contents : metadata(file));
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      if (path.startsWith('upload/drive/v3/files')) {
        const id = req.method === 'POST' ? 'file-' + (++nextFile) : fileId;
        res.writeHead(200, { Location: 'https://www.googleapis.com/session/' + id });
        return res.end();
      }
      const file = files.get(fileId) || { id: fileId, version: 0 };
      files.set(fileId, file);
      file.version++;
      file.contents = JSON.parse(body);
      return json(metadata(file));
    }
    if (url.pathname === '/fixture') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<!doctype html><title>Winlark test</title>');
    }
    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const types = { html: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json', svg: 'image/svg+xml' };
    let data = await readFile(new URL(file, root));
    if (newRelease && file === 'service-worker.js') data = data.toString().replace(/(const CACHE_VERSION = '[^']+)/, '$1-test-release');
    if (newRelease && file === 'index.html') data = data.toString().replace('<head>', '<head><meta name="test-release" content="new">');
    res.writeHead(200, { 'Content-Type': types[file.split('.').at(-1)] || 'application/octet-stream' });
    res.end(data);
  } catch (error) { json({ error: { message: error.message } }, error.code === 'ENOENT' ? 404 : 500); }
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const origin = `http://127.0.0.1:${server.address().port}`;
const profile = await mkdtemp(join(tmpdir(), 'winlark-test-'));
const executable = process.env.WINLARK_CHROME || (process.platform === 'win32'
  ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : 'chromium');
const chrome = spawn(executable, ['--headless=new', '--disable-gpu', '--in-process-gpu', '--disable-background-networking', '--no-first-run',
  '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
  ...(process.env.WINLARK_TEST_NO_SANDBOX === '1' ? ['--no-sandbox'] : []), 'about:blank']);
const closed = new Promise((resolve) => chrome.once('close', resolve));
let chromeLogs = '';
let socket;
const pending = new Map();
let seq = 0;
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = ++seq;
  const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out\n${chromeLogs.slice(-3000)}`)); }, 12000);
  pending.set(id, { resolve, reject, timer });
  socket.send(JSON.stringify({ method, params, id, sessionId }));
});
const until = async (check, label) => {
  for (let attempts = 0; attempts < 80; attempts++) {
    const result = await check();
    if (result) return result;
    await delay(50);
  }
  assert.fail(label);
};

async function openDevice({ connect = true, legacy = false, mobile = false } = {}) {
  const { browserContextId } = await send('Target.createBrowserContext');
  const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Page.enable', {}, sessionId);
  if (mobile) {
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }, sessionId);
    await send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Linux; Android 15) Chrome/146.0.0.0 Mobile Safari/537.36' }, sessionId);
  }
  // The fake Drive shares the local origin. Real Drive requests bypass the service worker.
  if (connect) await send('Network.setBypassServiceWorker', { bypass: true }, sessionId);
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.testNow = Date.now();
    Date.now = () => window.testNow;
    Object.defineProperty(navigator, 'onLine', { get: () => !window.mockOffline });
    window.google = { accounts: { oauth2: {
      hasGrantedAllScopes: () => true,
      initTokenClient: ({ callback }) => ({ requestAccessToken: () => callback({ access_token: window.mockAccount || 'test-account', expires_in: 86400 }) }),
    } } };
    const realFetch = window.fetch.bind(window);
    window.fetch = (input, options) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href);
      if (url.hostname === 'www.googleapis.com') {
        if (window.mockOffline) return Promise.reject(new TypeError('offline'));
        return realFetch('/mock' + url.pathname + url.search, options);
      }
      return realFetch(input, options);
    };
  ` }, sessionId);
  const run = async (expression) => {
    const value = await send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true,
    }, sessionId);
    if (value.exceptionDetails) throw new Error(value.exceptionDetails.exception?.description || value.exceptionDetails.text);
    return value.result.value;
  };
  if (legacy) {
    await send('Page.navigate', { url: `${origin}/fixture` }, sessionId);
    await until(() => run('location.pathname === "/fixture"'), 'legacy fixture loaded');
    await run(`(async () => {
      const { openDatabase, txDone } = await import('/js/storage/db.js');
      const { normalizeTask } = await import('/js/utils/validation.js');
      const db = await openDatabase({ version: 1 });
      const tx = db.transaction(['tasks'], 'readwrite');
      const saved = txDone(tx);
      tx.objectStore('tasks').put(normalizeTask({ id: 'legacy-task', title: 'Local task from version 1' }));
      await saved;
      db.close();
    })()`);
  }
  await send('Page.navigate', { url: `${origin}/#/settings` }, sessionId);
  await until(() => run('Boolean(window.__pomofocus && document.querySelector("[data-action=drive-sync]"))'), 'Winlark booted');
  await run(`(async () => {
    window.drive = await import('/js/features/drive-sync.js');
    window.tasks = await import('/js/features/tasks.js');
    window.sessions = await import('/js/features/sessions.js');
    window.shared = await import('/js/features/shared-focus.js');
    window.timer = window.__pomofocus.timer;
    window.app = window.__pomofocus.state;

  })()`);
  if (connect) {
    await until(() => run('!!document.querySelector("[data-action=drive-sync]:enabled")'), 'Google connection button appeared');
    await run('document.querySelector("[data-action=drive-sync]").click()');
    await until(async () => {
      const status = await run('drive.driveStatus()');
      if (status.phase === 'error') throw new Error(status.message);
      return status.last;
    }, 'initial Drive sync succeeded');
  }
  await run('location.hash = "#/today"');
  await until(() => run('!!document.querySelector("[data-timer-toggle]")'), 'Today rendered');
  return run;
}

try {
  const endpoint = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Chromium did not start')), 10000);
    chrome.once('error', reject);
    chrome.stderr.on('data', (chunk) => {
      chromeLogs += chunk.toString();
      const match = chunk.toString().match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
  });
  socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  socket.addEventListener('message', ({ data }) => {
    const { id, result, error } = JSON.parse(data);
    const call = pending.get(id);
    if (!call) return;
    pending.delete(id);
    clearTimeout(call.timer);
    if (error) call.reject(new Error(error.message));
    else call.resolve(result);
  });

  const phone = await openDevice({ mobile: true });
  const desktop = await openDevice();
  const taskId = await phone(`(async () => {
    window.testTask = (await tasks.createTask({ title: 'Shared task' })).id;
    await drive.refreshSharedFocus();
    return window.testTask;
  })()`);
  await desktop('drive.refreshSharedFocus()');
  assert.equal(await desktop(`app.tasks.get('${taskId}').title`), 'Shared task');
  const startingTime = await phone('testNow');
  await desktop(`testNow = ${startingTime}`);

  await phone(`timer.setTask('${taskId}'); document.querySelector('[data-timer-toggle]').click()`);
  const runId = await until(() => phone('timer.timerView().runId'), 'phone started a shared focus run');
  await phone('drive.refreshSharedFocus()');
  await desktop('document.querySelector("[data-timer-toggle]").click()');
  await until(() => desktop('document.body.textContent.includes("A Pomodoro is already running")'), 'Start found the running phone timer');
  assert.equal(await desktop('document.querySelector(".modal__body").textContent.includes("a mobile device")'), true);
  await desktop('document.querySelector("[data-modal-value=continue]").click()');
  assert.equal(await desktop('timer.timerView().runId'), runId);
  const ends = await phone('timer.timerView().endsAt');
  assert.equal(await desktop('timer.timerView().endsAt'), ends);
  await desktop(`testNow += 30000; timer.pause(); drive.refreshSharedFocus()`);
  await phone('drive.refreshSharedFocus()');
  assert.equal(await phone('timer.timerView().status'), 'paused');
  await phone('testNow += 40000; timer.start(); drive.refreshSharedFocus()');
  await desktop('drive.refreshSharedFocus()');
  const resumedEnd = await phone('timer.timerView().endsAt');
  assert.equal(await desktop('timer.timerView().endsAt'), resumedEnd);
  for (const device of [phone, desktop]) await device(`testNow = ${resumedEnd} + 1; timer.check()`);
  for (const device of [phone, desktop]) {
    await until(() => device(`sessions.taskActual('${taskId}').pomos === 1`), 'completed task credited once');
    await device('drive.refreshSharedFocus()');
  }
  await phone('drive.refreshSharedFocus()');
  assert.equal(await phone('app.sessions.size'), 1);
  console.log('PASS shared countdown, on-start prompt, pause/resume, and exactly one completion');

  for (const [device, offset] of [[phone, 0], [desktop, 5000]]) {
    await device(`mockOffline = true; testNow = ${resumedEnd + 60000 + offset}; timer.setMode('focus'); timer.setTask('${taskId}'); timer.start()`);
  }
  for (const device of [phone, desktop]) {
    await device('testNow = timer.timerView().endsAt + 1; timer.check()');
    await until(() => device('app.sessions.size === 2'), 'offline session saved locally');
    await device('mockOffline = false; drive.refreshSharedFocus()');
  }
  await phone('drive.refreshSharedFocus()');
  assert.equal(await phone('shared.focusOverlaps().size'), 1);
  assert.equal(await phone(`sessions.taskActual('${taskId}').pomos`), 2);
  await phone('location.hash = "#/history"');
  await until(() => phone('Boolean(document.querySelector("[data-action=focus-review-overlap]"))'), 'History exposes the overlap');
  await phone('document.querySelector("[data-action=focus-review-overlap]").click()');
  await phone('Array.from(document.querySelectorAll("[data-modal-value]")).find((b) => b.textContent === "Keep run 2").click()');
  await until(() => phone('shared.focusOverlaps().size === 0'), 'review resolved overlap');
  await phone('drive.refreshSharedFocus()');
  await desktop('drive.refreshSharedFocus()');
  assert.equal(await desktop('shared.focusOverlaps().size'), 0);
  assert.equal(await desktop(`sessions.taskActual('${taskId}').pomos`), 2);
  console.log('PASS offline overlapping sessions, review, and cross-device resolution');

  const switchTime = await desktop('testNow + 60000');
  await phone(`testNow = ${switchTime}; timer.setMode('focus'); timer.setTask('${taskId}'); timer.start()`);
  const original = await phone('timer.timerView().runId');
  await phone('drive.refreshSharedFocus()');
  await phone('location.hash = "#/today"');
  await until(() => phone('document.body.textContent.includes("Ends at")'), 'running timer shows its end time');
  assert.equal(await phone('document.body.textContent.includes("Start a different Pomodoro")'), false);
  await desktop(`testNow = ${switchTime + 65000}; location.hash = "#/today"; timer.setMode('focus')`);
  await until(() => desktop('!!document.querySelector("[data-timer-toggle][data-timer-intent=start]")'), 'desktop can start a Pomodoro');
  await desktop('document.querySelector("[data-timer-toggle]").click()');
  await until(() => desktop('!!document.querySelector("[data-modal-value=replace]")'), 'switch prompt appeared');
  await desktop('document.querySelector("[data-modal-value=replace]").click()');
  await desktop('document.querySelector("[data-modal-value=ok]").click()');
  await until(() => desktop(`timer.timerView().runId && timer.timerView().runId !== '${original}'`), 'desktop started a replacement');
  const replacement = await desktop('timer.timerView().runId');
  assert.equal(await desktop(`app.sessions.get("s_${original}")?.completed`), false);
  await desktop('drive.refreshSharedFocus()');
  await until(() => [...files.values()].some((file) => file.contents.entries.some((entry) =>
    entry.store === 'sessions' && entry.id === `s_${original}` && entry.value?.completed === false)), 'remote stop is published');
  // The first device finishes locally before seeing the remote stop.
  await phone('mockOffline = true; testNow = timer.timerView().endsAt + 1; timer.check()');
  await until(() => phone(`app.sessions.has("s_${original}")`), 'the offline first device recorded its stale completion');
  await phone('mockOffline = false; drive.refreshSharedFocus()');
  await desktop('drive.refreshSharedFocus()');
  await phone('drive.refreshSharedFocus()');
  const merged = await phone(`({ session: app.sessions.get("s_${original}"), run: app.focusRuns.get('${original}'), sync: drive.driveStatus() })`);
  assert.equal(merged.session.completed, false, JSON.stringify(merged));
  assert.equal(await phone(`app.sessions.get("s_${original}").actualDuration`), 65);
  assert.equal(await desktop(`sessions.taskActual('${taskId}').pomos`), 2);
  assert.equal(await phone('timer.timerView().runId'), replacement);
  console.log('PASS confirmed takeover and the offline original cannot count as completed');

  await desktop('testNow += 20000; timer.skip()');
  await desktop('drive.refreshSharedFocus()');
  await until(() => [...files.values()].some((file) => file.contents.entries.some((entry) =>
    entry.store === 'focusRuns' && entry.id === replacement && entry.value?.status === 'stopped')), 'short stop published');
  await phone('mockOffline = true; testNow = timer.timerView().endsAt + 1; timer.check()');
  await until(() => phone(`app.sessions.has("s_${replacement}")`), 'the offline device recorded the cancelled run');
  await phone('mockOffline = false; drive.refreshSharedFocus()');
  assert.equal(await phone(`app.sessions.has("s_${replacement}")`), false);
  console.log('PASS a run stopped in under a minute stays out of History');

  const deleted = await phone(`(async () => {
    const task = await tasks.createTask({ title: 'A task to delete' });
    await drive.refreshSharedFocus();
    return task.id;
  })()`);
  await desktop('drive.refreshSharedFocus()');
  assert.equal(await desktop(`app.tasks.has('${deleted}')`), true);
  await phone(`(async () => { await tasks.deleteTask('${deleted}'); await drive.refreshSharedFocus(); })()`);
  await desktop('drive.refreshSharedFocus()');
  await phone('drive.refreshSharedFocus()');
  assert.equal(await desktop(`app.tasks.has('${deleted}')`), false);
  assert.equal(await phone(`app.tasks.has('${deleted}')`), false);
  console.log('PASS a synced task deletion survives an older replica');

  const local = await openDevice({ connect: false, legacy: true });
  assert.equal(await local('app.tasks.get("legacy-task").title'), 'Local task from version 1');
  assert.equal(await local('(async () => Boolean((await navigator.serviceWorker.ready).active))()'), true);
  await local('timer.setTask("legacy-task"); document.querySelector("[data-timer-toggle]").click()');
  assert.equal(await local('timer.timerView().runId'), null);
  await local('testNow += 60000; timer.pause(); timer.start(); testNow = timer.timerView().endsAt + 1; timer.check()');
  await until(() => local('sessions.taskActual("legacy-task").pomos === 1'), 'local timer completed and credited its task');
  assert.equal(await local(`(async () => {
    const backup = await import('/js/storage/backup.js');
    return backup.parseBackupObject(backup.buildExport()).dataset.tasks[0].id;
  })()`), 'legacy-task');
  console.log('PASS v1 database upgrade, service worker, local timer, and JSON backup');
  await until(() => local('Boolean(navigator.serviceWorker.controller)'), 'local page is controlled');
  newRelease = true;
  await local('window.dispatchEvent(new Event("online"))');
  await until(() => local('!!document.querySelector(".modal__title") && document.body.textContent.includes("A Winlark update is ready")'), 'reconnect offered new release');
  await local('document.querySelector("[data-modal-value=cancel]").click(); location.hash = "#/settings"');
  await until(() => local('!!document.querySelector("[data-action=app-update-check]")'), 'manual update control rendered');
  await local('document.querySelector("[data-action=app-update-check]").click()');
  await until(() => local('!!document.querySelector(".modal-layer:not(.is-leaving) [data-modal-value=ok]")'), 'manual check reopened update prompt');
  await local('document.querySelector(".modal-layer:not(.is-leaving) [data-modal-value=ok]").click()');
  await until(() => local('Boolean(document.querySelector("meta[name=test-release]") && window.__pomofocus?.state.tasks.has("legacy-task"))').catch(() => false), 'updated shell reloaded with existing data');
  console.log('PASS reconnect, defer, install from Settings, and load the new offline shell');
} finally {
  socket?.close();
  chrome.kill();
  server.close();
  await closed;
  await rm(profile, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
}
