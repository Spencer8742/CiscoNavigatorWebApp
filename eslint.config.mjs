// The panel's API floor, enforced rather than remembered.
//
// RoomOS ships Chromium 102 (docs/ROOMOS.md §1) and the user cannot update
// it. Vite's `build.target: 'chrome102'` only lowers SYNTAX: a call to an API
// newer than 102 — `Array.prototype.toSorted`, `Promise.withResolvers`, the
// Set methods — builds cleanly and throws on the wall. This fails CI instead.
// The targets come from `browserslist` in panel/package.json.
//
// Only the code that ships to the panel is linted: panel/src, and shared/,
// which the panel bundles. The server runs on Node 22 and is not held to it.
import tseslint from 'typescript-eslint';
import compat from 'eslint-plugin-compat';

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**', '.claude/**', 'android/**'] },
  {
    files: ['panel/src/**/*.{ts,tsx}', 'shared/**/*.ts'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    plugins: { compat },
    settings: {
      // Check ES built-ins too, not only Web APIs: they are the half of the
      // problem esbuild silently passes through.
      lintAllEsApis: true,
    },
    rules: {
      'compat/compat': 'error',
      'no-restricted-properties': [
        'error',
        {
          object: 'crypto',
          property: 'randomUUID',
          message:
            'Only defined in a secure context, and panels are provisioned over plain http:// too. ' +
            'Use crypto.getRandomValues, which works in both.',
        },
      ],
    },
  },
);
