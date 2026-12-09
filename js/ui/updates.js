import { confirmDialog } from './modals.js';
import { toast } from './toast.js';

let registration;
let checking;
let offered;
let prompting = false;
let activating = false;
let controllerChanged = false;
let lastCheck = -Infinity;

async function offerUpdate(manual = false) {
  const worker = registration?.waiting;
  if ((!worker && !controllerChanged) || prompting || activating || (!manual && worker === offered)) return;
  offered = worker;
  prompting = true;
  try {
    const accepted = await confirmDialog({ title: 'A Winlark update is ready', message: 'Reload this window to use the new version.',
      confirmLabel: 'Update now', cancelLabel: 'Later' });
    if (!accepted) return;
    if (controllerChanged || !registration.waiting) { location.reload(); return; }
    activating = true;
    registration.waiting.postMessage({ type: 'SKIP_WAITING' });
  } finally { prompting = false; }
}

export async function checkForUpdate({ manual = false, reconnect = false } = {}) {
  if (!registration) {
    if (manual) toast('Offline support is still starting or unavailable in this browser.');
    return;
  }
  if (registration.waiting || controllerChanged) return offerUpdate(manual);
  if (!navigator.onLine) { if (manual) toast('Connect to the internet to check for updates.'); return; }
  if (!manual && !reconnect && performance.now() - lastCheck < 60000) return;
  lastCheck = performance.now();
  try {
    checking ??= registration.update().finally(() => { checking = null; });
    await checking;
    if (registration.waiting) await offerUpdate(manual);
    else if (manual) toast(registration.installing ? 'An update is downloading.' : 'You have the latest version.');
  } catch { if (manual) toast('Could not check for updates. Try again when connected.'); }
}

export function registerServiceWorker() {
  if (!navigator.serviceWorker || !/^https?:$/.test(location.protocol)) return;
  const service = navigator.serviceWorker;
  let controlled = Boolean(service.controller);
  service.addEventListener('controllerchange', () => {
    if (activating) { location.reload(); return; }
    if (controlled) {
      controllerChanged = true;
      void offerUpdate(true);
    }
    controlled = true;
  });
  service.register('./service-worker.js', { updateViaCache: 'none' }).then((reg) => {
    registration = reg;
    const watchInstall = () => {
      const worker = reg.installing;
      worker?.addEventListener('statechange', () => {
        if (worker.state === 'installed' && service.controller) void offerUpdate();
      });
    };
    reg.addEventListener('updatefound', watchInstall);
    watchInstall();
    window.addEventListener('online', () => checkForUpdate({ reconnect: true }));
    window.addEventListener('focus', () => checkForUpdate());
    document.addEventListener('visibilitychange', () => { if (!document.hidden) void checkForUpdate(); });
    if (service.controller) void checkForUpdate();
  }).catch((err) => console.warn('[sw] registration failed', err));
}
