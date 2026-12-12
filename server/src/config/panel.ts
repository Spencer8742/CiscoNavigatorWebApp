import type { DashboardConfig } from '@shared/config.ts';

/**
 * The configuration as a panel may see it.
 *
 * The validated config goes to every panel in `hello`, on every hot reload,
 * and from /api/config — which also means to every Nest Hub the cast keeper
 * points at the dashboard. Most of it is exactly what the panel needs to
 * draw. Two kinds of value in it are not:
 *
 * - **Home Assistant webhook ids.** A webhook is unauthenticated by design:
 *   the id IS the credential, and anyone who has it can fire the automation
 *   straight at Home Assistant, past this backend and its allow-list.
 * - **SSH commands.** The panel names a key and the backend runs the command
 *   configured for it; the command line itself is never needed on the panel,
 *   and it is the kind of string that ends up carrying a token or password.
 *
 * Both are blanked rather than removed, so the shape the panel's types
 * describe does not change. The panel presses keys by id (see
 * `ClientMessage` `control`), so nothing it does depends on either value.
 */

const cache = new WeakMap<DashboardConfig, DashboardConfig>();

export function panelConfig(config: DashboardConfig): DashboardConfig {
  const hit = cache.get(config);
  if (hit) return hit;
  const copy = structuredClone(config);
  redact(copy);
  cache.set(config, copy);
  return copy;
}

/**
 * Walk everything rather than following the known paths to actions.
 *
 * Actions appear on keys, on long-press steps, and wherever the config grows
 * them next; a walk keyed on the action's own `kind` cannot miss a new place
 * one is allowed to appear.
 */
function redact(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) redact(item);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const obj = value as Record<string, unknown>;
  if (obj['kind'] === 'webhook' && typeof obj['id'] === 'string') obj['id'] = '';
  if (obj['kind'] === 'ssh' && typeof obj['run'] === 'string') obj['run'] = '';
  for (const child of Object.values(obj)) redact(child);
}
