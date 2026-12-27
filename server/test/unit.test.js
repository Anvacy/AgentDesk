import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PathError, diffSnapshots, listFiles, resolveInWorkspace, safeFileName, snapshot } from '../files.js';
import { mapCodexEvent } from '../codexEvents.js';
import { sanitizeResponsesBody } from '../llmProxy.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agentdesk-'));

test('resolveInWorkspace keeps paths inside the workspace', () => {
  const root = tmp();
  assert.equal(resolveInWorkspace(root, 'a/b.txt'), path.join(root, 'a', 'b.txt'));
  assert.equal(resolveInWorkspace(root, '/a.txt'), path.join(root, 'a.txt'));
  for (const bad of ['../x', 'a/../../x', '..\\x', 'a/\0b']) {
    assert.throws(() => resolveInWorkspace(root, bad), PathError, bad);
  }
});

test('resolveInWorkspace refuses symlinks that leave the workspace', (t) => {
  const root = tmp();
  const outside = tmp();
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'x');
  try {
    fs.symlinkSync(outside, path.join(root, 'link'), 'dir');
  } catch {
    return t.skip('symlinks not permitted on this machine');
  }
  assert.throws(() => resolveInWorkspace(root, 'link/secret.txt'), PathError);
});

test('listFiles skips dependency folders; snapshots report what a turn changed', () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'node_modules/x'), { recursive: true });
  fs.writeFileSync(path.join(root, 'node_modules/x/i.js'), '1');
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src/a.js'), '1');
  fs.writeFileSync(path.join(root, 'old.txt'), '1');
  assert.deepEqual(listFiles(root).map((f) => f.path), ['old.txt', 'src/a.js']);

  const before = snapshot(root);
  fs.writeFileSync(path.join(root, 'src/a.js'), 'changed!');
  fs.writeFileSync(path.join(root, 'report.md'), '# hi');
  fs.rmSync(path.join(root, 'old.txt'));
  assert.deepEqual(diffSnapshots(before, snapshot(root)), [
    { path: 'old.txt', change: 'deleted' },
    { path: 'report.md', change: 'added' },
    { path: 'src/a.js', change: 'modified' },
  ]);
});

test('safeFileName strips directories and unsafe characters, keeps unicode', () => {
  assert.equal(safeFileName('../../etc/passwd'), 'passwd');
  assert.equal(safeFileName('C:\\x\\销售数据.csv'), '销售数据.csv');
  assert.equal(safeFileName('.env'), 'env');
  assert.equal(safeFileName(''), 'file');
});

test('mapCodexEvent translates the Codex JSON stream', () => {
  assert.deepEqual(mapCodexEvent({ type: 'thread.started', thread_id: 't1' }), { type: 'thread', threadId: 't1' });
  assert.equal(mapCodexEvent({ type: 'turn.started' }), null);
  assert.equal(mapCodexEvent('garbage'), null);

  const cmd = mapCodexEvent({
    type: 'item.completed',
    item: { id: 'item_2', type: 'command_execution', command: 'ls', aggregated_output: 'a\n', exit_code: 0, status: 'completed' },
  });
  assert.deepEqual(cmd, {
    type: 'item', itemId: 'item_2', phase: 'completed', kind: 'command',
    command: 'ls', output: 'a\n', exitCode: 0, status: 'completed',
  });

  const change = mapCodexEvent(
    { type: 'item.completed', item: { id: 'i', type: 'file_change', status: 'completed', changes: [{ path: path.join('/ws', 'src', 'a.js'), kind: 'add' }] } },
    '/ws',
  );
  assert.deepEqual(change.changes, [{ path: 'src/a.js', kind: 'add' }]);

  assert.deepEqual(mapCodexEvent({ type: 'turn.failed', error: { message: 'boom' } }), { type: 'failure', message: 'boom' });
  assert.equal(mapCodexEvent({ type: 'item.completed', item: { id: 'x', type: 'something_new' } }).kind, 'other');
});

test('long command output is clipped to its tail', () => {
  const out = mapCodexEvent({
    type: 'item.completed',
    item: { id: 'i', type: 'command_execution', command: 'x', aggregated_output: 'a'.repeat(50_000) + 'END' },
  }).output;
  assert.ok(out.length < 13_000);
  assert.ok(out.endsWith('END'));
});

test('sanitizeResponsesBody drops what the upstream API rejects', () => {
  const { body, dropped } = sanitizeResponsesBody({
    model: 'm',
    tools: [{ type: 'function', name: 'shell' }, { type: 'web_search' }, { type: 'namespace' }, { type: 'custom', name: 'apply_patch' }],
    reasoning: { effort: 'medium', summary: 'auto' },
  });
  assert.deepEqual(body.tools.map((t) => t.type), ['function', 'custom']);
  assert.deepEqual(body.reasoning, { summary: 'auto' });
  assert.deepEqual(dropped, ['tool:web_search', 'tool:namespace', 'reasoning.effort:medium']);

  const none = sanitizeResponsesBody({ tools: [{ type: 'web_search' }], tool_choice: 'auto', reasoning: { effort: 'low' } }).body;
  assert.deepEqual(none, {});
});
