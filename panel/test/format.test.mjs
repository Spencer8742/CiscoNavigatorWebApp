import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

/**
 * A locale or time zone the engine rejects must not take the clock down.
 *
 * `en_GB` (underscore) is a RangeError in every engine, and Chromium 102's
 * tzdata predates `Europe/Kyiv`. The Home clock formats on every render, so a
 * throw there is an ErrorBoundary reload loop on every panel. Node knows
 * Kyiv, so an invented zone stands in for it here.
 */

const bundle = await build({
  entryPoints: [new URL('../src/lib/format.ts', import.meta.url).pathname],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
});

let moduleId = 0;
async function load() {
  return import(
    `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}#${++moduleId}`
  );
}

/** Capture console.warn for one test. */
function warnings(t) {
  const seen = [];
  t.mock.method(console, 'warn', (...args) => seen.push(args));
  return seen;
}

const at = new Date('2026-01-15T14:32:00Z');

test('a valid locale and zone format as before', async () => {
  const { formatTime, formatNumber } = await load();
  assert.equal(formatTime(at, { locale: 'en-GB', timezone: 'Europe/Berlin', hour12: false }), '15:32');
  assert.equal(formatNumber(1234.5, 'de-DE', 1), '1.234,5');
});

test('an underscore locale falls back instead of throwing', async (t) => {
  const seen = warnings(t);
  const { formatTime, formatDate, formatNumber, formatTemp } = await load();
  const opts = { locale: 'en_GB', timezone: 'UTC', hour12: false };

  assert.equal(formatTime(at, opts), '14:32');
  assert.equal(formatDate(at, opts), 'Thursday 15 January');
  assert.equal(formatNumber(1234.5, 'en_GB', 1), '1,234.5');
  assert.equal(formatTemp(21.5, '°C', 'en_GB'), '21.5°C');

  // Again, as the clock does every second: cached, so no retry and no new warning.
  formatTime(at, opts);
  assert.equal(seen.length, 2, 'one warning for the dates, one for the numbers');
});

test('a zone the engine does not know falls back to the device clock', async (t) => {
  const seen = warnings(t);
  const { formatTime, formatMeridiem } = await load();
  const opts = { locale: 'en-US', timezone: 'Mars/Olympus_Mons', hour12: true };

  const expected = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', hour12: true })
    .formatToParts(at)
    .filter((p) => p.type !== 'dayPeriod')
    .map((p) => p.value)
    .join('')
    .trim();
  assert.equal(formatTime(at, opts), expected);
  assert.match(formatMeridiem(at, opts), /^(AM|PM)$/);
  assert.equal(seen.length, 1, 'the bad zone is reported once');
});

test('a bad locale and a bad zone together still format', async (t) => {
  warnings(t);
  const { formatTime, formatPhotoDate } = await load();
  const opts = { locale: 'en_GB', timezone: 'Nowhere/Atlantis', hour12: false };
  assert.match(formatTime(at, opts), /^\d\d:32$/);
  assert.match(formatPhotoDate('2024-08-01T12:00:00Z', opts), /2024/);
});
