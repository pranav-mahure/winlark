import { state } from '../core/state.js';
import { emit, on } from '../core/events.js';
import { GoogleDrive, authorize, loadGoogleIdentity } from '../storage/google-drive.js';
import { reconcile } from '../storage/sync-merge.js';

const lock = 'winlark-drive-sync';
let connection = null;
let drive = null;
let expires = 0;
let busy = false;
let message = '';
let pending = false;
let dirty = false;
let timeout;
let retryDelay = 3000;
let channel;
let manualReconnect = false;
const clientId = () => document.querySelector('meta[name="google-drive-client-id"]')?.content.trim();
const refresh = () => emit('drive:status');
const active = () => drive && Date.now() < expires - 5000;

export const isDriveLinked = () => !!connection?.enabled;

export function driveStatus() {
  const unavailable = !clientId() ? 'Google Drive sync has not been configured for this deployment.'
    : !state.persistent || !navigator.locks ? 'Sync requires persistent browser storage and a secure connection.' : '';
  const linked = isDriveLinked();
  const label = linked && active() ? 'Sync now' : linked ? 'Reconnect Google Drive' : 'Connect Google Drive';
  const status = unavailable || message || (linked && !active() ? (manualReconnect ? 'Select Reconnect Google Drive to resume sync.' : 'Click anywhere to reconnect and sync.') :
    linked ? 'Automatic sync is on.' : 'Sync is off on this device.');
  return { status, label, linked, busy, unavailable, dirty, authorized: !!active(),
    needsAttention: !!message && !busy, email: connection?.email, last: connection?.last };
}

async function saveConnection(next) {
  await state.repo.bulkWrite({ put: { driveSync: [next] } });
  connection = next;
}

function schedule(delay) {
  if (!active()) { refresh(); return; }
  if (busy) { pending = true; return; }
  clearTimeout(timeout);
  timeout = setTimeout(() => run(false), delay);
}

let inFlight;
function run(interactive, autoReconnect = false) {
  if (inFlight) return inFlight;
  inFlight = performSync(interactive, autoReconnect).finally(() => { inFlight = null; });
  return inFlight;
}

export async function refreshSharedFocus() {
  if (inFlight) await inFlight;
  if (active()) await run(false);
}

async function performSync(interactive, autoReconnect) {
  if (busy || driveStatus().unavailable) return;
  clearTimeout(timeout);
  if (!navigator.onLine) { message = 'Offline. Changes are saved here until you reconnect.'; refresh(); return; }
  if (!active() && !interactive) { message = ''; refresh(); return; }
  busy = true;
  pending = false;
  dirty = false;
  message = 'Syncing…';
  refresh();
  let retry = false;
  try {
    let account, candidate, auth;
    if (!active()) {
      if (!window.google?.accounts?.oauth2) {
        await loadGoogleIdentity();
        if (navigator.userActivation && !navigator.userActivation.isActive) {
          message = 'Google sign-in is ready. Select Connect or Reconnect to continue.';
          return;
        }
      }
      // After a dismissed popup, leave the next authorization attempt to the
      // explicit Reconnect button instead of reopening Google on every click.
      manualReconnect = true;
      auth = await authorize(clientId(), connection?.enabled ? connection.email : '');
      candidate = new GoogleDrive(auth.token);
      account = await candidate.account();
    }
    await navigator.locks.request(lock, async () => {
      connection = await state.repo.get('driveSync', 'connection');
      if (account) {
        if (autoReconnect && !connection?.enabled) { message = ''; return; }
        if (connection && connection.owner !== account.permissionId) {
          drive = null;
          throw new Error('This planner belongs to another Google account. Reconnect with the original account.');
        }
        await saveConnection({ id: 'connection', device: crypto.randomUUID(), ...connection,
          owner: account.permissionId, email: account.emailAddress || '', enabled: true });
        drive = candidate;
        expires = auth.expires;
        manualReconnect = false;
      }
      if (!connection?.enabled || !drive) { drive = null; message = ''; return; }
      const copies = await drive.replicas();
      const file = await reconcile(state.repo, connection.device, copies.map(copy => copy.replica));
      const own = copies.find(copy => copy.replica.device === file.device);
      if (JSON.stringify(own?.raw) !== JSON.stringify(file) && (file.entries.length || own)) {
        await drive.write(file, own?.id);
      }
      await saveConnection({ ...connection, last: Date.now() });
      retryDelay = 3000;
      message = '';
      channel?.postMessage('status');
    });
  } catch (err) {
    if (err.status === 401) { drive = null; message = 'Google access expired. Reconnect to sync your saved changes.'; }
    else {
      message = err.message || 'Sync could not finish.';
      retry = !!drive && (err.retryable || ['TypeError', 'TimeoutError', 'NetworkError'].includes(err.name));
      if (retry) message += ' Winlark will retry.';
    }
  } finally {
    busy = false;
    if (retry) {
      schedule(retryDelay);
      retryDelay = Math.min(retryDelay * 2, 120000);
    } else if (pending) schedule(3000);
    refresh();
  }
}

export const syncNow = () => run(true);

export async function disconnectDrive() {
  if (busy) return;
  await navigator.locks.request(lock, async () => {
    const saved = await state.repo.get('driveSync', 'connection');
    if (saved) await saveConnection({ ...saved, enabled: false });
    drive = null;
    clearTimeout(timeout);
    message = '';
    channel?.postMessage('status');
    refresh();
  });
}

export async function initDriveSync() {
  if (!state.persistent) return;
  connection = await state.repo.get('driveSync', 'connection');
  // An already-linked planner can prepare the library before the first tap.
  // Opening Google's popup still happens inside the trusted click handler.
  if (connection?.enabled && clientId() && navigator.onLine) loadGoogleIdentity().catch(() => {});
  document.addEventListener('click', event => {
    if (!event.isTrusted || !connection?.enabled || active() || inFlight || manualReconnect || !navigator.onLine) return;
    if (event.target.closest?.('[data-action="drive-sync"], [data-action="drive-disconnect"]')) return;
    void run(true, true);
  }, true);
  if ('BroadcastChannel' in window) {
    channel = new BroadcastChannel(lock);
    channel.onmessage = async () => {
      connection = await state.repo.get('driveSync', 'connection');
      if (!connection?.enabled) { drive = null; clearTimeout(timeout); message = ''; }
      refresh();
    };
  }
  on('data:changed', ({ stores, fromDrive }) => {
    if (!fromDrive && stores.some(s => s !== 'meta') && active()) {
      dirty = true;
      refresh();
      schedule(stores.includes('focusRuns') ? 100 : 3000);
    }
  });
  on('session:completed', ({ mode, session }) => { if (mode === 'focus' && session && active()) schedule(0); });
  window.addEventListener('online', () => schedule(0));
  window.addEventListener('offline', refresh);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) schedule(0); });
  setInterval(() => {
    if (!document.hidden && connection?.enabled && !busy) schedule(0);
  }, 60000);
}
