import { useState, type ReactNode } from 'react';
import { listedSessions, sessionName, store, useStore } from '../store.ts';
import { filterByStatus } from '../components/Sidebar.tsx';
import { ProgressBar } from '../components/Progress.tsx';
import { EmptyState } from '../components/primitives.tsx';
import { ThemeToggle } from '../components/ThemeToggle.tsx';
import { classNames, relativeTime } from '../lib/format.ts';
import { needsYou, PLAN_STATUS, possiblyStale, statusTitle, statusWords, summaryFacts } from '../lib/status.ts';
import { agentInfo } from '../../shared/agents.ts';
import { PLAN_STATUSES, type AttentionItem, type PlanStatus, type SessionSummary } from '../../shared/types.ts';

/** What each kind of item asks of the user, on its pill and its button. */
const KIND: Record<AttentionItem['kind'], { label: string; action: string; tone: 'attention' | 'danger' }> = {
  question: { label: 'Question', action: 'Answer', tone: 'attention' },
  permission: { label: 'Permission', action: 'Answer', tone: 'attention' },
  review: { label: 'Your review', action: 'Review', tone: 'attention' },
  'confirm-design': { label: 'Confirm design', action: 'Open design', tone: 'attention' },
  'submit-tasks': { label: 'Submit tasks', action: 'Open tasks', tone: 'attention' },
  proposal: { label: 'Proposal', action: 'Read proposal', tone: 'attention' },
  comment: { label: 'Comment', action: 'Open thread', tone: 'attention' },
  blocked: { label: 'Blocked', action: 'Open task', tone: 'danger' },
  'check-failed': { label: 'Check failing', action: 'Open task', tone: 'danger' },
};

type Filter = 'needs' | 'all' | PlanStatus;

/** Oldest wait first; plans waiting on nothing after, most recently active first. */
export function dashboardOrder(sessions: SessionSummary[]): SessionSummary[] {
  const oldest = (s: SessionSummary) => needsYou(s)[0]?.since ?? Infinity;
  return [...sessions].sort((a, b) => oldest(a) - oldest(b) || b.updatedAt - a.updatedAt);
}

/** Act on one item: an agent's prompt is answered in the agent; the rest open where they live. */
function act(session: SessionSummary, item: AttentionItem): void {
  const external = (item.kind === 'question' || item.kind === 'permission') && session.link;
  if (external) {
    window.open(session.link!.web ?? session.link!.app, '_blank', 'noreferrer');
    return;
  }
  void store.selectSession(session.sessionId).then(() => {
    if (item.target.tab === 'tasks' && item.target.itemId) store.focus('task', item.target.itemId);
    else store.setTab(item.target.tab);
  });
}

function actionLabel(session: SessionSummary, item: AttentionItem): string {
  const k = KIND[item.kind];
  return (item.kind === 'question' || item.kind === 'permission') && session.link ? `${k.action} in ${agentInfo(session.agent).name}` : k.action;
}

/**
 * The home page: every plan in one table, sorted by how long it has waited
 * on you. The "Needs you" column is the inbox; a row with several items
 * opens to list each, with its own action.
 */
export function DashboardView({ toggle, error }: { toggle?: ReactNode; error?: string | null }) {
  const sessions = listedSessions(useStore((s) => s.sessions), null);
  const [filter, setFilter] = useState<Filter>('needs');
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const needing = sessions.filter((s) => needsYou(s).length > 0);
  const items = needing.reduce((n, s) => n + s.attention.length, 0);
  const oldest = Math.min(...needing.map((s) => s.attention[0]!.since));
  const recent = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, RECENT);
  const machines = new Set(sessions.map((s) => s.machine ?? '')).size;
  const shown = dashboardOrder(filter === 'needs' ? needing : filter === 'all' ? sessions : filterByStatus(sessions, filter));

  const toggleRow = (id: string) => {
    const next = new Set(open);
    if (!next.delete(id)) next.add(id);
    setOpen(next);
  };

  if (!sessions.length) {
    return (
      <div className="view dashboard">
        <header className="dash-head">
          {toggle}
          <h1>Dashboard</h1>
          <span className="spacer" />
          <ThemeToggle />
        </header>
        <EmptyState
          title="No plans yet"
          hint={
            <>
              Start Claude Code, Codex or Cursor in a project with Coplan enabled, then ask for a plan: <code>/coplan</code> in Claude Code
              and Cursor, <code>$coplan</code> in Codex. It appears here as soon as you do.
              {error && <span className="error-text"> · {error}</span>}
            </>
          }
          action={
            <p className="empty-hint">
              If a session is running and nothing shows up, the hooks are not firing — run <code>coplan doctor</code>.
            </p>
          }
        />
      </div>
    );
  }

  const chip = (id: Filter, label: string, count: number) => (
    <button key={id} type="button" className={classNames('status-filter-btn', filter === id && 'is-active')} aria-pressed={filter === id} onClick={() => setFilter(id)}>
      {label} <span className="status-filter-count">{count}</span>
    </button>
  );

  return (
    <div className="view dashboard">
      <header className="dash-head">
        {toggle}
        <h1>Dashboard</h1>
        <span className="dash-meta">
          {sessions.length} plan{sessions.length === 1 ? '' : 's'} · {machines} machine{machines === 1 ? '' : 's'}
        </span>
        <span className="spacer" />
        {items > 0 ? (
          <span className="pill dash-needs" role="status">
            {items} need{items === 1 ? 's' : ''} you · oldest {relativeTime(oldest)}
          </span>
        ) : (
          <span className="pill is-status-done" role="status">
            Nothing needs you
          </span>
        )}
        <ThemeToggle />
      </header>

      <div className="status-filter dash-filters" role="group" aria-label="Show plans">
        {chip('needs', 'Needs you', needing.length)}
        {chip('all', 'All', sessions.length)}
        {PLAN_STATUSES.map((s) => chip(s, PLAN_STATUS[s].label, filterByStatus(sessions, s).length))}
      </div>

      {shown.length === 0 ? (
        <EmptyState
          title={filter === 'needs' ? 'Nothing needs you' : `No plan is ${PLAN_STATUS[filter as PlanStatus].label.toLowerCase()}`}
          hint={filter === 'needs' ? 'Agents are working, or idle. Questions, reviews and sign-offs show up here as they come.' : undefined}
          action={
            <button type="button" className="btn btn-sm" onClick={() => setFilter('all')}>
              Show all plans
            </button>
          }
        />
      ) : (
        <div className="dash-table" role="table" aria-label="Plans">
          <div className="dash-row dash-th" role="row">
            <span role="columnheader">Plan</span>
            <span role="columnheader">Needs you</span>
            <span role="columnheader">Status</span>
            <span role="columnheader">Progress</span>
            <span role="columnheader">Agent · machine</span>
            <span role="columnheader">
              <span className="sr-only">Action</span>
            </span>
          </div>
          {shown.map((s) => (
            <PlanRow key={s.sessionId} session={s} open={open.has(s.sessionId)} onToggle={() => toggleRow(s.sessionId)} />
          ))}
        </div>
      )}

      <section className="dash-recent" aria-label="Recent">
        <h2>Recent</h2>
        <ul>
          {recent.map((s) => (
            <li key={s.sessionId}>
              <button type="button" className="link" onClick={() => void store.selectSession(s.sessionId)}>
                {sessionName(s)}
              </button>
              <span className="dash-recent-what">{statusWords(summaryFacts(s), agentInfo(s.agent).name)}</span>
              <span className="dash-age">{relativeTime(s.updatedAt)}</span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

/** How many plans the Recent line lists. */
const RECENT = 4;

function PlanRow({ session, open, onToggle }: { session: SessionSummary; open: boolean; onToggle: () => void }) {
  const facts = summaryFacts(session);
  const agent = agentInfo(session.agent);
  const stale = possiblyStale(session);
  const attention = needsYou(session);
  const [first] = attention;
  const many = attention.length > 1;
  const listId = `dash-items-${session.sessionId}`;
  return (
    <div className={classNames('dash-group', first && 'is-waiting', open && 'is-open', stale && 'is-stale')} role="rowgroup">
      <div className="dash-row" role="row">
        <span className="dash-plan" role="cell">
          {many ? (
            <button type="button" className="dash-chev" aria-expanded={open} aria-controls={listId} aria-label={`${open ? 'Hide' : 'Show'} the ${attention.length} items for ${sessionName(session)}`} onClick={onToggle}>
              <span aria-hidden="true">{open ? '▾' : '▸'}</span>
            </button>
          ) : (
            <span className="dash-chev" aria-hidden="true" />
          )}
          <button type="button" className="link dash-title" title={sessionName(session)} onClick={() => void store.selectSession(session.sessionId)}>
            {sessionName(session)}
          </button>
          <span className="dash-sub mono">{[session.repoName, session.branch].filter(Boolean).join(' · ')}</span>
        </span>
        <span className="dash-needs-cell" role="cell">
          {first ? (
            <>
              <span className="dash-kinds">
                <span className={classNames('pill', `is-${KIND[first.kind].tone}`)}>{many ? `${attention.length} items` : KIND[first.kind].label}</span>
                <span className="dash-age">{relativeTime(first.since)}</span>
              </span>
              <span className="dash-text" title={first.text}>
                {first.text}
              </span>
            </>
          ) : stale ? (
            <span className="pill is-stale" title="No word from the agent for over 12 hours, and the session never ended: it may have stopped without saying so. Open it to check, or delete it from the session list.">
              Possibly stale
            </span>
          ) : (
            <span className="dash-none">—</span>
          )}
        </span>
        <span role="cell">
          <span className={classNames('pill', 'status-pill', `is-status-${facts.planStatus}`)} title={statusTitle(facts, agent.name)}>
            {PLAN_STATUS[facts.planStatus].label}
          </span>
        </span>
        <span className="dash-progress" role="cell">
          {session.tasks.total > 0 ? (
            <>
              <ProgressBar counts={session.tasks} compact />
              <span className="dash-count">
                {session.tasks.done}/{session.tasks.total}
              </span>
            </>
          ) : (
            <span className="dash-none">—</span>
          )}
        </span>
        <span className="dash-agent" role="cell">
          <span className={classNames('session-agent', `is-${agent.kind}`)}>{agent.name}</span>
          <span className="mono">{session.machine ?? 'this server'}</span>
        </span>
        <span className="dash-action" role="cell">
          {first && !many ? (
            <button type="button" className={classNames('btn btn-sm', first.kind === 'question' || first.kind === 'permission' ? 'btn-primary' : '')} onClick={() => act(session, first)}>
              {actionLabel(session, first)}
            </button>
          ) : first ? (
            <button type="button" className="btn btn-sm" onClick={() => void store.selectSession(session.sessionId)}>
              Open plan
            </button>
          ) : (
            <span className="dash-none">{relativeTime(session.updatedAt)}</span>
          )}
        </span>
      </div>
      {many && open && (
        <ul className="dash-items" id={listId} aria-label={`What ${sessionName(session)} needs from you`}>
          {attention.map((item, i) => (
            <li key={`${item.kind}:${item.target.itemId ?? i}`}>
              <span className={classNames('pill', `is-${KIND[item.kind].tone}`)}>{KIND[item.kind].label}</span>
              <span className="dash-text" title={item.text}>
                {item.text}
              </span>
              <span className="dash-age">{relativeTime(item.since)}</span>
              <button type="button" className={classNames('btn btn-sm', item.kind === 'question' || item.kind === 'permission' ? 'btn-primary' : '')} onClick={() => act(session, item)}>
                {actionLabel(session, item)}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
