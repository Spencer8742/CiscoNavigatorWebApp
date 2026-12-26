import { useState } from 'preact/hooks';
import { Icon } from '~/components/Icon.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { getPanelId } from '~/net/auth.ts';
import { plex, setPref } from '~/net/socket.ts';
import { plexHome, plexRoomChoices, plexTargetName } from '~/state/plex.ts';
import { prefs } from '~/state/ui.ts';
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
  // Only what this panel has: an Apple TV switched off for it under
  // Playback devices cannot be its room, nor can Plex HTPC while other
  // players are switched off.
  const choices = plexRoomChoices.value;
  const room = prefs.value.plexRoom;
  // A room chosen earlier that is no longer on offer reads as Automatic,
  // which is what it now is.
  const picked = choices.find((choice) => choice.id === room)?.id ?? null;
  const showOnTv = prefs.value.plexShowOnTv;
  const autoSkip = prefs.value.plexAutoSkip;
  const idle = prefs.value.plexScreensaver;
  const home = plexHome.value;
  const homeName = plexTargetName(home);
  const panel = getPanelId();
  const only = choices.length === 1 ? choices[0] : undefined;
  // A player chosen as the room that is not open, so the room is for now
  // whatever Automatic would have been.
  const standIn = picked?.startsWith('plex:') === true && home !== picked;

  return (
    <>
      <div class="section-head">
        <h2 class="section-title">Plex</h2>
      </div>
      {choices.length > 0 ? (
        <>
          {choices.length > 1 ? (
            <>
              <div class="settings-page-grid" role="group" aria-label="This panel's room for Plex">
                <RoomChoice
                  label="Automatic"
                  state={picked === null ? (homeName ?? 'On') : 'Off'}
                  active={picked === null}
                  onPress={() => setPref('plexRoom', null)}
                />
                {choices.map((choice) => (
                  <RoomChoice
                    key={choice.id}
                    label={choice.name}
                    state={picked !== choice.id
                      ? 'Off'
                      : choice.open
                        ? 'This room'
                        : prefs.value.plexOtherPlayers ? 'Not open' : 'Other players off'}
                    active={picked === choice.id}
                    onPress={() => setPref('plexRoom', choice.id)}
                  />
                ))}
              </div>
              <p class="settings-note">
                <strong>This panel's room.</strong> Play on the Plex page starts things here without
                asking where, its controls come first, and what plays here is what the idle screen
                shows. Automatic picks the Apple TV whose id in <code>dashboard.yaml</code> matches
                this panel's{panel ? <> (<code>{panel}</code>)</> : <> — this panel has none, so there is nothing to match</>},
                and otherwise the one last opened. Plex HTPC on a computer, and any other Plex
                player, is on the list while its app is open with Advertise as player on; chosen
                and then closed, the room is worked out as Automatic would
                {standIn ? <> — {homeName ?? 'nowhere'}, at the moment</> : null}.
              </p>
            </>
          ) : (
            <p class="settings-note">
              <strong>This panel's room</strong> is {only?.name ?? 'its one player'}: it is the only
              place this panel plays (Playback devices, above), so Play on the Plex page starts
              things there without asking where, and what plays there is what the idle screen
              shows.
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
          This panel has no Apple TV to play on, and Plex lists no other player for it, so Plex
          plays wherever is chosen each time. Add Apple TVs under <code>controls.appleTvs</code> in
          {' '}<code>dashboard.yaml</code>, switch one on under Playback devices above, or open
          Plex HTPC on a computer with Advertise as player on.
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
