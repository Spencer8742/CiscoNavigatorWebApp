import { useEffect, useState } from 'preact/hooks';
import { Pressable } from '~/components/Pressable.tsx';
import { SettingsSection as Section } from '~/components/SettingsSection.tsx';
import { seerr, setPref } from '~/net/socket.ts';
import { health, prefs, showToast } from '~/state/ui.ts';
import { SEERR_KEY_MAX, SEERR_URL_MAX } from '@shared/protocol.ts';
import type { SeerrStatus } from '@shared/protocol.ts';

/**
 * Settings → Plex → Requests: connect a Seerr, see that it answers, and
 * choose whether this panel may ask it for things.
 *
 * The connection is the server's, not this panel's: made here, it is there
 * for every panel, and the address and the key never come back — what is
 * shown afterwards is the address, the version that answered, and whose key
 * it is. A Seerr named in the server's `.env` is shown the same way, with
 * nothing to change: the file wins.
 *
 * Whether a search on THIS panel looks beyond the library is the one thing
 * here that is the panel's own (`plexRequests`).
 */
export function SeerrSettings() {
  const configured = health.value?.seerr === true;
  const allowed = prefs.value.plexRequests;
  const [status, setStatus] = useState<SeerrStatus | null>(null);
  const [busy, setBusy] = useState<'check' | 'connect' | 'disconnect' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [url, setUrl] = useState('');
  const [key, setKey] = useState('');
  const [shown, setShown] = useState(false);
  const [leaving, setLeaving] = useState(false);

  const check = (): void => {
    setBusy('check');
    setError(null);
    seerr({ kind: 'status' })
      .then((r) => {
        if (r.kind === 'status') setStatus(r.status);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : 'The server did not answer'))
      .finally(() => setBusy(null));
  };

  // Asked when Settings is opened, and again when a Seerr appears or goes:
  // connected on another panel, it should not need this one closed and opened.
  useEffect(check, [configured]);

  const address = url.trim();
  const secret = key.trim();

  const connect = (): void => {
    if (!address || !secret || busy) return;
    setBusy('connect');
    setError(null);
    seerr({ kind: 'connect', url: address, apiKey: secret })
      .then((r) => {
        if (r.kind !== 'status') return;
        setStatus(r.status);
        setUrl('');
        setKey('');
        setShown(false);
        showToast('Seerr connected');
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : 'That did not work'))
      .finally(() => setBusy(null));
  };

  const disconnect = (): void => {
    if (busy) return;
    setBusy('disconnect');
    setError(null);
    seerr({ kind: 'disconnect' })
      .then((r) => {
        if (r.kind !== 'status') return;
        setStatus(r.status);
        setLeaving(false);
        showToast('Seerr disconnected');
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : 'That did not work'))
      .finally(() => setBusy(null));
  };

  const connected = status?.configured === true;

  return (
    <Section
      title="Requests"
      help={
        <>
          <p>
            Connect <strong>Seerr</strong> — the request manager that Overseerr and Jellyseerr became — and
            the search on the Plex page also finds every film and show that is not in the library. Each
            one says whether it is in Plex, has been asked for, or neither, and can be requested from its
            page; Seerr passes the request on to Radarr or Sonarr as it does for its own website.
          </p>
          <p>
            It needs Seerr's address as the server reaches it, and its API key: in Seerr, Settings →
            General → API Key. The key is kept on the server, beside the config, and is never sent to a
            panel. It can also be set in the server's <code>.env</code> as <code>SEERR_URL</code> and{' '}
            <code>SEERR_API_KEY</code>, which then wins over what is entered here.
          </p>
          <p>
            A request made with the API key is made as the Seerr account that owns it, which usually
            means it is approved at once. On a panel that anybody passing can reach, turn requests off:
            its search then looks no further than the library.
          </p>
        </>
      }
    >
      {status === null ? (
        <p class="settings-note">{error ?? 'Asking the server…'}</p>
      ) : connected ? (
        <>
          <div class="settings-page-grid" role="group" aria-label="Requests on this panel">
            <Pressable
              class={allowed ? 'settings-page is-active' : 'settings-page'}
              onPress={() => setPref('plexRequests', !allowed)}
              ariaPressed={allowed}
              ariaLabel={`Search and request on this panel ${allowed ? 'on' : 'off'}`}
            >
              <span>Search and request on this panel</span>
              <span class="settings-page-state">{allowed ? 'On' : 'Off'}</span>
            </Pressable>
          </div>

          {/* What the check found, laid out as the players check lays out its own. */}
          <div class="plex-check">
            <div class="rows">
              <div class="rows-row">
                <span class="rows-key">Seerr</span>
                <span class="rows-val" data-tone={status.ok ? 'ok' : 'danger'}>
                  {status.ok ? `Connected${status.version ? ` · version ${status.version}` : ''}` : 'Not answering'}
                </span>
              </div>
              {status.url ? (
                <div class="rows-row">
                  <span class="rows-key">Address</span>
                  <span class="rows-val">{status.url}</span>
                </div>
              ) : null}
              {status.ok ? (
                <div class="rows-row">
                  <span class="rows-key">Requests are made as</span>
                  <span class="rows-val">{status.user ?? 'The owner of the API key'}</span>
                </div>
              ) : null}
              <div class="rows-row">
                <span class="rows-key">Set in</span>
                <span class="rows-val">{status.source === 'env' ? 'The server’s .env file' : 'Settings'}</span>
              </div>
            </div>
          </div>
          {!status.ok && status.error ? <p class="apple-tv-error">{status.error}</p> : null}
          {error ? <p class="apple-tv-error">{error}</p> : null}

          <div class="settings-actions">
            <Pressable class="settings-action" onPress={check} disabled={busy !== null} ariaLabel="Check Seerr again">
              {busy === 'check' ? 'Asking Seerr…' : 'Check again'}
            </Pressable>
            {status.source !== 'settings' ? null : leaving ? (
              <>
                <Pressable
                  class="settings-action is-urgent"
                  onPress={disconnect}
                  disabled={busy !== null}
                  ariaLabel="Yes, disconnect Seerr"
                >
                  {busy === 'disconnect' ? 'Disconnecting…' : 'Yes, disconnect'}
                </Pressable>
                <Pressable class="settings-action" onPress={() => setLeaving(false)} ariaLabel="Keep Seerr connected">
                  Keep it
                </Pressable>
              </>
            ) : (
              <Pressable class="settings-action" onPress={() => setLeaving(true)} disabled={busy !== null} ariaLabel="Disconnect Seerr">
                Disconnect
              </Pressable>
            )}
          </div>
          {status.source === 'env' ? (
            <p class="settings-note">
              Set by <code>SEERR_URL</code> and <code>SEERR_API_KEY</code> in the server's <code>.env</code> file. Change
              it there.
            </p>
          ) : null}
        </>
      ) : (
        <>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              connect();
            }}
          >
            <div class="panel-new">
              <input
                class="browse-input"
                type="text"
                // Not `url`: a bare address is enough, and that keyboard has no
                // way of leaving the scheme out.
                value={url}
                placeholder="Seerr's address — 192.168.1.20:5055"
                aria-label="Address of Seerr"
                autocomplete="off"
                autocorrect="off"
                autocapitalize="off"
                spellcheck={false}
                maxLength={SEERR_URL_MAX}
                onInput={(event) => setUrl((event.target as HTMLInputElement).value)}
              />
            </div>
            <div class="panel-new">
              <input
                class="browse-input"
                type={shown ? 'text' : 'password'}
                value={key}
                placeholder="API key"
                aria-label="Seerr API key"
                autocomplete="off"
                autocorrect="off"
                autocapitalize="off"
                spellcheck={false}
                maxLength={SEERR_KEY_MAX}
                onInput={(event) => setKey((event.target as HTMLInputElement).value)}
              />
              <Pressable
                class="panel-row-key is-quiet"
                onPress={() => setShown((on) => !on)}
                ariaPressed={shown}
                ariaLabel={shown ? 'Hide the API key' : 'Show the API key'}
              >
                {shown ? 'Hide' : 'Show'}
              </Pressable>
              <Pressable
                class="browse-go"
                disabled={!address || !secret || busy !== null}
                onPress={connect}
                ariaLabel="Connect Seerr"
              >
                {busy === 'connect' ? 'Asking…' : 'Connect'}
              </Pressable>
            </div>
          </form>
          {error ? <p class="apple-tv-error">{error}</p> : null}
          <p class="settings-note">
            Not connected. Enter the address of Seerr as the server reaches it, and its API key — in Seerr, Settings →
            General → API Key.
          </p>
        </>
      )}
    </Section>
  );
}
