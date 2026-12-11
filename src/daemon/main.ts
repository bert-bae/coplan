import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { unlinkSync, appendFileSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { SessionStore } from './store.ts';
import { ProjectConfigs } from './projectConfigs.ts';
import { isIdle } from './idle.ts';
import { HttpError, Router, json, text, readJson, serveStatic, type Ctx } from './http.ts';
import { ingestHook } from './hookIngest.ts';
import { hookAgent, readAgentHook, writeAgentOutput } from './agentHooks.ts';
import { agentInfo, parseAgent, type AgentKind } from '../shared/agents.ts';
import { MAX_NOTE, MAX_USER_SAID, PlanError, countTasks, cleanChecks, cleanNote, cleanUserSaid, planPhase, wasFinished, unreadAreas, validStage } from '../shared/plan.ts';
import {
  PROMPT_BUDGET,
  askRule,
  buildPrompt,
  configRows,
  designPrompt,
  exportBlocks,
  exportFile,
  planFromExport,
  headlessPage,
  headlessText,
  planBlocks,
  promptHash,
  renderGaps,
  renderPlan,
  renderTaskList,
  revisionPrompt,
  stageWords,
  unreadNotice,
} from './render.ts';
import { briefBlocks, renderBrief, renderNext, skipArg } from './brief.ts';
import { blocksText, joinBlocks } from '../shared/blocks.ts';
import { dependents, effectiveBranch, effectiveChecks, hasSubtasks, readyTasks, stackStatus, waitingOn } from '../shared/build.ts';
import { HOOK_STAGES, loadProjectConfig, parseProjectConfig, type ProjectConfig } from '../shared/project.ts';
import { parseJsonc } from '../shared/jsonc.ts';
import { headCommit, worktreeOf } from '../shared/changes.ts';
import { cleanStorage, scanStorage, trimLog } from './housekeeping.ts';
import { ConfigCache, globalConfigFile, projectHarnessFile, type HarnessConfig } from '../shared/config.ts';
import { ensureHome, paths, readLiveLock, sanitizeId, readLock, readVerifiedLock, probeLock, isPidAlive, baseUrl } from '../shared/paths.ts';
import { HOOK_NOOP, type HookOutput } from '../shared/hooks.ts';
import { openInBrowser } from './browser.ts';
import type { CleanupGroupId, DaemonLock, Plan, PlanInput, PlanOp, ReviewMode, ServerEvent, SessionState, Task, TaskListInput, TaskStatus } from '../shared/types.ts';
import { CLEANUP_GROUPS } from '../shared/types.ts';
import { readPins, writePins } from './pins.ts';

declare const __HARNESS_VERSION__: string;
const VERSION = typeof __HARNESS_VERSION__ === 'string' ? __HARNESS_VERSION__ : '0.0.0';

const UI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
/** The headless plan page, built beside the daemon (scripts/build.mjs). */
const PLAN_PAGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'artifact', 'plan.html');
/** The coplan CLI beside this build, for `coplan check` in what Claude is
 *  told. Absent from a bundle run outside the plugin. */
const COPLAN_BIN = (() => {
  const bin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'coplan');
  return existsSync(bin) ? bin : undefined;
})();

/** The CLI a session is told to run: its own machine's when a remote client said where (relay header), else this build's. */
const binOf = (s: SessionState): { bin?: string } => {
  const bin = s.bin ?? COPLAN_BIN;
  return bin ? { bin } : {};
};

/** What a remote client says about itself in a header: one plain line, or nothing. */
const cleanClient = (v: string | null): string | undefined => (v && v.length <= 300 && !/[\x00-\x1f"'`$\\]/.test(v) ? v : undefined);

/** The most of a remote client's config file the daemon keeps. */
const MAX_SENT_CONFIG = 64 * 1024;

/** Session names the user types. */
const MAX_TITLE_LENGTH = 120;
/** Edits in one request. Generous; a real reorganization is a few dozen. */
const MAX_OPS = 200;

/* ------------------------------------------------------------------ *
 * Bootstrap
 * ------------------------------------------------------------------ */

async function main(): Promise<void> {
  if (PROXY_HEADER && (!PROXY_SECRET || PROXY_SECRET.length < 16)) {
    // Without the secret, anyone who reaches the port could name themselves in the header.
    process.stderr.write('COPLAN_TRUSTED_PROXY_HEADER needs COPLAN_PROXY_SECRET (16 characters or more), sent by the proxy in X-Coplan-Proxy-Secret\n');
    process.exit(1);
  }
  process.on('uncaughtException', (err) => log(`uncaught: ${err?.stack ?? err}`));
  process.on('unhandledRejection', (err) => log(`unhandled rejection: ${(err as Error)?.stack ?? String(err)}`));
  ensureHome();

  // A lock whose daemon does not answer is left over from one that died;
  // its pid may belong to something else by now.
  const existing = await readVerifiedLock();
  if (existing) {
    // Another daemon owns the lock; report it and exit, so "start" is
    // idempotent from hooks, the CLI and the MCP server.
    process.stdout.write(`${JSON.stringify({ alreadyRunning: true, ...existing })}\n`);
    process.exit(0);
  }

  const config = new ConfigCache(paths.configDir(), (message) => log(`config: ${message}`));
  const store = new SessionStore();
  store.on('event', (event: ServerEvent) => {
    if (event.type === 'persist-error') log(`could not save session ${event.sessionId}: ${event.message}`);
  });

  // A restart hands its successor the token and the port, so the browser tab
  // that asked for it reconnects by itself. Out of the environment at once.
  // A self-hosted daemon (COPLAN_TOKEN, COPLAN_PORT) keeps the same ones across restarts.
  // COPLAN_TOKEN may list several, comma-separated: one per client, so one can be revoked or rotated alone.
  const configured = (process.env['COPLAN_TOKEN'] ?? '').split(',').map((t) => t.trim()).filter(Boolean);
  const inheritedToken = process.env['CC_HARNESS_TOKEN'] || configured[0];
  for (const t of configured.slice(1)) extraTokens.add(t);
  const inheritedPort = Number(process.env['CC_HARNESS_PORT'] || process.env['COPLAN_PORT'] || 0);
  delete process.env['CC_HARNESS_TOKEN'];
  delete process.env['COPLAN_TOKEN'];
  const token = inheritedToken || randomBytes(24).toString('hex');

  const clients = { count: 0 };
  const server = http.createServer();
  const lifecycle = { restart: (_entry?: string): boolean => false };
  const router = buildRouter({ store, config, token, clients, lifecycle });

  server.on('request', (req, res) => {
    void handle(req, res, router, token).catch((thrown: unknown) => {
      const where = `${req.method} ${req.url?.split('?')[0]}`;
      // What the plan refuses (a sign-off over a version the user never saw,
      // one with no plan to sign) is a conflict, in the plan's own words.
      if (thrown instanceof PlanError) log(`refused ${where}: ${thrown.message}`);
      const err = thrown instanceof PlanError ? new HttpError(409, thrown.message) : thrown;
      if (err instanceof HttpError) {
        if (!res.headersSent) json(res, err.status, { error: err.message });
        else res.end();
        return;
      }
      log(`request error on ${where}: ${(err as Error)?.stack ?? err}`);
      if (!res.headersSent) json(res, 500, { error: 'internal error' });
      else res.end();
    });
  });

  // Requests are small and local: anything slow to arrive is not a real
  // client. These bound receiving a request, not answering it, so the SSE
  // stream (received in an instant, answered for hours) is unaffected.
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 64;

  const port = await listen(server, inheritedPort);
  boundPort = port;
  const lock: DaemonLock = { pid: process.pid, port, token, version: VERSION, startedAt: Date.now(), host: '127.0.0.1' };
  // Before the lock: a relay that reads the new token from it must find the
  // header file matching, or it puts the token on curl's command line.
  writeAuthHeader(token);
  await claimLock(lock);
  log(`listening on ${baseUrl(lock)} (pid ${process.pid}, v${VERSION})`);
  if (BIND_HOST !== '127.0.0.1' && BIND_HOST !== 'localhost' && !PUBLIC_ORIGIN?.startsWith('https:')) {
    log(`warning: bound to ${BIND_HOST} without an https COPLAN_PUBLIC_URL: keys and plans cross the network in clear unless something in front of it adds TLS`);
  }
  process.stdout.write(`${JSON.stringify({ started: true, ...lock })}\n`);

  let shuttingDown = false;
  const shutdown = (signal: string, respawn = false, entry?: string) => {
    if (shuttingDown) {
      log(`second signal (${signal}); exiting now`);
      process.exit(0);
    }
    shuttingDown = true;
    log(`shutting down (${signal})`);
    reaper.stop();
    lockWatch.stop();
    // A daemon that lost the lock leaves the sessions to the one that has
    // it: saving its own copies now would write over newer ones.
    if (signal !== LOST_LOCK) store.persistAll();
    else handBackAuthHeader();
    server.close();
    server.closeAllConnections?.();
    try {
      if (readLiveLock()?.pid === process.pid) unlinkSync(paths.lockFile());
    } catch {
      /* ignore */
    }
    if (respawn) respawnDaemon(lock, entry);
    // Let the last responses flush.
    setTimeout(() => process.exit(0), 150).unref();
  };

  /** Replace this daemon with one running the build on disk now. */
  lifecycle.restart = (entry?: string) => {
    if (shuttingDown || SELF_HOSTED) return false;
    log('restart requested; handing over to a fresh daemon');
    setTimeout(() => shutdown('restart', true, entry), RESTART_DELAY_MS).unref();
    return true;
  };

  const reaper = startReaper(store);
  const lockWatch = watchLock(() => shutdown(LOST_LOCK));
  if (!SELF_HOSTED) startIdleWatch(store, config, clients, () => shutdown('idle'));

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGHUP', () => shutdown('SIGHUP'));
}

/** The port this process listens on; the Origin check compares against it. */
let boundPort = 0;

/**
 * Self-hosting (docs/SELF-HOSTING.md). The defaults are the local daemon's:
 * loopback only, a random token, gone when idle. A server sets COPLAN_BIND
 * (0.0.0.0 in a container), COPLAN_PUBLIC_URL (the address clients and the
 * browser use, so its host passes the Host and Origin checks) and
 * COPLAN_SELF_HOSTED=1 (stay up when idle; restart by restarting the
 * container).
 */
const BIND_HOST = process.env['COPLAN_BIND']?.trim() || '127.0.0.1';
const SELF_HOSTED = process.env['COPLAN_SELF_HOSTED'] === '1';
/** Trusted-proxy mode: the header an identity-aware proxy puts the signed-in
 *  user in, believed only beside the secret only that proxy sends. */
const PROXY_HEADER = process.env['COPLAN_TRUSTED_PROXY_HEADER']?.trim().toLowerCase() || null;
const PROXY_SECRET = process.env['COPLAN_PROXY_SECRET']?.trim() || null;
/** COPLAN_PUBLIC_URL, comma-separated if the page is reached at more than one address (a tunnel on another local port, a proxy). The first is the one links use. */
const PUBLIC_ORIGINS = (process.env['COPLAN_PUBLIC_URL'] ?? '').split(',').flatMap((u) => {
  try {
    return u.trim() ? [new URL(u.trim()).origin] : [];
  } catch {
    return [];
  }
});
const PUBLIC_ORIGIN = PUBLIC_ORIGINS[0] ?? null;

/** Grace for the restart response to flush before the socket is torn down. */
const RESTART_DELAY_MS = 120;

/** How often a daemon checks the lock is still its own. */
const LOCK_WATCH_MS = 5_000;

/** How much a stalled live stream may hold unsent before it is dropped. */
const SSE_BUFFER_LIMIT = 1024 * 1024;
const LOST_LOCK = 'lost the lock';
/** How long a successor keeps trying to claim its predecessor's port. */
const PORT_CLAIM_MS = 5_000;
/** Sessions remembered as "already opened a browser tab for". */
const MAX_TRACKED_OPENS = 200;
/** Repositories whose config is held in memory. */
const MAX_PROJECT_CONFIGS = 50;

/** Why an MCP call found no session: the agent's hooks have not reported
 *  one, and what to do about it there. */
const HOOKS_HINT: Record<AgentKind, string> = {
  claude: "This usually means Coplan's hooks have not fired; run `coplan doctor` to check the plugin wiring.",
  codex:
    "Codex has not run Coplan's hooks: it holds a plugin's hooks until you approve them. Open /hooks in Codex, " +
    'trust the Coplan hooks, then start a new session. `coplan doctor` checks the rest of the wiring.',
  cursor:
    "Cursor has not run Coplan's hooks for this chat yet. Check that the Coplan plugin is enabled, send a message " +
    'in the chat so its hooks fire, then try again. `coplan doctor` checks the rest of the wiring.',
};

/**
 * Bind, retrying a requested port while its previous owner lets go — keeping
 * the address is what lets an open tab reconnect after a restart — and falling
 * back to an ephemeral port rather than staying down.
 */
async function listen(server: http.Server, port: number): Promise<number> {
  const deadline = Date.now() + PORT_CLAIM_MS;
  for (;;) {
    try {
      return await bind(server, port);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EADDRINUSE' || port === 0) throw err;
      if (Date.now() >= deadline) {
        log(`port ${port} still busy; taking an ephemeral one`);
        return bind(server, 0);
      }
      await sleep(150);
    }
  }
}

function bind(server: http.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, BIND_HOST);
  });
}

/**
 * A path that is a Coplan daemon build: `<plugin>/dist/daemon/main.js`,
 * where `<plugin>/package.json` is Coplan's. Anything else is refused, so
 * a restart can only ever run Coplan.
 */
function daemonEntry(raw: unknown): string | null {
  if (typeof raw !== 'string' || !path.isAbsolute(raw)) return null;
  const entry = path.resolve(raw);
  if (path.basename(entry) !== 'main.js' || path.basename(path.dirname(entry)) !== 'daemon') return null;
  const dist = path.dirname(path.dirname(entry));
  if (path.basename(dist) !== 'dist' || !existsSync(entry)) return null;
  try {
    const pkg = JSON.parse(readFileSync(path.join(path.dirname(dist), 'package.json'), 'utf8')) as { name?: unknown };
    return pkg.name === 'coplan' ? entry : null;
  } catch {
    return null;
  }
}

/** Start the replacement daemon, detached, from the bundle on disk. */
function respawnDaemon(lock: DaemonLock, from?: string): void {
  const entry = from ?? process.argv[1];
  if (!entry) return;
  try {
    const child = spawn(process.execPath, [entry], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, CC_HARNESS_PORT: String(lock.port), CC_HARNESS_TOKEN: lock.token },
    });
    child.on('error', () => {
      /* this process is already exiting */
    });
    child.unref();
  } catch {
    /* the next hook starts one */
  }
}

/**
 * Claim the lock atomically. It is written whole to a file of this
 * process's own and then linked into place, which fails if a lock is
 * already there — so no reader ever sees a half-written one, and of two
 * daemons starting at once exactly one claims it. A lock already there is
 * replaced only once its daemon has been shown gone (see probeLock).
 */
async function claimLock(lock: DaemonLock): Promise<void> {
  const file = paths.lockFile();
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(lock, null, 2), { mode: 0o600 });
  // process.exit skips `finally`: the temporary copy, token and all, is
  // removed before any exit as well.
  const lose = (why: string): never => {
    rmSync(tmp, { force: true });
    handBackAuthHeader();
    log(why);
    process.exit(0);
  };
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        linkSync(tmp, file);
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
      const other = readLock();
      if (other && other.pid !== lock.pid && isPidAlive(other.pid) && (await probeLock(other)) !== 'stale') {
        lose(`another daemon (pid ${other.pid}) holds the lock; exiting`);
      }
      // Left by a daemon that is gone. Removed only if it is still the same
      // stale lock. (Two daemons can still both get here; the one whose
      // claim is then removed notices — see watchLock — and steps down.)
      const again = readLock();
      if (!again || (again.pid === other?.pid && again.startedAt === other?.startedAt)) rmSync(file, { force: true });
    }
    lose('could not claim the lock; another daemon is starting; exiting');
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** For the hook relay: the header as a file only this user can read. */
function writeAuthHeader(token: string): void {
  writeReplacing(paths.authHeader(), `Authorization: Bearer ${token}\n`, 0o600);
}

/** A daemon that lost the lock rewrites the header it wrote with the holder's token. */
function handBackAuthHeader(): void {
  try {
    const holder = readLock();
    if (holder && holder.pid !== process.pid) writeAuthHeader(holder.token);
  } catch {
    /* the holder's relays fall back as before */
  }
}

/** Written beside the file and renamed over it, so no reader sees it half written. */
function writeReplacing(file: string, text: string, mode = 0o666): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode });
  renameSync(tmp, file);
}

/**
 * Step down if the lock is no longer this daemon's. Two daemons replacing
 * the same stale lock at the same moment can both believe they claimed it;
 * the one whose claim was overwritten finds out here and shuts down, before
 * its sessions drift apart from the other's.
 */
function watchLock(onLost: () => void): { stop(): void } {
  const timer = setInterval(() => {
    const now = readLock();
    if (now && now.pid !== process.pid) {
      log(`the lock now belongs to pid ${now.pid}; stepping down`);
      clearInterval(timer);
      onLost();
    }
  }, LOCK_WATCH_MS);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}

function log(message: string): void {
  const line = `${new Date().toISOString()} ${message}\n`;
  try {
    appendFileSync(paths.logFile(), line, { mode: 0o600 });
  } catch {
    /* ignore */
  }
  if (process.env['CC_HARNESS_DEBUG']) process.stderr.write(line);
}

/* ------------------------------------------------------------------ *
 * Request pipeline
 * ------------------------------------------------------------------ */

async function handle(req: http.IncomingMessage, res: http.ServerResponse, router: Router, token: string): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');

  // Loopback only; a foreign Host header is what DNS rebinding looks like.
  const host = (req.headers.host ?? '').split(':')[0];
  if (host && host !== '127.0.0.1' && host !== 'localhost' && !PUBLIC_ORIGINS.some((o) => host === new URL(o).hostname)) {
    text(res, 403, 'forbidden');
    return;
  }

  // A browser always says where a write comes from. The token is never sent
  // by a browser on its own (no cookie), so a cross-site write could not
  // authenticate anyway; this refuses it outright, before that question.
  // Hooks, the MCP server and the CLI send no Origin.
  const origin = req.headers.origin;
  if (origin && req.method !== 'GET' && req.method !== 'HEAD' && !sameOrigin(origin)) {
    text(res, 403, 'cross-origin request refused');
    return;
  }

  if (url.pathname === '/health') {
    json(res, 200, { ok: true, version: VERSION, pid: process.pid });
    return;
  }

  // The page itself is code, not data: served to anyone on loopback. What it
  // shows comes from the API, which takes the token.
  const api = /^\/(api|mcp|hook)\//.test(url.pathname);
  if (!api && (req.method === 'GET' || req.method === 'HEAD')) {
    if (serveStatic(res, UI_DIR, url.pathname === '/' ? 'index.html' : url.pathname)) return;
    if (url.pathname === '/') {
      text(res, 500, 'UI bundle missing — run pnpm build');
      return;
    }
  }

  // A browser signing in with a key typed into the page: checked here, before the token gate it is trying to pass.
  if (req.method === 'POST' && url.pathname === '/api/login' && !url.searchParams.has('ticket')) {
    await keyLogin(req, res, token);
    return;
  }

  if (!authorized(req, url, token)) {
    text(res, 401, 'unauthorized');
    return;
  }

  const match = router.match(req.method ?? 'GET', url.pathname);
  if (!match) {
    text(res, 404, 'not found');
    return;
  }
  await match.handler({ req, res, url, params: match.params });
}

function sameOrigin(origin: string): boolean {
  try {
    const { protocol, hostname, port } = new URL(origin);
    const own = String(boundPort);
    if (PUBLIC_ORIGINS.includes(new URL(origin).origin)) return true;
    return protocol === 'http:' && (hostname === '127.0.0.1' || hostname === 'localhost') && port === own;
  } catch {
    return false;
  }
}

/**
 * Who may call the API: whoever holds the token, sent as a bearer header —
 * hooks, the MCP server, the CLI, and the page, which is handed it in its
 * link. Never a cookie: a cookie is not scoped to a port, so every other
 * server on 127.0.0.1 the browser visits would be sent it. The live stream,
 * which a browser cannot send headers on, takes a single-use ticket instead,
 * and so does /api/login, which trades a browser-opened link's for the token.
 */
function authorized(req: http.IncomingMessage, url: URL, token: string): boolean {
  // The page and its API, never hooks or MCP: agents always hold a key.
  if (proxyUser(req) && url.pathname.startsWith('/api/')) return true;
  const header = req.headers.authorization ?? '';
  if (header.startsWith('Bearer ') && [token, ...extraTokens].some((t) => sameSecret(header.slice(7), t))) return true;
  if (req.method === 'GET' && url.pathname === '/api/events') return redeemTicket(streamTickets, url.searchParams.get('ticket'));
  if (req.method === 'POST' && url.pathname === '/api/login') return redeemTicket(loginTickets, url.searchParams.get('ticket'));
  return false;
}

/**
 * Sign in with a key typed into the page. Each miss doubles the wait before
 * the next try from that address, up to a minute; a hit clears it. The key
 * is never logged.
 * shortcut: keyed on the socket address, so behind a proxy every client shares one backoff; key it on the proxy's client header if lockouts bite.
 */
async function keyLogin(req: http.IncomingMessage, res: http.ServerResponse, token: string): Promise<void> {
  const from = req.socket.remoteAddress ?? '';
  const now = Date.now();
  const missed = loginMisses.get(from);
  if (missed && missed.until > now) {
    json(res, 429, { error: 'Too many tries.', retryAfter: Math.ceil((missed.until - now) / 1000) });
    return;
  }
  const { key } = await readJson<{ key?: unknown }>(req);
  const given = typeof key === 'string' ? key.trim() : '';
  const match = given && given.length <= 512 ? ([token, ...extraTokens].find((t) => sameSecret(given, t)) ?? (redeemCode(given) ? token : undefined)) : undefined;
  if (match) {
    loginMisses.delete(from);
    json(res, 200, { token: match });
    return;
  }
  const count = (missed?.count ?? 0) + 1;
  const wait = Math.min(MAX_LOGIN_WAIT_MS, 1000 * 2 ** (count - 1));
  if (loginMisses.size >= MAX_LOGIN_ADDRESSES) for (const [a, m] of loginMisses) if (m.until <= now) loginMisses.delete(a);
  if (loginMisses.size < MAX_LOGIN_ADDRESSES) loginMisses.set(from, { count, until: now + wait });
  json(res, 401, { error: "That key or code didn't match.", retryAfter: Math.ceil(wait / 1000) });
}

const loginMisses = new Map<string, { count: number; until: number }>();
const MAX_LOGIN_WAIT_MS = 60_000;
/** Bounds the table: a flood of addresses cannot grow it without end. */
const MAX_LOGIN_ADDRESSES = 10_000;

/** Who an identity-aware proxy says is signing in, if this daemon trusts one and the request carries its secret. */
function proxyUser(req: http.IncomingMessage): string | null {
  if (!PROXY_HEADER || !PROXY_SECRET) return null;
  const secret = req.headers['x-coplan-proxy-secret'];
  if (typeof secret !== 'string' || !sameSecret(secret, PROXY_SECRET)) return null;
  const user = req.headers[PROXY_HEADER];
  return typeof user === 'string' && user.trim() ? user.trim().slice(0, 200) : null;
}

/** The other keys a self-hosted daemon accepts (COPLAN_TOKEN, after its first). */
const extraTokens = new Set<string>();

/** Compared in constant time, so the answer's timing says nothing of it. */
function sameSecret(given: string, token: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Tickets for the live stream, and for a link opened in a browser (whose
 *  command line other local users can read): short-lived, each good once. */
const streamTickets = new Map<string, number>();
const loginTickets = new Map<string, number>();
const TICKET_MS = 60_000;

function issueTicket(tickets: Map<string, number>): string {
  const now = Date.now();
  for (const [t, expires] of tickets) if (expires < now) tickets.delete(t);
  const ticket = randomBytes(18).toString('hex');
  tickets.set(ticket, now + TICKET_MS);
  return ticket;
}

/**
 * A short code from `coplan url --code`, typed into the sign-in page on a
 * phone in place of the key: 40 random bits in letters that cannot be misread,
 * good once, for five minutes. A miss costs the same backoff as a wrong key.
 */
const loginCodes = new Map<string, number>();
const CODE_MS = 5 * 60_000;
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function issueCode(): string {
  const now = Date.now();
  for (const [c, expires] of loginCodes) if (expires < now) loginCodes.delete(c);
  const code = [...randomBytes(8)].map((b) => CODE_LETTERS[b % 32]).join('');
  loginCodes.set(code, now + CODE_MS);
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

function redeemCode(given: string): boolean {
  const code = given.toUpperCase().replace(/[\s-]/g, '');
  if (code.length !== 8) return false;
  const expires = loginCodes.get(code);
  loginCodes.delete(code);
  return expires !== undefined && expires >= Date.now();
}

function redeemTicket(tickets: Map<string, number>, ticket: string | null): boolean {
  if (!ticket) return false;
  const expires = tickets.get(ticket);
  tickets.delete(ticket);
  return expires !== undefined && expires >= Date.now();
}

/* ------------------------------------------------------------------ *
 * Routes
 * ------------------------------------------------------------------ */

interface Deps {
  store: SessionStore;
  config: ConfigCache;
  token: string;
  /** Live SSE connections, so an open browser counts as "in use". */
  clients: { count: number };
  lifecycle: { restart(entry?: string): boolean };
}

function buildRouter(deps: Deps): Router {
  const { store, config, token, clients, lifecycle } = deps;
  const router = new Router();

  const selfUrl = () => PUBLIC_ORIGIN ?? `http://127.0.0.1:${readLiveLock()?.port ?? 0}`;

  /** For the browser: a login ticket the page trades for the token
   *  (`src/ui/lib/api.ts`). */
  const loginUrl = (sessionId: string) =>
    `${selfUrl()}/?login=${issueTicket(loginTickets)}#/session/${encodeURIComponent(sessionId)}`;

  /** For Claude. Token-free: anything returned to the model is written to the
   *  transcript and carried in every later context window. */
  const uiUrl = (sessionId: string) => `${selfUrl()}/#/session/${encodeURIComponent(sessionId)}`;

  const opened = new Set<string>();
  const revealUi = (session: SessionState) => {
    // Headless: no browser can reach the page; the plan is in its file.
    if (store.get(session.sessionId)?.headless) return;
    if (!configFor(session).autoOpen || opened.has(session.sessionId)) return;
    opened.add(session.sessionId);
    if (opened.size > MAX_TRACKED_OPENS) opened.delete(opened.values().next().value!);
    openInBrowser(loginUrl(session.sessionId));
  };

  const configFor = (session: SessionState): HarnessConfig => config.get(session.repoRoot ?? session.cwd);

  /** Each repository's config, cached, and who is told when a read finds
   *  its review mode changed (projectConfigs.ts). */
  const projects = new ProjectConfigs(MAX_PROJECT_CONFIGS);
  projects.logError = log;
  const reviewChanges = projects.reviewChanges;
  // The session list judges what waits on the user by it too.
  reviewChanges.add(() => store.broadcastSessionList());
  const projectAt = (root: string): ProjectConfig => projects.at(root);
  // A remote client's repository is not on this disk: the config text it sent stands in for the file.
  const sentConfigs = new Map<string, ProjectConfig>();
  const projectFor = (session: SessionState): ProjectConfig => {
    if (!session.machine) return projectAt(session.repoRoot ?? session.cwd);
    const text = session.projectConfig ?? '';
    let config = sentConfigs.get(text);
    if (!config) {
      try {
        config = text ? parseProjectConfig(parseJsonc(text)) : loadProjectConfig(null);
      } catch (err) {
        config = { ...loadProjectConfig(null), errors: [`.coplan/config.json could not be read: ${(err as Error).message}`] };
      }
      if (sentConfigs.size >= MAX_PROJECT_CONFIGS) sentConfigs.clear();
      sentConfigs.set(text, config);
    }
    return config;
  };

  /**
   * A headless session's plan, kept in its working directory — where the
   * agent's app can open it — and written again whenever the plan changes,
   * by either side, so the file is never behind: as Markdown, and as a page
   * the agent publishes as an Artifact where it can.
   */
  const headlessFile = (session: SessionState, ext: 'md' | 'html' = 'md') =>
    path.join(session.cwd, '.coplan', 'plans', `${sanitizeId(session.sessionId)}.${ext}`);
  let planPage: string | undefined;
  // What the file was last written for: the change log's position and the
  // phase (a sign-off or its delivery moves only the phase). Layout moves
  // neither, so dragging boxes writes nothing.
  const headlessWritten = new Map<string, string>();
  const writeHeadless = (session: SessionState): void => {
    const plan = session.plan;
    if (!session.headless || !plan) return;
    const at = `${plan.seq}:${planPhase(plan)}`;
    if (headlessWritten.get(session.sessionId) === at) return;
    const file = headlessFile(session);
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      writeReplacing(file, headlessText(plan, { agent: session.agent, project: projectFor(session) }));
      planPage ??= readFileSync(PLAN_PAGE, 'utf8');
      writeReplacing(headlessFile(session, 'html'), headlessPage(planPage, plan, session.agent));
      headlessWritten.set(session.sessionId, at);
    } catch (err) {
      log(`could not write the headless plan ${file}: ${(err as Error).message}`);
    }
  };
  store.on('event', (event: ServerEvent) => {
    if (event.type === 'snapshot') writeHeadless(event.session);
    // The list is sent again whenever a session is dropped or purged.
    if (event.type === 'sessions') for (const id of headlessWritten.keys()) if (!store.get(id)) headlessWritten.delete(id);
  });
  /** Where the user reviews the plan — on its page, or in a headless plan's
   *  file — as the end of "The user reviews it …". */
  const reviewedAt = (session: SessionState) =>
    store.get(session.sessionId)?.headless
      ? `in ${headlessFile(session)}, and as a page in ${headlessFile(session, 'html')}`
      : `at ${uiUrl(session.sessionId)}`;

  /** How a brief is rendered for a session: the same for the agent's tool
   *  and the page, so both read the same text. */
  store.reviewFor = (session) => projectFor(session).review;
  store.promptFor = (session) => ({ project: projectFor(session), ...binOf(session) });
  const briefOptions = (session: SessionState) => ({ agent: session.agent, project: projectFor(session), ...binOf(session) });

  /** What the review dialogs show beside the prompt: the defaults and the
   *  checks this repository has, so the user sees what the build will run. */
  const projectSummary = (project: ProjectConfig, point: 'design' | 'handoff') => ({
    file: project.file,
    config: configRows(project, point),
    review: project.review,
    checks: Object.fromEntries(HOOK_STAGES.map((stage) => [stage, project.hooks[stage].map((h) => h.name)])),
    errors: [...project.errors, ...project.warnings],
    planCheck: project.planCheck,
  });

  const residentIds = (): string[] => store.all().map((s) => s.sessionId);

  /** The session a route is about: there is nothing to answer for one the daemon does not know. */
  const sessionOr404 = (ctx: Ctx): SessionState => {
    const session = store.get(ctx.params['id'] ?? '');
    if (!session) throw new HttpError(404, 'unknown session');
    return session;
  };

  /** A look at the plan: there is nothing to see until one is published. */
  const planOr404 = (session: SessionState): Plan => {
    if (!session.plan) throw new HttpError(404, 'no plan yet');
    return session.plan;
  };

  /** The settings folders open pages read, each read again on one timer
   *  for the daemon — not once per page — so a fix reaches every page. */
  const settingsWatch = (() => {
    const dirs = new Map<string | null, number>();
    let timer: NodeJS.Timeout | null = null;
    return {
      add(dir: string | null): () => void {
        dirs.set(dir, (dirs.get(dir) ?? 0) + 1);
        if (!timer) {
          timer = setInterval(() => {
            for (const d of dirs.keys()) {
              config.get(d);
              // The repository's own config too: who reviews, for its pages.
              if (d) projectAt(d);
            }
          }, 25_000);
          timer.unref?.();
        }
        return () => {
          const n = (dirs.get(dir) ?? 1) - 1;
          if (n > 0) dirs.set(dir, n);
          else dirs.delete(dir);
          if (!dirs.size && timer) {
            clearInterval(timer);
            timer = null;
          }
        };
      },
    };
  })();

  /* --------------------------- UI bootstrap ------------------------ */

  /** A ticket for the live stream, which a browser opens without headers. */
  router.post('/api/events/ticket', (ctx) => json(ctx.res, 200, { ticket: issueTicket(streamTickets) }));
  /** A ticket for a link the CLI opens in a browser, where the token would be on a command line. */
  router.post('/api/login/ticket', (ctx) => json(ctx.res, 200, { ticket: issueTicket(loginTickets) }));
  /** A short code to type into the sign-in page on another device (`coplan url --code`). */
  router.post('/api/login/code', (ctx) => json(ctx.res, 200, { code: issueCode(), expiresInMinutes: CODE_MS / 60_000 }));
  /** Reached only with a login ticket, or the token itself (see `authorized`). */
  router.post('/api/login', (ctx) => json(ctx.res, 200, { token }));

  /* --------------------------- Sessions ---------------------------- */

  router.get('/api/sessions', (ctx) => json(ctx.res, 200, { sessions: store.summaries(), version: VERSION, user: proxyUser(ctx.req), proxy: Boolean(PROXY_HEADER) }));

  /** The session, and how its repository counts each plan-check rule, so
   *  the canvas marks the gaps the check would list — and not those it
   *  turns off. */
  router.get('/api/session/:id', (ctx) => {
    const session = sessionOr404(ctx);
    // What is wrong with the harness config it reads comes over the live
    // stream (`config-errors`), and again whenever that changes.
    const project = projectFor(session);
    json(ctx.res, 200, {
      session: forBrowser(session),
      planCheck: project.planCheck,
      // The repository's checks a task can skip, by stage (#54).
      projectChecks: { implement: project.hooks.implement.map((h) => h.name), review: project.hooks.review.map((h) => h.name) },
      // The review a task asks for where it does not say: the board shows
      // the tasks that wait on the user's.
      projectReview: project.review,
    });
  });

  router.delete('/api/session/:id', (ctx) => {
    json(ctx.res, 200, { deleted: store.purge(sessionOr404(ctx).sessionId) });
  });

  router.post('/api/session/:id/title', async (ctx) => {
    const session = sessionOr404(ctx);
    const body = await readJson<{ title?: string }>(ctx.req);
    const title = (body.title ?? '').trim().slice(0, MAX_TITLE_LENGTH);
    if (!title) {
      json(ctx.res, 400, { error: 'title required' });
      return;
    }
    store.update(session.sessionId, { title, titleLocked: true });
    json(ctx.res, 200, { title });
  });

  /**
   * The one write path the browser has. Every edit the user makes — typing in
   * a section, dragging a task, answering a question, leaving a comment — is
   * a batch of ops here, recorded in the change log as theirs. Nothing is sent
   * to Claude: it reads the log when the user tells it to in chat.
   */
  router.post('/api/session/:id/plan/ops', async (ctx) => {
    const session = sessionOr404(ctx);
    const body = await readJson<{ ops?: PlanOp[] }>(ctx.req);
    const ops = Array.isArray(body.ops) ? body.ops : [];
    if (ops.length > MAX_OPS) throw new HttpError(400, `At most ${MAX_OPS} edits per request.`);
    try {
      const { plan, changes } = store.applyOps(session.sessionId, ops, 'user');
      json(ctx.res, 200, { plan: forBrowser(plan), changes });
    } catch (err) {
      if (err instanceof PlanError) json(ctx.res, 400, { error: err.message });
      else throw err;
    }
  });

  /** The read-back as blocks, each naming its source, for the page's
   *  prompt viewer. A look, not a read: Claude's read position stays. */
  router.get('/api/session/:id/plan/readback', (ctx) => {
    const session = sessionOr404(ctx);
    const plan = planOr404(session);
    const blocks = planBlocks(plan, { url: uiUrl(session.sessionId), planCheck: projectFor(session).planCheck });
    json(ctx.res, 200, { text: blocksText(blocks), blocks, version: plan.version });
  });

  /**
   * One task's brief, exactly as harness_task_brief returns it — what each
   * implementer subagent is given — as blocks that name their sources. A
   * look, not a read: nothing about the plan or the session changes.
   */
  router.get('/api/session/:id/task/:taskId/brief', (ctx) => {
    const session = sessionOr404(ctx);
    const plan = planOr404(session);
    const task = plan.tasks.find((t) => t.id === ctx.params['taskId']);
    if (!task) throw new HttpError(404, `no task "${ctx.params['taskId'] ?? ''}"`);
    const blocks = briefBlocks(plan, task, briefOptions(session));
    json(ctx.res, 200, { text: joinBlocks(blocks), blocks, task: { id: task.id, title: task.title }, version: plan.version });
  });

  /**
   * The prompt Claude would be given if the plan were submitted now — for
   * the user to read before they do. Changes nothing.
   */
  router.post('/api/session/:id/plan/prompt', async (ctx) => {
    const session = sessionOr404(ctx);
    const body = await readJson<{ note?: unknown }>(ctx.req);
    const plan = planOr404(session);
    const note = cleanNote(body.note);
    const project = projectFor(session);
    const { prompt, trimmed, blocks } = buildPrompt(plan, {
      agent: session.agent,
      project,
      ...binOf(session),
      ...(note ? { note } : {}),
    });
    json(ctx.res, 200, {
      prompt,
      hash: promptHash(prompt),
      trimmed,
      blocks,
      version: plan.version,
      budget: PROMPT_BUDGET,
      maxNote: MAX_NOTE,
      project: projectSummary(project, 'handoff'),
    });
  });

  /**
   * The whole plan as Markdown, with no build instructions — for the user
   * to take into another tool. In any phase, signing nothing off: a look,
   * like the read-back, that changes nothing.
   */
  router.get('/api/session/:id/plan/export', (ctx) => {
    const session = sessionOr404(ctx);
    const plan = planOr404(session);
    const blocks = exportBlocks(plan, { project: projectFor(session) });
    json(ctx.res, 200, { text: blocksText(blocks), blocks, version: plan.version });
  });

  /** The prompt the agent would be given if the design were confirmed now. */
  router.post('/api/session/:id/plan/design/prompt', async (ctx) => {
    const session = sessionOr404(ctx);
    const body = await readJson<{ note?: unknown }>(ctx.req);
    const plan = planOr404(session);
    const note = cleanNote(body.note);
    const project = projectFor(session);
    const { prompt, trimmed, blocks } = designPrompt(plan, { agent: session.agent, project, ...binOf(session), ...(note ? { note } : {}) });
    json(ctx.res, 200, {
      prompt,
      hash: promptHash(prompt),
      trimmed,
      blocks,
      version: plan.version,
      budget: PROMPT_BUDGET,
      maxNote: MAX_NOTE,
      project: projectSummary(project, 'design'),
    });
  });

  /**
   * The user confirms the design. It is locked from here, and the agent gets
   * the ask for a task list with their next message in its chat (or, in
   * Cursor, when they paste it or its next harness_plan_read).
   */
  router.post('/api/session/:id/plan/design/confirm', async (ctx) => {
    const session = sessionOr404(ctx);
    const body = await readJson<{ note?: unknown; expect?: unknown; hash?: unknown }>(ctx.req);
    const note = cleanNote(body.note);
    const plan = store.confirmDesign(session.sessionId, {
      project: projectFor(session),
      ...binOf(session),
      ...(note ? { note } : {}),
      ...(typeof body.expect === 'number' ? { expect: body.expect } : {}),
      ...(typeof body.hash === 'string' ? { hash: body.hash } : {}),
    });
    log(`design confirmed for ${session.sessionId}`);
    json(ctx.res, 200, { plan: forBrowser(plan) });
  });

  /** Unlock a confirmed design. */
  router.post('/api/session/:id/plan/design/reopen', (ctx) => {
    const session = sessionOr404(ctx);
    json(ctx.res, 200, { plan: forBrowser(store.reopenDesign(session.sessionId)) });
  });

  /**
   * The request to revise the plan per the open comments, as the agent
   * would get it if it were sent now — for the user to read first (#67).
   * Changes nothing.
   */
  router.post('/api/session/:id/plan/revisions/prompt', async (ctx) => {
    const session = sessionOr404(ctx);
    const body = await readJson<{ note?: unknown }>(ctx.req);
    const plan = planOr404(session);
    const note = cleanNote(body.note);
    const { prompt, trimmed, blocks, threadIds } = revisionPrompt(plan, note ? { note } : {});
    json(ctx.res, 200, { prompt, hash: promptHash(prompt), trimmed, blocks, threadIds, version: plan.version, budget: PROMPT_BUDGET, maxNote: MAX_NOTE });
  });

  /**
   * Queue the request. It reaches the agent with the user's next message
   * in its chat (or, in Cursor, when they paste it or its next
   * harness_plan_read), once: Coplan never starts a turn itself.
   */
  router.post('/api/session/:id/plan/revisions', async (ctx) => {
    const session = sessionOr404(ctx);
    const body = await readJson<{ note?: unknown; expect?: unknown; hash?: unknown }>(ctx.req);
    const note = cleanNote(body.note);
    const plan = store.queueRevision(session.sessionId, {
      ...(note ? { note } : {}),
      ...(typeof body.expect === 'number' ? { expect: body.expect } : {}),
      ...(typeof body.hash === 'string' ? { hash: body.hash } : {}),
    });
    log(`revision request queued for ${session.sessionId}`);
    json(ctx.res, 200, { plan: forBrowser(plan) });
  });

  /** Take back a revision request not yet sent. */
  router.post('/api/session/:id/plan/revisions/withdraw', (ctx) => {
    const session = sessionOr404(ctx);
    json(ctx.res, 200, { plan: forBrowser(store.withdrawRevision(session.sessionId)) });
  });

  /**
   * The user signs the plan off. It is locked from here: Claude gets the
   * prompt they previewed with their next message in its chat, and the page
   * follows the build on the task board.
   */
  router.post('/api/session/:id/plan/submit', async (ctx) => {
    const session = sessionOr404(ctx);
    const body = await readJson<{ note?: unknown; target?: unknown; expect?: unknown; hash?: unknown }>(ctx.req);
    // A plan is built by the harness this session hands it to: exporting it is Export plan, not a submit.
    if (body.target !== undefined && body.target !== 'session') throw new HttpError(400, 'A plan is submitted to this session: leave `target` out.');
    const note = cleanNote(body.note);
    const project = projectFor(session);
    const plan = store.submit(session.sessionId, {
      project,
      ...binOf(session),
      ...(note ? { note } : {}),
      ...(typeof body.expect === 'number' ? { expect: body.expect } : {}),
      ...(typeof body.hash === 'string' ? { hash: body.hash } : {}),
    });
    log(`plan submitted for ${session.sessionId}`);
    json(ctx.res, 200, { plan: forBrowser(plan) });
  });

  /** Unlock a submitted plan, so it can be changed again. */
  router.post('/api/session/:id/plan/reopen', (ctx) => {
    const session = sessionOr404(ctx);
    json(ctx.res, 200, { plan: forBrowser(store.reopen(session.sessionId)) });
  });

  /* --------------------------- Maintenance ------------------------- */

  router.get('/api/storage', (ctx) => {
    json(ctx.res, 200, { report: scanStorage({ liveSessionIds: residentIds() }) });
  });

  router.get('/api/pins', (ctx) => {
    json(ctx.res, 200, { pinned: readPins() });
  });

  router.post('/api/pins', async (ctx) => {
    const body = await readJson<{ pinned?: unknown }>(ctx.req);
    if (!Array.isArray(body.pinned) || body.pinned.some((x) => typeof x !== 'string')) {
      throw new HttpError(400, '`pinned` must be a list of session ids.');
    }
    json(ctx.res, 200, { pinned: writePins(body.pinned as string[]) });
  });

  router.post('/api/storage/clean', async (ctx) => {
    const body = await readJson<{ groups?: CleanupGroupId[]; dryRun?: boolean }>(ctx.req);
    // Named, every time: no groups would mean all of them — session history
    // included — and that is never a default.
    const known = new Set<string>(CLEANUP_GROUPS);
    if (!Array.isArray(body.groups) || !body.groups.length || body.groups.some((g) => !known.has(g))) {
      throw new HttpError(400, `Name the groups to clean: ${[...known].join(', ')}.`);
    }
    const result = cleanStorage({
      liveSessionIds: residentIds(),
      groups: body.groups,
      ...(body.dryRun ? { dryRun: true } : {}),
    });
    if (!result.dryRun && result.removed) log(`housekeeping removed ${result.removed} item(s), ${result.freedBytes} bytes`);
    json(ctx.res, 200, { result, report: scanStorage({ liveSessionIds: residentIds() }) });
  });

  /**
   * Restart — from `entry` when the caller names its own build. The Claude
   * Code, Codex and Cursor installs share one daemon: restarting from the
   * plugin that was just updated must run that plugin's code, not this
   * daemon's older copy.
   */
  router.post('/api/daemon/restart', async (ctx) => {
    const body = await readJson<{ entry?: unknown }>(ctx.req);
    const entry = body.entry === undefined ? undefined : daemonEntry(body.entry);
    if (body.entry !== undefined && !entry) throw new HttpError(400, '`entry` is not a Coplan daemon build (…/dist/daemon/main.js).');
    const started = lifecycle.restart(entry ?? undefined);
    json(ctx.res, started ? 200 : 409, {
      restarting: started,
      port: readLiveLock()?.port ?? null,
      ...(started ? {} : { error: SELF_HOSTED ? 'a self-hosted daemon restarts with its container' : 'already shutting down' }),
    });
  });

  /* --------------------------- SSE --------------------------------- */

  router.get('/api/events', (ctx) => {
    const { res } = ctx;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(': connected\n\n');
    clients.count++;

    // Who reviews, as last sent with a snapshot: sent again when a read of
    // the repository's config finds it changed (reviewChanges).
    let reviewSent: ReviewMode | undefined;
    const send = (event: ServerEvent) => {
      // A tab that stopped reading (a laptop asleep with the socket open)
      // would buffer a whole plan per edit without end. Past a megabyte it
      // is let go: it opens the stream again, and a snapshot catches it up.
      if (res.writableLength > SSE_BUFFER_LIMIT) {
        res.destroy();
        return;
      }
      // A plan comes with who reviews where it does not say, as the
      // repository says it now: the board judges it as the daemon does from
      // the moment it lands (the agent's report that puts a task in review
      // is a snapshot too).
      if (event.type === 'snapshot') {
        reviewSent = projectFor(event.session).review;
        event = { ...event, projectReview: reviewSent };
      }
      res.write(`data: ${JSON.stringify(forBrowser(event))}\n\n`);
    };
    send({ type: 'sessions', sessions: store.summaries() });
    const focus = ctx.url.searchParams.get('session');
    const focused = focus ? store.get(focus) : undefined;
    if (focused) send({ type: 'snapshot', session: focused });
    // Its saves failing since before this page opened: said once, to
    // whoever listened then (the log, or another page), so said again here.
    const failing = focused ? store.saveFailure(focused.sessionId) : undefined;
    if (focused && failing) send({ type: 'persist-error', sessionId: focused.sessionId, message: failing });
    // The settings this page's session reads — the global file and its
    // repository's — as they are now: read when it opens, then sent again
    // whenever a read finds them changed. One timer for the daemon reads
    // every open page's folder again (settingsWatch), so a fix is seen even
    // while nothing else is going on. A page that asked for a session the
    // daemon does not hold yet (just restarted, still loading it) watches
    // the global file until the session arrives, then its repository's too.
    let shownErrors: string | null = null;
    let settingsDir: string | null | undefined;
    let stopSettings = () => {};
    const watchSettings = (dir: string | null) => {
      if (dir === settingsDir) return;
      stopSettings();
      settingsDir = dir;
      const files = [globalConfigFile(paths.configDir()), ...(dir ? [projectHarnessFile(dir)] : [])].map(homeRelative);
      const sendSettings = (errors: string[]) => {
        const shown = errors.map(homeRelative);
        const key = `${files.join('\n')}\0${shown.join('\n')}`;
        if (key === shownErrors) return;
        shownErrors = key;
        send({ type: 'config-errors', errors: shown, files });
      };
      sendSettings(config.errors(dir));
      const unsubscribe = config.subscribe(dir, () => {
        try {
          sendSettings(config.held(dir));
        } catch {
          /* cleanup below fires */
        }
      });
      const unwatchSettings = settingsWatch.add(dir);
      stopSettings = () => {
        unsubscribe();
        unwatchSettings();
      };
    };
    watchSettings(focused ? (focused.repoRoot ?? focused.cwd) : null);

    // Only the session this page shows. The page reconnects with a new
    // `session` when the user switches, so nothing it needs is filtered out,
    // and a busy session elsewhere no longer streams its whole plan to every
    // open tab on each keystroke.
    const listener = (event: ServerEvent) => {
      if (event.type === 'snapshot' && event.session.sessionId !== focus) return;
      try {
        if (event.type === 'snapshot') watchSettings(event.session.repoRoot ?? event.session.cwd);
        send(event);
      } catch {
        /* cleanup below fires */
      }
    };
    store.on('event', listener);
    // The repository's review mode changed (an edit, found by a call or the
    // settings timer): it reaches the page with its plan.
    const reviewChanged = (root: string, review: ReviewMode) => {
      const shown = focus ? store.get(focus) : undefined;
      if (!shown || reviewSent === undefined || review === reviewSent || (shown.repoRoot ?? shown.cwd) !== root) return;
      try {
        send({ type: 'snapshot', session: shown });
      } catch {
        /* cleanup below fires */
      }
    };
    reviewChanges.add(reviewChanged);
    const heartbeat = setInterval(() => {
      try {
        send({ type: 'ping', ts: Date.now() });
      } catch {
        /* ignore */
      }
    }, 25_000);
    heartbeat.unref?.();

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clients.count = Math.max(0, clients.count - 1);
      clearInterval(heartbeat);
      store.off('event', listener);
      reviewChanges.delete(reviewChanged);
      stopSettings();
    };
    ctx.req.on('close', cleanup);
    ctx.req.on('error', cleanup);
  });

  /* --------------------------- Hook ingest ------------------------- */

  /**
   * Opening Claude for the user, when they asked for that. The daemon runs on
   * the same machine as the session, so for a local session with Remote
   * Control this brings the desktop app up on the question; a cloud
   * session's daemon is in the cloud and has no screen to open anything on.
   */
  const openClaude = (session: SessionState) => {
    if (!session.link || session.link.via === 'cloud') return;
    if (!configFor(session).openClaudeOnQuestion) return;
    openInBrowser(session.link.app);
  };

  router.post('/hook/:event', async (ctx) => {
    const raw = ctx.params['event'] ?? '';
    const header = (name: string) => {
      const value = ctx.req.headers[name];
      return typeof value === 'string' ? value : null;
    };
    // The relay says which agent the hook came from; Claude Code when it
    // does not (an older relay, or the doctor).
    let agent = parseAgent(header('x-harness-agent'));
    let output: HookOutput = HOOK_NOOP;
    // A prompt this hook hands over, so it can be taken back if the answer
    // never reaches the agent.
    let handed: { id: string; prior: Plan; version: number } | null = null;
    // Listened for from the start: the relay may give up while the hook is
    // still being handled, and a 'close' already past cannot be heard later.
    const takeBack = (): boolean => {
      if (!handed || ctx.res.writableFinished) return false;
      const { id, prior, version } = handed;
      handed = null;
      if (!store.undeliver(id, prior, version)) return false;
      log(`prompt for ${id} did not reach the agent; kept to deliver again`);
      return true;
    };
    ctx.res.once('close', takeBack);
    try {
      const body = await readJson<Record<string, unknown>>(ctx.req);
      agent = hookAgent(agent, body);
      const { event, input } = readAgentHook(agent, raw, body);
      const session = typeof input.session_id === 'string' ? store.get(input.session_id) : undefined;
      // What is queued for the agent, and the plan as it was, to restore.
      const waiting = session ? [store.pending(session.sessionId)?.prompt, store.pendingRevision(session.sessionId)?.prompt].filter((p): p is string => Boolean(p)) : [];
      const prior = session?.plan && waiting.length ? session.plan : null;
      if (event) {
        output = await ingestHook(event, input, {
          store,
          agent,
          config: session ? configFor(session) : config.get(),
          env: agent !== 'claude' ? {} : {
            remoteSessionId: header('x-harness-remote-session'),
            remoteSdkUrl: header('x-harness-remote-sdk'),
            bridgeSessionId: header('x-harness-bridge-session'),
            entrypoint: header('x-harness-entrypoint'),
          },
          client: { machine: cleanClient(header('x-harness-machine')), bin: cleanClient(header('x-harness-bin')) },
          onWaiting: openClaude,
        });
      }
      const after = session ? store.get(session.sessionId)?.plan : undefined;
      // Only when this answer is what carries the prompt. One the user pasted
      // into their message (in any agent; in Cursor, the only way) reached
      // the agent whatever becomes of the answer. A request still queued
      // behind it (one prompt to a message) is restored with it as it was.
      const carried = output.hookSpecificOutput?.additionalContext ?? '';
      if (prior && after && waiting.some((p) => carried.includes(p))) {
        handed = { id: session!.sessionId, prior, version: after.version };
      }
    } catch (err) {
      // A hook must never break the session it is attached to.
      log(`hook ${agent}/${raw} failed: ${(err as Error)?.message}`);
      output = HOOK_NOOP;
    }
    // The relay gave up (its curl timed out) or the connection dropped before
    // the answer was out: the agent never got the prompt. Taken back, so the
    // next hook — or harness_plan_read — hands it over, and the answer says
    // nothing. A daemon too busy to answer in time cannot see the closed
    // connection yet (the close is still queued behind this request), so the
    // relay says when its curl gives up: in whole seconds of the same clock,
    // rounded down, so the true moment is at or after it. Erring early only
    // keeps a prompt for the next message; erring late would lose it.
    const deadline = Number(header('x-harness-deadline'));
    const gone = ctx.res.destroyed || ctx.req.socket.destroyed;
    const late = deadline > 0 && Date.now() / 1000 > deadline - 0.25;
    if ((gone || late) && takeBack()) output = HOOK_NOOP;
    if (!ctx.res.writableEnded) json(ctx.res, 200, writeAgentOutput(agent, raw, output));
  });

  /* --------------------------- MCP bridge -------------------------- */

  const resolveSession = (ctx: Ctx, body: { sessionId?: string; cwd?: string; pid?: number; machine?: string; projectConfig?: unknown }) => {
    const headerId = ctx.req.headers['x-harness-session'];
    const id = body.sessionId ?? (typeof headerId === 'string' && headerId ? headerId : undefined);
    const agentHeader = ctx.req.headers['x-harness-agent'];
    const agent = parseAgent(typeof agentHeader === 'string' ? agentHeader : undefined);
    // Who a server may really be. One that says Claude may be Cursor running
    // the Claude Code plugin's config; it is never Codex, and its calls never
    // reach a Codex thread.
    const mayBe: AgentKind[] = agent === 'claude' ? ['claude', 'cursor'] : [agent];
    const byPid = (pid: number) => mayBe.map((a) => store.findByPid(pid, a, body.machine)).find(Boolean) ?? null;
    let session: SessionState | null = null;
    if (id) session = store.ensure(id, body.cwd, agent);
    else if (agent === 'claude') {
      // One `claude` process is one session, so its pid names it; else its
      // folder, a Claude session first, then a Cursor chat.
      if (body.pid) session = byPid(body.pid);
      for (const a of mayBe) if (!session && body.cwd) session = store.findByCwd(body.cwd, a, body.machine) ?? null;
    } else {
      // One Cursor process serves every chat in every window, and one Codex
      // app every thread: the folder says more than the pid. In that folder,
      // the chat that was active last is the one calling.
      if (body.cwd) session = store.findByCwd(body.cwd, agent, body.machine) ?? null;
      if (!session && body.pid) session = byPid(body.pid);
    }
    if (!session) return null;
    // The process stands for the session only where it may be that session's:
    // otherwise its exit would end a session it never was.
    if (body.pid && mayBe.includes(session.agent) && session.claudePid !== body.pid) store.update(session.sessionId, { claudePid: body.pid });
    // A remote client's repository config, sent with its calls (src/mcp/main.ts).
    if (session.machine && typeof body.projectConfig === 'string' && body.projectConfig.length <= MAX_SENT_CONFIG && body.projectConfig !== session.projectConfig) {
      store.update(session.sessionId, { projectConfig: body.projectConfig });
    }
    return store.get(session.sessionId) ?? session;
  };

  /**
   * `harness_task_update`: a status, a stage (implement, review, refine), the checks
   * run, a verdict — recorded as reported, for the board to show, and
   * answered with what it means for the build. Only what would make the
   * board contradict itself is refused: a task done or started while it
   * still waits on another, progress set on a parent (#62).
   */
  const updateTask = async (session: SessionState, body: Record<string, unknown>): Promise<string> => {
    const git = await taskGit(session, body);
    return updateTaskNow(store.get(session.sessionId) ?? session, body, git);
  };

  /** Where a task is built: the working tree its branch is checked out in
   *  (a worktree of its own), else the session's. */
  const builtIn = async (session: SessionState, plan: Plan, task: Task): Promise<string> => {
    const root = session.repoRoot ?? session.cwd;
    const branch = effectiveBranch(plan, task);
    return (branch && (await worktreeOf(root, branch))) || root;
  };

  /**
   * What git says about a task, read before its update is recorded: the
   * commit it begins at, when it is starting — its change is everything
   * since, which its targeted checks run over.
   */
  const taskGit = async (session: SessionState, body: Record<string, unknown>): Promise<{ startCommit?: string }> => {
    const plan = session.plan;
    const task = plan?.tasks.find((t) => t.id === String(body['task_id'] ?? ''));
    if (!plan || !task) return {};
    const status = body['status'];
    if (!task.startCommit && (status === 'in_progress' || (typeof body['stage'] === 'string' && status !== 'done' && status !== 'blocked'))) {
      // A remote client's repository is on its machine: it reads its own HEAD and sends it.
      const sent = typeof body['head'] === 'string' && /^[0-9a-f]{7,64}$/.test(body['head']) ? body['head'] : undefined;
      const head = session.machine ? sent : await headCommit(await builtIn(session, plan, task));
      if (head) return { startCommit: head };
    }
    return {};
  };

  const updateTaskNow = (session: SessionState, body: Record<string, unknown>, git: { startCommit?: string }): string => {
    const before = session.plan;
    const taskId = String(body['task_id'] ?? '');
    if (!before) throw new PlanError(`No task "${taskId}": there is no plan yet. Publish one with harness_plan_publish.`);
    const task = before.tasks.find((t) => t.id === taskId);
    if (!task) throw new PlanError(`No task "${taskId}".`);
    const status = typeof body['status'] === 'string' && body['status'] ? (body['status'] as TaskStatus) : undefined;
    const stage = typeof body['stage'] === 'string' && body['stage'] ? body['stage'] : undefined;
    if (stage !== undefined && !validStage(stage)) throw new PlanError(`"${stage}" is not a stage: implement, review or refine.`);
    // Every check reported must be whole: a malformed one dropped quietly
    // would erase the failure it was meant to report.
    const rawChecks = body['checks'];
    const cleaned = rawChecks === undefined ? undefined : cleanChecks(rawChecks);
    if (rawChecks !== undefined && (!cleaned || cleaned.length !== Math.min((rawChecks as unknown[]).length, 40))) {
      throw new PlanError('`checks` is a list of {name, ok, note?}, with `ok` true or false.');
    }
    const checks = cleaned?.length ? cleaned : undefined;
    const note = typeof body['note'] === 'string' ? body['note'] : undefined;
    const verdict = body['verdict'] === undefined ? undefined : body['verdict'] === 'pass' || body['verdict'] === 'changes' ? (body['verdict'] as 'pass' | 'changes') : null;
    if (verdict === null) throw new PlanError('`verdict` is "pass" or "changes".');
    const summary = typeof body['summary'] === 'string' ? body['summary'] : undefined;
    // A verdict is the outcome of a review, so it is given while the task is in
    // one — not from refine, after it asked for changes, to close the round.
    if (verdict && !(task.status === 'in_progress' && task.stage === 'review') && stage !== 'review') {
      throw new PlanError(`A verdict is given in review: "${task.title}" is not in review now. Report stage "review" (a new round) and give the verdict there.`);
    }
    if (!status && !stage && !checks && !verdict && note === undefined) {
      throw new PlanError('Say what changed: a status, a stage, checks, a verdict or a note.');
    }
    const approved = body['user_approved'] === true;
    if (approved && !note?.trim()) {
      throw new PlanError('`user_approved` needs a `note` saying what the user told you in chat.');
    }
    // Dropping work is a decision someone will want the reason for.
    if (status === 'dropped' && !note?.trim()) {
      throw new PlanError(`Dropping "${task.title}" needs a \`note\`: why it is no longer needed (and who said so).`);
    }

    // A parent's progress is its subtasks': a status set on it would say
    // something the board never shows.
    if ((status || stage || checks) && hasSubtasks(before, task.id)) {
      throw new PlanError(
        `"${task.title}" has subtasks, so its progress is theirs: report on each subtask instead (harness_task_next lists them).`,
      );
    }

    // Starting includes resuming a task that was blocked before it began.
    // Picking a dropped task back up is starting it, with every check that brings.
    const idle = task.status === 'todo' || task.status === 'blocked' || task.status === 'dropped';
    const starting = idle && (status === 'in_progress' || (stage !== undefined && status !== 'done' && status !== 'blocked'));
    const waits = waitingOn(before, task);
    const waitWords = () => waits.map((t) => `${t.id} "${t.title}" (${t.status.replace('_', ' ')})`).join(', ');
    if ((starting || (status === 'done' && task.status !== 'done')) && waits.length) {
      throw new PlanError(
        `"${task.title}" cannot ${status === 'done' ? 'be done' : 'start'} yet: it waits on ${waitWords()}. ` +
          'Start a task that is ready instead — harness_task_next lists them. If the dependency is wrong, change it with ' +
          'harness_plan_edit {ops: [{op: "upsert_task", id, dependsOn: [...]}]} and tell the user why.',
      );
    }
    const readyBefore = new Set(readyTasks(before).map((t) => t.id));
    const progress: PlanOp = {
      op: 'upsert_task',
      id: taskId,
      ...(status ? { status } : {}),
      ...(stage ? { stage: stage as NonNullable<ReturnType<typeof validStage>> } : {}),
      ...(checks ? { checks } : {}),
      ...(git.startCommit ? { startCommit: git.startCommit } : {}),
      ...(note !== undefined ? { note: approved ? `${note} (approved by the user)` : note } : {}),
    };
    const review: PlanOp[] = verdict
      ? [{ op: 'review_task', id: taskId, verdict, ...(summary ? { summary } : {}), ...(approved ? { userApproved: true } : {}) }]
      : [];
    // The verdict belongs to the review the task is in: after a move into
    // review, before anything that takes it out (another stage, done).
    const { stage: _, ...rest } = progress;
    const ops: PlanOp[] = !review.length ? [progress] : stage === 'review' ? [{ op: 'upsert_task', id: taskId, stage: 'review' }, ...review, rest] : [...review, progress];
    let applied: ReturnType<typeof store.applyOps>;
    try {
      applied = store.applyOps(session.sessionId, ops, 'claude', { tracking: true, review: projectFor(session).review });
    } catch (err) {
      if (err instanceof PlanError) throw new PlanError(err.message.replace(/^Edit \d+ \([^)]*\): /, ''));
      throw err;
    }
    const { plan, changes } = applied;
    const now = plan.tasks.find((t) => t.id === taskId)!;
    const out: string[] = [];
    const state = now.status === 'in_progress' && now.stage ? stageWords(now) : now.status.replace('_', ' ');
    out.push(`[cc-harness] "${now.title}" is ${state}.${changes.length ? '' : ' (It already was.)'}`);
    // Its checks are targeted to its change from here: say how to run them.
    if (starting && now.startCommit) {
      out.push(
        `Its checks run for what it changes, from this commit on: \`${binOf(session).bin ? `"${binOf(session).bin}"` : 'coplan'} check implement --since ${now.startCommit.slice(0, 12)}${skipArg(effectiveChecks(plan, now))}\` ` +
          '(then `review`), run where it is built.',
      );
    }
    if (starting && !plan.submission) {
      out.push(
        'The plan has not been submitted. If the user told you to build it, record that with harness_plan_advance ' +
          '{to: "build", user_said: "<their words>"}: it locks the plan as a submit does, and the board follows the build.',
      );
    }
    if (checks?.length) {
      const failed = checks.filter((c) => !c.ok);
      out.push(
        failed.length
          ? `Checks: ${failed.length} failed (${failed.map((c) => c.name).join(', ')}).`
          : `Checks: all ${checks.length} passed.`,
      );
    }
    // The tasks that wait on this one: what dropping or reopening it means
    // for them is worth saying out loud.
    const waiting = dependents(plan, now);
    // Those that went ahead on its finished work, when it is finished no
    // more: taken up again (by stage alone too, or from a drop made while it
    // was done: wasDone), or dropped.
    const finishedBefore = wasFinished(task) && !(task.status === 'dropped' && now.status === 'dropped');
    const noLongerFinished = finishedBefore && now.status !== 'done' && changes.length > 0;
    const built = noLongerFinished ? waiting.filter((t) => t.status === 'in_progress' || t.status === 'blocked' || t.status === 'done') : [];
    if (built.length) {
      out.push(
        `${built.map((t) => `${t.id} "${t.title}" (${t.status.replace('_', ' ')})`).join(', ')} already went ahead on this task's work: ` +
          (now.status === 'dropped' ? 'check they still hold without it, and tell the user.' : 'check they still hold once it changes.'),
      );
    }
    // Those still to build on it (one done already is not waiting).
    const unbuilt = waiting.filter((t) => !built.includes(t) && t.status !== 'done');
    if (status === 'dropped' && changes.length && unbuilt.length) {
      out.push(
        `${unbuilt.map((t) => `${t.id} "${t.title}"`).join(', ')} waited on it and no longer do${unbuilt.length === 1 ? 'es' : ''}: ` +
          'check they do not need its work, and tell the user.',
      );
    }
    if ((status === 'done' || status === 'dropped') && changes.length) {
      if (['finalizing', 'landing', 'built'].includes(planPhase(plan))) {
        out.push('That was the last task. Finish the build — final checks, pull requests, then the report; harness_task_next says how.');
      } else {
        const fresh = readyTasks(plan).filter((t) => !readyBefore.has(t.id));
        if (fresh.length) out.push(`Now ready: ${fresh.map((t) => `${t.id} "${t.title}"`).join(', ')}.`);
        const ready = readyTasks(plan);
        if (!fresh.length && ready.length) out.push(`Ready to start: ${ready.slice(0, 6).map((t) => t.id).join(', ')}${ready.length > 6 ? ', …' : ''}.`);
        if (!ready.length) out.push('Nothing else is ready yet — harness_task_next says what the rest wait on.');
      }
    }
    const areas = unreadAreas(plan);
    if (areas.length) out.push(`The user has changed ${areas.join(', ')} since you last read the plan — call harness_plan_read.`);
    return out.join(' ');
  };

  /**
   * `harness_plan_advance`: the user said in chat to go ahead — make the
   * task list, or build it — and the agent signs off for them, quoting
   * what they said. The same sign-off the page makes: the prompt is built
   * here, from the plan as the daemon holds it, with what the user last
   * chose in the Submit dialog or else the repository's defaults, and the
   * plan locks as it would. The prompt is the tool's answer, so it is
   * handed over now, never again with the next message (#65).
   */
  const advancePlan = (session: SessionState, body: Record<string, unknown>): string => {
    const id = session.sessionId;
    const to = body['to'];
    if (to !== 'tasks' && to !== 'build') {
      throw new PlanError('`to` is "tasks" (the user confirmed the design: make the task list) or "build" (the user said to build it).');
    }
    const raw = body['user_said'];
    const said = cleanUserSaid(raw);
    if (!said) {
      throw new PlanError(
        '`user_said` needs what the user told you in chat that means go ahead, in their words. Advance the plan only on ' +
          "the user's word: if they have not said so, tell them it is ready and carry on when they do.",
      );
    }
    if (typeof raw === 'string' && raw.trim().length > MAX_USER_SAID) {
      throw new PlanError(`\`user_said\` is the user's words, at most ${MAX_USER_SAID} characters: quote the part that says to go ahead.`);
    }
    const plan = session.plan;
    if (!plan) throw new PlanError('There is no plan yet. Publish one with harness_plan_publish.');
    const project = projectFor(session);
    const bin = binOf(session);
    const quote = said.length > 200 ? `${said.slice(0, 199).trimEnd()}…` : said;
    let lead: string;
    if (to === 'tasks') {
      if (plan.submission) throw new PlanError('The plan is already submitted: there is no design left to confirm. harness_task_next says what to build.');
      if (plan.design) throw new PlanError('The design is already confirmed: make the task list with harness_tasks_publish.');
      store.confirmDesign(id, { project, agent: session.agent, userSaid: said, ...bin });
      log(`design confirmed from chat for ${id}`);
      lead =
        `[cc-harness] Confirmed the design from chat, on the user's word ("${quote}"). It is locked now, as a confirm ` +
        "in Coplan locks it, and the page says it was confirmed in chat. Make the task list as the prompt below says — it is the one Coplan's Confirm would have sent:";
    } else {
      if (plan.submission) {
        throw new PlanError(
          planPhase(plan) === 'submitted'
            ? 'The plan is already submitted: call harness_plan_read for its build prompt.'
            : 'The plan is already submitted: build it — harness_task_next says what is ready.',
        );
      }
      store.submit(id, { project, agent: session.agent, userSaid: said, ...bin });
      log(`plan submitted from chat for ${id}`);
      lead =
        `[cc-harness] Submitted the plan from chat, on the user's word ("${quote}"). It is locked now, as a submit in ` +
        "Coplan locks it, and the page says it was submitted in chat. Build it now, as the handoff below says — it is the one Coplan's Submit would have sent:";
    }
    const handed = store.deliver(id);
    const later = store.get(id)?.plan;
    const prompt = handed?.prompt ?? (to === 'tasks' ? later?.design?.prompt : later?.submission?.prompt) ?? '';
    const notice = later ? unreadNotice(later) : null;
    revealUi(session);
    return [lead, prompt, notice ?? ''].filter(Boolean).join('\n\n');
  };

  /**
   * One session, many plans. The session's own plan is its own state; each
   * named one is a plan-only state (`ownerId`) beside it, so everything that
   * works on a plan works on it unchanged. Only a publish starts one.
   */
  const planId = (owner: SessionState, name: unknown): string | null => {
    if (name === undefined || name === null || name === '') return null;
    const slug = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
    if (!slug) throw new PlanError('A plan name needs letters or digits, e.g. "auth".');
    return `${owner.sessionId}~${slug}`;
  };

  const planOf = (owner: SessionState, name: unknown, create: boolean): SessionState => {
    const id = planId(owner, name);
    if (!id) return owner;
    let found = store.get(id);
    if (!found && create) {
      found = store.ensure(id, owner.cwd, owner.agent);
      store.update(id, { ownerId: owner.sessionId, hookedAt: Date.now(), ...(owner.headless ? { headless: true } : {}) });
      found = store.get(id)!;
    }
    if (!found) throw new PlanError(`No plan named "${String(name)}". Start it with harness_plan_publish {plan: "${String(name)}", …}; harness_plans lists the plans.`);
    return found;
  };

  /** Every plan the session keeps: its own first, then the named ones. */
  const plansOf = (owner: SessionState): { name: string; state: SessionState }[] => [
    ...(owner.plan ? [{ name: '(own)', state: owner }] : []),
    ...store
      .all()
      .filter((s) => s.ownerId === owner.sessionId && s.plan)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((state) => ({ name: state.sessionId.slice(owner.sessionId.length + 1), state })),
  ];

  const plansOverview = (owner: SessionState): string => {
    const rows = plansOf(owner);
    if (!rows.length) return '[cc-harness] No plans yet. Publish one with harness_plan_publish (add `plan: "<name>"` to keep several).';
    return (
      `[cc-harness] ${rows.length} plan(s). Pass \`plan\` to the tools to work on one; "(own)" is the one with no name.\n\n` +
      rows
        .map(({ name, state }) => {
          const plan = state.plan!;
          const c = countTasks(plan);
          const ready = readyTasks(plan).map((t) => t.id);
          const live = plan.tasks.filter((t) => t.status === 'in_progress').map((t) => `${t.id}${t.stage ? ` (${t.stage})` : ''}`);
          const stuck = plan.tasks.filter((t) => t.status === 'blocked').map((t) => t.id);
          return (
            `- ${name}: "${plan.title}", ${planPhase(plan)}, ${c.done}/${c.total} done` +
            (live.length ? `; in progress: ${live.join(', ')}` : '') +
            (stuck.length ? `; blocked: ${stuck.join(', ')}` : '') +
            (ready.length ? `; ready: ${ready.join(', ')}` : '') +
            ` — ${uiUrl(state.sessionId)}`
          );
        })
        .join('\n')
    );
  };

  /** harness_task_report: each report as harness_task_update, one refused never stopping the rest. */
  const reportTasks = async (owner: SessionState, body: Record<string, unknown>): Promise<string> => {
    const reports = Array.isArray(body['reports']) ? (body['reports'] as Record<string, unknown>[]) : [];
    if (!reports.length) throw new PlanError('`reports` is a list of {plan?, task_id, status?, stage?, note?, …}.');
    if (reports.length > 50) throw new PlanError('At most 50 reports per call; split them.');
    const lines: string[] = [];
    for (const report of reports) {
      const label = `${report?.['plan'] ? `${String(report['plan'])}/` : ''}${String(report?.['task_id'] ?? '?')}`;
      try {
        const target = planOf(owner, report?.['plan'], false);
        lines.push(`- ${label}: ${(await updateTask(target, report)).replace(/^\[cc-harness\]\s*/, '').split('\n')[0]}`);
      } catch (err) {
        if (!(err instanceof PlanError)) throw err;
        lines.push(`- ${label}: REFUSED — ${err.message.replace(/^\[cc-harness\]\s*/, '')}`);
      }
    }
    return `[cc-harness] Recorded ${reports.length} report(s):\n${lines.join('\n')}\n\nharness_plans shows what is ready next.`;
  };

  router.post('/mcp/:tool', async (ctx) => {
    let body = await readJson<Record<string, unknown>>(ctx.req);
    // A proposal rides harness_plan_edit as {op: "propose", title, reason, ops}: it is answered as the proposal it is.
    let tool = ctx.params['tool'];
    const sent = Array.isArray(body['ops']) ? (body['ops'] as PlanOp[]) : [];
    if (tool === 'edit' && sent.some((o) => o?.op === 'propose')) {
      if (sent.length !== 1) {
        json(ctx.res, 200, { ok: false, text: '[cc-harness] Send a proposal on its own: {ops: [{op: "propose", title, reason, ops: […]}]}.' });
        return;
      }
      body = { ...(sent[0] as unknown as Record<string, unknown>), sessionId: body['sessionId'], cwd: body['cwd'], pid: body['pid'] };
      tool = 'propose';
    }
    const session = resolveSession(ctx, body as { sessionId?: string; cwd?: string; pid?: number; machine?: string; projectConfig?: unknown });
    if (!session) {
      const agentHeader = ctx.req.headers['x-harness-agent'];
      json(ctx.res, 200, {
        ok: false,
        text: `[cc-harness] No session is registered yet. ${HOOKS_HINT[parseAgent(typeof agentHeader === 'string' ? agentHeader : undefined)]}`,
      });
      return;
    }
    const owner = session;
    // An agent calling Coplan's tools is using Coplan, however it got there
    // (a channel poll is the plugin asking, not the agent).
    if (tool !== 'channel_pull') store.engage(owner.sessionId);
    const reply = (ok: boolean, message: string) => json(ctx.res, 200, { ok, text: message });

    try {
      if (tool === 'plans') return reply(true, plansOverview(owner));
      if (tool === 'report') return reply(true, await reportTasks(owner, body));
      const session = planOf(owner, body['plan'], tool === 'publish' || tool === 'import');
      const id = session.sessionId;
      const url = uiUrl(id);
      switch (tool) {
        case 'publish': {
          const { plan } = store.publishPlan(id, body as unknown as PlanInput);
          // Sticky: said once, on the first publish, it holds for the session.
          if (typeof body['headless'] === 'boolean') {
            store.mutate(id, (s) => {
              if (body['headless']) s.headless = true;
              else delete s.headless;
            });
          }
          revealUi(session);
          const headless = Boolean(store.get(id)?.headless);
          reply(
            true,
            `[cc-harness] Published "${plan.title}" (revision ${plan.revision}). The user reviews it ${reviewedAt(session)}\n` +
              (headless
                ? 'Headless: they cannot reach Coplan\'s page. Both files are the plan, with its diagrams and task list drawn, ' +
                  'rewritten whenever it changes. If you can publish an Artifact, publish the .html file and give them ' +
                  'its link; publish the same file again after every change, so the link stays current. Otherwise give ' +
                  'them the .md file\'s path. They answer and sign off in chat. '
                : '') +
              'Tell them in chat that the plan is ready. Nothing in Coplan waits for them: when they say they ' +
              `have reviewed it, call harness_plan_read. ${askRule(agentInfo(session.agent), 'plan')}` +
              // Not the plan itself: the agent just wrote it. Only what it leaves open.
              ((gaps) => (gaps.length ? `\n\n${gaps.join('\n')}\n\nFix these, or say why in chat, before they review it.` : ''))(
                renderGaps(plan, 20, projectFor(session).planCheck),
              ),
          );
          return;
        }

        case 'export': {
          // The file is written by the MCP server, beside the agent: a remote daemon cannot reach the repository.
          if (!session.plan) throw new PlanError('No plan yet. Publish one with harness_plan_publish.');
          reply(true, exportFile(session.plan, { project: projectFor(session) }));
          return;
        }

        case 'import': {
          const file = String(body['file'] ?? 'the file');
          const { plan } = store.publishPlan(id, planFromExport(String(body['text'] ?? '')));
          revealUi(session);
          const tasks = countTasks(plan);
          const lead = `[cc-harness] Imported "${plan.title}" from ${file}`;
          if (body['build'] === false || !tasks.total) {
            reply(true, `${lead}. It is not submitted: build it with harness_plan_advance {to: "build", user_said: "…"} when the user says so.`);
            return;
          }
          try {
            // The plan was finalized where it was exported; importing it to build is the go-ahead.
            reply(true, `${lead}.\n\n${advancePlan(store.get(id) ?? session, { to: 'build', user_said: `Build the plan imported from ${file}` })}`);
          } catch (err) {
            if (!(err instanceof PlanError)) throw err;
            reply(true, `${lead}, but it could not be submitted: ${err.message}`);
          }
          return;
        }

        case 'read': {
          if (!session.plan) {
            reply(true, `[cc-harness] No plan yet. Publish one with harness_plan_publish. UI: ${url}`);
            return;
          }
          // A peek is a look, not a read: an auditing subagent sees the plan
          // as it stands, and the user's changes stay unread — and the
          // sign-off undelivered — for the agent that has to act on them.
          if (body['peek'] === true) {
            reply(
              true,
              '[cc-harness] A peek: the user\'s changes below stay unread, for your next harness_plan_read.\n\n' +
                renderPlan(session.plan, { url, changesOnly: body['changes_only'] === true, planCheck: projectFor(session).planCheck }),
            );
            return;
          }
          // A sign-off not yet handed over comes with the first read after
          // it: the ask for a task list once the design is confirmed, the
          // build prompt once the plan is submitted. That is how Cursor gets
          // it (no hook can add it to the user's message), and how any agent
          // gets one whose hook did not get through. Delivering it counts as
          // the read — unless the user changed something after signing off,
          // which is not in its prompt: then all of it stays unread, and the
          // notice says to read it.
          //
          // A revision request the user queued (#67) comes with it too: ahead
          // of the plan itself, which this read then returns as usual.
          const handed = store.deliver(id);
          const revision = store.deliverRevision(id);
          if (handed) {
            const later = store.get(id)?.plan;
            const notice = later ? unreadNotice(later) : null;
            reply(true, [handed.prompt, revision?.prompt ?? '', notice ?? ''].filter(Boolean).join('\n\n'));
            return;
          }
          const now = store.get(id)?.plan ?? session.plan;
          const textOut = renderPlan(now, { url, changesOnly: body['changes_only'] === true, planCheck: projectFor(session).planCheck });
          store.markRead(id);
          reply(true, revision ? `${revision.prompt}\n\n---\n\n${textOut}` : textOut);
          return;
        }

        case 'channel_pull': {
          // The plugin's channel asks: a queued revision request goes to the
          // session as a message, once; an empty answer is "nothing waiting".
          // Refreshed every 30s, not every poll: each write is broadcast to the page.
          if (Date.now() - (session.channelAt ?? 0) > 30_000) store.mutate(id, (s) => void (s.channelAt = Date.now()));
          reply(true, store.deliverRevision(id)?.prompt ?? '');
          return;
        }

        case 'edit': {
          const ops = Array.isArray(body['ops']) ? (body['ops'] as PlanOp[]) : [];
          // All or nothing: a batch that cannot be applied whole is refused.
          if (ops.length > MAX_OPS) throw new PlanError(`At most ${MAX_OPS} edits per call; split the change.`);
          const { plan, changes } = store.applyOps(id, ops, 'claude');
          const notice = unreadNotice(plan);
          reply(
            true,
            (changes.length
              ? `[cc-harness] Applied ${changes.length} change(s):\n${changes.map((c) => `- ${c.summary} [${c.target.kind} ${c.target.id}]`.replace(' ]', ']')).join('\n')}`
              : '[cc-harness] Nothing changed — every edit matched what was already there.') + (notice ? `\n\n${notice}` : ''),
          );
          return;
        }

        case 'propose': {
          if (session.headless) {
            throw new PlanError(
              'This plan is headless: the user has no page to accept a proposal on. Say in chat what you would change and ' +
                'why, and make it with harness_plan_edit once they agree there — or leave it as a comment ({op: "comment"}) in the plan.',
            );
          }
          const proposal = { op: 'propose', title: body['title'], reason: body['reason'], ops: body['ops'] } as unknown as PlanOp;
          const { plan } = store.applyOps(id, [proposal], 'claude');
          const p = plan.proposals!.at(-1)!;
          revealUi(session);
          reply(
            true,
            `[cc-harness] Proposed ${p.id} "${p.title}" (${p.ops.length} edit${p.ops.length === 1 ? '' : 's'}). Nothing has changed yet: ` +
              `the user sees it in Coplan (${url}) beside what it changes, with Accept and Reject. Tell them in chat what you propose and why. ` +
              'You hear their answer the next time you read the plan (harness_plan_read); until then, work from the plan as it is. ' +
              `Take it back with harness_plan_edit {ops: [{op: "withdraw_proposal", id: "${p.id}"}]}.`,
          );
          return;
        }

        case 'tasks': {
          const { plan } = store.publishTasks(id, { tasks: body['tasks'] } as unknown as TaskListInput);
          revealUi(session);
          const phase = planPhase(plan);
          reply(
            true,
            `[cc-harness] Published the task list for "${plan.title}". The user reviews it ${reviewedAt(session)}\n` +
              (phase === 'tasking' || (phase === 'planning' && plan.mode === 'tasklist')
                ? 'Tell them in chat that the task list is ready to review. Start building when they say so: when they ' +
                  'tell you here to go ahead, call harness_plan_advance {to: "build", user_said: "<their words>"}, which ' +
                  'submits the plan and gives you the build prompt' +
                  (store.get(id)?.headless
                    ? ' — headless, there is no page to submit it on, so chat is the only way.\n\n'
                    : '; when they submit it in Coplan instead, ' +
                      (agentInfo(session.agent).promptContext
                        ? 'the build prompt comes with their next message.\n\n'
                        : 'they paste the build prompt here, or harness_plan_read hands it to you.\n\n'))
                : 'Tell them in chat that the tasks are updated.\n\n') +
              renderTaskList(plan, projectFor(session).branches.base) +
              // What the list leaves open, while it is still cheap to fix.
              ((gaps) => (gaps.length ? `\n\n${gaps.join('\n')}\n\nFix these, or say why in chat, before they review it.` : ''))(renderGaps(plan, 20, projectFor(session).planCheck)),
          );
          return;
        }

        case 'advance': {
          reply(true, advancePlan(session, body));
          return;
        }

        case 'branch': {
          if (!session.plan) {
            reply(true, `[cc-harness] No plan yet. Publish one with harness_plan_publish. UI: ${url}`);
            return;
          }
          const has = (k: string) => body[k] !== undefined && body[k] !== null && body[k] !== '';
          if (has('pr_url') || has('pr_number')) {
            if (!has('pr_state') && !session.plan.branches?.[String(body['branch'] ?? '')]?.pr) {
              throw new PlanError('Say where the pull request stands: pr_state draft, open, merged or closed.');
            }
          }
          const pr =
            has('pr_state') || has('pr_url') || has('pr_number')
              ? {
                  state: String(body['pr_state'] ?? session.plan.branches?.[String(body['branch'] ?? '')]?.pr?.state ?? ''),
                  ...(has('pr_url') ? { url: String(body['pr_url']) } : {}),
                  ...(typeof body['pr_number'] === 'number' ? { number: body['pr_number'] } : {}),
                }
              : undefined;
          if (!pr && !has('base')) throw new PlanError('Say what changed: the pull request (pr_url, pr_number, pr_state) or its base.');
          const { plan } = store.applyOps(
            id,
            [{ op: 'set_branch', branch: String(body['branch'] ?? ''), ...(pr ? { pr } : {}), ...(has('base') ? { base: String(body['base']) } : {}) }],
            'claude',
            { tracking: true },
          );
          const stack = stackStatus(plan, projectFor(session).branches.base);
          const named = String(body['branch']);
          const now = stack.find((s) => s.branch === named) ?? (plan.branches?.[named] ? { branch: named, state: plan.branches[named] } : undefined);
          const restacks = stack.filter((s) => s.restack).map((s) => `- ${s.restack}`);
          reply(
            true,
            `[cc-harness] Recorded \`${now?.branch ?? body['branch']}\`${now?.state?.pr ? `: pull request${now.state.pr.number ? ` #${now.state.pr.number}` : ''} ${now.state.pr.state}` : ''}${now?.state?.base ? `, onto \`${now.state.base}\`` : ''}.` +
              (restacks.length ? `\n\nThe stack moved:\n${restacks.join('\n')}` : ''),
          );
          return;
        }

        case 'check': {
          if (!session.plan) {
            reply(true, `[cc-harness] No plan yet. Publish one with harness_plan_publish. UI: ${url}`);
            return;
          }
          const gaps = renderGaps(session.plan, Infinity, projectFor(session).planCheck);
          reply(
            true,
            gaps.length
              ? `[cc-harness] ${gaps.join('\n')}\n\nFix each with harness_plan_edit, or tell the user in chat why it stays.`
              : '[cc-harness] No gaps: every box is built by a task and described, every task builds a box, and nothing is waiting on an answer.',
          );
          return;
        }

        case 'next': {
          if (!session.plan) {
            reply(true, `[cc-harness] No plan yet. Publish one with harness_plan_publish. UI: ${url}`);
            return;
          }
          reply(true, renderNext(session.plan, { agent: session.agent, project: projectFor(session), ...binOf(session) }));
          return;
        }

        case 'brief': {
          const plan = session.plan;
          if (!plan) throw new PlanError('No plan yet. Publish one with harness_plan_publish.');
          const taskId = String(body['task_id'] ?? '');
          const task = plan.tasks.find((t) => t.id === taskId);
          if (!task) throw new PlanError(`No task "${taskId}". harness_task_next lists the tasks that are ready.`);
          reply(true, renderBrief(plan, task, briefOptions(session)));
          return;
        }

        case 'task': {
          reply(true, await updateTask(session, body));
          return;
        }

        default:
          json(ctx.res, 404, { ok: false, text: `[cc-harness] Unknown tool "${ctx.params['tool']}".` });
      }
    } catch (err) {
      if (err instanceof PlanError) reply(false, `[cc-harness] ${err.message}`);
      else throw err;
    }
  });

  return router;
}

/**
 * Exit once nothing is using the daemon: no browser open, and neither it
 * nor a session started or active recently (isIdle). The next hook starts
 * a fresh one. The setting is read each minute, so changing
 * `idleShutdownMinutes` needs no restart.
 */
function startIdleWatch(store: SessionStore, config: ConfigCache, clients: { count: number }, stop: () => void): void {
  const startedAt = Date.now();
  const timer = setInterval(() => {
    const minutes = config.get().idleShutdownMinutes;
    if (!minutes || minutes <= 0) return;
    if (!isIdle(Date.now(), { startedAt, clients: clients.count, sessions: () => store.all() }, minutes * 60_000)) return;
    log(`nothing has used it for ${minutes}m (no page open, no session active); exiting`);
    stop();
  }, 60_000);
  timer.unref?.();
}

/**
 * Sessions whose CLI died without a `SessionEnd` are marked ended, and ended
 * sessions are evicted from memory after a while (their state stays on disk).
 */
const REAP_INTERVAL_MS = 5 * 60 * 1000;
const ENDED_SESSION_TTL_MS = 6 * 60 * 60 * 1000;

function startReaper(store: SessionStore): { stop(): void } {
  const timer = setInterval(() => {
    try {
      for (const s of store.all()) {
        // A remote client's pid is on its own machine: only its SessionEnd ends it.
        if (s.status !== 'ended' && !s.machine && typeof s.claudePid === 'number' && !isPidAlive(s.claudePid)) {
          store.update(s.sessionId, { status: 'ended', endedAt: Date.now() });
        }
      }
      const dropped = store.sweep({ endedTtlMs: ENDED_SESSION_TTL_MS });
      if (dropped) log(`evicted ${dropped} session(s) from memory`);
      // The log is appended to for the daemon's whole life: past its limit,
      // its newest part is kept and the rest let go.
      const freed = trimLog();
      if (freed) log(`trimmed the log by ${freed} bytes`);
    } catch (err) {
      log(`reaper failed: ${(err as Error)?.message}`);
    }
  }, REAP_INTERVAL_MS);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}

// A daemon that fails to start is spawned with no terminal: the log is the
// only place the reason can go.
main().catch((err: unknown) => {
  log(`failed to start: ${(err as Error)?.stack ?? String(err)}`);
  process.exit(1);
});

/** A path under the home folder as `~/…`: shorter in the page, and the
 *  user's name stays out of it. */
function homeRelative(text: string): string {
  const home = os.homedir();
  return home && home !== '/' ? text.split(home + path.sep).join(`~${path.sep}`) : text;
}

/**
 * What Claude last read is kept beside the plan so "since you last read" can
 * be a true difference, but the page has no use for it — leave it out rather
 * than send every plan twice on every save.
 */
function forBrowser<T>(value: T): T {
  if (!value || typeof value !== 'object') return value;
  if ('claudeBaseline' in value) {
    const { claudeBaseline: _omit, ...plan } = value as Record<string, unknown>;
    return plan as T;
  }
  if ('plan' in value && (value as { plan: unknown }).plan) {
    return { ...value, plan: forBrowser((value as { plan: unknown }).plan) } as T;
  }
  if ('session' in value && (value as { session: unknown }).session) {
    return { ...value, session: forBrowser((value as { session: unknown }).session) } as T;
  }
  return value;
}
