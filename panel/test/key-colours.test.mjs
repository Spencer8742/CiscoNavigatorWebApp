import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

/**
 * A key's colour is three things that have to agree: the word the config
 * accepts (`tone:` in dashboard.yaml), the attribute the panel writes on the
 * key, and a rule in the stylesheet that draws it.
 *
 * Nothing but this checks the third. A tone the config accepts and no rule
 * draws is a key that silently looks like every other, which is how "make
 * Office Power green" would be reported as done and change nothing. And in
 * the Ambient look a coloured key has a second rule, because there it is
 * tinted over glass and not over the picture.
 */

const bundle = await build({
  entryPoints: [new URL('../../shared/config.ts', import.meta.url).pathname],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
});
const { CONTROL_TONES } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const css = (name) => readFileSync(new URL(`../src/styles/${name}.css`, import.meta.url), 'utf8');
const screens = css('screens');
const ambient = css('ambient');
const tokens = css('tokens');

/** The declarations of the first rule whose selector list has this selector. */
function rule(sheet, selector) {
  const at = sheet.indexOf(`${selector} {`);
  if (at === -1) return null;
  return sheet.slice(sheet.indexOf('{', at) + 1, sheet.indexOf('}', at));
}

const coloured = CONTROL_TONES.filter((tone) => tone !== 'default');

test('green is a colour a key can be', () => {
  assert.ok(CONTROL_TONES.includes('green'));
  assert.deepEqual(coloured, ['accent', 'green', 'danger']);
});

test('every colour a key can be has a rule that draws it', () => {
  for (const tone of coloured) {
    const drawn = rule(screens, `.macro-btn-face[data-tone='${tone}']`);
    assert.ok(drawn, `no rule for a ${tone} key`);
    assert.match(drawn, /background:/, `a ${tone} key has no colour of its own`);
    assert.match(drawn, /\bcolor:/, `a ${tone} key's icon has no colour`);
  }
});

test('in the Ambient look every coloured key is tinted over glass, not over the picture', () => {
  for (const tone of coloured) {
    const drawn = rule(ambient, `html[data-look='ambient'] .macro-btn-face[data-tone='${tone}']`);
    assert.ok(drawn, `a ${tone} key has no Ambient rule, so its tint is whatever the sky makes it`);
    assert.match(drawn, /var\(--key-glass\)/, `a ${tone} key is not on glass`);
  }
});

test('the colours a rule asks for exist in both themes', () => {
  // A custom property that is only defined for one theme is a key with no
  // colour in the other, and no error anywhere.
  const dark = tokens.slice(0, tokens.indexOf("html[data-theme='light'] {"));
  const light = tokens.slice(tokens.indexOf("html[data-theme='light'] {"));
  for (const name of ['--green', '--green-soft', '--green-dim']) {
    assert.match(dark, new RegExp(`${name}:`), `${name} is missing from the dark theme`);
    assert.match(light, new RegExp(`${name}:`), `${name} is missing from the light theme`);
  }
  const dusk = ambient.slice(0, ambient.indexOf("html[data-look='ambient'][data-theme='light'] {"));
  for (const name of ['--on', '--on-text', '--lit', '--lit-text', '--lit-bar', '--key-glass', '--key-danger']) {
    assert.match(dusk, new RegExp(`${name}:`), `${name} is missing from the Ambient look`);
  }
});

test('a light that is on and anything else that is on are two different keys', () => {
  const on = rule(ambient, "html[data-look='ambient'] .tile[aria-pressed='true']");
  const lit = rule(ambient, "html[data-look='ambient'] .tile.is-light[aria-pressed='true']");
  assert.match(on, /var\(--on\)/);
  assert.match(lit, /var\(--lit\)/);
});
