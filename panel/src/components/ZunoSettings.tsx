import { Pressable } from '~/components/Pressable.tsx';
import { useSlowTick } from '~/components/PlexRemote.tsx';
import { CheckGroup, SettingsChoice } from '~/components/SettingsChoice.tsx';
import { SettingsSection } from '~/components/SettingsSection.tsx';
import {
  ZUNO_ACTIVITY_WORD,
  zunoActivityFor,
  zunoAsk,
  zunoBench,
  zunoBenchKeep,
  zunoBusy,
  zunoChecked,
  zunoKeyName,
} from '~/components/zunoKept.ts';
import { timeOpts } from '~/config/index.ts';
import { formatClock } from '~/lib/format.ts';
import { setPref } from '~/net/socket.ts';
import { now } from '~/state/clock.ts';
import { plexHome } from '~/state/plex.ts';
import { prefs } from '~/state/ui.ts';
import { zunoAgo, zunoEnabled, zunoLive, zunoPlayer, zunoTargets, zunoWebhookUrl } from '~/state/zuno.ts';
import type { PlexCheckRow, ZunoPlayerState } from '@shared/protocol.ts';

/**
 * Zuno's part of Settings › Plex (PlexSettings.tsx): which app this panel
 * plays in on an Apple TV, and — for a panel that has chosen Zuno —
 * everything for finding out what a given Zuno, on a given Apple TV and
 * network, actually does.
 *
 * Zuno documents its links and little else. Whether it takes a seek, whether
 * the Plex server hears of what it plays, whether its webhook reaches this
 * backend — each differs by version and by network, and a key that did
 * nothing looks the same whichever of them was missing. So the check asks
 * each in turn, and the list says what was sent and what came back.
 */

/**
 * Which app this panel's Plex page plays in on an Apple TV.
 *
 * Only where there is a choice to make: Zuno switched on at the backend
 * (`ZUNO_ENABLED`), and an Apple TV on this panel for it to play on.
 */
export function ZunoApp() {
  if (!zunoEnabled.value || zunoTargets.value.length === 0) return null;
  const inZuno = prefs.value.zunoPlays;
  return (
    <SettingsSection
      title="Plays in"
      help={
        <>
          <p>
            Which app this panel's Plex page plays in on an Apple TV. The page is the same either
            way: the same library, the same rooms.
          </p>
          <p>
            <strong>Zuno.</strong> The play keys start a film, an episode, a season or a show in
            Zuno. Its page is opened on the television and Play pressed on it, so it takes a few
            seconds longer to start than the Plex app does, and Zuno chooses which version plays.
            Trailers and extras still play in Plex, and so does anything sent to a player that is
            not an Apple TV. On a title's own page the other app stays one key away for this
            panel's room.
          </p>
          <p>
            The remote goes by what is playing, not by this: while Zuno is what an Apple TV is
            playing, the remote for it is Zuno's, with the keys Zuno takes and no others.
          </p>
        </>
      }
    >
      <div class="settings-page-grid" role="group" aria-label="App this panel plays in on Apple TVs">
        <SettingsChoice
          label="Plex"
          state={inZuno ? 'Off' : 'On'}
          active={!inZuno}
          onPress={() => setPref('zunoPlays', false)}
          what="Plays in"
        />
        <SettingsChoice
          label="Zuno"
          state={inZuno ? 'On' : 'Off'}
          active={inZuno}
          onPress={() => setPref('zunoPlays', true)}
          what="Plays in"
        />
      </div>
      {inZuno ? (
        <p class="settings-note">
          Zuno has to be installed on the Apple TV and signed in to the same Plex server. The check
          at the foot of this page says what it answers to.
        </p>
      ) : null}
    </SettingsSection>
  );
}

/**
 * Zuno's check, its webhook and what was lately sent and seen, for one of
 * this panel's Apple TVs. Only on a panel that plays in Zuno: for one that
 * plays in Plex it is three sections about an app it does not use.
 */
export function ZunoCheck() {
  const targets = zunoTargets.value;
  if (!zunoEnabled.value || !prefs.value.zunoPlays || targets.length === 0) return null;
  // The one last looked at here; before that this panel's room, and failing that the first.
  const home = plexHome.value;
  const target =
    targets.find((place) => place.id === zunoChecked.value)
    ?? targets.find((place) => place.id === home)
    ?? targets[0]!;
  const player = zunoPlayer(target.id);

  return (
    <>
      {targets.length > 1 ? (
        <SettingsSection title="Zuno on">
          <div class="settings-page-grid" role="group" aria-label="Apple TV to check Zuno on">
            {targets.map((place) => (
              <SettingsChoice
                key={place.id}
                label={place.name}
                state={place.id === target.id ? 'Below' : ''}
                active={place.id === target.id}
                onPress={() => {
                  zunoChecked.value = place.id;
                }}
                what="Check Zuno on"
              />
            ))}
          </div>
        </SettingsSection>
      ) : null}
      {player ? (
        <>
          <ZunoAnswers player={player} />
          <ZunoWebhook player={player} />
          <ZunoActivityList target={player.id} />
        </>
      ) : (
        <SettingsSection title="What Zuno answers to">
          <p class="settings-note">
            The backend does not list {target.name} as an Apple TV Zuno can be sent to. Check that
            it is under Devices → Apple TVs, and paired.
          </p>
        </SettingsSection>
      )}
    </>
  );
}

/**
 * What Zuno answers to: the check, which looks and changes nothing, and the
 * two tries, which move the picture to find out whether it can be moved.
 *
 * What they said is kept for the Apple TV it was said of (zunoKept.ts), so
 * that it is still here after something has been put right on another page.
 */
function ZunoAnswers({ player }: { player: ZunoPlayerState }) {
  const target = player.id;
  const said = zunoBench.value[target] ?? {};
  const busy = zunoBusy.value;
  const tried = [said.seek, said.skip].filter((row): row is PlexCheckRow => row !== undefined);

  // Named for this Apple TV, so that the next one does not say
  // "Checking…" of a check that is this one's.
  const key = (what: 'check' | 'seek' | 'skip'): string => zunoKeyName(what, target);

  const check = (): void =>
    zunoAsk(key('check'), { kind: 'check', target }, (result) => {
      if (result.kind === 'check') zunoBenchKeep(target, { check: result.rows });
    });
  const attempt = (what: 'seek' | 'skip'): void =>
    zunoAsk(key(what), { kind: 'try', target, what }, (result) => {
      if (result.kind === 'tried') zunoBenchKeep(target, { [what]: result.row });
    });

  return (
    <SettingsSection
      title={`What Zuno answers to on ${player.name}`}
      help={
        <>
          <p>
            Zuno does not say what it takes from a remote, and it differs between versions. The
            check looks at everything playing in Zuno depends on at {player.name} — the Apple TV,
            Zuno on it, the Plex server, Zuno's webhook — and changes nothing.
          </p>
          <p>
            A try sends one seek, or one skip, to what is playing and watches whether the position
            moves. The remote's keys are drawn from what Zuno tells the Apple TV it takes; a try is
            what says whether it does.
          </p>
        </>
      }
    >
      <div class="settings-actions zuno-tries">
        <Pressable class="settings-action" onPress={check} disabled={busy !== null} ariaLabel="Check Zuno">
          {busy === key('check') ? 'Checking…' : said.check ? 'Check again' : 'Check'}
        </Pressable>
        <Pressable
          class="settings-action"
          onPress={() => attempt('seek')}
          disabled={busy !== null || !player.playing}
          ariaLabel="Try a seek"
        >
          {busy === key('seek') ? 'Watching…' : 'Try a seek'}
        </Pressable>
        <Pressable
          class="settings-action"
          onPress={() => attempt('skip')}
          disabled={busy !== null || !player.playing}
          ariaLabel="Try a skip"
        >
          {busy === key('skip') ? 'Watching…' : 'Try a skip'}
        </Pressable>
      </div>
      <p class="settings-note">
        A try moves the picture about 30 seconds on, so it needs something playing in Zuno.
      </p>
      {tried.length || said.check ? (
        <div class="plex-check">
          {tried.length ? <CheckGroup name="Tried" rows={tried} /> : null}
          {said.check ? <CheckGroup name={player.name} rows={said.check} /> : null}
        </div>
      ) : null}
    </SettingsSection>
  );
}

/**
 * Zuno's webhook: how to point it at this backend, and whether it has called.
 *
 * The address is worked out from where this panel is served, because the
 * Apple TV has to reach the same place. It can be selected: somebody setting
 * this up from a desk copies it.
 */
function ZunoWebhook({ player }: { player: ZunoPlayerState }) {
  // "12 s ago" is out of date in ten seconds and "5 min ago" in a minute:
  // the quick tick runs only for the first minute after a call, and the
  // app's one clock does the rest.
  const heard = player.heardAt;
  useSlowTick(heard !== null && now.value.getTime() - heard < 60_000);

  return (
    <SettingsSection
      title="Zuno's webhook"
      help={
        <p>
          Zuno can call this backend as it plays: when something starts, pauses, carries on or
          stops, with the profile it is playing as. What is playing is otherwise read from the
          Apple TV and from the Plex server; this is the only one of the three that knows Zuno's
          own mind. It needs Zuno Pro.
        </p>
      }
    >
      <ol class="zuno-steps">
        <li>In Zuno on {player.name}, open Settings → Zuno Connect → Smart Home.</li>
        <li>Turn on <strong>Smart Home on This Device</strong>.</li>
        <li>
          Enter this address in all four fields:
          <span class="settings-ua">{zunoWebhookUrl(location.origin)}</span>
        </li>
        <li>
          Bearer token:{' '}
          {zunoLive.value.webhook === 'token' ? (
            <>the token set as <code>ZUNO_WEBHOOK_TOKEN</code>.</>
          ) : (
            <>
              none: calls are believed from the Apple TV's own address — which cannot work behind
              a reverse proxy; set <code>ZUNO_WEBHOOK_TOKEN</code> there.
            </>
          )}
        </li>
        <li>Allow the local-network prompt on the television.</li>
        <li>Press <strong>Send Test</strong>: it shows below within a second.</li>
      </ol>
      <div class="rows">
        <div class="rows-row">
          <span class="rows-key">Zuno last called</span>
          <span class="rows-val" data-tone={heard === null ? undefined : 'ok'}>{zunoAgo(heard)}</span>
        </div>
      </div>
      <p class="settings-note">It needs Zuno Pro, and it is optional: Zuno plays without it.</p>
    </SettingsSection>
  );
}

/**
 * Activity: what was sent to this Apple TV and what was seen or heard of
 * it, newest first, in the backend's own words.
 */
function ZunoActivityList({ target }: { target: string }) {
  const lines = zunoActivityFor(zunoLive.value.activity, target);
  return (
    <SettingsSection
      title="Zuno activity"
      help={
        <p>
          Kept by the backend, so every panel shows the same list, and it starts again when the
          backend does. A link is what was opened on the Apple TV; a key is something sent to
          what was playing; heard is a call from Zuno's webhook; seen is what the Apple TV or the
          Plex server then reported.
        </p>
      }
    >
      {lines.length ? (
        <div class="rows zuno-activity">
          {lines.map((line, index) => (
            // Two lines can share a moment and a wording; their place cannot.
            <div key={`${line.at}:${lines.length - index}`} class="zuno-line" data-kind={line.kind}>
              <span class="zuno-line-at tnum">{formatClock(new Date(line.at), timeOpts.value)}</span>
              <span class="zuno-line-kind">{ZUNO_ACTIVITY_WORD[line.kind]}</span>
              <span class="zuno-line-text">{line.text}</span>
            </div>
          ))}
        </div>
      ) : (
        <p class="settings-note">Nothing has been sent yet.</p>
      )}
    </SettingsSection>
  );
}
