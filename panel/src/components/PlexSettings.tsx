import { useState } from 'preact/hooks';
import { Icon } from '~/components/Icon.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { getPanelId } from '~/net/auth.ts';
import { plex, setPref } from '~/net/socket.ts';
import { plexHome, plexTargetName } from '~/state/plex.ts';
import { panelDevices, prefs } from '~/state/ui.ts';
import type { PlexCheck, PlexCheckRow } from '@shared/protocol.ts';

/**
 * Settings → Plex: which room this panel is in, whether browsing shows on
 * the television, and a check of what each Apple TV's Plex actually answers.
 *
 * The check is the part that earns its place. Remote control depends on
 * things nobody can see from a Play button — Plex being open, "Advertise as
 * player" being on, the server being able to reach the Apple TV — and when
 * one of them is missing the symptom is always the same: nothing happens.
 * This asks each of them in turn and says what came back.
 */
export function PlexSettings() {
  // Only the devices this panel has: one switched off for it under Playback
  // devices cannot be its room.
  const devices = panelDevices.value;
  const tvs = devices.filter((device) => device.kind === 'apple-tv');
  // A room chosen earlier that this panel no longer has reads as Automatic,
  // which is what it now is.
  const picked = tvs.find((tv) => tv.key === prefs.value.plexRoom)?.key ?? null;
  const showOnTv = prefs.value.plexShowOnTv;
  const autoSkip = prefs.value.plexAutoSkip;
  const idle = prefs.value.plexScreensaver;
  const home = plexHome.value;
  const homeName = plexTargetName(home);
  const panel = getPanelId();

  return (
    <>
      <div class="section-head">
        <h2 class="section-title">Plex</h2>
      </div>
      {devices.length > 0 ? (
        <>
          {devices.length > 1 && tvs.length > 0 ? (
            <>
              <div class="settings-page-grid" role="group" aria-label="This panel's room for Plex">
                <RoomChoice
                  label="Automatic"
                  state={picked === null ? (homeName ?? 'On') : 'Off'}
                  active={picked === null}
                  onPress={() => setPref('plexRoom', null)}
                />
                {tvs.map((tv) => (
                  <RoomChoice
                    key={tv.key}
                    label={tv.name}
                    state={picked === tv.key ? 'This room' : 'Off'}
                    active={picked === tv.key}
                    onPress={() => setPref('plexRoom', tv.key)}
                  />
                ))}
              </div>
              <p class="settings-note">
                <strong>This panel's room.</strong> Play on the Plex page starts things on this Apple TV
                without asking where, and its controls come first; the panel's other players stay one
                tap away. Automatic picks the Apple TV whose id in <code>dashboard.yaml</code> matches
                this panel's{panel ? <> (<code>{panel}</code>)</> : <> — this panel has none, so there is nothing to match</>},
                and otherwise the one last opened.
              </p>
            </>
          ) : devices.length === 1 ? (
            <p class="settings-note">
              <strong>This panel's room</strong> is {homeName ?? 'its one device'}: it is the only
              device this panel has (Playback devices, above), so Play on the Plex page starts
              things there without asking where.
            </p>
          ) : (
            <p class="settings-note">
              <strong>This panel's room</strong> is the Mac last opened on its device page
              {homeName ? <> — {homeName}, at the moment</> : null}.
            </p>
          )}

          <div class="settings-page-grid" role="group" aria-label="Plex on the television">
            <Pressable
              class={showOnTv ? 'settings-page is-active' : 'settings-page'}
              onPress={() => setPref('plexShowOnTv', !showOnTv)}
              ariaPressed={showOnTv}
              ariaLabel={`Show on TV while browsing ${showOnTv ? 'on' : 'off'}`}
            >
              <span>Show on TV while browsing</span>
              <span class="settings-page-state">{showOnTv ? 'On' : 'Off'}</span>
            </Pressable>
            <Pressable
              class={autoSkip ? 'settings-page is-active' : 'settings-page'}
              onPress={() => setPref('plexAutoSkip', !autoSkip)}
              ariaPressed={autoSkip}
              ariaLabel={`Skip intros automatically ${autoSkip ? 'on' : 'off'}`}
            >
              <span>Skip intros automatically</span>
              <span class="settings-page-state">{autoSkip ? 'On' : 'Off'}</span>
            </Pressable>
            <Pressable
              class={idle ? 'settings-page is-active' : 'settings-page'}
              onPress={() => setPref('plexScreensaver', !idle)}
              ariaPressed={idle}
              ariaLabel={`Show Plex on the idle screen ${idle ? 'on' : 'off'}`}
            >
              <span>Show on the idle screen</span>
              <span class="settings-page-state">{idle ? 'On' : 'Off'}</span>
            </Pressable>
          </div>
          <p class="settings-note">
            <strong>Show on TV.</strong> Opening a film or a show on this panel brings its page up on
            the room's Apple TV too — only while Plex is already open there with nothing playing. It
            never wakes a television or interrupts one.
          </p>
          <p class="settings-note">
            <strong>Skip intros.</strong> This panel presses Skip Intro for its room as soon as an
            intro starts, once per episode — wind back and it plays. It needs Plex to have found the
            intro, and this panel to be on.
          </p>
          <p class="settings-note">
            <strong>Idle screen.</strong> While something plays in this panel's room, the idle
            screen is its poster, its title and how far in it is — in place of the album art when
            the screensaver is set to <strong>Music</strong>, and as the line in the corner when
            it is set to <strong>Both</strong>. Photos and Landscape never show it. Paused, the
            panel goes back to what it idles on otherwise.
          </p>
        </>
      ) : (
        <p class="settings-note">
          This panel has no Apple TV or Mac to play on, so Plex plays wherever is chosen each
          time. Add them under <code>controls.appleTvs</code> in <code>dashboard.yaml</code>, or
          switch one on under Playback devices above.
        </p>
      )}

      <PlayersCheck />
    </>
  );
}

function RoomChoice({ label, state, active, onPress }: {
  label: string;
  state: string;
  active: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      class={active ? 'settings-page is-active' : 'settings-page'}
      onPress={onPress}
      ariaPressed={active}
      ariaLabel={`Plex room: ${label}`}
    >
      <span class="truncate">{label}</span>
      <span class="settings-page-state">{state}</span>
    </Pressable>
  );
}

/**
 * "Check Plex players": everything that has to answer for an Apple TV to be
 * a Plex player, asked now, with what each one said.
 *
 * Run on a tap rather than kept up to date: it knocks on every Apple TV and
 * on plex.tv, which is a lot to do every time somebody opens Settings to
 * change the theme.
 */
function PlayersCheck() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ server: PlexCheckRow[]; players: PlexCheck[] } | null>(null);

  const run = (): void => {
    if (busy) return;
    setBusy(true);
    setError(null);
    plex({ kind: 'check' })
      .then((r) => {
        if (r.kind === 'check') setResult({ server: r.server, players: r.players });
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : 'The check did not finish'))
      .finally(() => setBusy(false));
  };

  return (
    <>
      <div class="settings-actions">
        <Pressable class="settings-action" onPress={run} disabled={busy} ariaLabel="Check Plex players">
          {busy ? 'Asking every player…' : result ? 'Check again' : 'Check Plex players'}
        </Pressable>
      </div>
      {error ? <p class="apple-tv-error">{error}</p> : null}
      {result ? (
        <div class="plex-check">
          <CheckGroup name="Server" rows={result.server} />
          {result.players.map((player) => <CheckGroup key={player.id} name={player.name} rows={player.rows} />)}
          {result.players.length === 0 && result.server.every((row) => row.ok !== false) ? (
            <p class="settings-note">No Apple TVs are configured to check.</p>
          ) : null}
        </div>
      ) : null}
      <p class="settings-note">
        For remote control, the Plex app on each Apple TV needs <strong>Advertise as player</strong>{' '}
        turned on in its settings, and has to be open: an Apple TV only answers while Plex is the
        app in front. The check says, for each one, whether it answered and what it said it can do.
      </p>
    </>
  );
}

function CheckGroup({ name, rows }: { name: string; rows: PlexCheckRow[] }) {
  return (
    <div class="plex-check-group">
      <h3 class="plex-check-name">{name}</h3>
      <div class="rows">
        {rows.map((row) => (
          <div key={row.label} class="plex-check-row" data-ok={row.ok === null ? 'info' : row.ok ? 'yes' : 'no'}>
            <span class="plex-check-mark">
              <Icon name={row.ok === null ? 'minus' : row.ok ? 'check' : 'alert'} size="1.1rem" weight={2.2} />
            </span>
            <span class="plex-check-text">
              <span class="plex-check-label">{row.label}</span>
              <span class="plex-check-detail">{row.detail}</span>
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
