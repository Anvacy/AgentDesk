// Fold the flat event log into turns the chat view can render.
// Each turn: { turn, user, items[], notices[], end }.
export function buildTurns(events) {
  const turns = [];
  const byTurn = new Map();

  const ensure = (n) => {
    if (!byTurn.has(n)) {
      const t = { turn: n, user: null, items: [], itemIndex: new Map(), notices: [], end: null, startedAt: null };
      byTurn.set(n, t);
      turns.push(t);
    }
    return byTurn.get(n);
  };

  for (const e of events) {
    const t = ensure(e.turn ?? 0);
    switch (e.type) {
      case 'user_message':
        t.user = { text: e.text, attachments: e.attachments || [], ts: e.ts };
        t.startedAt = e.ts;
        break;
      case 'item': {
        // started / updated / completed for the same item collapse into one entry.
        const at = t.itemIndex.get(e.itemId);
        if (at === undefined) {
          t.itemIndex.set(e.itemId, t.items.length);
          t.items.push({ ...e });
        } else {
          t.items[at] = { ...t.items[at], ...e };
        }
        break;
      }
      case 'notice':
        t.notices.push(e.message);
        break;
      case 'turn_completed':
        t.end = { kind: 'completed', ...e };
        break;
      case 'turn_failed':
        t.end = { kind: 'failed', ...e };
        break;
      case 'turn_cancelled':
        t.end = { kind: 'cancelled', ...e };
        break;
      case 'turn_interrupted':
        t.end = { kind: 'interrupted', ...e };
        break;
      default:
        break;
    }
  }
  return turns;
}

export function isRunning(turns) {
  const last = turns[turns.length - 1];
  return !!last && !!last.user && !last.end;
}

export function formatDuration(ms) {
  if (ms == null) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} 秒`;
  return `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
}

export function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function relativeTime(ts) {
  const diff = Date.now() - ts;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return new Date(ts).toLocaleDateString('zh-CN');
}

/** "/bin/bash -lc 'ls -la'" -> "ls -la" */
export function prettyCommand(command) {
  let c = String(command || '').trim();
  const m = c.match(/^(?:\/usr)?(?:\/bin\/)?(?:bash|sh|zsh)\s+-l?c\s+([\s\S]*)$/);
  if (m) {
    c = m[1].trim();
    if ((c.startsWith("'") && c.endsWith("'")) || (c.startsWith('"') && c.endsWith('"'))) {
      c = c.slice(1, -1).replace(/\\"/g, '"').replace(/'\\''/g, "'");
    }
  }
  return c;
}
