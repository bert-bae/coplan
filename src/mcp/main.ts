/**
 * The harness MCP server.
 *
 * It is deliberately thin: every tool forwards to the daemon over loopback
 * HTTP and returns the daemon's prose verbatim. Keeping the logic in the
 * daemon means the model's context only ever carries short status strings,
 * and it means one shared state machine across every concurrent session.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { hostname } from 'node:os';
import { readLiveLock, baseUrl, ensureDaemon, remoteLock } from '../shared/paths.ts';
import { TOOLS, DEFAULT_BUDGET_MS, timeoutText } from './tools.ts';
import { agentInfo, parseAgent, sessionFromEnv, workspaceFromEnv } from '../shared/agents.ts';
import type { DaemonLock } from '../shared/types.ts';

declare const __HARNESS_VERSION__: string;
const VERSION = typeof __HARNESS_VERSION__ === 'string' ? __HARNESS_VERSION__ : '0.0.0';

const PROTOCOL_VERSION = '2024-11-05';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: number | string;
  method: string;
  params?: Record<string, unknown>;
}

/**
 * Which agent started this server, and which of its sessions is calling.
 *
 * Each agent's MCP config sets `COPLAN_AGENT`. Claude Code names the session
 * in the environment; Codex names it on each call (see `sessionFromCall`).
 * Otherwise the daemon matches this server's parent process, then its
 * workspace, against the sessions the hooks registered. Cursor starts one
 * server per window rather than per chat, so it says which folder is open in
 * `COPLAN_WORKSPACE` and the daemon picks the chat there that was active last.
 */
const AGENT = parseAgent(process.env['COPLAN_AGENT']);
const SESSION_ID = sessionFromEnv(process.env, AGENT) ?? '';
const CLAUDE_PID = Number(process.env['CLAUDE_PID'] ?? process.ppid);
const WORKSPACE_ENV = workspaceFromEnv(process.env);
/**
 * Push a queued revision request into the session as a Claude Code channel
 * message, instead of waiting for the user's next message. Opt-in: it needs
 * Claude Code started with this server as a development channel
 * (`--dangerously-load-development-channels`), and a message sent to a
 * session not listening is lost — so without COPLAN_CHANNEL=1 the request
 * is queued and copied as before.
 */
const CHANNEL = AGENT === 'claude' && process.env['COPLAN_CHANNEL'] === '1';
const CHANNEL_POLL_MS = 2_000;
let workspace = WORKSPACE_ENV ?? process.cwd();

/* ------------------------------------------------------------------ *
 * The workspace, from the client
 * ------------------------------------------------------------------ */

/**
 * An agent whose MCP config cannot say which folder is open — Cursor, when
 * `${workspaceFolder}` is left unexpanded — may still offer MCP roots. Ask
 * for them once the session is up, and before the first tool call wait a
 * moment for the answer. Claude Code names its session, so it never asks.
 */
let rootsWanted = false;
let rootsAsked = 0;
let rootsSettled: Promise<void> = Promise.resolve();
let settleRoots: (() => void) | null = null;
const pendingRoots = new Set<string>();

function askForRoots(): void {
  const id = `coplan-roots-${++rootsAsked}`;
  pendingRoots.add(id);
  rootsSettled = new Promise<void>((resolve) => {
    settleRoots = resolve;
    setTimeout(resolve, ROOTS_WAIT_MS).unref();
  });
  send({ jsonrpc: '2.0', id, method: 'roots/list' });
}

/** The answer to `roots/list`: the first local folder is the workspace. */
function onRoots(result: unknown): void {
  const roots = (result as { roots?: unknown })?.roots;
  if (Array.isArray(roots)) {
    for (const root of roots) {
      const uri = (root as { uri?: unknown })?.uri;
      if (typeof uri !== 'string' || !uri.startsWith('file://')) continue;
      try {
        workspace = fileURLToPath(uri);
        break;
      } catch {
        /* not a local path; try the next */
      }
    }
  }
  settleRoots?.();
}

const ROOTS_WAIT_MS = 1_500;

/**
 * Export and import read and write the plan's file here, beside the agent:
 * the daemon may run on another machine. The daemon sees only the text.
 */
async function withPlanFile(
  endpoint: string,
  args: Record<string, unknown>,
  call: (sent: Record<string, unknown>) => Promise<CallResult>,
): Promise<CallResult> {
  if (endpoint !== 'export' && endpoint !== 'import') return call(args);
  const file = typeof args['file'] === 'string' ? args['file'].trim() : '';
  if (!file) return { ok: false, text: '[cc-harness] Say which file: `file`, e.g. "docs/my-plan.md".' };
  const full = path.resolve(workspace, file);
  try {
    if (endpoint === 'import') return await call({ ...args, file, text: readFileSync(full, 'utf8') });
    const result = await call(args);
    if (!result.ok) return result;
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, result.text);
    return { ok: true, text: `[cc-harness] Wrote the plan to ${file}. Commit it on a branch; the agent there builds it with harness_plan_import {file: "${file}"}.` };
  } catch (err) {
    return { ok: false, text: `[cc-harness] Could not ${endpoint === 'import' ? 'read' : 'write'} ${file}: ${(err as Error).message}` };
  }
}

/* ------------------------------------------------------------------ *
 * Daemon connection
 * ------------------------------------------------------------------ */

let cachedLock: DaemonLock | null = null;

async function daemon(): Promise<DaemonLock | null> {
  if (cachedLock && readLiveLock()?.pid === cachedLock.pid) return cachedLock;
  return (cachedLock = await ensureDaemon());
}

/** The nearest `.coplan/config.json` at or above a folder, as text, for a remote daemon that cannot read it. */
function readProjectConfig(from: string): string | undefined {
  for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
    try {
      const text = readFileSync(path.join(dir, '.coplan', 'config.json'), 'utf8');
      return text.length <= 64 * 1024 ? text : undefined;
    } catch {
      /* none here: try the parent */
    }
    if (path.dirname(dir) === dir) return undefined;
  }
}

/** This repository's HEAD, for a remote daemon that cannot run git here. */
async function headOf(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await promisify(execFile)('git', ['rev-parse', 'HEAD'], { cwd, timeout: 3_000 });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** What the daemon answers a tool call: prose for the agent, or an error. */
interface DaemonReply {
  text?: string;
  ok?: boolean;
  error?: string;
}

/** Said once per server: the daemon runs another version of Coplan than
 *  this plugin — another install's, or one from before an update. */
let versionNoted = false;
function versionNotice(lock: DaemonLock): string {
  if (versionNoted || !lock.version || lock.version === VERSION) return '';
  versionNoted = true;
  return (
    `\n\n[cc-harness] Coplan's daemon is v${lock.version} but this plugin is v${VERSION}, so some tools may not work as ` +
    'described. Tell the user to run /coplan-restart (or `coplan restart`) to bring the daemon up to date.'
  );
}

interface CallResult {
  ok: boolean;
  text: string;
}

async function callDaemon(
  tool: string,
  args: Record<string, unknown>,
  timeoutMs: number,
  onTimeout: string,
  sessionId: string = SESSION_ID,
): Promise<CallResult> {
  const lock = await daemon();
  if (!lock) {
    return {
      ok: false,
      text:
        remoteLock()
          ? '[cc-harness] Could not reach the Coplan server at ' + remoteLock()!.origin + ' (is the SSH tunnel up, and the server running?). ' +
            'Run `coplan status` in a terminal to diagnose; the session can continue without the UI.'
          : '[cc-harness] Could not reach or start the Coplan daemon. ' +
            'Run `coplan status` in a terminal to diagnose; the session can continue without the UI.',
    };
  }

  const remote = remoteLock() !== null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl(lock)}/mcp/${tool}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${lock.token}`,
        'x-harness-session': sessionId,
        'x-harness-agent': AGENT,
      },
      // Codex starts this server in the plugin's own folder, which says
      // nothing about the session; its thread id says everything.
      body: JSON.stringify({
        ...args,
        sessionId: sessionId || undefined,
        cwd: AGENT === 'codex' && !WORKSPACE_ENV ? undefined : workspace,
        pid: CLAUDE_PID,
        // A remote daemon cannot tell this machine's pids and folders from another's.
        machine: remote ? hostname() : undefined,
        // The daemon cannot read this repository: it is sent what it would have read.
        projectConfig: remote ? readProjectConfig(workspace) : undefined,
        head: remote && tool === 'harness_task_update' ? await headOf(workspace) : undefined,
      }),
      signal: controller.signal,
    });
    const raw = await res.text();
    let body: DaemonReply | null = null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') body = parsed as DaemonReply;
    } catch {
      /* refusals (401, 403) come back as plain text */
    }
    // A failed call is never a success, whatever its body says. Most answer
    // `{ error }` (a handler that threw, a body too large); a tool the daemon
    // does not know answers prose for the agent, passed on as it is.
    if (!body || !res.ok) {
      const said =
        typeof body?.text === 'string'
          ? body.text
          : `[cc-harness] The daemon answered ${res.status}: ${typeof body?.error === 'string' ? body.error : raw.trim().slice(0, 200)}`;
      // One that failed partway may have saved what came before the failure.
      const check = res.status >= 500 ? ' It may have saved part of this call before failing: read the plan (harness_plan_read) before trying it again.' : '';
      return { ok: false, text: said + check + versionNotice(lock) };
    }
    return { ok: body.ok !== false, text: (body.text ?? JSON.stringify(body)) + versionNotice(lock) };
  } catch (err) {
    // The daemon went away under us: find (or start) it afresh next call.
    cachedLock = null;
    const aborted = (err as Error)?.name === 'AbortError';
    return {
      ok: false,
      text: aborted ? onTimeout : `[cc-harness] Daemon call failed: ${(err as Error)?.message}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The session a tool call comes from, when the call says. Codex puts it in
 * every `tools/call`'s `_meta` (`threadId`), and nowhere else: its MCP
 * servers get a filtered environment, and with connection sharing one server
 * can serve several threads.
 */
function sessionFromCall(params: Record<string, unknown>): string | null {
  if (AGENT !== 'codex') return null;
  const meta = params['_meta'];
  if (!meta || typeof meta !== 'object') return null;
  const record = meta as Record<string, unknown>;
  for (const key of ['threadId', 'sessionId']) {
    const value = record[key];
    if (typeof value === 'string' && /^[A-Za-z0-9_-]{6,128}$/.test(value)) return value;
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * Channel: queued revision requests, pushed
 * ------------------------------------------------------------------ */

let channelTimer: NodeJS.Timeout | null = null;
let pulling = false;

/** Ask the daemon, until the session ends, whether a revision request is
 *  waiting; it hands it over once, and it goes to the session as a message. */
function startChannel(): void {
  if (channelTimer) return;
  channelTimer = setInterval(() => {
    // Never start the daemon for a poll: it is there when the user queued something.
    if (pulling || !readLiveLock()) return;
    pulling = true;
    callDaemon('channel_pull', {}, 5_000, '')
      .then((r) => {
        if (r.ok && r.text.trim()) {
          send({ jsonrpc: '2.0', method: 'notifications/claude/channel', params: { content: r.text, meta: { source: 'coplan' } } });
        }
      })
      .finally(() => {
        pulling = false;
      });
  }, CHANNEL_POLL_MS);
  channelTimer.unref();
}

/* ------------------------------------------------------------------ *
 * JSON-RPC plumbing
 * ------------------------------------------------------------------ */

function send(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

/** A notification (no id) is never answered; a request is, under its id,
 *  and a line whose id could not be read under null, as JSON-RPC says. */
function respond(id: number | string | null | undefined, result: unknown): void {
  if (id === undefined) return;
  send({ jsonrpc: '2.0', id, result });
}

/** An id as JSON-RPC allows one, to answer under: else null. */
function replyId(id: unknown): number | string | null {
  return typeof id === 'number' || typeof id === 'string' ? id : null;
}

function respondError(id: number | string | null | undefined, code: number, message: string): void {
  if (id === undefined) return;
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handleRequest(req: JsonRpcRequest): Promise<void> {
  switch (req.method) {
    case 'initialize': {
      const capabilities = (req.params?.['capabilities'] ?? {}) as Record<string, unknown>;
      rootsWanted = AGENT !== 'claude' && !WORKSPACE_ENV && Boolean(capabilities['roots']);
      respond(req.id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false }, ...(CHANNEL ? { experimental: { 'claude/channel': {} } } : {}) },
        serverInfo: { name: 'coplan', version: VERSION },
      });
      return;
    }

    case 'notifications/initialized':
    case 'initialized':
    case 'notifications/roots/list_changed':
      if (rootsWanted) askForRoots();
      if (CHANNEL && req.method !== 'notifications/roots/list_changed') startChannel();
      return;

    case 'ping':
      respond(req.id, {});
      return;

    case 'tools/list':
      respond(req.id, {
        tools: TOOLS.map((t) => ({
          name: t.name,
          // The descriptions name Claude Code's question tool; each agent is
          // told to ask with its own.
          description: t.description.replaceAll('AskUserQuestion', agentInfo(AGENT).askWith),
          inputSchema: t.inputSchema,
        })),
      });
      return;

    case 'tools/call': {
      const params = req.params ?? {};
      const name = String(params['name'] ?? '');
      const args = (params['arguments'] ?? {}) as Record<string, unknown>;
      const tool = TOOLS.find((t) => t.name === name);
      if (!tool) {
        respondError(req.id, -32602, `Unknown tool: ${name}`);
        return;
      }
      await rootsSettled;
      const result = await withPlanFile(tool.endpoint, args, (sent) =>
        callDaemon(tool.endpoint, sent, DEFAULT_BUDGET_MS, timeoutText(tool.endpoint), sessionFromCall(params) ?? SESSION_ID),
      );
      respond(req.id, {
        content: [{ type: 'text', text: result.text }],
        isError: !result.ok,
      });
      return;
    }

    default:
      // Unknown methods are ignored for notifications and rejected for calls.
      respondError(req.id, -32601, `Method not found: ${req.method}`);
  }
}

/** In-flight requests are tracked so that stdin closing mid-call does not
 *  drop a write before its answer has been sent back. */
let inFlight = 0;
let stdinClosed = false;

function maybeExit(): void {
  if (stdinClosed && inFlight === 0) process.exit(0);
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  // Nothing a client sends may end the server, and with it the agent's
  // tools: what is not a request it takes gets the JSON-RPC error for it.
  try {
    onLine(line);
  } catch (err) {
    respondError(null, -32603, `Internal error: ${(err as Error)?.message}`);
  }
});

function onLine(line: string): void {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    respondError(null, -32700, 'Parse error');
    return;
  }
  // `null`, a number, a batch (MCP sends none): not a request this takes.
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    respondError(null, -32600, 'Invalid Request');
    return;
  }
  const message = parsed as Record<string, unknown>;
  // The client answering a request of ours (`roots/list`), not asking one.
  if (message['method'] === undefined && ('result' in message || 'error' in message)) {
    const id = replyId(message['id']);
    if (id !== null && pendingRoots.delete(String(id))) onRoots(message['result']);
    return;
  }
  // A request's id is a string or a number (MCP: never null): one that is
  // neither makes it no request to run, answered under null.
  const id = replyId(message['id']);
  if (typeof message['method'] !== 'string' || (message['id'] !== undefined && id === null)) {
    respondError(id, -32600, 'Invalid Request');
    return;
  }
  const req = message as unknown as JsonRpcRequest;
  inFlight++;
  void handleRequest(req)
    .catch((err: unknown) => {
      respondError(req.id, -32603, `Internal error: ${(err as Error)?.message}`);
    })
    .finally(() => {
      inFlight--;
      maybeExit();
    });
}

rl.on('close', () => {
  stdinClosed = true;
  maybeExit();
  // Never linger indefinitely if a daemon call is wedged.
  setTimeout(() => process.exit(0), 30_000).unref();
});
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
