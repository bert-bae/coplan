import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { setupDom, stubFetch } from './dom-env.ts';
import type { AttentionItem, SessionState, SessionSummary } from '../shared/types.ts';

/**
 * The dashboard: the home page that lists every plan by how long it has
 * waited on the user, with what each needs, and opens where to act.
 */

setupDom();

const { render, fireEvent, cleanup, act, screen, within } = await import('@testing-library/react');
const { App } = await import('../ui/App.tsx');
const { store } = await import('../ui/store.ts');
const { dashboardOrder } = await import('../ui/views/DashboardView.tsx');
const { needsYou, possiblyStale, STALE_MS } = await import('../ui/lib/status.ts');

const NOW = Date.now();
const item = (kind: AttentionItem['kind'], text: string, ago: number, target: AttentionItem['target'] = { tab: 'overview' }): AttentionItem => ({ kind, text, since: NOW - ago, target });

function summary(sessionId: string, title: string, attention: AttentionItem[], extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId,
    agent: 'claude',
    title,
    planTitle: title,
    cwd: `/${sessionId}`,
    repoName: sessionId,
    repoRoot: `/${sessionId}`,
    branch: 'main',
    status: 'active',
    createdAt: NOW,
    updatedAt: NOW,
    tasks: { total: 4, done: 1, inProgress: 1, blocked: 0 },
    phase: 'planning',
    planStatus: 'planning',
    awaitingReview: 0,
    current: null,
    waiting: null,
    surface: 'unknown',
    link: null,
    openThreads: 0,
    machine: null,
    attention,
    unreadByClaude: 0,
    engaged: true,
    hooked: true,
    ...extra,
  };
}

const SESSIONS = () => [
  summary('quiet', 'Quiet plan', [], { phase: 'built', planStatus: 'done', updatedAt: NOW - 50 }),
  summary('newer', 'Newer wait', [item('confirm-design', 'Confirm the design', 60_000, { tab: 'diagrams' })]),
  summary('older', 'Older wait', [item('proposal', 'Add a queue', 600_000), item('check-failed', 'Cache: lint failing', 300_000, { tab: 'tasks', itemId: 't2' })], { machine: 'laptop' }),
];

let opened: string[];
beforeEach(() => {
  cleanup();
  window.localStorage.clear();
  window.history.replaceState(null, '', '#/');
  store.set({ sessions: [], sessionId: null, session: null, error: null });
  opened = [];
});
after(() => cleanup());

async function boot(): Promise<void> {
  stubFetch((route) => {
    if (route.startsWith('/api/sessions')) return { sessions: SESSIONS(), version: 'test' };
    const id = /^\/api\/session\/([^/]+)$/.exec(route)?.[1];
    if (id) {
      opened.push(id);
      return { session: { sessionId: id, agent: 'claude', cwd: '/x', repoRoot: '/x', branch: 'main', title: id, status: 'active', waiting: null, surface: 'unknown', link: null, createdAt: NOW, updatedAt: NOW, plan: null } as unknown as SessionState };
    }
    return { ok: true };
  });
  render(<App />);
  await act(async () => {
    await store.init();
  });
}

const rows = () => [...document.querySelectorAll('.dash-group .dash-title')].map((el) => el.textContent);

test('the oldest wait leads, and plans waiting on nothing come after', () => {
  assert.deepEqual(dashboardOrder(SESSIONS()).map((s) => s.sessionId), ['older', 'newer', 'quiet']);
});

test('with no session in the address, the page opens on the dashboard, showing what needs you', async () => {
  await boot();
  assert.equal(store.getState().sessionId, null, 'no session is picked for the user');
  assert.ok(screen.getByRole('heading', { name: 'Dashboard' }));
  assert.deepEqual(rows(), ['Older wait', 'Newer wait'], 'Needs you is the default: the quiet plan is not listed');
  assert.match(document.querySelector('.dash-needs')?.textContent ?? '', /3 need you · oldest 10m ago/);
  assert.ok(screen.getByText('laptop'), 'a remote session names its machine');

  const filters = within(screen.getByRole('group', { name: 'Show plans' }));
  fireEvent.click(filters.getByRole('button', { name: /^All/ }));
  assert.deepEqual(rows(), ['Older wait', 'Newer wait', 'Quiet plan']);
  fireEvent.click(filters.getByRole('button', { name: /^Done/ }));
  assert.deepEqual(rows(), ['Quiet plan']);
});

test('a plan with several items opens to list each, with its own action', async () => {
  await boot();
  const chevron = screen.getByRole('button', { name: /Show the 2 items for Older wait/ });
  assert.equal(chevron.getAttribute('aria-expanded'), 'false');
  assert.equal(screen.queryByRole('list', { name: /What Older wait needs/ }), null);
  fireEvent.click(chevron);
  assert.equal(chevron.getAttribute('aria-expanded'), 'true');
  const list = screen.getByRole('list', { name: /What Older wait needs/ });
  const items = within(list).getAllByRole('listitem');
  assert.deepEqual(items.map((li) => li.querySelector('.dash-text')?.textContent), ['Add a queue', 'Cache: lint failing']);

  await act(async () => {
    fireEvent.click(within(items[1]!).getByRole('button', { name: 'Open task' }));
    await new Promise((r) => setTimeout(r, 0));
  });
  assert.deepEqual(opened, ['older'], 'the plan opens');
  assert.equal(store.getState().tab, 'tasks', 'on the tab the item lives on');
  assert.equal(store.getState().focusTarget, 'task:t2', 'at the task');
});

test('a session silent for hours that never ended is possibly stale, and no longer counts as needing you', () => {
  const waiting = summary('w', 'Waiting', [item('question', 'Which TTL?', 60_000)]);
  assert.equal(possiblyStale(waiting, NOW), false);
  const silent = { ...waiting, updatedAt: NOW - STALE_MS - 1 };
  assert.equal(possiblyStale(silent, NOW), true);
  assert.deepEqual(needsYou(silent, NOW), [], 'a dead agent does not sit in the inbox');
  assert.equal(possiblyStale({ ...silent, status: 'ended' }, NOW), false, 'an ended session is just over');
  assert.equal(possiblyStale({ ...waiting, updatedAt: NOW - STALE_MS + 60_000 }, NOW), false, 'not before the hours are up');
});

test('a stale plan is greyed under All, and the Recent line lists the latest plans with what they are doing', async () => {
  const stale = summary('stale', 'Abandoned plan', [item('question', 'Still there?', STALE_MS + 3_600_000)], { updatedAt: NOW - STALE_MS - 3_600_000 });
  const live = summary('live', 'Live plan', [], { phase: 'building', planStatus: 'in_progress', current: 'Wire into API', updatedAt: NOW - 1000 });
  stubFetch((route) => (route.startsWith('/api/sessions') ? { sessions: [stale, live], version: 'test' } : { ok: true }));
  render(<App />);
  await act(async () => {
    await store.init();
  });
  assert.deepEqual(rows(), [], 'Needs you leaves it out');
  assert.equal(document.querySelector('.dash-needs'), null);
  assert.ok(screen.getByText('Nothing needs you', { selector: '.pill' }));
  fireEvent.click(within(screen.getByRole('group', { name: 'Show plans' })).getByRole('button', { name: /^All/ }));
  const row = document.querySelector('.dash-group.is-stale');
  assert.match(row?.textContent ?? '', /Abandoned plan.*Possibly stale/);
  assert.doesNotMatch(row?.textContent ?? '', /Still there/, 'its question is not shown as waiting');
  const recent = within(screen.getByRole('region', { name: 'Recent' }));
  assert.deepEqual(recent.getAllByRole('listitem').map((li) => li.querySelector('.dash-recent-what')?.textContent), ['In progress · on Wire into API', 'Planning']);
});

test('the rail leads back to the dashboard from a plan', async () => {
  await boot();
  await act(async () => {
    await store.selectSession('newer');
  });
  assert.equal(screen.queryByRole('heading', { name: 'Dashboard' }), null);
  const link = screen.getByRole('button', { name: /^Dashboard/ });
  assert.match(link.textContent ?? '', /3/, 'with how much waits on you');
  await act(async () => {
    fireEvent.click(link);
  });
  assert.equal(store.getState().sessionId, null);
  assert.equal(window.location.hash, '#/');
  assert.ok(screen.getByRole('heading', { name: 'Dashboard' }));
});
