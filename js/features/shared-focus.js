import { all, commit, get, memo } from '../core/state.js';

export const focusSessionId = (id) => `s_${id}`;
export const isLiveFocus = (run) => run?.status === 'running' || run?.status === 'paused';

export function activeSharedFocus() {
  return all('focusRuns').filter(isLiveFocus).sort(byStart)[0];
}

function byStart(a, b) {
  return a.sessionStart - b.sessionStart || a.id.localeCompare(b.id);
}

function intersects(a, b) {
  return a.segments.some(([start, end]) => b.segments.some(([from, to]) => start < to && from < end));
}

const excludedRuns = memo(() => {
  const excluded = new Set();
  for (const choice of all('focusChoices')) {
    const earlier = get('focusRuns', choice.earlierId);
    const later = get('focusRuns', choice.laterId);
    if (!earlier || !later || !intersects(earlier, later)) continue;
    const kept = get('sessions', focusSessionId(choice.keepId));
    if (kept?.type === 'focus' && kept.completed) {
      excluded.add(choice.keepId === choice.earlierId ? choice.laterId : choice.earlierId);
    }
  }
  return excluded;
});

/** Pending overlaps count the earliest compatible set until the user chooses. */
export const focusOverlaps = memo(() => {
  const excluded = excludedRuns();
  const candidates = all('focusRuns').filter((run) => {
    const session = get('sessions', focusSessionId(run.id));
    return run.status === 'finished' && session?.type === 'focus' && session.completed && !excluded.has(run.id);
  }).sort(byStart);
  const accepted = [];
  const overlaps = new Map();
  for (const run of candidates) {
    while (accepted.length && accepted[0].segments.at(-1)?.[1] <= run.sessionStart) accepted.shift();
    const earlier = accepted.find((other) => intersects(run, other));
    if (earlier) overlaps.set(focusSessionId(run.id), { earlier, later: run });
    else accepted.push(run);
  }
  return overlaps;
});

export function sharedFocusStatus(session) {
  if (!session.id.startsWith('s_f_')) return null;
  const run = get('focusRuns', session.id.slice(2));
  if (run && excludedRuns().has(run.id)) return 'discarded';
  if (!run || run.status === 'finished') return focusOverlaps().has(session.id) ? 'overlap' : null;
  return run.status;
}

export async function resolveFocusOverlap(laterId, keepId) {
  const pair = focusOverlaps().get(laterId);
  if (!pair || ![pair.earlier.id, pair.later.id].includes(keepId)) return false;
  const earlierId = pair.earlier.id;
  const linkedLaterId = pair.later.id;
  const now = Date.now();
  await commit({ put: { focusChoices: [{ id: `${earlierId}:${linkedLaterId}`, earlierId,
    laterId: linkedLaterId, keepId, createdAt: now, updatedAt: now }] } });
  return true;
}
