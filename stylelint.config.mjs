// The panel's CSS floor, Chromium 102 — the CSS half of the guard described
// in eslint.config.mjs and scripts/check-browser-apis.mjs. This catches what
// docs/ROOMOS.md §1 bans (`:has()`, nesting, container queries, the
// dvh/svh/lvh units, lch/oklch) before it reaches a wall.
//
// It does not know `color-mix()`; the panel uses that only inside
// `@supports (color: color-mix(...))` with a plain-colour fallback before it.
export default {
  plugins: ['stylelint-no-unsupported-browser-features'],
  rules: {
    'plugin/no-unsupported-browser-features': [
      true,
      {
        browsers: ['chrome >= 102'],
        severity: 'error',
        // Partial support is what a fallback is for: `scrollbar-width` sits
        // beside `::-webkit-scrollbar`, and the multicolumn layout used does
        // not touch the unsupported parts.
        ignorePartialSupport: true,
        // `system-ui` / `ui-*` keywords in a font stack degrade to the next
        // family in the stack; that is the point of a stack.
        ignore: ['extended-system-fonts'],
      },
    ],
  },
};
