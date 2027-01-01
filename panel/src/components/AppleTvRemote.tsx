import type { JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { Icon } from '~/components/Icon.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { Progress } from '~/components/Progress.tsx';
import { appleTvCommand, appleTvTouch, launchAppleTvApp, pairAppleTv } from '~/net/socket.ts';
import { padTouch, type PadTouch } from '~/lib/touchpad.ts';
import { holdKey, type HeldKey } from '~/lib/keyrepeat.ts';
import { markActivity, prefs } from '~/state/ui.ts';
import { getToken } from '~/net/auth.ts';
import { controlsConfig } from '~/config/index.ts';
import { AppleTvServiceLogo, appleTvServiceLogoUrl } from '~/components/AppleTvServiceLogo.tsx';
import { PlexNow } from '~/components/PlexRemote.tsx';
import { ZunoNow } from '~/components/ZunoNow.tsx';
import { plexOnAppleTv, plexStateLabel } from '~/state/plex.ts';
import { zunoEnabled, zunoPlayer } from '~/state/zuno.ts';
import type { AppleTvCommand, AppleTvState, ZunoPlayerState } from '@shared/protocol.ts';

/**
 * Zuno on this Apple TV, while it is playing something there — and only on
 * a backend with Zuno switched on, so that without it nothing here changes.
 *
 * Asked before Plex wherever the two could both answer: the Plex server
 * lists what Zuno plays as a session of its own, and Plex's card for it is
 * five keys and an Up next that belongs to the Plex app.
 */
export function zunoOnAppleTv(id: string): ZunoPlayerState | null {
  const player = zunoEnabled.value ? zunoPlayer(`atv:${id}`) : null;
  return player?.playing ? player : null;
}

/**
 * What an Apple TV is doing, in a few words, for the head of its screen —
 * and whether that is something to draw as live.
 */
export function appleTvStatus(tv: AppleTvState): { text: string; live: boolean } {
  if (tv.pairing === 'pin') return { text: 'Enter the PIN from the TV', live: false };
  if (!tv.reachable) return { text: 'Unavailable', live: false };
  if (tv.power === 'off') return { text: 'Off', live: false };
  const zunoPlaying = zunoOnAppleTv(tv.id)?.playing ?? null;
  if (zunoPlaying) return { text: `${plexStateLabel(zunoPlaying.state)} in Zuno`, live: true };
  const plexPlaying = plexOnAppleTv(tv.id)?.playing ?? null;
  if (plexPlaying) return { text: `${plexStateLabel(plexPlaying.state)} in Plex`, live: true };
  if (tv.playback === 'playing' && tv.app) return { text: `Playing in ${tv.app}`, live: true };
  return { text: tv.app ? `On · ${tv.app}` : 'On', live: true };
}

/**
 * How long the remote sits untouched before it folds away.
 *
 * Long enough to read what is on screen and press again without it closing
 * under your hand; short enough that the artwork is back by the time anyone
 * looks at the panel again.
 */
const REMOTE_IDLE_MS = 30_000;

/**
 * How soon after a swipe lifts a tap is too soon to have been meant.
 *
 * Nobody lifts from a swipe and taps again inside a tenth of a second; a
 * fingertip that skips on the glass as it leaves does exactly that.
 */
const BOUNCE_MS = 100;

export function AppleTvRemote({ tv }: { tv: AppleTvState }) {
  const [pin, setPin] = useState('');

  /*
   * The remote and the artwork share one row and always have -- this never
   * stacks them, at any width. What gives on a narrow screen is the SPLIT:
   * an open remote takes the space it needs and the artwork shrinks to a
   * thumbnail, and closing the remote hands it all back.
   */
  const [remoteOpen, setRemoteOpen] = useState(true);
  const idle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const keepOpen = () => {
    if (idle.current) clearTimeout(idle.current);
    idle.current = setTimeout(() => setRemoteOpen(false), REMOTE_IDLE_MS);
  };

  useEffect(() => {
    if (!remoteOpen) return;
    keepOpen();
    return () => {
      if (idle.current) clearTimeout(idle.current);
    };
    // Only remoteOpen: keepOpen is a new function every render and would
    // restart the idle timer on each one.
  }, [remoteOpen]);

  // A different Apple TV is a fresh start: you switched to it in order to use
  // it, so it should not hand you a folded remote left over from the last one.
  useEffect(() => setRemoteOpen(true), [tv.id]);
  /*
   * While Plex is playing here the card is Plex's: its poster, its scrubber,
   * its audio and subtitle choices, Skip Intro. The Apple TV says very little
   * about what an app is playing and can be asked to do less; Plex says all
   * of it. The swipe pad beside it is unchanged — it is still how you get
   * around the Apple TV, Plex included.
   */
  const plexPlayer = plexOnAppleTv(tv.id);
  const plexPlaying = plexPlayer?.playing ?? null;
  // And Zuno's while Zuno is: the same card, with the keys Zuno takes.
  const zunoHere = zunoOnAppleTv(tv.id);
  const zunoPlaying = zunoHere?.playing ?? null;

  /*
   * No header of its own: the name, the state and the power key are the head
   * of the screen (screens/AppleTv.tsx), because the screen is this device's
   * and saying so twice cost a row the controls can use.
   */
  return (
    <section class="apple-tv-card">
      {!tv.paired || tv.pairing === 'pin' || tv.pairing === 'starting' || tv.pairing === 'error' ? (
        <Pairing tv={tv} pin={pin} setPin={setPin} />
      ) : null}

      {/* The idle reset hangs off the whole content area, not off the remote
          inside it. It used to be on `.apple-tv-remote`, which left the
          transport keys out — they are in `.apple-tv-media`, a sibling — so
          somebody stepping through tracks with Previous and Next was not
          "still using it" as far as the timer was concerned, and the remote
          folded away under their hand thirty seconds in. Every control in
          here is use. */}
      <div
        class="apple-tv-content"
        data-remote={remoteOpen ? 'open' : 'closed'}
        data-plex={zunoPlaying || plexPlaying ? '' : undefined}
        onPointerDown={keepOpen}
      >
        {zunoHere && zunoPlaying ? (
          <ZunoNow player={zunoHere} playing={zunoPlaying} />
        ) : plexPlayer && plexPlaying ? (
          <PlexNow player={plexPlayer} playing={plexPlaying} />
        ) : (
          <AppleTvMedia tv={tv} />
        )}

        {remoteOpen ? (
          <AppleTvPad tv={tv} />
        ) : (
          <Pressable
            class="apple-tv-remote-open"
            onPress={() => {
              setRemoteOpen(true);
              markActivity();
            }}
            ariaLabel={`Show ${tv.name} remote`}
          >
            <Icon name="expand" size="1.4rem" />
          </Pressable>
        )}
      </div>
      {tv.error && !tv.reachable ? <p class="apple-tv-error">{tv.error}</p> : null}
    </section>
  );
}

/**
 * What the Apple TV says is on it: the picture, the title, a scrubber when
 * there is a length to scrub, and the three transport keys.
 *
 * On its own so that the room screen (screens/Room.tsx) can show it beside a
 * remote that never folds away, without the card and its timer around it.
 */
export function AppleTvMedia({ tv }: { tv: AppleTvState }) {
  const token = getToken();
  const appLogo = tv.app ? appleTvServiceLogoUrl(tv.app) : null;
  const send = (op: AppleTvCommand) => {
    appleTvCommand(tv.id, op);
    markActivity();
  };
  return (
    <div class="apple-tv-media">
      {/* Live TV (YouTube TV, most sports apps) publishes no artwork at
          all, so the square used to sit empty under a perfectly good
          title. The app's own logo is the next best picture of what is
          on; the generic icon is left for apps we have no logo for. */}
      <div class="apple-tv-art" data-empty={tv.artwork ? undefined : ''}>
        {tv.artwork ? (
          <img src={`${tv.artwork}${token ? `&t=${encodeURIComponent(token)}` : ''}`} alt="" />
        ) : appLogo ? (
          <img class="apple-tv-art-logo" src={appLogo} alt="" aria-hidden="true" />
        ) : <Icon name={tv.mediaType === 'music' ? 'media' : 'tv'} size="3rem" />}
      </div>
      <div class="apple-tv-now">
        <div class="apple-tv-now-text">
          <span class="apple-tv-app">{tv.app ?? (tv.mediaType === 'unknown' ? 'Apple TV' : tv.mediaType)}</span>
          <strong>{tv.title ?? (tv.power === 'off' ? 'Apple TV is off' : 'Nothing playing')}</strong>
          <span class="apple-tv-now-sub">{tv.artist ?? tv.album ?? 'Use the remote to choose something to watch.'}</span>
        </div>
        {tv.duration && tv.duration > 0 ? (
          <Progress
            elapsed={tv.elapsed}
            elapsedAt={tv.elapsedAt}
            duration={tv.duration}
            running={tv.playback === 'playing'}
          />
        ) : null}
        <div class="apple-tv-transport">
          <RemoteButton icon="chevronLeft" label="Previous" onPress={() => send('previous')} />
          <RemoteButton
            icon={tv.playback === 'playing' ? 'pause' : 'play'}
            label={tv.playback === 'playing' ? 'Pause' : 'Play'}
            primary
            onPress={() => send('play_pause')}
          />
          <RemoteButton icon="next" label="Next" onPress={() => send('next')} />
        </div>
      </div>
    </div>
  );
}

/**
 * The remote itself: the pad, Back and Home, the volume, and the apps.
 *
 * The pad is four arrows round a Select key unless this panel asked for the
 * swipe pad (`appleTvSwipePad`, Settings › Devices). See `DirectionPad`.
 *
 * `volume` replaces what the two volume keys do. An Apple TV's own turn the
 * television up and down over HDMI, which is right until the television is
 * heard through a speaker that does not listen to it; a room that knows
 * which speaker that is hands its volume in here.
 */
export function AppleTvPad({ tv, volume }: {
  tv: AppleTvState;
  volume?: { down: () => void; up: () => void };
}) {
  const shortcuts = controlsConfig.value.appleTvs.find((device) => device.id === tv.id)?.shortcuts ?? [];
  const send = (op: AppleTvCommand) => {
    appleTvCommand(tv.id, op);
    markActivity();
  };
  return (
    <div class="apple-tv-remote" aria-label={`${tv.name} remote`}>
      {prefs.value.appleTvSwipePad ? <SwipePad tv={tv} send={send} /> : <DirectionPad send={send} />}
      <div class="apple-tv-keys">
        <Pressable onPress={() => send('menu')} ariaLabel="Back">Back</Pressable>
        <Pressable onPress={() => send('home')} ariaLabel="Home"><Icon name="home" size="1.2rem" /> Home</Pressable>
        <Pressable onPress={volume ? volume.down : () => send('volume_down')} ariaLabel="Volume down"><Icon name="volumeDown" size="1.2rem" /></Pressable>
        <Pressable onPress={volume ? volume.up : () => send('volume_up')} ariaLabel="Volume up"><Icon name="volumeUp" size="1.2rem" /></Pressable>
      </div>
      {shortcuts.length ? (
        <div class="apple-tv-shortcuts" aria-label={`${tv.name} app shortcuts`}>
          {shortcuts.map((shortcut) => (
            <Pressable
              key={shortcut.bundleId}
              class="apple-tv-shortcut"
              onPress={() => { launchAppleTvApp(tv.id, shortcut.bundleId); markActivity(); }}
              ariaLabel={`Open ${shortcut.name}`}
            >
              <AppleTvServiceLogo name={shortcut.name} bundleId={shortcut.bundleId} />
            </Pressable>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** How long a tapped arrow stays visibly pushed in. See `MIN_PRESS_MS` in Pressable. */
const ARROW_PRESS_MS = 110;

const ARROWS = [
  { op: 'up', label: 'Up', icon: 'chevronUp' },
  { op: 'left', label: 'Left', icon: 'chevronLeft' },
  { op: 'right', label: 'Right', icon: 'chevronRight' },
  { op: 'down', label: 'Down', icon: 'chevronDown' },
] as const;

/**
 * The direction pad: four arrows round a Select key.
 *
 * The swipe pad hands a finger to the Apple TV and lets it decide how far
 * focus moves, which is only as good as the screen's account of the finger.
 * A Room Navigator's is uneven enough that the same swipe moved focus one
 * tile, or four, or none. An arrow is a command, not a gesture: one press
 * is one step, whatever the screen and however the network is doing, and a
 * held arrow keeps stepping (lib/keyrepeat.ts).
 *
 * The keyboard's arrows work from anywhere in it, as they did on the pad.
 */
function DirectionPad({ send }: { send: (op: AppleTvCommand) => void }) {
  const keyboard = (event: JSX.TargetedKeyboardEvent<HTMLDivElement>) => {
    const commands: Record<string, AppleTvCommand> = {
      ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
    };
    const command = commands[event.key];
    if (!command) return;
    event.preventDefault();
    send(command);
  };
  return (
    <div class="apple-tv-touch-wrap">
      <div class="apple-tv-dpad" role="group" aria-label="Direction pad" onKeyDown={keyboard}>
        {ARROWS.map((arrow) => (
          <DirectionKey key={arrow.op} {...arrow} send={send} />
        ))}
        <Pressable class="apple-tv-dpad-ok" onPress={() => send('select')} ariaLabel="Select">OK</Pressable>
      </div>
    </div>
  );
}

/**
 * One arrow. It presses as the finger comes down, not as it lifts: there is
 * nothing under it to scroll, and a remote that waits for the lift feels a
 * beat behind. Held, it repeats.
 *
 * The finger is followed by its pointer id and every way it can go is a
 * release — lifted, taken by the browser, capture lost, the key itself
 * going away — because the one thing this key must not do is keep pressing
 * for a finger that has gone.
 */
function DirectionKey({ op, label, icon, send }: {
  op: AppleTvCommand;
  label: string;
  icon: string;
  send: (op: AppleTvCommand) => void;
}) {
  const el = useRef<HTMLButtonElement>(null);
  const held = useRef<{ id: number; key: HeldKey; at: number } | null>(null);
  const lifting = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const release = () => {
    const was = held.current;
    if (!was) return;
    held.current = null;
    was.key.release();
    // Written straight to the element, as Pressable does: a press is seen in
    // the frame it is made, and a tap stays down long enough to be seen.
    const left = ARROW_PRESS_MS - (performance.now() - was.at);
    clearTimeout(lifting.current);
    if (left <= 0) el.current?.removeAttribute('data-pressed');
    else lifting.current = setTimeout(() => el.current?.removeAttribute('data-pressed'), left);
  };
  useEffect(
    () => () => {
      held.current?.key.release();
      held.current = null;
      clearTimeout(lifting.current);
    },
    [],
  );

  const finish = (event: JSX.TargetedPointerEvent<HTMLButtonElement>) => {
    if (held.current?.id !== event.pointerId) return;
    const key = event.currentTarget;
    if (key.hasPointerCapture(event.pointerId)) key.releasePointerCapture(event.pointerId);
    release();
  };

  return (
    <button
      ref={el}
      type="button"
      class="pressable apple-tv-dpad-key"
      data-dir={op}
      aria-label={label}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0) return;
        // An up that never arrived must not leave the last hold running.
        release();
        const key = event.currentTarget;
        try {
          key.setPointerCapture(event.pointerId);
        } catch {
          /* capture unsupported; the key still hears its own up */
        }
        clearTimeout(lifting.current);
        key.setAttribute('data-pressed', '');
        held.current = { id: event.pointerId, at: performance.now(), key: holdKey(() => send(op)) };
      }}
      onPointerUp={finish}
      onPointerCancel={finish}
      onLostPointerCapture={finish}
      // A press from the keyboard or a screen reader has no pointer: one step.
      onClick={(event) => {
        if (event.detail === 0) send(op);
      }}
      // A long press is a hold here, not a request for the browser's menu.
      onContextMenu={(event) => event.preventDefault()}
    >
      <Icon name={icon} size="2.25rem" />
    </button>
  );
}

/**
 * The swipe pad, for a panel that asked for it. The gesture itself — what a
 * finger on it means to the Apple TV — is lib/touchpad.ts; this is the
 * element, and the glow under the finger.
 *
 * Nothing here is state. A finger moves sixty times a second, and each of
 * those is a message to send and a glow to move, not a reason to render: both
 * are written straight to the elements, the way Slider does it.
 */
function SwipePad({ tv, send }: { tv: AppleTvState; send: (op: AppleTvCommand) => void }) {
  const glow = useRef<HTMLSpanElement>(null);
  // RoomOS does not promise the order of touch events, so the finger is
  // followed by its pointer id (docs/ROOMOS.md §6), as Slider follows its own.
  const finger = useRef<{ id: number; rect: DOMRect; touch: PadTouch } | null>(null);
  /** When the last swipe lifted, by the page's clock. */
  const swiped = useRef(-Infinity);

  // A pad that goes away with a finger on it — the remote folds, the screen
  // changes — lifts that finger on the Apple TV too.
  useEffect(() => () => finger.current?.touch.cancel(), []);

  const paint = (event: JSX.TargetedPointerEvent<HTMLDivElement>, rect: DOMRect) => {
    const style = glow.current?.style;
    if (!style) return;
    style.left = `${event.clientX - rect.left}px`;
    style.top = `${event.clientY - rect.top}px`;
  };
  // The event's own time is when the finger was there; the time this runs is
  // when the page got round to it.
  const when = (event: JSX.TargetedPointerEvent<HTMLDivElement>) => event.timeStamp || performance.now();

  const finish = (event: JSX.TargetedPointerEvent<HTMLDivElement>) => {
    const held = finger.current;
    if (!held || held.id !== event.pointerId) return;
    finger.current = null;
    const pad = event.currentTarget;
    pad.removeAttribute('data-dragging');
    if (pad.hasPointerCapture(event.pointerId)) pad.releasePointerCapture(event.pointerId);
    const tap = held.touch.end(event.clientX, event.clientY, when(event));
    if (!tap) swiped.current = performance.now();
    // A touch the browser took away was not a press, however still it was.
    // Nor is one that lands as a swipe is leaving: a finger that skips on the
    // glass on its way up touches twice, and the second touch is not a choice.
    if (tap && event.type === 'pointerup' && performance.now() - swiped.current > BOUNCE_MS) send('select');
    else markActivity();
  };
  const keyboard = (event: JSX.TargetedKeyboardEvent<HTMLDivElement>) => {
    const commands: Record<string, AppleTvCommand> = {
      ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
      Enter: 'select', ' ': 'select',
    };
    const command = commands[event.key];
    if (!command) return;
    event.preventDefault();
    send(command);
  };

  return (
    <div class="apple-tv-touch-wrap">
      <div
        class="apple-tv-touchpad"
        role="button"
        tabIndex={0}
        aria-label="Swipe to navigate, tap to select"
        onKeyDown={keyboard}
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) return;
          // An up that never arrived must not leave the pad deaf.
          finger.current?.touch.cancel();
          const pad = event.currentTarget;
          const rect = pad.getBoundingClientRect();
          try {
            pad.setPointerCapture(event.pointerId);
          } catch {
            /* capture unsupported; a finger that slides off the pad ends there */
          }
          finger.current = {
            id: event.pointerId,
            rect,
            touch: padTouch(rect, event.clientX, event.clientY, when(event), (touch) => {
              appleTvTouch(tv.id, touch);
            }),
          };
          paint(event, rect);
          pad.setAttribute('data-dragging', '');
          markActivity();
        }}
        onPointerMove={(event) => {
          const held = finger.current;
          if (!held || held.id !== event.pointerId) return;
          held.touch.move(event.clientX, event.clientY, when(event));
          paint(event, held.rect);
        }}
        onPointerUp={finish}
        onPointerCancel={finish}
        // The finger was taken from the pad some other way. It is not left down.
        onLostPointerCapture={finish}
      >
        <span class="apple-tv-touch-glow" ref={glow} />
        <span class="apple-tv-touch-mark"><Icon name="tv" size="2rem" /></span>
      </div>
      <span class="apple-tv-touch-hint">Swipe to navigate · Tap to select</span>
    </div>
  );
}

/**
 * The pairing box: a key that starts it, then the PIN the Apple TV shows.
 *
 * Also drawn in Settings › Devices, under an Apple TV that has just been
 * added there, so adding one and pairing it are one visit.
 */
export function Pairing({ tv, pin, setPin }: {
  tv: AppleTvState;
  pin: string;
  setPin: (value: string) => void;
}) {
  if (tv.pairing !== 'pin') {
    const target = tv.pairingTarget === 'media' ? 'media access' : 'remote control';
    return (
      <div class="apple-tv-pair">
        <span>{tv.pairing === 'starting' ? `Starting secure ${target} pairing…` : `Pair ${target} to finish setup.`}</span>
        <Pressable disabled={tv.pairing === 'starting'} onPress={() => pairAppleTv(tv.id, 'begin')} ariaLabel={`Pair ${tv.name}`}>
          Pair {tv.pairingTarget === 'media' ? 'Media Access' : 'Apple TV'}
        </Pressable>
      </div>
    );
  }
  return (
    <div class="apple-tv-pair">
      <label for={`atv-pin-${tv.id}`}>Enter the PIN shown on the Apple TV for {tv.pairingTarget ?? 'secure access'}</label>
      <input
        id={`atv-pin-${tv.id}`}
        value={pin}
        inputMode="numeric"
        pattern="[0-9]*"
        maxLength={6}
        placeholder="0000"
        onInput={(event) => setPin(event.currentTarget.value.replace(/\D/g, '').slice(0, 6))}
      />
      <Pressable disabled={pin.length < 4} onPress={() => pairAppleTv(tv.id, 'pin', pin)} ariaLabel="Finish pairing">Connect</Pressable>
      <Pressable onPress={() => pairAppleTv(tv.id, 'cancel')} ariaLabel="Cancel pairing">Cancel</Pressable>
    </div>
  );
}

export function RemoteButton({ icon, label, onPress, primary = false, class: cls = '' }: {
  icon: string;
  label: string;
  onPress: () => void;
  primary?: boolean;
  class?: string;
}) {
  return (
    <Pressable class={`apple-tv-key ${primary ? 'is-primary' : ''} ${cls}`} onPress={onPress} ariaLabel={label}>
      <Icon name={icon} size="1.35rem" />
    </Pressable>
  );
}
