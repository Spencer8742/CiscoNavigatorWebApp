import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const result = await build({ entryPoints: [new URL('../src/state/hermes-turns.ts', import.meta.url).pathname], bundle: true, write: false, format: 'esm', platform: 'node' });
const { applyHermesEvent } = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));

const blank = { id: 1, role: 'agent', text: '', tools: [], status: 'streaming' };

test('an answer builds from deltas and settles on the final text', () => {
  let turn = blank;
  for (const text of ['It is ', 'sunny']) turn = applyHermesEvent(turn, { type: 'delta', text });
  assert.equal(turn.text, 'It is sunny');
  assert.equal(turn.status, 'streaming');
  turn = applyHermesEvent(turn, { type: 'done', text: 'It is sunny today.' });
  assert.deepEqual([turn.text, turn.status], ['It is sunny today.', 'done']);
  assert.equal(applyHermesEvent(turn, { type: 'done', text: '' }).text, 'It is sunny today.', 'an empty final keeps what streamed');
});

test('a finished tool replaces its running line and keeps the preview', () => {
  let turn = applyHermesEvent(blank, { type: 'tool', tool: 'search', state: 'started', preview: 'weather' });
  turn = applyHermesEvent(turn, { type: 'tool', tool: 'calendar', state: 'started', preview: 'today' });
  turn = applyHermesEvent(turn, { type: 'tool', tool: 'search', state: 'done', preview: '' });
  assert.deepEqual(turn.tools, [
    { tool: 'search', state: 'done', preview: 'weather' },
    { tool: 'calendar', state: 'started', preview: 'today' },
  ]);
  turn = applyHermesEvent(turn, { type: 'tool', tool: 'calendar', state: 'done', preview: '', error: true });
  assert.deepEqual(turn.tools[1], { tool: 'calendar', state: 'done', preview: 'today', error: true });
});

test('errors are shown after whatever had already arrived', () => {
  const partial = applyHermesEvent(blank, { type: 'delta', text: 'Half' });
  const failed = applyHermesEvent(partial, { type: 'error', message: 'Lost contact' });
  assert.deepEqual([failed.text, failed.status], ['Half\n\nLost contact', 'error']);
  assert.equal(applyHermesEvent(blank, { type: 'stopped' }).status, 'stopped');
});
