import assert from 'node:assert/strict';
import test from 'node:test';
import { DATA_COLLECTIONS } from '../js/core/constants.js';
import { mergeReplicas, readReplica } from '../js/storage/sync-merge.js';
import { normalizeTask } from '../js/utils/validation.js';

const laptop = '00000000-0000-4000-8000-000000000001';
const phone = '00000000-0000-4000-8000-000000000002';
const local = (...tasks) => ({ ...Object.fromEntries(DATA_COLLECTIONS.map(s => [s, []])), tasks, settings: [] });
const task = (title, at) => normalizeTask({ id: 'shared', title, createdAt: 100, updatedAt: at }, at);
const first = task('Original', 100);
const baseline = mergeReplicas(laptop, [], local(first), []).entries;

test('two offline edits of the same record converge regardless of upload order', () => {
  const left = task('Laptop change', 200);
  const right = task('Phone change', 200);
  const a = mergeReplicas(laptop, baseline, local(left), [], 400);
  const b = mergeReplicas(phone, baseline, local(right), [], 500);
  const aa = mergeReplicas(laptop, a.entries, local(left), [readReplica(b.file)], 600);
  const bb = mergeReplicas(phone, b.entries, local(right), [readReplica(a.file)], 700);
  assert.deepEqual(aa.entries, bb.entries);
  assert.equal(aa.entries[0].value.title, 'Phone change');
  assert.equal(bb.changes.length, 0);
});

test('an offline delete survives stale copies and an explicit restore propagates', () => {
  const removed = mergeReplicas(laptop, baseline, local(), [], 300);
  const remote = mergeReplicas(phone, baseline, local(first), [readReplica(removed.file)], 500);
  assert.equal(remote.changes[0].value, null);
  const restored = mergeReplicas(phone, remote.entries, local(first), [readReplica(removed.file)], 600);
  assert.ok(restored.entries[0].at > removed.entries[0].at);
  const received = mergeReplicas(laptop, removed.entries, local(), [readReplica(restored.file)]);
  assert.equal(received.changes[0].value.title, 'Original');
});

test('a fresh device pulls persisted settings and never exports timer metadata', () => {
  const data = { ...local(), settings: [{ id: 'app', timer: { focusMin: 45 }, updatedAt: 100 }],
    meta: [{ id: 'timer', value: { status: 'running' } }], snapshots: [{ id: 'backup' }] };
  const a = mergeReplicas(laptop, [], data, []);
  assert.deepEqual(a.file.entries.map(e => e.store), ['settings']);
  const b = mergeReplicas(phone, [], local(), [readReplica(a.file)]);
  assert.equal(b.changes[0].value.timer.focusMin, 45);
});

test('unrecognized cloud formats and malformed records fail before local changes', () => {
  const file = mergeReplicas(laptop, [], local(first), []).file;
  assert.throws(() => readReplica({ ...file, format: 2 }), /format/);
  assert.throws(() => readReplica({ ...file, entries: [...file.entries, ...file.entries] }), /invalid/);
  assert.throws(() => readReplica({ ...file, entries: [{ ...file.entries[0], store: 'meta' }] }), /invalid/);
});
