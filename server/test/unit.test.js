import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PathError, diffSnapshots, listFiles, resolveInWorkspace, safeFileName, snapshot } from '../files.js';
import { mapCodexEvent } from '../codexEvents.js';
import { sanitizeResponsesBody, shrinkToFit } from '../llmProxy.js';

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

test('shrinkToFit leaves small requests untouched', () => {
  const body = { input: [{ type: 'message', content: [{ type: 'input_text', text: 'hi' }] }] };
  const result = shrinkToFit(body, 10_000);
  assert.equal(result.body, body);
  assert.deepEqual(result.actions, []);
});

test('shrinkToFit drops the oldest images first, only as many as needed', () => {
  const image = (n) => ({ type: 'input_image', image_url: 'data:image/png;base64,' + String(n).repeat(40_000) });
  const body = {
    input: [
      { type: 'function_call_output', call_id: 'a', output: [image(1)] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'look' }, image(2)] },
      { type: 'function_call_output', call_id: 'b', output: [image(3)] },
    ],
  };
  const { body: out, actions } = shrinkToFit(body, 60_000);
  assert.deepEqual(actions, ['images:2']);
  assert.equal(out.input[0].output[0].type, 'input_text');
  assert.equal(out.input[1].content[1].type, 'input_text');
  assert.equal(out.input[2].output[0].type, 'input_image', 'newest image is kept');
  assert.equal(body.input[0].output[0].type, 'input_image', 'the original request is not mutated');
  assert.ok(Buffer.byteLength(JSON.stringify(out)) <= 60_000);
  assert.deepEqual(shrinkToFit(body, 100_000).actions, ['images:1'], 'a looser budget drops fewer');
});

test('shrinkToFit trims the middle of long tool outputs when images are not enough', () => {
  const body = {
    input: [
      { type: 'function_call_output', call_id: 'a', output: 'HEAD' + 'x'.repeat(300_000) + 'TAIL' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'keep me' }] },
    ],
  };
  const { body: out, actions } = shrinkToFit(body, 50_000);
  assert.deepEqual(actions, ['tool_outputs:1']);
  assert.ok(out.input[0].output.startsWith('HEAD') && out.input[0].output.endsWith('TAIL'));
  assert.ok(out.input[0].output.length < 4000);
  assert.equal(out.input[1].content[0].text, 'keep me');
});

test('shrinkToFit compresses the oldest items of a long text-only history', () => {
  const script = 'cat > analysis.py <<EOF\n' + 'print(1)\n'.repeat(1500) + 'EOF';
  const input = [
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'RULES ' + 'r'.repeat(3000) }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'TASK ' + 't'.repeat(3000) }] },
  ];
  for (let i = 0; i < 30; i++) {
    input.push({ type: 'reasoning', id: `r${i}`, encrypted_content: 'e'.repeat(200) });
    input.push({ type: 'function_call', call_id: `c${i}`, name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', script] }) });
    input.push({ type: 'function_call_output', call_id: `c${i}`, output: `OUT${i} ` + 'o'.repeat(4000) });
    input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `step ${i} ` + 'm'.repeat(2000) }] });
  }
  const body = { model: 'm', input };
  const budget = 300_000;
  assert.ok(Buffer.byteLength(JSON.stringify(body)) > budget * 2);

  const { body: out, actions } = shrinkToFit(body, budget);
  assert.equal(actions.length, 1);
  assert.match(actions[0], /^old_items:\d+$/);
  const trimmedItems = Number(actions[0].split(':')[1]);
  assert.ok(trimmedItems > 0 && trimmedItems < 84, 'stops as soon as the request fits');
  assert.ok(Buffer.byteLength(JSON.stringify(out)) <= budget);
  assert.equal(out.input.length, input.length, 'no item is removed, so tool calls stay paired with outputs');
  assert.deepEqual(out.input[0], input[0], 'instructions are kept');
  assert.deepEqual(out.input[1], input[1], 'the opening request is kept');
  assert.deepEqual(out.input.slice(-8), input.slice(-8), 'the most recent exchange is kept');
  const firstCall = out.input[3];
  const args = JSON.parse(firstCall.arguments); // still valid JSON
  assert.ok(args.command[2].startsWith('cat > analysis.py') && args.command[2].endsWith('EOF'));
  assert.ok(args.command[2].length < 1000);
  assert.equal(out.input[2].encrypted_content, input[2].encrypted_content, 'reasoning items are untouched');
});
