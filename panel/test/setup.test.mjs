import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

/**
 * Setting a panel up from a browser somewhere else keeps what is changed as
 * a draft until Save (state/setup.ts). These are the rules of the draft:
 * what counts as a change, and what is left of it once the backend answers.
 */

const bundle = await build({
  entryPoints: [new URL('../src/state/setup.ts', import.meta.url).pathname],
  tsconfig: new URL('../tsconfig.json', import.meta.url).pathname,
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
});
const setup = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const saved = { look: 'ambient', homeTime: true, visiblePages: ['home', 'plex'], plexRoom: null };

test('a changed setting is in the draft, and one changed back is not', () => {
  let draft = setup.drafted({}, saved, 'look', 'classic');
  assert.deepEqual(draft, { look: 'classic' });

  draft = setup.drafted(draft, saved, 'homeTime', false);
  assert.deepEqual(draft, { look: 'classic', homeTime: false });

  // A switch turned off and on again is not something to save.
  draft = setup.drafted(draft, saved, 'homeTime', true);
  assert.deepEqual(draft, { look: 'classic' });

  draft = setup.drafted(draft, saved, 'look', 'ambient');
  assert.deepEqual(draft, {});
});

test('a list is compared by what is in it', () => {
  const draft = setup.drafted({}, saved, 'visiblePages', ['home']);
  assert.deepEqual(draft, { visiblePages: ['home'] });
  // A new array holding the saved pages is the saved setting.
  assert.deepEqual(setup.drafted(draft, saved, 'visiblePages', ['home', 'plex']), {});
  assert.deepEqual(setup.drafted({}, saved, 'plexRoom', null), {});
});

test('before the backend has answered, everything chosen is kept', () => {
  assert.deepEqual(setup.drafted({}, null, 'look', 'ambient'), { look: 'ambient' });
});

test('what the backend now holds leaves the draft, and the rest stays', () => {
  const draft = { look: 'classic', homeTime: false, visiblePages: ['home'] };
  // Saved in part: one setting was refused and is still to be saved.
  const after = { ...saved, look: 'classic', visiblePages: ['home'] };
  assert.deepEqual(setup.unsaved(draft, after), { homeTime: false });
  assert.deepEqual(setup.unsaved(draft, { ...after, homeTime: false }), {});
  // The panel writing something of its own does not touch the draft.
  assert.deepEqual(setup.unsaved(draft, { ...saved, lastPage: 'media' }), draft);
});

test("a panel's id reads as a name", () => {
  assert.equal(setup.panelLabel('living-room'), 'Living room');
  assert.equal(setup.panelLabel('den'), 'Den');
  assert.equal(setup.panelLabel('kids_room-2'), 'Kids room 2');
  assert.equal(setup.panelLabel(null), 'Shared settings');
});
