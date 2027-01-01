import { isIP } from 'node:net';
import { ZUNO_BUNDLE_ID } from '@shared/protocol.ts';
import type { AppleTvApp, AppleTvState, PlexCheckRow } from '@shared/protocol.ts';
import { positionAt } from '~/plex/items.ts';
import { messageOf } from '~/plex/server.ts';
import type { PlexMetadata, PlexServer } from '~/plex/server.ts';
import type { ZunoDeps, ZunoEnv } from '~/zuno/client.ts';
import type { Seat, ZunoWatcher } from '~/zuno/live.ts';
import { attribute, openOf, viewOf } from '~/zuno/sessions.ts';
import type { ZunoMatch } from '~/zuno/sessions.ts';
import { sayOf } from '~/zuno/webhook.ts';
import { clip, clock, plainAddress } from '~/zuno/words.ts';

/**
 * Finding out what Zuno does, since nobody has said.
 *
 * Every part of this page rests on something Zuno does not document: that it
 * registers for a seek, that the server hears of what it plays, that its
 * webhook reaches this backend. Each of them differs by network and by
 * version, and a Play button that did nothing looks the same whichever was
 * missing. So there are two things to ask for:
 *
 *  - the CHECK looks at everything at one Apple TV and changes nothing: what
 *    each of the Apple TV, its app list, Zuno's now-playing, the Plex server
 *    and the webhook says, and what to do about each one that is not right;
 *  - a TRY sends one seek, or one skip, to what is playing and watches
 *    whether the position moves. It moves the picture thirty seconds on,
 *    which is why it is asked for and never done in passing.
 *
 * Neither claims more than it saw. A row that cannot be told is information,
 * not a pass.
 */

/** How far a seek is asked to go, and how far a skip is asked to. */
const TRY_S = 30;
/** A seek has moved when the position is this far beyond where playing alone would have taken it. */
const SEEK_MOVED_S = 20;
/** A skip goes as far as the app's own setting says, so far less counts. */
const SKIP_MOVED_S = 4;
/** A skip this close to what was asked went as far as was asked. */
const SKIP_AS_ASKED_S = 3;
/** How often the Apple TV's report is looked at while a try is watched. */
const WATCH_EVERY_MS = 150;

const HOW: Record<ZunoMatch, string> = {
  address: 'by its address',
  name: 'by its name',
  only: 'as the only Zuno session',
  title: 'by its title',
};

const ACCOUNT = 'Audio, subtitle and resume choices made here are saved for the Plex account PLEX_TOKEN belongs to; '
  + 'they reach Zuno only when its profile is that account.';

export class ZunoChecks {
  readonly #server: PlexServer;
  readonly #env: ZunoEnv;
  readonly #deps: ZunoDeps;
  readonly #watcher: ZunoWatcher;

  constructor(server: PlexServer, env: ZunoEnv, deps: ZunoDeps, watcher: ZunoWatcher) {
    this.#server = server;
    this.#env = env;
    this.#deps = deps;
    this.#watcher = watcher;
  }

  /** Everything Zuno depends on at one Apple TV, as it is now. Changes nothing. */
  async check(seat: Seat): Promise<PlexCheckRow[]> {
    const state = this.#watcher.stateOf(seat.tv.id);
    const [apps, sessions] = await Promise.all([
      this.#deps.apps(seat.tv.id).catch((error: unknown) => messageOf(error)),
      // Asked for here and now: what the watcher holds says the server answered once, not that it does.
      this.#server.get('/status/sessions').then(
        (body) => body.Metadata ?? [],
        (error: unknown) => messageOf(error),
      ),
    ]);
    return [
      appleTvRow(seat, state),
      installedRow(apps),
      answersRow(state),
      await this.#serverRow(sessions),
      this.#sessionRow(seat, sessions),
      this.#webhookRow(seat),
    ];
  }

  async #serverRow(sessions: PlexMetadata[] | string): Promise<PlexCheckRow> {
    if (typeof sessions === 'string') return { label: 'Plex server', ok: false, detail: sessions };
    // Only for what to call it: this answers from memory after the first time, and proves nothing.
    const named = await this.#server.identity().then(() => true, () => false);
    const id = this.#server.machineId;
    return {
      label: 'Plex server',
      ok: true,
      detail: named
        ? `${this.#server.name}${this.#server.version ? ` · ${this.#server.version}` : ''} answered.`
          + `${id ? ` Item links name it as ${id}.` : ''}`
        : 'It answered, but would not say which server it is, so item links cannot be written.',
    };
  }

  #sessionRow(seat: Seat, sessions: PlexMetadata[] | string): PlexCheckRow {
    const label = "Plex's session";
    if (typeof sessions === 'string') {
      return { label, ok: null, detail: `The Plex server did not answer, so its sessions cannot be read. ${ACCOUNT}` };
    }
    const states = new Map(this.#deps.appleTvStates().map((s) => [s.id, s]));
    const claims = attribute(this.#watcher.seats().map((each) => viewOf(each.tv, states.get(each.tv.id))), sessions);
    const claim = claims.get(seat.tv.id);
    if (claim) {
      const { session, how } = claim;
      const profile = seat.heard?.profile ?? seat.lastCall?.profile ?? null;
      return {
        label,
        ok: true,
        detail: `${session.Player?.product ?? 'An unnamed app'} on "${session.Player?.title ?? 'an unnamed device'}", matched ${HOW[how]}`
          + `, playing as ${session.User?.title ?? 'an unnamed user'}`
          + `${profile ? ` (Zuno's webhook says the profile is ${profile})` : ''}. ${ACCOUNT}`,
      };
    }
    const taken = new Set([...claims.values()].map((each) => each.session));
    const others = sessions.filter((session) => !taken.has(session))
      .map((session) => `${session.Player?.product ?? 'an unnamed app'} on "${session.Player?.title ?? 'an unnamed device'}"`);
    return {
      label,
      ok: null,
      detail: (others.length
        ? `None is matched to this Apple TV. The server lists: ${clip(others.join(', '), 300)}. `
          + 'If one of those is Zuno here, name this Apple TV as Zuno names its device, or configure it by its address.'
        : 'None: the server lists nothing playing. Start something in Zuno, then check again.')
        + ` ${ACCOUNT}`,
    };
  }

  #webhookRow(seat: Seat): PlexCheckRow {
    const label = 'Webhook';
    const parts: string[] = [];
    let ok: boolean | null = null;
    if (this.#env.webhookToken) {
      parts.push('Calls are let in by the token: ZUNO_WEBHOOK_TOKEN, entered in Zuno as the Bearer Token.');
    } else if (isIP(plainAddress(seat.tv.host)) !== 0) {
      parts.push(`No token is set, so calls are let in from this Apple TV's own address, ${seat.tv.host}. `
        + 'Behind a reverse proxy or Docker bridge networking every call arrives from another address: set ZUNO_WEBHOOK_TOKEN then.');
    } else {
      ok = false;
      parts.push(`No token is set, so calls are let in by address — and this Apple TV is configured by name (${seat.tv.host}), `
        + 'which no call\'s address equals. Set ZUNO_WEBHOOK_TOKEN and enter it in Zuno as the Bearer Token.');
    }
    if (seat.lastCall && seat.heardAt !== null) {
      ok = ok ?? true;
      parts.push(`Last heard ${ago(Date.now() - seat.heardAt)} ago: ${sayOf(seat.lastCall, true)}.`);
    } else {
      parts.push('Nothing has been heard from Zuno here since the backend started. '
        + "In Zuno's Smart Home settings, turn it on for this device, enter this backend's /api/zuno/webhook address and use Send Test.");
    }
    const unplaced = this.#watcher.unplaced;
    if (unplaced) {
      parts.push(`A call ${ago(Date.now() - unplaced.at)} ago could not be put to any Apple TV`
        + `${unplaced.device ? `: it named its device "${unplaced.device}"` : ': it named no device'}.`);
    }
    return { label, ok, detail: parts.join(' ') };
  }

  /**
   * Send one seek or one skip to what is playing, and say whether the
   * position moved.
   */
  async attempt(seat: Seat, what: 'seek' | 'skip'): Promise<PlexCheckRow> {
    const watcher = this.#watcher;
    const label = what === 'seek' ? 'Seek' : 'Skip forward';
    const playing = watcher.playingAt(seat.id);
    if (!playing) throw new Error(`Nothing is playing in Zuno on ${seat.tv.name}`);
    const sentAt = Date.now();
    const before = placeOf(watcher.stateOf(seat.tv.id), sentAt);
    // From where the Apple TV says it is; and when it does not say, from where anything else does.
    const from = before?.at ?? positionAt(playing, sentAt);
    const refused = await (what === 'seek'
      ? this.#deps.seek(seat.tv.id, Math.round(from + TRY_S))
      : this.#deps.skipBy(seat.tv.id, TRY_S)
    ).catch((error: unknown) => messageOf(error));
    if (refused) return this.#tried(seat, { label, ok: false, detail: refused });
    if (!before) {
      // Sent all the same: the picture is the only witness there is.
      return this.#tried(seat, {
        label,
        ok: null,
        detail: 'The Apple TV took it, but reports no position for Zuno, so it cannot be told from here. Did the picture jump?',
      });
    }

    const need = what === 'seek' ? SEEK_MOVED_S : SKIP_MOVED_S;
    const deadline = sentAt + watcher.pace.attempt;
    let moved: { to: number; by: number } | null = null;
    while (moved === null && !watcher.ended) {
      const now = Date.now();
      const here = placeOf(watcher.stateOf(seat.tv.id), now);
      if (here) {
        // Beyond where simply playing would have taken it by now.
        const by = here.at - (before.at + (before.playing ? (now - sentAt) / 1000 : 0));
        if (by >= need) moved = { to: here.at, by };
      }
      if (moved !== null || now >= deadline) break;
      await watcher.wait(Math.min(WATCH_EVERY_MS, Math.max(1, deadline - now)));
    }
    watcher.poke();
    if (!moved) {
      return this.#tried(seat, { label, ok: false, detail: "The Apple TV took it, but Zuno's position did not move" });
    }
    if (what === 'seek') {
      return this.#tried(seat, { label, ok: true, detail: `Zuno moved from ${clock(before.at)} to ${clock(moved.to)}` });
    }
    const by = Math.round(moved.by);
    return this.#tried(seat, {
      label,
      ok: true,
      detail: `Zuno skipped ${by} s${Math.abs(moved.by - TRY_S) <= SKIP_AS_ASKED_S ? '' : ` (its own Skip Forward setting, not the ${TRY_S} asked)`}`,
    });
  }

  #tried(seat: Seat, row: PlexCheckRow): PlexCheckRow {
    this.#watcher.note(row.ok === false ? 'problem' : 'seen', seat.id, `Tried a ${row.label.toLowerCase()}: ${row.detail}`);
    return row;
  }
}

function appleTvRow(seat: Seat, state: AppleTvState | undefined): PlexCheckRow {
  const label = 'Apple TV';
  if (!state) {
    return { label, ok: false, detail: `Nothing is known of ${seat.tv.name} yet. Check that the Apple TV bridge is running and that it is paired, in Settings.` };
  }
  const trouble = state.error ? ` It last reported: ${clip(state.error, 200)}` : '';
  if (!state.reachable) {
    return { label, ok: false, detail: `${seat.tv.name} is not answering. Check that it is on the network, and its address in Settings.${trouble}` };
  }
  if (!state.paired) {
    return { label, ok: false, detail: `${seat.tv.name} answers but is not paired. Pair it in Settings: nothing can be opened on it until then.${trouble}` };
  }
  const power = state.power === 'off' ? 'asleep — it is woken before anything is sent' : state.power === 'on' ? 'awake' : 'awake or asleep, it does not say';
  const app = state.app ? `The app playing is ${state.app}.` : 'No app is playing anything.';
  return { label, ok: true, detail: `Answering and paired; ${power}. ${app}${trouble}` };
}

function installedRow(apps: AppleTvApp[] | string): PlexCheckRow {
  const label = 'Zuno on it';
  if (typeof apps === 'string') {
    return {
      label,
      ok: false,
      detail: `Its apps could not be listed (${clip(apps, 200)}) — which is also why a link cannot be opened on it. `
        + 'Pair the Apple TV again in Settings, so that it has the pairing that opens apps.',
    };
  }
  const zuno = apps.find((app) => app.id === ZUNO_BUNDLE_ID);
  return zuno
    ? { label, ok: true, detail: `${zuno.name || 'Zuno'} is installed.` }
    : { label, ok: false, detail: `Zuno is not among the ${apps.length} apps it lists. Install Zuno on this Apple TV from the App Store.` };
}

function answersRow(state: AppleTvState | undefined): PlexCheckRow {
  const label = 'What Zuno answers to';
  if (!state || state.can === undefined) {
    return {
      label,
      ok: null,
      detail: "This Apple TV's now-playing channel is not connected, so what Zuno answers to cannot be read. "
        + 'Keys are sent as a player usually takes them; a Try says whether they arrive.',
    };
  }
  if (!openOf(state)) return { label, ok: null, detail: 'Start something in Zuno, then check again.' };
  const can = state.can;
  const content = state.contentId ? ` It publishes "${clip(state.contentId, 80)}" as the identifier of what is playing.` : ' It publishes no identifier for what is playing.';
  if (can.length === 0) {
    return { label, ok: false, detail: `Zuno is the app playing, and registers for no commands at all: only the remote's own keys can reach it.${content}` };
  }
  const seek = can.includes('seek');
  return {
    label,
    ok: seek,
    detail: `Zuno takes ${can.join(', ')}.`
      + `${seek ? '' : ' Without a seek, the bar, Skip Intro and "from the beginning" cannot be done; back and forward use its own skip.'}`
      + content,
  };
}

/** Where the Apple TV says Zuno is, as of `now`. Null when it does not say. */
function placeOf(state: AppleTvState | undefined, now: number): { at: number; playing: boolean } | null {
  if (!state || !openOf(state) || typeof state.elapsed !== 'number') return null;
  const playing = state.playback === 'playing';
  const since = playing && typeof state.elapsedAt === 'number' ? Math.max(0, now - state.elapsedAt) / 1000 : 0;
  return { at: state.elapsed + since, playing };
}

/** "40 s", "12 min", "3 h". */
function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  return `${Math.round(s / 3600)} h`;
}
