// Session metadata + append-only event log, persisted as plain files:
//   <DATA_DIR>/sessions/<id>/meta.json     session record
//   <DATA_DIR>/sessions/<id>/events.jsonl  everything shown in the timeline
//   <DATA_DIR>/sessions/<id>/workspace/    the agent's working directory
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { SESSIONS_DIR } from './config.js';

const sessions = new Map(); // id -> meta
const seqs = new Map(); // id -> last seq written
const subscribers = new Map(); // id -> Set<fn>

const dirOf = (id) => path.join(SESSIONS_DIR, id);
const metaPath = (id) => path.join(dirOf(id), 'meta.json');
const eventsPath = (id) => path.join(dirOf(id), 'events.jsonl');
export const workspaceDir = (id) => path.join(dirOf(id), 'workspace');

function parseLines(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // A torn last line (crash mid-write) is skipped rather than breaking the session.
    }
  }
  return out;
}

export function init() {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  for (const id of fs.readdirSync(SESSIONS_DIR)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath(id), 'utf8'));
      sessions.set(id, meta);
      const events = parseLines(eventsPath(id));
      seqs.set(id, events.length ? events[events.length - 1].seq : 0);
    } catch {
      // Not a session directory (or unreadable meta) - ignore it.
    }
  }
}

function persist(meta) {
  const tmp = metaPath(meta.id) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(meta, null, 2));
  fs.renameSync(tmp, metaPath(meta.id));
}

export function listSessions() {
  // Newest first, by creation time: a stable order, so rows never jump under the cursor
  // when a background session finishes.
  return [...sessions.values()].sort((a, b) => b.createdAt - a.createdAt);
}

export function getSession(id) {
  return sessions.get(id) || null;
}

export function createSession(title) {
  const id = crypto.randomBytes(6).toString('hex');
  const now = Date.now();
  const meta = {
    id,
    title: (title || '').trim() || '新会话',
    autoTitle: !(title || '').trim(),
    status: 'idle', // idle | running | error | interrupted
    threadId: null, // Codex thread id, used to resume the conversation
    turns: 0,
    lastError: null,
    createdAt: now,
    updatedAt: now,
  };
  fs.mkdirSync(workspaceDir(id), { recursive: true });
  sessions.set(id, meta);
  seqs.set(id, 0);
  persist(meta);
  return meta;
}

export function updateSession(id, patch, { touch = true } = {}) {
  const meta = sessions.get(id);
  if (!meta) return null;
  Object.assign(meta, patch);
  if (touch) meta.updatedAt = Date.now();
  persist(meta);
  return meta;
}

export function deleteSession(id) {
  sessions.delete(id);
  seqs.delete(id);
  subscribers.delete(id);
  fs.rmSync(dirOf(id), { recursive: true, force: true });
}

export function appendEvent(id, event) {
  if (!sessions.has(id)) return null;
  const seq = (seqs.get(id) || 0) + 1;
  seqs.set(id, seq);
  const full = { seq, ts: Date.now(), ...event };
  fs.appendFileSync(eventsPath(id), JSON.stringify(full) + '\n');
  for (const fn of subscribers.get(id) || []) {
    try {
      fn(full);
    } catch {
      // A broken subscriber (closed socket) must not stop the run.
    }
  }
  return full;
}

export function readEvents(id, afterSeq = 0) {
  return parseLines(eventsPath(id)).filter((e) => e.seq > afterSeq);
}

export function subscribe(id, fn) {
  if (!subscribers.has(id)) subscribers.set(id, new Set());
  subscribers.get(id).add(fn);
  return () => subscribers.get(id)?.delete(fn);
}
