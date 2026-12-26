import { useEffect, useState } from 'preact/hooks';
import { Icon } from '~/components/Icon.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { getPanelId } from '~/net/auth.ts';
import { plex, setPref } from '~/net/socket.ts';
import { plexHome, plexRoomChoices, plexTargetName } from '~/state/plex.ts';
import { speakers } from '~/state/selectors.ts';
import { prefs, shownDevicesAfter } from '~/state/ui.ts';
import type { PlexCheck, PlexCheckRow, PlexItem } from '@shared/protocol.ts';

/**
 * Settings → Plex: which room this panel is in, what makes the sound there,
 * whether browsing shows on the television, which libraries and how much of
 * the server this panel shows, and a check of what each Apple TV's Plex
 * actually answers.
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
  const details = prefs.value.plexServerDetails;
  // Only speakers with a volume to set: the row this adds to the remote is
  // a volume bar and a mute key.
  const sounds = speakers.value.filter((speaker) => speaker.volume !== null);
  const sound = sounds.find((speaker) => speaker.id === prefs.value.plexSound)?.id ?? null;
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
            it is set to <strong>Both</strong>. Photos and Landscape never show it. Under it are a
            Pause key and, as an episode ends, the next one: both are pressed without waking the
            panel, and a touch anywhere else wakes it. A film paused here keeps the idle screen
            for five minutes, with Play where Pause was; after that the panel goes back to what
            it idles on otherwise.
          </p>

          {sounds.length > 0 ? (
            <>
              <div class="settings-page-grid" role="group" aria-label="Sound in this panel's room">
                <RoomChoice
                  label="The player's own"
                  state={sound === null ? 'On' : 'Off'}
                  active={sound === null}
                  onPress={() => setPref('plexSound', null)}
                  what="Plex sound"
                />
                {sounds.map((speaker) => (
                  <RoomChoice
                    key={speaker.id}
                    label={speaker.name}
                    state={sound === speaker.id ? 'This room' : 'Off'}
                    active={sound === speaker.id}
                    onPress={() => setPref('plexSound', speaker.id)}
                    what="Plex sound"
                  />
                ))}
              </div>
              <p class="settings-note">
                <strong>Sound in this room.</strong> If this room's television plays through one of
                these speakers — a soundbar — choose it, and the Plex remote gets its volume and a
                mute key. With none chosen the remote has the player's own: an Apple TV's volume up
                and down keys (an Apple TV has no mute and does not say how loud it is), or the
                volume of Plex HTPC.
              </p>
            </>
          ) : (
            <p class="settings-note">
              <strong>Volume.</strong> The Plex remote has the player's own: an Apple TV's volume up
              and down keys (an Apple TV has no mute and does not say how loud it is), or the
              volume of Plex HTPC. With Sonos set up, a speaker can be chosen here as this room's
              sound, which adds a volume bar and a mute key.
            </p>
          )}
        </>
      ) : (
        <p class="settings-note">
          This panel has no Apple TV to play on, and Plex lists no other player for it, so Plex
          plays wherever is chosen each time. Add Apple TVs under <code>controls.appleTvs</code> in
          {' '}<code>dashboard.yaml</code>, switch one on under Playback devices above, or open
          Plex HTPC on a computer with Advertise as player on.
        </p>
      )}

      <LibraryChoices />

      <div class="settings-page-grid" role="group" aria-label="What this panel shows of the server">
        <Pressable
          class={details ? 'settings-page is-active' : 'settings-page'}
          onPress={() => setPref('plexServerDetails', !details)}
          ariaPressed={details}
          ariaLabel={`Show server details ${details ? 'on' : 'off'}`}
        >
          <span>Show server details</span>
          <span class="settings-page-state">{details ? 'On' : 'Off'}</span>
        </Pressable>
      </div>
      <p class="settings-note">
        <strong>Server details.</strong> The server's name over the Plex page, the Server activity
        list under it — who is watching what, and whether it is being converted — and "Direct
        play" or "Transcoding" on the remote. Off, this panel is only for choosing something and
        watching it. Nothing else changes: the same libraries, the same players.
      </p>

      <PlayersCheck />
    </>
  );
}

/**
 * Which of the server's libraries this panel has.
 *
 * A server collects libraries that are not for choosing a film from — one of
 * trailers, one of home videos — and each of them is a link on the Plex page
 * and a share of Recently Added. Switched off here, a library is off this
 * panel: no link, and nothing of its on the front page or in a search.
 *
 * The list is the server's, asked for when Settings is opened; nothing is
 * drawn until it answers, and nothing at all for a server with one library,
 * where there is nothing to choose.
 */
function LibraryChoices() {
  const [all, setAll] = useState<PlexItem[] | null>(null);
  useEffect(() => {
    let stale = false;
    plex({ kind: 'libraries' })
      .then((r) => {
        if (!stale && r.kind === 'libraries') setAll(r.libraries);
      })
      // Plex not answering is said by the check below; this is only a list.
      .catch(() => undefined);
    return () => {
      stale = true;
    };
  }, []);

  if (!all || all.length < 2) return null;
  const chosen = prefs.value.plexLibraries;
  const ids = all.map((library) => library.id);

  return (
    <>
      <div class="settings-page-grid" role="group" aria-label="Plex libraries on this panel">
        {all.map((library) => {
          const active = chosen === null || chosen.includes(library.id);
          return (
            <Pressable
              key={library.id}
              class={active ? 'settings-page is-active' : 'settings-page'}
              // The rule the playback devices go by: all of them on is stored as
              // "no list", so a library added to the server later arrives on.
              onPress={() => setPref('plexLibraries', shownDevicesAfter(chosen, ids, library.id))}
              ariaPressed={active}
              ariaLabel={`Plex library ${library.title} ${active ? 'shown' : 'hidden'}`}
            >
              <span class="truncate">{library.title}</span>
              <span class="settings-page-state">{active ? 'On' : 'Off'}</span>
            </Pressable>
          );
        })}
      </div>
      <p class="settings-note">
        <strong>Libraries.</strong> The ones switched on are the links across the top of this
        panel's Plex page. One switched off is off this panel altogether: no link, and none of its
        titles in Continue Watching, Recently Added or search. With all of them on, a library added
        to the server later is on too.
      </p>
    </>
  );
}

function RoomChoice({ label, state, active, onPress, what = 'Plex room' }: {
  label: string;
  state: string;
  active: boolean;
  onPress: () => void;
  /** What is being chosen, for the key's spoken name. */
  what?: string;
}) {
  return (
    <Pressable
      class={active ? 'settings-page is-active' : 'settings-page'}
      onPress={onPress}
      ariaPressed={active}
      ariaLabel={`${what}: ${label}`}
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
