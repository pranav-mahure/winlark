import { DATA_COLLECTIONS } from '../core/constants.js';
import { state, mergeSettings } from '../core/state.js';
import { emit } from '../core/events.js';
import { NORMALIZERS } from '../utils/validation.js';
import { sanitizePatch } from '../features/settings.js';
import { requestPromise, txDone } from './db.js';

const stores = [...DATA_COLLECTIONS, 'settings'];
const keyOf = (store, id) => JSON.stringify([store, id]);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const validWriter = (value) => typeof value === 'string' && /^[\da-f-]{36}$/i.test(value);

// Each browser owns one Drive file. Only its author can update it. Concurrent
// uploads from different devices therefore cannot overwrite each other's edits.
export function readReplica(file) {
  if (file?.format !== 1 || !validWriter(file.device) || !Array.isArray(file.entries)) {
    throw new Error('Unknown Drive sync format. Check for a Winlark update.');
  }
  const seen = new Set();
  const entries = file.entries.map(({ store, id, at, value }) => {
    const key = keyOf(store, id);
    if (!stores.includes(store) || typeof id !== 'string' || !id || seen.has(key)
        || !Number.isSafeInteger(at) || at < 0 || at >= 8.64e15 || (store === 'settings' && id !== 'app')) {
      throw new Error('Winlark found an invalid Drive record.');
    }
    seen.add(key);
    if (value !== null) {
      if (value?.id !== id) throw new Error('A Drive record has a mismatched ID.');
      value = store === 'settings'
        ? mergeSettings({ ...sanitizePatch(value), updatedAt: at })
        : NORMALIZERS[store](value, at);
      if (value.id !== id) throw new Error('A Drive record has an invalid ID.');
    }
    return { store, id, at, value, writer: file.device };
  });
  return { device: file.device, entries };
}

// Compare local records with the previously applied baseline to also detect
// offline deletes, undo, resets and imports. null is a durable deletion marker.
export function mergeReplicas(device, baseline, local, replicas, now = Date.now()) {
  const winners = new Map(baseline.map(e => [keyOf(e.store, e.id), e]));
  const rows = new Map();
  for (const store of stores) {
    for (const value of local[store]) {
      const key = keyOf(store, value.id);
      rows.set(key, value);
      const prev = winners.get(key);
      if (prev && same(prev.value, value)) continue;
      // Freshly seeded defaults on a new device must yield to actual edits.
      const seed = store === 'streaks' && value.id.startsWith('k_default') && value.updatedAt === value.createdAt;
      const modified = value.updatedAt ?? value.createdAt ?? 0;
      let at = seed ? 0 : modified;
      if (prev) {
        const editedAt = modified > (prev.value?.updatedAt ?? 0) ? modified : now;
        at = Math.max(editedAt, prev.at + 1);
      }
      winners.set(key, { store, id: value.id, at, writer: device, value });
    }
  }
  for (const [key, prev] of winners) {
    if (prev.value !== null && !rows.has(key)) {
      winners.set(key, { ...prev, at: Math.max(now, prev.at + 1), writer: device, value: null });
    }
  }
  for (const replica of replicas) {
    for (const e of replica.entries) {
      const key = keyOf(e.store, e.id);
      const prev = winners.get(key);
      if (!prev || e.at > prev.at || (e.at === prev.at && e.writer > prev.writer)) winners.set(key, e);
    }
  }
  const changes = [];
  const entries = [];
  const owned = [];
  for (const [key, e] of winners) {
    entries.push(e);
    if (!same(rows.get(key) ?? null, e.value)) changes.push(e);
    if (e.writer === device) owned.push({ store: e.store, id: e.id, at: e.at, value: e.value });
  }
  return { changes, entries, file: { format: 1, device, entries: owned } };
}

// Read, reconcile and apply inside one IndexedDB transaction. Other tabs and
// local edits made during the network requests are serialized by IndexedDB.
export async function reconcile(repo, device, replicas) {
  const tx = repo.db.transaction([...stores, 'driveSync'], 'readwrite');
  const done = txDone(tx);
  try {
    const [baseline, ...rows] = await Promise.all([
      requestPromise(tx.objectStore('driveSync').get('baseline')),
      ...stores.map(store => requestPromise(tx.objectStore(store).getAll())),
    ]);
    const local = Object.fromEntries(stores.map((store, i) => [store, rows[i]]));
    const { changes, entries, file } = mergeReplicas(device, baseline?.entries || [], local, replicas);
    for (const { store, id, value } of changes) {
      const os = tx.objectStore(store);
      if (value === null) os.delete(id);
      else os.put(value);
    }
    if (!baseline || !same(entries, baseline.entries)) tx.objectStore('driveSync').put({ id: 'baseline', entries });
    await done;
    if (changes.length) {
      for (const { store, id, value } of changes) {
        if (store === 'settings') state.settings = mergeSettings(value);
        else if (value === null) state[store].delete(id);
        else state[store].set(id, value);
      }
      state.version++;
      emit('data:changed', { stores: [...new Set(changes.map(e => e.store))], fromDrive: true });
    }
    return file;
  } catch (err) {
    try { tx.abort(); } catch { /* already finished */ }
    await done.catch(() => {});
    throw err;
  }
}
