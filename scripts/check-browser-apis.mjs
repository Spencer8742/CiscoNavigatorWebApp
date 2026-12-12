#!/usr/bin/env node
/**
 * Fail when the built panel touches a browser API newer than its floor.
 *
 * RoomOS runs the panel in Chromium 102 and nobody can update it
 * (docs/ROOMOS.md §1). Vite's `build.target: 'chrome102'` lowers syntax only;
 * an API that 102 lacks builds cleanly and throws on the wall. Three layers
 * keep that from shipping, each covering what the others cannot:
 *
 *  1. panel/tsconfig.json `lib: ES2021` — an ES built-in from a later edition
 *     (`toSorted`, `Promise.withResolvers`, `Object.groupBy`, Set methods)
 *     does not typecheck.
 *  2. eslint-plugin-compat (eslint.config.mjs) — reads the source, but its
 *     Web API data is incomplete: it misses `URL.canParse`,
 *     `AbortSignal.any` and `document.startViewTransition`, among others.
 *  3. This script — MDN's browser-compat-data, checked against the bundle
 *     that actually ships.
 *
 * How: for every Web API and JS built-in whose Chrome support starts after
 * the floor, look for it in the bundle where it cannot be mistaken for
 * anything else — names a minifier does not touch:
 *
 *  - a newer global itself (`ViewTransition`, `Iterator`)
 *  - a member read off its own global (`URL.canParse`, `AbortSignal.any`,
 *    `Promise.withResolvers`, `Object.groupBy`)
 *  - a member of one of the singletons the page reaches by name
 *    (`document.startViewTransition`, `navigator.userActivation`, …)
 *
 * A member called on a mangled local (`e.checkVisibility()`) is invisible
 * to this, which is what layers 1 and 2 are for. Matching bare member names
 * instead was tried: the app's own fields (`.available`, `.camera`) collide
 * with obscure newer APIs and drown the real findings.
 *
 * A use guarded by feature detection is legitimate: list it in ALLOWED with
 * the reason, and the check moves on.
 *
 *   node scripts/check-browser-apis.mjs            (after building the panel)
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import bcd from '@mdn/browser-compat-data' with { type: 'json' };

const FLOOR = 102;
const BUNDLE_DIR = new URL('../panel/dist/a/', import.meta.url).pathname;

/**
 * Names that are used on purpose, behind a feature check. Each entry says
 * where and why, so the list is reviewed rather than grown.
 */
const ALLOWED = new Map([
  [
    'Symbol.dispose',
    '@preact/signals-core does `fn[Symbol.dispose] = fn` for `using` support. On 102 the key is ' +
      'undefined, so it sets a property named "undefined" on a function — harmless, and never read.',
  ],
]);

/** The first Chrome version that shipped this, unflagged and unprefixed. */
function chromeSince(compat) {
  const raw = compat?.support?.chrome;
  if (!raw) return Infinity;
  const entries = Array.isArray(raw) ? raw : [raw];
  let best = Infinity;
  for (const e of entries) {
    if (e.flags || e.prefix || e.alternative_name || e.partial_implementation) continue;
    if (e.version_removed) continue;
    const v = e.version_added;
    if (typeof v !== 'string') continue;
    const n = Number.parseFloat(v.replace(/^≤/, ''));
    if (Number.isFinite(n)) best = Math.min(best, n);
  }
  return best;
}

/** Member name as it appears in code: `canParse_static` is `URL.canParse`. */
function memberName(key) {
  return key.replace(/_static$/, '');
}

/** The global instance each interface's members are reached through, by name. */
const SINGLETONS = {
  Document: ['document'],
  Navigator: ['navigator'],
  Window: ['window', 'self', 'globalThis'],
  Crypto: ['crypto'],
  Performance: ['performance'],
  Screen: ['screen'],
  Location: ['location'],
  History: ['history'],
};

const IDENT = /^[A-Za-z_$][\w$]*$/;
/** "pattern source" → "what it is (Chrome N)" */
const checks = new Map();
const escape = (s) => s.replace(/[$]/g, '\\$&');

function collect(tree) {
  for (const [owner, node] of Object.entries(tree)) {
    if (!node || typeof node !== 'object' || !IDENT.test(owner)) continue;
    const ownSince = chromeSince(node.__compat);
    if (node.__compat && ownSince > FLOOR && !node.__compat.status?.deprecated) {
      // The global itself, used: read from (`Name.`), called (`Name(` — a
      // minifier never leaves a space there), or after new/typeof/instanceof.
      // A bare word is not enough: "Viewport" in a label string is not the
      // Viewport API.
      const name = escape(owner);
      checks.set(
        `(?<![.\\w$"'\`])${name}(?=\\??\\.|\\()|(?:new|typeof|instanceof)\\s+${name}(?![\\w$])`,
        `${owner} (Chrome ${label(ownSince)})`,
      );
    }
    for (const [key, member] of Object.entries(node)) {
      if (key === '__compat' || !member?.__compat || key.endsWith('_event')) continue;
      const name = memberName(key);
      if (!IDENT.test(name)) continue;
      const since = chromeSince(member.__compat);
      if (since <= FLOOR || member.__compat.status?.deprecated) continue;
      const receivers = [owner, ...(SINGLETONS[owner] ?? [])];
      for (const receiver of receivers) {
        checks.set(
          `(?<![.\\w$])${escape(receiver)}\\s*(?:\\?\\.|\\.)\\s*${escape(name)}(?![\\w$])`,
          `${owner}.${name} (Chrome ${label(since)})`,
        );
      }
    }
  }
}

function label(since) {
  return since === Infinity ? 'none' : String(since);
}

collect(bcd.api);
collect(bcd.javascript.builtins);

let files;
try {
  files = readdirSync(BUNDLE_DIR).filter((f) => f.endsWith('.js'));
} catch {
  console.error(`No panel build at ${BUNDLE_DIR} — run \`npm run build --workspace panel\` first.`);
  process.exit(2);
}

const problems = [];
for (const file of files) {
  const code = readFileSync(join(BUNDLE_DIR, file), 'utf8');
  for (const [source, what] of checks) {
    const m = new RegExp(source).exec(code);
    if (!m) continue;
    const name = what.split(' ')[0];
    if (ALLOWED.has(name)) continue;
    const at = m.index;
    problems.push(`${file}: ${what}\n    …${code.slice(Math.max(0, at - 60), at + 60).replace(/\s+/g, ' ')}…`);
  }
}

if (problems.length > 0) {
  console.error(`Browser APIs newer than Chrome ${FLOOR} in the panel bundle:\n`);
  for (const p of problems) console.error(`  ${p}\n`);
  console.error(
    'Each of these throws or is undefined on a Room Navigator. Replace it, or, if it is ' +
      'feature-detected, add it to ALLOWED in scripts/check-browser-apis.mjs with the reason.',
  );
  process.exit(1);
}
console.log(`Panel bundle uses no browser API newer than Chrome ${FLOOR} (${checks.size} patterns checked).`);
