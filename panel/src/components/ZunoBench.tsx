import { CheckGroup } from '~/components/PlexSettings.tsx';
import { useSlowTick } from '~/components/PlexRemote.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { SettingsSection } from '~/components/SettingsSection.tsx';
import { ZunoKey } from '~/components/ZunoKey.tsx';
import {
  ZUNO_ACTIVITY_WORD,
  zunoActivityFor,
  zunoAsk,
  zunoBench,
  zunoBenchKeep,
  zunoBusy,
  zunoCode,
  zunoJoin,
  zunoKeyName,
  zunoQuery,
  zunoSearch,
} from '~/components/zunoPage.ts';
import { timeOpts } from '~/config/index.ts';
import { formatClock } from '~/lib/format.ts';
import { now } from '~/state/clock.ts';
import { setPref } from '~/net/socket.ts';
import { prefs } from '~/state/ui.ts';
import { zunoAgo, zunoLive, zunoWebhookUrl } from '~/state/zuno.ts';
import { ZUNO_CODE_PATTERN, type PlexCheckRow, type ZunoPlayerState } from '@shared/protocol.ts';

/**
 * The lower half of the Zuno page (screens/Zuno.tsx): what is asked of Zuno
 * itself rather than of the library, and everything for finding out what a
 * given Zuno, on a given Apple TV and network, actually does.
 *
 * Zuno documents its links and little else. Whether it takes a seek, whether
 * the Plex server hears of what it plays, whether its webhook reaches this
 * backend — each differs by version and by network, and a key that did
 * nothing looks the same whichever of them was missing. So the page says
 * what it sent, shows what came back, and keeps a list of both.
 */

/**
 * After a link: what this panel has pressed on the Apple TV once a link has
 * gone to it (shared/protocol.ts `zunoAnswer`, `zunoPress`).
 *
 * Here, beside the activity list, because each is the cure for something
 * that is only ever seen on the television — tvOS asking whether to open
 * the link, Zuno stopping at the title's page — and whether it worked is
 * seen there too. The backend does the pressing (server/src/zuno/live.ts
 * `followThrough`); these only say whether it should.
 */
export function ZunoAfterLink({ name }: { name: string }) {
  const switchFor = (label: string, key: 'zunoAnswer' | 'zunoPress') => {
    const on = prefs.value[key];
    return (
      <Pressable
        class={on ? 'settings-page is-active' : 'settings-page'}
        onPress={() => setPref(key, !on)}
        ariaPressed={on}
        ariaLabel={`${label} ${on ? 'on' : 'off'}`}
      >
        <span>{label}</span>
        <span class="settings-page-state">{on ? 'On' : 'Off'}</span>
      </Pressable>
    );
  };

  return (
    <SettingsSection
      title="After a link"
      help={
        <>
          <p>
            An Apple TV asks whether a link sent to it may be opened — “Open in Zuno?” — and has no
            setting that stops it asking. With the first on, OK is pressed on {name} a moment after
            each link, which answers it. Leave it off where the Apple TV does not ask every time:
            the OK would land on whatever Zuno shows next.
          </p>
          <p>
            Zuno may answer a play link with the title’s page rather than by playing it. With the
            second on, OK is pressed there when nothing is seen to start — it is on Play — and once
            more a few seconds later. Never while something is playing. Try the other link first,
            on a title’s sheet under Link: one that plays by itself is the better cure.
          </p>
          <p>
            Both are this panel’s, and hold for everything it sends to Zuno, the Plex page’s play
            keys included. Each press is on the activity list.
          </p>
        </>
      }
    >
      <div class="settings-page-grid" role="group" aria-label="After a link">
        {switchFor('Answer “Open in Zuno?”', 'zunoAnswer')}
        {switchFor('Press OK if it does not start', 'zunoPress')}
      </div>
    </SettingsSection>
  );
}

/**
 * On the television: the two things Zuno is asked to do with its own
 * screen, where the answer is on the television and not here.
 */
export function ZunoOnTv({ target, name }: { target: string; name: string }) {
  // The same field as the library's search above: what somebody typed to
  // look for is what they want looked for, in whichever place.
  const query = zunoQuery(zunoSearch.value);
  const code = zunoJoin.value;
  const valid = ZUNO_CODE_PATTERN.test(code);
  const busy = zunoBusy.value;
  // Named for this Apple TV: the same two keys are on the next one's tab,
  // and a request out on this one is not theirs.
  const searching = zunoKeyName('search', target);
  const joining = zunoKeyName('join', target);
  const join = (): void => {
    if (valid) zunoAsk(joining, { kind: 'screening', code, target });
  };

  return (
    <SettingsSection
      title="On the television"
      help={
        <p>
          Both open Zuno on {name} with something on its screen: its own search, which also finds
          what is not in the library, or a screening somebody else started. What comes of either
          is on the television.
        </p>
      }
    >
      <ZunoKey
        id={searching}
        icon="search"
        label="Search in Zuno"
        note={query ? `“${query}” on ${name}` : 'Type in the search field first'}
        disabled={!query}
        onPress={() => zunoAsk(searching, { kind: 'search', query, target })}
      />
      <form
        class="zuno-join"
        onSubmit={(e) => {
          e.preventDefault();
          join();
        }}
      >
        <input
          class="browse-input"
          type="text"
          value={code}
          placeholder="Screening code"
          aria-label="Screening code"
          enterkeyhint="go"
          autocomplete="off"
          autocorrect="off"
          autocapitalize="characters"
          spellcheck={false}
          maxLength={12}
          onInput={(e) => {
            // Written back at once: a code is capitals, and what is sent is
            // what is shown.
            const field = e.target as HTMLInputElement;
            zunoJoin.value = field.value = zunoCode(field.value);
          }}
        />
        <Pressable
          class="browse-go"
          onPress={join}
          disabled={!valid || (busy !== null && busy !== joining)}
          ariaLabel="Join a screening"
        >
          {busy === joining ? 'Sending…' : 'Join a screening'}
        </Pressable>
      </form>
    </SettingsSection>
  );
}

/**
 * What Zuno answers to: the check, which looks and changes nothing, and the
 * two tries, which move the picture to find out whether it can be moved.
 *
 * What they said is kept for the Apple TV it was said of (zunoPage.ts), so
 * that it is still here after something has been put right on another page.
 */
export function ZunoAnswers({ player }: { player: ZunoPlayerState }) {
  const target = player.id;
  const said = zunoBench.value[target] ?? {};
  const busy = zunoBusy.value;
  const tried = [said.seek, said.skip].filter((row): row is PlexCheckRow => row !== undefined);

  // Named for this Apple TV, so that the next one's tab does not say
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
      title="What Zuno answers to"
      help={
        <>
          <p>
            Zuno does not say what it takes from a remote, and it differs between versions. The
            check looks at everything this page depends on at {player.name} — the Apple TV, Zuno
            on it, the Plex server, Zuno's webhook — and changes nothing.
          </p>
          <p>
            A try sends one seek, or one skip, to what is playing and watches whether the position
            moves. The keys above are drawn from what Zuno tells the Apple TV it takes; a try is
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
 * Apple TV has to reach the same place. It is the one piece of text on the
 * page that can be selected: somebody setting this up from a desk copies it.
 */
export function ZunoWebhook({ player }: { player: ZunoPlayerState }) {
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
          stops, with the profile it is playing as. It is the only one of the three places the
          page listens that knows Zuno's own mind. It needs Zuno Pro.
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
      <p class="settings-note">It needs Zuno Pro, and it is optional: the page works without it.</p>
    </SettingsSection>
  );
}

/**
 * Activity: what was sent to this Apple TV and what was seen or heard of
 * it, newest first, in the backend's own words.
 */
export function ZunoActivityList({ target }: { target: string }) {
  const lines = zunoActivityFor(zunoLive.value.activity, target);
  return (
    <SettingsSection
      title="Activity"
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
