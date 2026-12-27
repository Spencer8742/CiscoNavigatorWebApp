import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

/**
 * Seerr on the panel: whether a search looks beyond the library at all, what
 * a poster says about where a title stands, and which seasons a request
 * names.
 *
 * The last is the one that costs something when it is wrong. The page shows
 * a tick beside each season that will be asked for; if what is sent differs
 * from what is ticked, somebody asks for one season and gets seven.
 */

const bundle = await build({
  stdin: {
    contents: `export {
        seerrChosenSeasons, seerrKey, seerrLine, seerrMark, seerrOn, seerrOpenSeasons, seerrOpensPlex, seerrRequestLabel,
      } from './state/seerr.ts';
      export { health, prefs } from './state/ui.ts';`,
    resolveDir: new URL('../src', import.meta.url).pathname,
  },
  tsconfig: new URL('../tsconfig.json', import.meta.url).pathname,
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  define: { __APP_VERSION__: '"test"' },
  plugins: [{
    name: 'auth-fixture',
    setup(builder) {
      builder.onResolve({ filter: /^~\/net\/auth\.ts$/ }, ({ path }) => ({ path, namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
        contents: `export function getPanelId() { return null; }
          export function isSetup() { return false; }
          export function getToken() { return null; }`,
        loader: 'js',
      }));
    },
  }],
});

const saved = globalThis.window;
globalThis.window = undefined;
const mod = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
globalThis.window = saved;

const season = (number, state, title = `Season ${number}`) => ({ number, title, episodes: 10, state });
const SEASONS = [season(1, 'available'), season(2, 'processing'), season(3, 'none'), season(4, 'partial'), season(5, 'none', 'The Last One')];

const item = (extra = {}) => ({
  id: 603, media: 'movie', title: 'The Matrix', year: 1999, art: null, backdrop: null, summary: null, state: 'none', plex: null, ...extra,
});
const PLEX = { id: '10', kind: 'movie', title: 'The Matrix' };

test('a search looks beyond the library only with a Seerr, and only on a panel that may ask', () => {
  const health = (seerr) => ({ ...(mod.health.value ?? {}), plex: true, ...(seerr === undefined ? {} : { seerr }) });
  mod.health.value = null;
  assert.equal(mod.seerrOn.value, false, 'before the backend has said anything');
  mod.health.value = health(undefined);
  assert.equal(mod.seerrOn.value, false, 'a backend from before Seerr says nothing of it');
  mod.health.value = health(false);
  assert.equal(mod.seerrOn.value, false);
  mod.health.value = health(true);
  assert.equal(mod.seerrOn.value, true, 'requests are on unless a panel turns them off');
  mod.prefs.value = { ...mod.prefs.value, plexRequests: false };
  assert.equal(mod.seerrOn.value, false, 'a panel told not to ask does not');
  mod.prefs.value = { ...mod.prefs.value, plexRequests: true };
  assert.equal(mod.seerrOn.value, true);
});

test('a poster says where a title stands, and nothing for one nobody has', () => {
  assert.equal(mod.seerrMark('available'), 'In Plex');
  assert.equal(mod.seerrMark('partial'), 'Partly in Plex');
  assert.equal(mod.seerrMark('processing'), 'Requested');
  assert.equal(mod.seerrMark('pending'), 'Awaiting approval');
  assert.equal(mod.seerrMark('none'), null);
  for (const state of ['available', 'partial', 'processing', 'pending', 'none']) {
    assert.ok(mod.seerrLine(state).length > 0, `its page says something for ${state}`);
  }
  assert.equal(mod.seerrLine('none'), 'Not in Plex');
});

test('only seasons nobody has and nobody has asked for can be asked for', () => {
  assert.deepEqual(mod.seerrOpenSeasons(SEASONS), [3, 5]);
  assert.deepEqual(mod.seerrOpenSeasons([]), []);
  assert.deepEqual(mod.seerrOpenSeasons([season(1, 'available'), season(2, 'pending')]), []);
});

test('what is asked for is what was picked: nothing to begin with, then only what somebody chose', () => {
  assert.deepEqual(mod.seerrChosenSeasons(SEASONS, null), [], 'nothing picked yet is nothing: a show is never asked for whole by default');
  assert.deepEqual(
    mod.seerrChosenSeasons([season(1, 'available'), season(2, 'none')], null),
    [2],
    'one season left to be had is no choice, so it is picked already',
  );
  assert.deepEqual(mod.seerrChosenSeasons([season(1, 'available'), season(2, 'none')], []), [], 'and can still be left out');
  assert.deepEqual(mod.seerrChosenSeasons([season(1, 'none'), season(2, 'none')], null), []);
  assert.deepEqual(mod.seerrChosenSeasons(SEASONS, [5]), [5]);
  assert.deepEqual(mod.seerrChosenSeasons(SEASONS, []), [], 'everything left out is nothing, not everything');
  assert.deepEqual(
    mod.seerrChosenSeasons(SEASONS, [1, 2, 5, 9]),
    [5],
    'a season that is in Plex, on its way, or not a season of this show is never part of a request',
  );
  assert.deepEqual(mod.seerrChosenSeasons(SEASONS, [5, 3]), [3, 5], 'in the show\'s order');
});

test('the request key says what it will ask for', () => {
  assert.equal(mod.seerrRequestLabel(SEASONS, []), 'Choose seasons');
  assert.equal(mod.seerrRequestLabel(SEASONS, [3]), 'Request Season 3');
  assert.equal(mod.seerrRequestLabel(SEASONS, [5]), 'Request The Last One', 'a season with a name is called by it');
  assert.equal(mod.seerrRequestLabel(SEASONS, [3, 5]), 'Request 2 seasons');
  const untouched = [season(1, 'none'), season(2, 'none')];
  assert.equal(mod.seerrRequestLabel(untouched, [1, 2]), 'Request all seasons');
  assert.equal(mod.seerrRequestLabel(untouched, [2]), 'Request Season 2');
});

test('pressing a result opens Plex only when all of it is there, somewhere this panel shows', () => {
  assert.equal(mod.seerrOpensPlex(item({ state: 'available', plex: PLEX })), true);
  assert.equal(mod.seerrOpensPlex(item({ state: 'available', plex: null })), false, 'in a library this panel was not given');
  assert.equal(mod.seerrOpensPlex(item({ state: 'partial', plex: PLEX })), false, 'a show with seasons still to be had can be asked for');
  assert.equal(mod.seerrOpensPlex(item({ state: 'none' })), false);
  assert.equal(mod.seerrOpensPlex(item({ state: 'processing' })), false);
});

test('a film and a show with the same TMDB number are different titles', () => {
  assert.equal(mod.seerrKey({ id: 603, media: 'movie' }), 'movie:603');
  assert.notEqual(mod.seerrKey({ id: 603, media: 'movie' }), mod.seerrKey({ id: 603, media: 'tv' }));
});
