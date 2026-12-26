/**
 * Panel authentication.
 *
 * This looks over-engineered for "read a token" until you know the RoomOS
 * constraint driving it (docs/ROOMOS.md §5):
 *
 *   > Web apps: data is persisted but by default deleted once every day.
 *
 * So localStorage on this device is NOT durable. A session cookie or a
 * stored-only token would be wiped nightly and the panel would wake up
 * showing a login screen — to a wall-mounted device with no user and a soft
 * keyboard Cisco itself describes as unsuitable for text entry.
 *
 * The fix: the token is provisioned IN THE URL the device is configured with.
 *
 *     https://panel.your.lan/?t=<PANEL_TOKEN>
 *
 * RoomOS reloads exactly that URL every time, so the token is always
 * recoverable no matter what was erased. localStorage is used purely as a
 * cache, and once the token is safely in it we strip it from the visible URL
 * so it does not sit on screen in a room full of people. Reloads from inside
 * the page put it back first (`reloadPanel`).
 *
 * The panel's own id rides in the same URL for the same reason:
 *
 *     https://panel.your.lan/?t=<PANEL_TOKEN>&panel=office
 *
 * It is NOT stripped. It is not a secret, and leaving it visible is the only
 * way to tell from the address which panel a browser is pretending to be.
 *
 * `&setup=1` beside it says this browser is not the panel but somebody
 * setting it up from a computer — see "Setting a panel up from somewhere
 * else" in shared/protocol.ts. It stays in the address for the same reason
 * the id does.
 */

import { PANEL_ID_PATTERN } from '@shared/protocol.ts';
import { isIOS, isStandalone } from '~/lib/device.ts';

const STORAGE_KEY = 'np.token';

let token: string | null = null;
let panelId: string | null = null;
let setup = false;

/**
 * Resolve the token, in priority order:
 *   1. `?t=` in the URL   — the durable, provisioned source of truth
 *   2. localStorage       — a cache; may have been wiped at any time
 *
 * The panel's own id (`?panel=office`) is read the same way and for the same
 * reason: it decides which settings this panel gets, so it has to survive the
 * nightly wipe, and only the provisioned URL does.
 *
 * Call once at boot, before anything opens a socket.
 */
export function initAuth(): void {
  let fromUrl: string | null = null;
  let idFromUrl: string | null = null;

  try {
    const params = new URLSearchParams(window.location.search);
    fromUrl = params.get('t');
    idFromUrl = params.get('panel');
    setup = params.get('setup') === '1';
  } catch {
    /* malformed query string — fall through to storage */
  }

  /*
   * The URL and nothing else.
   *
   * The token is cached in localStorage because it is a secret the nightly
   * wipe destroys and the panel cannot ask for again. The id is neither: it
   * is in the URL RoomOS reloads every time, so there is nothing for a cache
   * to recover. Caching it anyway makes a browser that has opened two panels
   * keep answering with the first one — which is how this line was found —
   * and leaves no way back to the shared settings short of clearing storage.
   */
  panelId = readPanelId(idFromUrl);

  if (fromUrl) {
    token = fromUrl;
    // Strip only once the cache provably holds it. If storage is disabled or
    // full, the address is the only copy left, and every in-page reload
    // reloads the address as it now reads.
    if (persistToken(fromUrl) && !keepTokenForHomeScreen()) stripTokenFromUrl();
    return;
  }

  try {
    token = localStorage.getItem(STORAGE_KEY);
  } catch {
    token = null;
  }
}

/**
 * Cache the token, and say whether it really is cached.
 *
 * Read back rather than trusting setItem: a quota or a disabled store does
 * not always throw, and stripping the address on a write that did not land
 * leaves the panel one reload away from having no token at all.
 */
function persistToken(value: string): boolean {
  try {
    localStorage.setItem(STORAGE_KEY, value);
    return localStorage.getItem(STORAGE_KEY) === value;
  } catch {
    return false;
  }
}

/**
 * Reload the panel without losing its token. Every in-page reload goes
 * through here: the error boundary, the server's `reload` broadcast and the
 * button in Settings.
 *
 * `location.reload()` reloads the address as it reads now, which is the
 * address with the token stripped. That is only safe while localStorage
 * still holds it, and on RoomOS storage is wiped daily while the panel is
 * running (docs/ROOMOS.md §5). So the reload goes to the current address
 * with the in-memory token put back; the next load caches and strips it
 * again. RoomOS's own reloads use the provisioned URL and never come here.
 */
export function reloadPanel(): void {
  const next = reloadUrl(window.location.href, token);
  if (next === window.location.href) window.location.reload();
  else window.location.replace(next);
}

/**
 * The address to reload: this one, `?panel=` and the rest kept, with `t`
 * restored. The fragment goes, because a replace() that differs from the
 * current address only by its fragment scrolls instead of loading, and
 * nothing here routes by fragment.
 */
export function reloadUrl(href: string, current: string | null): string {
  try {
    const url = new URL(href);
    if (current) url.searchParams.set('t', current);
    url.hash = '';
    return url.href;
  } catch {
    return href;
  }
}

/**
 * Whether the token has to stay in the address bar.
 *
 * On an iPhone or iPad, "Add to Home Screen" saves the address the page is
 * showing at that moment, and the home-screen app it creates gets storage of
 * its own — Safari's cached token does not come with it. So in Safari the
 * token is left where it is: stripping it would make the icon launch a panel
 * with no token and nowhere to type one. Once launched from the home screen,
 * the saved address already has it and it can go as usual.
 */
function keepTokenForHomeScreen(): boolean {
  return isIOS() && !isStandalone();
}

/**
 * Remove `t` from the address bar without navigating.
 *
 * replaceState is safe here: RoomOS gives us no address bar and no back
 * button, and we never rely on the URL for routing (see state/ui.ts). This is
 * purely so the token is not visible if someone attaches remote DevTools or
 * the app is opened on a desktop browser for development.
 */
function stripTokenFromUrl(): void {
  try {
    const url = new URL(window.location.href);
    if (!url.searchParams.has('t')) return;
    url.searchParams.delete('t');
    const clean = url.pathname + (url.searchParams.toString() ? '?' + url.searchParams : '') + url.hash;
    window.history.replaceState(null, '', clean);
  } catch {
    /* not fatal — worst case the token stays in a URL nobody can see */
  }
}

export function getToken(): string | null {
  return token;
}

/**
 * Which panel this is, or null for "use the shared settings".
 *
 * Validated here as well as on the server so a typo in a provisioned URL
 * fails the same way at both ends — the panel falls back to the shared
 * defaults rather than asking for a scope the backend will not honour.
 */
export function getPanelId(): string | null {
  return panelId;
}

/**
 * Whether this browser is setting a panel up rather than being one.
 *
 * Read when it is needed, never into a constant at the top of a module:
 * modules are evaluated before `initAuth` has read the address.
 */
export function isSetup(): boolean {
  return setup;
}

/**
 * The address that sets a panel up from this browser.
 *
 * `target` is the panel's id, or null for the settings every panel shares;
 * `undefined` is the way out — this browser as itself again, naming nobody.
 * The token is put back, as `reloadUrl` does, because the address in the bar
 * has had it taken out.
 */
export function setupUrl(href: string, current: string | null, target: string | null | undefined): string {
  try {
    const url = new URL(href);
    if (current) url.searchParams.set('t', current);
    url.searchParams.delete('panel');
    url.searchParams.delete('setup');
    if (target !== undefined) {
      if (target) url.searchParams.set('panel', target);
      url.searchParams.set('setup', '1');
    }
    url.hash = '';
    return url.href;
  } catch {
    return href;
  }
}

/**
 * The address a panel is given so that it is the panel called `id`: this
 * server, the token it needs, and its name. What is typed into the
 * Navigator's web app setting, or opened on a tablet.
 */
export function panelUrl(href: string, current: string | null, id: string): string {
  try {
    const url = new URL(href);
    const address = new URL(url.pathname, url.origin);
    if (current) address.searchParams.set('t', current);
    address.searchParams.set('panel', id);
    return address.href;
  } catch {
    return href;
  }
}

/** Go and set a panel up, or (`undefined`) stop. Loads the page again: a panel's identity is its address. */
export function openSetup(target: string | null | undefined): void {
  window.location.assign(setupUrl(window.location.href, token, target));
}

function readPanelId(value: string | null): string | null {
  if (!value) return null;
  const id = value.trim().toLowerCase();
  return PANEL_ID_PATTERN.test(id) ? id : null;
}

/** Authorization header, or an empty object when auth is disabled. */
export function authHeaders(): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/**
 * The WebSocket URL, with the token as a query parameter.
 *
 * The browser WebSocket API cannot set request headers — that is a hard
 * limitation of the standard, not an oversight here — so the token has to
 * ride in the query string. It is acceptable in this deployment because the
 * connection is WSS on a LAN, the URL is never logged by the backend
 * (server/src/lib/log.ts redacts it), and the token grants access only to a
 * dashboard whose reachable entities are themselves allow-listed.
 */
export function socketUrl(): string {
  return wsUrl('/ws');
}

export function wakeSocketUrl(): string {
  return wsUrl('/api/assist/wake');
}

function wsUrl(path: string): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const query = new URLSearchParams();
  if (token) query.set('t', token);
  // The id has to be here rather than sent after connecting: the backend puts
  // this panel's preferences in `hello`, which it sends before the panel has
  // said anything at all.
  if (panelId) query.set('panel', panelId);
  if (setup) query.set('setup', '1');
  const q = query.toString();
  return q ? `${proto}//${window.location.host}${path}?${q}` : `${proto}//${window.location.host}${path}`;
}
