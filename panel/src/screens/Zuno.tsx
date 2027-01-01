import { Empty } from '~/components/Empty.tsx';
import { Icon } from '~/components/Icon.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { ZunoActivityList, ZunoAfterLink, ZunoAnswers, ZunoOnTv, ZunoWebhook } from '~/components/ZunoBench.tsx';
import { ZunoKey } from '~/components/ZunoKey.tsx';
import { ZunoLibrary } from '~/components/ZunoLibrary.tsx';
import { ZunoNow } from '~/components/ZunoNow.tsx';
import { zunoAsk, zunoKeyName, zunoSent } from '~/components/zunoPage.ts';
import { timeOpts } from '~/config/index.ts';
import { formatClock } from '~/lib/format.ts';
import { appleTvCommand } from '~/net/socket.ts';
import { markActivity, playbackDevices, showToast } from '~/state/ui.ts';
import { chooseZunoTarget, zunoPlayer, zunoStatusLine, zunoTarget, zunoTargets } from '~/state/zuno.ts';
import type { AppleTvCommand, ZunoPlayerState } from '@shared/protocol.ts';

/**
 * Zuno, as its own destination: the same Plex library, played in the Zuno
 * app on an Apple TV.
 *
 * One page, one Apple TV at a time, like the Apple TV's own page — and for
 * the same reason a row of tabs across the top on a panel that has several.
 *
 * It is two things at once. It is a remote: what Zuno has on, every key
 * Zuno is known to take, and the library to start something else from. And
 * it is where somebody finds out what their Zuno does, because Zuno does
 * not speak Plex's remote protocol and documents only the links that open
 * it: everything else here rests on what a given version, on a given
 * network, turns out to answer to. So the lower half of the page says
 * exactly what was sent, checks what is listening, and keeps a list.
 *
 * On a wide screen those are two columns — the remote and the library on
 * the left, the bench on the right — and the page scrolls as a whole. The
 * order in the document is the order on a phone: what is on, what to play,
 * then the rest.
 *
 * Nothing on the page outlives a visit in the component: only the screen
 * that is showing is mounted, so what was typed, found and checked is kept
 * in components/zunoPage.ts.
 */
export function Zuno() {
  const targets = zunoTargets.value;
  const target = zunoTarget.value;
  const chosen = targets.find((entry) => entry.id === target) ?? null;
  // An Apple TV the backend does not list is one nothing can be sent to:
  // the page is drawn for it all the same, saying so, rather than left blank.
  const player: ZunoPlayerState | null = chosen
    ? (zunoPlayer(chosen.id) ?? {
        id: chosen.id,
        name: chosen.name,
        appleTv: chosen.id.slice('atv:'.length),
        ready: false,
        open: false,
        playing: null,
        sleep: null,
        heardAt: null,
      })
    : null;

  return (
    <div class="screen screen-enter">
      <div class="screen-head device-head">
        <h1 class="screen-title">Zuno</h1>
        <span class="screen-sub device-status truncate" data-live={player?.playing ? '' : undefined}>
          {zunoStatusLine(player)}
        </span>
      </div>

      {targets.length > 1 ? (
        <div class="apple-tv-switcher" role="tablist" aria-label="Apple TVs">
          {targets.map((entry) => (
            <Pressable
              key={entry.id}
              class={entry.id === target ? 'apple-tv-switch is-active' : 'apple-tv-switch'}
              onPress={() => {
                chooseZunoTarget(entry.id);
                markActivity();
              }}
              ariaLabel={entry.name}
              ariaPressed={entry.id === target}
            >
              <span class="status-dot" data-state={zunoPlayer(entry.id)?.ready ? 'connected' : 'disconnected'} />
              <span class="truncate">{entry.name}</span>
            </Pressable>
          ))}
        </div>
      ) : null}

      <div class="screen-body scroll">
        {player ? (
          <div class="zuno-page">
            <div class="zuno-main">
              <NowPlaying player={player} />
              <ZunoLibrary target={player.id} name={player.name} />
            </div>
            <div class="zuno-side">
              <ZunoOnTv target={player.id} name={player.name} />
              <ZunoAfterLink name={player.name} />
              <ZunoAnswers player={player} />
              <ZunoWebhook player={player} />
              <ZunoActivityList target={player.id} />
            </div>
          </div>
        ) : playbackDevices.value.length ? (
          <Empty icon="tv" title="No Apple TV on this panel">
            Zuno plays on an Apple TV. Turn one on under <strong>Settings › Devices</strong>.
          </Empty>
        ) : (
          <Empty icon="tv" title="No Apple TVs configured">
            Zuno plays on an Apple TV. Add one under <strong>Settings › Devices</strong>: the server
            finds the Apple TVs on its network.
          </Empty>
        )}
      </div>
    </div>
  );
}

/**
 * What Zuno has on: its remote while something is playing, and a way to
 * open it while nothing is. Under either, the Apple TV's own keys.
 */
function NowPlaying({ player }: { player: ZunoPlayerState }) {
  const playing = player.playing;
  // Named for this Apple TV: the next one's tab has an Open Zuno of its own.
  const opening = zunoKeyName('open', player.id);
  return (
    <section class="zuno-now">
      {playing ? (
        <ZunoNow player={player} playing={playing} volumeKeys />
      ) : (
        <div class="zuno-idle">
          <Icon name="zuno" size="2.25rem" weight={1.4} class="empty-icon" />
          <div class="zuno-idle-text">
            <div class="empty-title">
              {player.ready ? `Nothing playing in Zuno on ${player.name}` : `${player.name} is unavailable`}
            </div>
            <div class="empty-body">
              {player.ready
                ? 'As far as the Apple TV, the Plex server and Zuno have said. Start something below, or open Zuno and use it with the keys here.'
                : 'It is not paired, or not answering, so nothing can be sent to it. Its own page says which.'}
            </div>
          </div>
          <ZunoKey
            id={opening}
            icon="zuno"
            primary
            label="Open Zuno"
            note={`On ${player.name}`}
            disabled={!player.ready}
            // "Asked", not "open": the Apple TV took the request, and whether
            // Zuno is then in front is for the television to show.
            onPress={() =>
              zunoAsk(opening, { kind: 'open', target: player.id }, () => showToast(`Asked ${player.name} to open Zuno`))
            }
          />
        </div>
      )}
      <LastSent target={player.id} />
      <ScreenKeys appleTv={player.appleTv} />
    </section>
  );
}

/**
 * The last link this panel sent to the Apple TV, word for word.
 *
 * On a page for finding out what Zuno answers to, seeing exactly what was
 * sent is the point, and a toast is one line for three seconds: a link that
 * names the server is longer than it. So the link stays here, whole and
 * selectable, over the keys that answer whatever it put on the television.
 *
 * It says what the Apple TV did with it and nothing of Zuno: some versions
 * of tvOS take a link without answering, and what Zuno makes of one is only
 * ever known from what is then seen to play.
 */
function LastSent({ target }: { target: string }) {
  const sent = zunoSent.value[target];
  if (!sent) return null;
  return (
    <p class="zuno-sent" role="status">
      <span class="zuno-sent-at">Sent at {formatClock(new Date(sent.at), timeOpts.value)}</span>
      <span class="settings-ua">{sent.link}</span>
      {sent.confirmed
        ? 'The Apple TV took it. What Zuno makes of it is on the television.'
        : 'The Apple TV did not confirm it, so look at the television.'}
    </p>
  );
}

const SCREEN_KEYS: { op: AppleTvCommand; label: string; icon?: string }[] = [
  { op: 'up', label: 'Up', icon: 'chevronUp' },
  { op: 'down', label: 'Down', icon: 'chevronDown' },
  { op: 'left', label: 'Left', icon: 'chevronLeft' },
  { op: 'right', label: 'Right', icon: 'chevronRight' },
  { op: 'select', label: 'OK' },
  { op: 'menu', label: 'Back' },
];

/**
 * The Apple TV's own keys, for whatever Zuno has put on its screen.
 *
 * A link is not always the end of it. Zuno may ask whether to resume or
 * start over, or which profile is watching; tvOS may ask whether to open
 * the link at all, or whether Zuno may use the local network. Each of those
 * is a question on the television, answered with the remote — and the
 * Apple TV's remote is one page away. Six keys answer all of them from here.
 *
 * These are the Apple TV's, not Zuno's: they go the way the remote page's
 * go, and do what they do in whichever app is in front.
 */
function ScreenKeys({ appleTv }: { appleTv: string }) {
  return (
    <div class="zuno-keys">
      <div class="apple-tv-transport" role="group" aria-label="Apple TV keys">
        {SCREEN_KEYS.map((key) => (
          <Pressable
            key={key.op}
            class="apple-tv-key"
            onPress={() => {
              appleTvCommand(appleTv, key.op);
              markActivity();
            }}
            ariaLabel={key.label}
          >
            {key.icon ? <Icon name={key.icon} size="1.35rem" /> : key.label}
          </Pressable>
        ))}
      </div>
      <p class="settings-note">
        The Apple TV's own keys, for what Zuno puts on the screen: “Resume or start over”, a
        profile to pick, tvOS asking whether to open the link or allow the local network.
      </p>
    </div>
  );
}
