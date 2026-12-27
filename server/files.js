// Workspace file helpers: safe path resolution, listing, change detection.
import fs from 'node:fs';
import path from 'node:path';

const IGNORED_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', '.cache', '.pytest_cache']);
const MAX_FILES = 3000;

export class PathError extends Error {}

/** Resolve a user-supplied relative path inside `root`, refusing anything that escapes it. */
export function resolveInWorkspace(root, rel) {
  if (typeof rel !== 'string' || rel.includes('\0')) throw new PathError('invalid path');
  const base = path.resolve(root);
  const abs = path.resolve(base, rel.replace(/\\/g, '/').replace(/^\/+/, ''));
  if (abs !== base && !abs.startsWith(base + path.sep)) throw new PathError('path escapes workspace');
  // A symlink created inside the workspace must not point outside of it either.
  if (fs.existsSync(abs)) {
    const real = fs.realpathSync(abs);
    const realBase = fs.realpathSync(base);
    if (real !== realBase && !real.startsWith(realBase + path.sep)) throw new PathError('path escapes workspace');
  }
  return abs;
}

/** Flat list of files under root: [{ path, size, mtime }], posix-style relative paths. */
export function listFiles(root) {
  const out = [];
  const walk = (dir, prefix) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= MAX_FILES) return;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) walk(path.join(dir, entry.name), rel);
      } else if (entry.isFile()) {
        try {
          const st = fs.statSync(path.join(dir, entry.name));
          out.push({ path: rel, size: st.size, mtime: Math.round(st.mtimeMs) });
        } catch {
          // File vanished between readdir and stat (the agent is working) - skip.
        }
      }
    }
  };
  walk(root, '');
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

export function snapshot(root) {
  const map = new Map();
  for (const f of listFiles(root)) map.set(f.path, `${f.size}:${f.mtime}`);
  return map;
}

/** What a turn produced: [{ path, change: 'added' | 'modified' | 'deleted' }]. */
export function diffSnapshots(before, after) {
  const changes = [];
  for (const [p, sig] of after) {
    if (!before.has(p)) changes.push({ path: p, change: 'added' });
    else if (before.get(p) !== sig) changes.push({ path: p, change: 'modified' });
  }
  for (const p of before.keys()) {
    if (!after.has(p)) changes.push({ path: p, change: 'deleted' });
  }
  return changes.sort((a, b) => a.path.localeCompare(b.path));
}

/** Keep an uploaded file name readable but harmless. */
export function safeFileName(name) {
  const base = path.basename(String(name || '').replace(/\\/g, '/'));
  const cleaned = base.replace(/[\u0000-\u001f<>:"|?*]/g, '_').replace(/^\.+/, '').trim();
  return cleaned.slice(0, 180) || 'file';
}
