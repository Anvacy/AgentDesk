// Translate `codex exec --json` events into the small vocabulary the UI renders.
// Keeping this a pure function makes the CLI coupling easy to test and to swap.
import path from 'node:path';

const MAX_OUTPUT = 12_000;

function clip(text) {
  if (typeof text !== 'string') return '';
  if (text.length <= MAX_OUTPUT) return text;
  return `…(前面 ${text.length - MAX_OUTPUT} 个字符已省略)\n` + text.slice(-MAX_OUTPUT);
}

function relPath(p, workspace) {
  if (!p || !workspace) return p;
  const rel = path.relative(workspace, p);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : p;
}

function mapItem(item, phase, workspace) {
  if (!item || !item.type) return null;
  const base = { type: 'item', itemId: item.id || `anon-${item.type}`, phase };
  switch (item.type) {
    case 'agent_message':
      return { ...base, kind: 'message', text: item.text || '' };
    case 'reasoning':
      return { ...base, kind: 'reasoning', text: item.text || '' };
    case 'command_execution':
      return {
        ...base,
        kind: 'command',
        command: item.command || '',
        output: clip(item.aggregated_output),
        exitCode: item.exit_code ?? null,
        status: item.status || (phase === 'completed' ? 'completed' : 'in_progress'),
      };
    case 'file_change':
      return {
        ...base,
        kind: 'file_change',
        status: item.status || 'completed',
        changes: (item.changes || []).map((c) => ({ path: relPath(c.path, workspace), kind: c.kind })),
      };
    case 'todo_list':
      return {
        ...base,
        kind: 'todo',
        items: (item.items || []).map((t) => ({ text: t.text, completed: !!t.completed })),
      };
    case 'web_search':
      return { ...base, kind: 'web_search', query: item.query || '' };
    case 'mcp_tool_call':
      return {
        ...base,
        kind: 'tool',
        name: [item.server, item.tool].filter(Boolean).join('.'),
        status: item.status || phase,
      };
    case 'error':
      return { ...base, kind: 'notice', message: item.message || '' };
    default:
      return { ...base, kind: 'other', label: item.type };
  }
}

/**
 * @returns one of
 *   { type: 'thread', threadId }
 *   { type: 'item', itemId, phase, kind, ... }
 *   { type: 'usage', usage }
 *   { type: 'failure', message }       the turn failed
 *   { type: 'notice', message }        transient problem (e.g. reconnecting), not fatal by itself
 *   null                               nothing to show
 */
export function mapCodexEvent(raw, workspace) {
  if (!raw || typeof raw !== 'object') return null;
  switch (raw.type) {
    case 'thread.started':
      return raw.thread_id ? { type: 'thread', threadId: raw.thread_id } : null;
    case 'item.started':
    case 'item.updated':
    case 'item.completed':
      return mapItem(raw.item, raw.type.slice('item.'.length), workspace);
    case 'turn.completed':
      return { type: 'usage', usage: raw.usage || null };
    case 'turn.failed':
      return { type: 'failure', message: raw.error?.message || 'Agent 执行失败' };
    case 'error':
      return { type: 'notice', message: raw.message || '未知错误' };
    default:
      return null;
  }
}
