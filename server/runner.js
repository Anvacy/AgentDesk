// Runs one Codex CLI process per turn and records what it does.
// A run belongs to the server, not to a browser tab: closing the page does not stop it.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';
import { CODEX_BIN, CODEX_HOME, MAX_CONCURRENT_RUNS, TURN_TIMEOUT_MS } from './config.js';
import { PROXY_TOKEN_ENV } from './codexSetup.js';
import { mapCodexEvent } from './codexEvents.js';
import { diffSnapshots, snapshot } from './files.js';
import * as store from './store.js';

const running = new Map(); // sessionId -> { child, cancelled, timedOut, done: Promise }
let proxyToken = '';
let shuttingDown = false;

export function setProxyToken(token) {
  proxyToken = token;
}

export class RunError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const isRunning = (id) => running.has(id);
export const runningCount = () => running.size;

const SESSION_MARKER = 'AGENTDESK_SESSION';

function childEnv(sessionId) {
  const env = { ...process.env, CODEX_HOME, [PROXY_TOKEN_ENV]: proxyToken, [SESSION_MARKER]: sessionId };
  // The agent talks to the local proxy; the real credential stays with the server.
  delete env.MODEL_API_KEY;
  delete env.MODEL_BASE_URL;
  return env;
}

function killTree(child, signal) {
  if (!child.pid) return;
  try {
    // The child is its own process group leader (detached), so this also
    // stops commands the agent started.
    if (process.platform !== 'win32') process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    // Already gone.
  }
}

/**
 * Kill every process that belongs to a session, found by the marker variable it
 * inherited. Codex runs commands in their own process groups, so signalling
 * Codex's group does not reach them; normally Codex cleans them up itself, but
 * not when it is force-killed, and not if the agent detached something on
 * purpose (setsid/nohup). Linux only (/proc); a no-op elsewhere.
 * @returns number of processes signalled
 */
export function sweepSessionProcesses(sessionId, signal = 'SIGKILL') {
  if (process.platform !== 'linux') return 0;
  const needle = `${SESSION_MARKER}=${sessionId}`;
  let count = 0;
  let pids = [];
  try {
    pids = fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name));
  } catch {
    return 0;
  }
  for (const pid of pids) {
    if (Number(pid) === process.pid) continue;
    try {
      const vars = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
      if (!vars.includes(needle)) continue;
      process.kill(Number(pid), signal);
      count++;
    } catch {
      // Process exited meanwhile, or is not ours to read.
    }
  }
  return count;
}

function explainFailure(message) {
  const text = String(message || '').trim() || 'Agent 进程异常退出';
  if (/401|unauthorized|invalid.*key/i.test(text)) return `模型 API 凭据无效或已过期：${text}`;
  if (/\b413\b|payload too large|请求体过大/i.test(text)) return `对话上下文超过了模型接口的请求大小上限：${text}`;
  if (/429|rate.?limit|quota/i.test(text)) return `模型 API 触发限流或额度不足：${text}`;
  if (/ENOTFOUND|ECONNREFUSED|timed? ?out|不可达|stream disconnected/i.test(text)) return `连接模型服务失败：${text}`;
  return text;
}

/**
 * Start a turn. Throws RunError when the session is busy or the server is at capacity.
 * Resolves immediately; progress is delivered through the session's event log.
 */
export function startTurn(sessionId, text, attachments = []) {
  const session = store.getSession(sessionId);
  if (!session) throw new RunError(404, '会话不存在');
  if (running.has(sessionId)) throw new RunError(409, '该会话正在执行任务，请等待完成或先停止');
  if (running.size >= MAX_CONCURRENT_RUNS) {
    throw new RunError(429, `同时运行的任务已达上限（${MAX_CONCURRENT_RUNS} 个），请稍后再试`);
  }

  const workspace = store.workspaceDir(sessionId);
  const turn = (session.turns || 0) + 1;
  const patch = { turns: turn, status: 'running', lastError: null };
  if (session.autoTitle && turn === 1) {
    patch.title = text.replace(/\s+/g, ' ').trim().slice(0, 28) || session.title;
    patch.autoTitle = false;
  }
  store.updateSession(sessionId, patch);
  store.appendEvent(sessionId, { type: 'user_message', turn, text, attachments });

  let prompt = text;
  if (attachments.length) {
    prompt += `\n\n（用户本次上传了文件：${attachments.join('、')}）`;
  }

  const before = snapshot(workspace);
  const startedAt = Date.now();
  const args = ['exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox'];
  if (session.threadId) args.push('resume', session.threadId);
  args.push('-'); // prompt comes from stdin: no length or quoting problems

  const child = spawn(CODEX_BIN, args, {
    cwd: workspace,
    env: childEnv(sessionId),
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const state = { child, cancelled: false, timedOut: false };
  let failure = null;
  let lastNotice = null;
  let usage = null;
  let stderrTail = '';
  let finished = false;

  const timer = setTimeout(() => {
    state.timedOut = true;
    killTree(child, 'SIGTERM');
    setTimeout(() => {
      killTree(child, 'SIGKILL');
      sweepSessionProcesses(sessionId);
    }, 3000).unref();
  }, TURN_TIMEOUT_MS);

  const finish = (exitCode, spawnError) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    running.delete(sessionId);
    // The turn is over: nothing of this session may keep running in the background.
    const strays = sweepSessionProcesses(sessionId);
    if (strays) console.log(`[runner] session ${sessionId}: stopped ${strays} leftover process(es) after the turn`);
    if (!store.getSession(sessionId)) return; // session was deleted while running
    // Server is stopping: leave the session marked "running" so the next boot
    // reports it as interrupted instead of as a failure of the agent.
    if (shuttingDown) return;

    const changedFiles = diffSnapshots(before, snapshot(workspace));
    const durationMs = Date.now() - startedAt;
    const common = { turn, changedFiles, durationMs };

    if (state.cancelled) {
      store.appendEvent(sessionId, { type: 'turn_cancelled', ...common });
      store.updateSession(sessionId, { status: 'idle' });
    } else if (state.timedOut) {
      const limit = TURN_TIMEOUT_MS >= 60000 ? `${Math.round(TURN_TIMEOUT_MS / 60000)} 分钟` : `${Math.round(TURN_TIMEOUT_MS / 1000)} 秒`;
      const message = `任务超过单轮 ${limit}的时限，已被终止。已产生的文件保留，可以让助手接着做，或把任务拆小`;
      store.appendEvent(sessionId, { type: 'turn_failed', message, ...common });
      store.updateSession(sessionId, { status: 'error', lastError: message });
    } else if (spawnError || failure || exitCode !== 0) {
      const message = explainFailure(
        spawnError
          ? `无法启动 Agent CLI：${spawnError.message}`
          : failure || lastNotice || stderrTail.trim().split('\n').slice(-5).join('\n') || `Agent 进程退出码 ${exitCode}`,
      );
      store.appendEvent(sessionId, { type: 'turn_failed', message, ...common });
      store.updateSession(sessionId, { status: 'error', lastError: message });
    } else {
      store.appendEvent(sessionId, { type: 'turn_completed', usage, ...common });
      store.updateSession(sessionId, { status: 'idle' });
    }
  };

  state.done = new Promise((resolve) => {
    child.on('error', (err) => {
      finish(null, err);
      resolve();
    });
    child.on('close', (code) => {
      finish(code, null);
      resolve();
    });
  });
  running.set(sessionId, state);

  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    if (!line.trim()) return;
    let raw;
    try {
      raw = JSON.parse(line);
    } catch {
      return; // not a JSON event line
    }
    const mapped = mapCodexEvent(raw, workspace);
    if (!mapped) return;
    if (mapped.type === 'thread') {
      if (store.getSession(sessionId)?.threadId !== mapped.threadId) {
        store.updateSession(sessionId, { threadId: mapped.threadId }, { touch: false });
      }
    } else if (mapped.type === 'usage') {
      usage = mapped.usage;
    } else if (mapped.type === 'failure') {
      failure = mapped.message;
    } else if (mapped.type === 'notice') {
      lastNotice = mapped.message;
      store.appendEvent(sessionId, { type: 'notice', turn, message: mapped.message });
    } else if (mapped.type === 'item') {
      // Codex warns on every run that it has no metadata for a custom model; not useful to users.
      if (mapped.kind === 'notice' && /Model metadata for/.test(mapped.message)) return;
      store.appendEvent(sessionId, { ...mapped, turn });
    }
  });

  child.stderr.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4000);
  });

  child.stdin.on('error', () => {});
  child.stdin.end(prompt);
}

/** Stop the running turn of a session. Returns a promise that settles once the process is gone. */
export function cancelTurn(sessionId) {
  const state = running.get(sessionId);
  if (!state) return Promise.resolve(false);
  state.cancelled = true;
  killTree(state.child, 'SIGTERM');
  setTimeout(() => {
    killTree(state.child, 'SIGKILL');
    sweepSessionProcesses(sessionId);
  }, 3000).unref();
  return state.done.then(() => true);
}

/** After a server restart nothing is running any more: tell the user instead of showing a spinner forever. */
export function recoverInterrupted() {
  for (const session of store.listSessions()) {
    if (session.status === 'running') {
      store.appendEvent(session.id, { type: 'turn_interrupted', turn: session.turns });
      store.updateSession(session.id, { status: 'interrupted' }, { touch: false });
    }
  }
}

export function shutdown() {
  shuttingDown = true;
  for (const state of running.values()) killTree(state.child, 'SIGTERM');
}
