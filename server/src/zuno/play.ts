import { logger } from '~/lib/log.ts';
import { ZUNO_BUNDLE_ID } from '@shared/protocol.ts';
import type { PlexKind, ZunoResult, ZunoWay } from '@shared/protocol.ts';
import { episodeLabel, hasStream, kindOf } from '~/plex/items.ts';
import { ID_RE, messageOf } from '~/plex/server.ts';
import type { PlexMetadata, PlexPart, PlexServer } from '~/plex/server.ts';
import type { ZunoDeps } from '~/zuno/client.ts';
import { itemLink, playLink, tmdbLink } from '~/zuno/links.ts';
import type { Seat, ZunoWatcher } from '~/zuno/live.ts';
import { tmdbOf } from '~/zuno/sessions.ts';
import { sameShow, verdictOf } from '~/zuno/starts.ts';
import type { Owed, Start, Verdict, Wanted } from '~/zuno/starts.ts';

const log = logger('zuno');

/**
 * Sending something to Zuno: which title, with which tracks, and how.
 *
 * Zuno is not told to play the way a Plex player is. It is handed a link —
 * opened on the Apple TV as an app shortcut is — and does the rest itself:
 * finds the title on the server, picks the copy, resumes where the server
 * says. So everything that can be decided is decided before the link goes:
 *
 *  - WHICH title. A show or a season is not something Zuno's link plays, so
 *    the episode Plex would carry on with is found here and named instead.
 *  - WHICH tracks. Chosen on the server, the way Plex's own apps do when one
 *    is picked before pressing play. Whether Zuno then starts with them is
 *    Zuno's to decide, and has not been seen.
 *  - WHERE from. Nothing Zuno is sent takes a position, so anything but
 *    "where the server has it" is a seek owed to the title once it is
 *    playing (starts.ts).
 *
 * What the Apple TV makes of a link is one of three things — it took it, it
 * refused it, or it never said — and the third is not a failure: some
 * versions of tvOS take a command and leave it unanswered.
 *
 * ## How a title is started
 *
 * Zuno documents two links that play a title. On the one Apple TV this has
 * been tried on, the play link opened Zuno at its front page and played
 * nothing, while the link for a title's PAGE opened the page. So a title is
 * started the way a person would start it from there (`page`): its page is
 * opened, and OK is pressed on it, where the cursor rests on Play.
 *
 * OK is pressed blind. Nothing says which screen is up, and on Zuno's front
 * page OK plays whatever is under the cursor — which is how the wrong film
 * came to play. So it is done as an errand, one step at a time, each step
 * looking first:
 *
 *  1. What is playing there is stopped. A page opens behind the player, and
 *     OK on a player pauses it.
 *  2. A Zuno that is not up is opened and waited for. A link that opens it
 *     from nothing lands before it is ready for one.
 *  3. The page is opened, given a moment, and OK is pressed — unless a
 *     title has started by then. (A trailer playing on the page is not
 *     one: see starts.ts.)
 *  4. What starts is judged by the Plex server's word for it. The title
 *     asked for: done. Another: it is stopped, and the page is tried again,
 *     given longer; then the other link there is for the page, if there is
 *     one; then it is given up, and said. Nothing having started is only
 *     concluded after a long wait: a title may be slow to load, and trying
 *     again would interrupt it.
 *
 * The two links are still here (`ratingKey`, `item`) for a Zuno they play
 * on, and nothing is pressed after those.
 */

/** How often one page is tried before the next is: the second time it is given twice as long to come up. */
const TRIES_PER_PAGE = 2;
/** How often OK is pressed for one title, all told, before it is given up. */
const TRIES = 3;
/** How often Zuno may start something else before it is given up: each one is a wrong film on the television. */
const WRONGS = 2;
/** How many times what is playing is looked for again after a stop, before carrying on regardless. */
const STOP_LOOKS = 4;

/** A stream id as Plex writes one. `0` is "no subtitles". */
export const STREAM_ID_RE = /^\d{1,12}$/;

export type Sent = Extract<ZunoResult, { kind: 'sent' }>;

export interface PlayOptions {
  /** False is "from the beginning": a seek back to the start, owed when the title has a place saved. */
  resume: boolean;
  /** How it is started. Left out, it is the asking panel's choice (`seat.way`). */
  via?: ZunoWay;
  audio?: string;
  subtitles?: string;
  /** A seek owed to it whatever `resume` says: for carrying on from another room. */
  owed?: Pick<Owed, 'to' | 'why'>;
}

/** A title to start from its page: what is wanted, the links there are for a page of it, and the seek it is owed. */
interface Plan {
  wanted: Wanted;
  /** In the order they are tried. Never empty. */
  pages: string[];
  owed: Pick<Owed, 'to' | 'why'> | null;
}

export class ZunoPlays {
  readonly #server: PlexServer;
  readonly #deps: ZunoDeps;
  readonly #watcher: ZunoWatcher;
  /** The remote's stop key, with nothing else a stop somebody pressed would mean: see `ZunoRemote.halt`. */
  readonly #halt: (seat: Seat) => Promise<void>;

  constructor(server: PlexServer, deps: ZunoDeps, watcher: ZunoWatcher, halt: (seat: Seat) => Promise<void>) {
    this.#server = server;
    this.#deps = deps;
    this.#watcher = watcher;
    this.#halt = halt;
  }

  /**
   * Open a link on an Apple TV, waking it first.
   *
   * `say` is what the activity list calls it when the link itself is not to
   * be repeated: a search is somebody's typing. `follow` is for a link that
   * plays something — what comes of it is watched for, and a seek may be
   * owed to it.
   *
   * Whatever was being carried out there is over: this puts another screen
   * up, and an OK meant for the one before would land on it.
   */
  async send(
    seat: Seat,
    link: string,
    options: { say?: string; follow?: { key: string; owed: Pick<Owed, 'to' | 'why'> | null } } = {},
  ): Promise<Sent> {
    this.#watcher.putDown(seat);
    return (await this.#deliver(seat, link, options)).sent;
  }

  /** The link itself, and the start that is followed for it when it is one that plays something. */
  async #deliver(
    seat: Seat,
    link: string,
    options: { say?: string; follow?: { key: string; owed: Pick<Owed, 'to' | 'why'> | null; wanted?: Wanted } } = {},
  ): Promise<{ sent: Sent; start: Start | null }> {
    await this.wake(seat);
    // Before it goes, so that anything seen while the Apple TV is still
    // making up its mind about an answer counts as coming after.
    const start = options.follow ? this.#watcher.begin(seat, options.follow.key, options.follow.wanted ?? null) : null;
    let sent: { error: string | null; unsure: boolean };
    try {
      sent = await this.#deps.openUrl(seat.tv.id, link, { id: ZUNO_BUNDLE_ID, name: 'Zuno' });
    } catch (error) {
      sent = { error: messageOf(error), unsure: false };
    }
    const what = options.say ?? link;
    if (sent.error !== null && !sent.unsure) {
      if (start) this.#watcher.abandon(seat, start);
      this.#watcher.note('problem', seat.id, sent.error);
      throw new Error(sent.error);
    }
    const confirmed = sent.error === null;
    log.info(`Sent ${what} to Zuno on ${seat.tv.name}${confirmed ? '' : ', which did not confirm it'}`);
    this.#watcher.note('link', seat.id, `Sent ${what}${confirmed ? '' : ' — the Apple TV did not confirm it'}`);
    this.#watcher.up(seat);
    if (start && options.follow) this.#watcher.sent(seat, start, options.follow.owed);
    this.#watcher.poke(this.#watcher.pace.settle);
    return { sent: { kind: 'sent', target: seat.id, link, confirmed }, start };
  }

  /** Wake the Apple TV if it is asleep. Not fatal when it will not: what is sent next says so if it matters. */
  async wake(seat: Seat): Promise<void> {
    if (this.#watcher.stateOf(seat.tv.id)?.power !== 'off') return;
    // A bridge that throws is a bridge that did not wake it, and no more fatal than one that says so.
    const problem = await this.#deps.appleTvCommand(seat.tv.id, 'power_on').catch((error: unknown) => messageOf(error));
    if (problem) log.debug(`Waking ${seat.tv.name} before Zuno: ${problem}`);
  }

  /** Wake the Apple TV and bring Zuno to the front. */
  async open(seat: Seat): Promise<void> {
    // Somebody is at the television's controls now: nothing more is pressed for what went before.
    this.#watcher.putDown(seat);
    await this.#open(seat, 'Opened Zuno');
  }

  async #open(seat: Seat, said: string): Promise<void> {
    await this.wake(seat);
    const problem = await this.#deps.openApp(seat.tv.id, ZUNO_BUNDLE_ID).catch((error: unknown) => messageOf(error));
    if (problem) {
      this.#watcher.note('problem', seat.id, problem);
      throw new Error(problem);
    }
    this.#watcher.up(seat);
    this.#watcher.note('key', seat.id, said);
    this.#watcher.poke(this.#watcher.pace.settle);
  }

  /** Play a title from the library: itself, or for a show or a season the episode to carry on with. */
  async play(seat: Seat, id: string, options: PlayOptions): Promise<Sent> {
    // First, always: the server's identifier goes into a play queue's address
    // and into an item link, and it is empty until it has been asked for.
    await this.#server.identity();
    const { key, meta, asked } = await this.#pick(id);
    await this.choose(meta, options, null);
    // With nothing to go back from, "from the beginning" is what it will do anyway.
    const saved = typeof meta.viewOffset === 'number' && meta.viewOffset > 0;
    const owed = options.owed ?? (!options.resume && saved ? { to: 0, why: 'beginning' as const } : null);
    const via = options.via ?? seat.way;
    if (via === 'page') return this.#byPage(seat, await this.#plan(key, meta, asked, owed));
    return this.#start(seat, key, this.#link(key, via), owed);
  }

  /**
   * Start what is already playing again, where it was: for a track chosen on
   * the server to take. When a seek is still owed to this very title — it
   * was started a moment ago, and has not been seen to start — that is the
   * place it is owed now too, not wherever it has got to in the meantime.
   */
  async again(seat: Seat, key: string, at: number): Promise<Sent> {
    const owed = this.#watcher.owedFor(seat, key) ?? { to: at, why: 'restart' as const };
    // The same way it is started, whichever that is here: the one that plays is the one to use again.
    const way = seat.way;
    if (way !== 'ratingKey') await this.#server.identity();
    if (way === 'page') {
      return this.#byPage(seat, await this.#plan(key, await this.#server.metadata(key, { includeGuids: '1' }), null, owed));
    }
    return this.#start(seat, key, this.#link(key, way), owed);
  }

  /** Whichever of Zuno's two links for starting a title was asked for. */
  #link(key: string, via: 'ratingKey' | 'item'): string {
    return via === 'item' ? itemLink(this.#server.machineId, key, true) : playLink(key);
  }

  async #start(seat: Seat, key: string, link: string, owed: Pick<Owed, 'to' | 'why'> | null): Promise<Sent> {
    // What is there now is what a new start is told apart from, so it has to
    // be what is there NOW, not what was there a poll ago.
    await this.#watcher.upToDate();
    const sent = await this.send(seat, link, { follow: { key, owed } });
    this.#deps.onChanged?.();
    return sent;
  }

  /* ── By its page ───────────────────────────────────────────────────────── */

  /**
   * What is wanted, and the links there are for a page of it.
   *
   * A film's page is opened by its TMDB id, which is the link that has been
   * seen to open one, and failing that by server and rating key. An episode
   * has no page by TMDB id. Its show has, and Zuno puts the episode to carry
   * on with under that page's Play — so the show's page is the one to open
   * when a show was asked for, or when the episode asked for is the one the
   * server says the show carries on with. Otherwise, and after it, the
   * episode's own page by server and rating key.
   */
  async #plan(key: string, meta: PlexMetadata, asked: PlexMetadata | null, owed: Plan['owed']): Promise<Plan> {
    const pages: string[] = [];
    const kind = kindOf(meta.type);
    let show: Wanted['show'] = null;
    // A show was asked for, and this is the episode chosen for it.
    const anyEpisode = asked !== null && kindOf(asked.type) === 'show';
    if (kind === 'movie') {
      const tmdb = tmdbOf(meta);
      if (tmdb !== null) pages.push(tmdbLink('movie', tmdb));
    } else if (kind === 'episode' && typeof meta.grandparentRatingKey === 'string' && ID_RE.test(meta.grandparentRatingKey)) {
      const showKey = meta.grandparentRatingKey;
      // The show's page is a convenience. Not being able to ask about the show costs that, and nothing else.
      const of = anyEpisode && asked?.ratingKey === showKey
        ? asked
        : await this.#server.metadata(showKey, { includeOnDeck: '1', includeGuids: '1' }).catch(() => null);
      show = { key: showKey, guid: textOf(of?.guid) ?? textOf(meta.grandparentGuid) };
      const tmdb = of ? tmdbOf(of) : null;
      if (tmdb !== null && (anyEpisode || onDeckOf(of) === key)) pages.push(tmdbLink('tv', tmdb));
    }
    try {
      pages.push(itemLink(this.#server.machineId, key, false));
    } catch (error) {
      // A server that has not said which it is: there is then only the page by TMDB id, where there is one.
      if (pages.length === 0) throw error;
    }
    const title = kind === 'episode'
      ? [meta.grandparentTitle, episodeLabel(meta)].filter((part) => typeof part === 'string' && part !== '').join(' · ')
      : (meta.title ?? 'that title');
    const duration = typeof meta.duration === 'number' && meta.duration > 0 ? meta.duration / 1000 : null;
    return { wanted: { key, guid: textOf(meta.guid), show, anyEpisode, duration, title }, pages, owed };
  }

  /**
   * Start a title from its page. Answers once the page has been sent, as a
   * link is answered for; the rest — OK, and seeing what comes of it — goes
   * on after, and is written to the activity list.
   */
  async #byPage(seat: Seat, plan: Plan): Promise<Sent> {
    const watcher = this.#watcher;
    const errand = watcher.takeUp(seat, plan.wanted.title);
    const overtaken = (): Error => new Error(`Something else was asked of ${seat.tv.name} before that could be started`);
    try {
      await watcher.upToDate();
      if (!watcher.onErrand(seat, errand)) throw overtaken();
      await this.#makeWay(seat, errand);
      if (!watcher.onErrand(seat, errand)) throw overtaken();
      if (watcher.cold(seat)) {
        await this.#open(seat, 'Opened Zuno first, and gave it a moment: it was not up on this Apple TV');
        await watcher.wait(watcher.pace.launch);
        if (!watcher.onErrand(seat, errand)) throw overtaken();
      }
      const first = await this.#page(seat, plan, 0);
      this.#deps.onChanged?.();
      void this.#carry(seat, errand, plan, first.start)
        // Whatever stopped it — a link or a key the Apple TV refused — was written down where it happened.
        .catch((error: unknown) => log.debug(`Starting ${plan.wanted.title} on ${seat.tv.name} ended early: ${messageOf(error)}`))
        .finally(() => watcher.putDown(seat, errand));
      return first.sent;
    } catch (error) {
      watcher.putDown(seat, errand);
      throw error;
    }
  }

  async #page(seat: Seat, plan: Plan, page: number): Promise<{ sent: Sent; start: Start }> {
    const link = plan.pages[page] ?? plan.pages[0] ?? '';
    const { sent, start } = await this.#deliver(seat, link, { follow: { key: plan.wanted.key, owed: plan.owed, wanted: plan.wanted } });
    if (!start) throw new Error('That link is not being followed');
    return { sent, start };
  }

  /**
   * Stop what is up on the screen, if anything is, and see it gone. Carried
   * on with regardless when it is not seen to go: the server can go on
   * listing a session for a while, and OK is not pressed on a title that is
   * still there anyway.
   */
  async #makeWay(seat: Seat, errand: object): Promise<void> {
    const watcher = this.#watcher;
    if (!watcher.onScreen(seat)) return;
    watcher.note('key', seat.id, 'Stopping what is playing first: a page opens behind it');
    await this.#stop(seat, errand);
  }

  /**
   * One stop, and a wait for it to show. One, and never a second to make
   * sure: the key that leaves the player is Menu, and Menu again leaves
   * whatever the player was in front of.
   */
  async #stop(seat: Seat, errand: object): Promise<void> {
    const watcher = this.#watcher;
    await this.#halt(seat);
    this.#deps.onChanged?.();
    for (let looks = 0; looks < STOP_LOOKS; looks += 1) {
      await watcher.wait(watcher.pace.settle);
      if (!watcher.onErrand(seat, errand)) return;
      await watcher.refresh();
      if (!watcher.onErrand(seat, errand) || !watcher.onScreen(seat)) return;
    }
  }

  /**
   * The rest of it, once a page has been sent: OK, what comes of it, and
   * trying again when that is nothing or the wrong title.
   *
   * Every step looks first, and does nothing on a screen it was not meant
   * for: overtaken by anything else asked of the Apple TV, it stops where it
   * is. Each try is a link of its own, followed as any link is, so what is
   * seen of it is written down as for any other.
   */
  async #carry(seat: Seat, errand: object, plan: Plan, first: Start): Promise<void> {
    const watcher = this.#watcher;
    const on = (): boolean => watcher.onErrand(seat, errand);
    const title = plan.wanted.title;
    let start = first;
    let page = 0;
    // Of the page that is up, and of all of them.
    let tries = 0;
    let all = 0;
    let wrongs = 0;
    for (;;) {
      tries += 1;
      all += 1;
      // Play has to be under the cursor before OK means "play".
      await watcher.wait(watcher.pace.page * tries);
      let verdict = await this.#judge(seat, errand, start);
      if (verdict === null) return;
      if (verdict === 'nothing') {
        if (watcher.playingOn(seat)) {
          // What was on before, untouched by the stop and by the link.
          watcher.note('problem', seat.id, 'Something is still playing there, so OK was not pressed: it would pause it');
        } else {
          const problem = await this.#deps.appleTvCommand(seat.tv.id, 'select').catch((error: unknown) => messageOf(error));
          if (!on()) return;
          if (problem) {
            watcher.note('problem', seat.id, `OK could not be pressed on ${seat.tv.name}, so ${title} was not started: ${problem}`);
            watcher.discard(seat, start);
            return;
          }
          watcher.note('key', seat.id, 'Pressed OK on its page');
          watcher.poke(watcher.pace.settle);
          verdict = await this.#await(seat, errand, start);
          if (verdict === null) return;
        }
      } else if (verdict === 'unsure') {
        // A title started before anything was pressed. Which, the server may yet say.
        verdict = await this.#await(seat, errand, start);
        if (verdict === null) return;
      }
      if (verdict === 'right' || verdict === 'unsure') {
        watcher.settle(seat, start);
        return;
      }

      // The page was the right one when what started belongs to the same show: it is its Play that went elsewhere.
      const related = verdict === 'wrong' && sameShow(start);
      if (verdict === 'wrong') {
        wrongs += related ? 0 : 1;
        watcher.note('problem', seat.id, `Zuno started ${start.seen.plex?.title ?? 'something else'}, not ${title}: stopping it`);
        watcher.discard(seat, start);
        await this.#stop(seat, errand);
        if (!on()) return;
      } else {
        watcher.discard(seat, start);
      }
      if (related || tries >= TRIES_PER_PAGE) {
        page += 1;
        tries = 0;
      }
      if (page >= plan.pages.length || all >= TRIES || wrongs >= WRONGS) {
        watcher.note('problem', seat.id, verdict === 'wrong'
          ? `${title} was not started: Zuno played something else when OK was pressed. Its page may not be what the link opens.`
          : `${title} was not seen to start after OK on its page. Look at the television: the page may not have come up, or OK may not be on Play.`);
        return;
      }
      // What was on before and is on still: another try at stopping it. (A wrong title has had its one stop.)
      if (verdict !== 'wrong') {
        await this.#makeWay(seat, errand);
        if (!on()) return;
      }
      watcher.note('link', seat.id, tries === 0 ? 'Trying the other link for its page' : 'Trying its page again, and giving it longer');
      start = (await this.#page(seat, plan, page)).start;
    }
  }

  /** Look now, and say what has come of it. Null when this is no longer the thing to be doing. */
  async #judge(seat: Seat, errand: object, start: Start): Promise<Verdict | null> {
    await this.#watcher.refresh();
    if (!this.#watcher.onErrand(seat, errand) || seat.start !== start) return null;
    return verdictOf(start);
  }

  /**
   * Wait for what comes of it: until the server says which title started, or
   * for as long as a title is given to start.
   *
   * That is long. Trying again is not free — the page is opened over a
   * player that is still loading, which is backed out of first — and a title
   * can be a good while in starting: a disk that has to spin up, a copy that
   * has to be converted. Tried on a real Apple TV with eight seconds, a title
   * that was slow to load was interrupted by its own second try. While the
   * Apple TV says Zuno is loading it is given as long again.
   *
   * Once something has been seen to start, the server is given a moment to
   * say which title it is.
   */
  async #await(seat: Seat, errand: object, start: Start): Promise<Verdict | null> {
    const watcher = this.#watcher;
    const pace = watcher.pace;
    const began = Date.now();
    let seenAt: number | null = null;
    let told = false;
    for (;;) {
      await watcher.wait(pace.look);
      const verdict = await this.#judge(seat, errand, start);
      if (verdict === null || verdict === 'right' || verdict === 'wrong') return verdict;
      const now = Date.now();
      if (verdict === 'unsure') {
        seenAt ??= now;
        if (now - seenAt >= pace.verdict) return verdict;
        continue;
      }
      seenAt = null;
      const waited = now - began;
      if (waited >= pace.starting * (watcher.loading(seat) ? 2 : 1)) return verdict;
      if (!told && waited >= pace.verdict) {
        told = true;
        // So that a list with nothing new on it for half a minute is not taken for nothing being done.
        watcher.note('seen', seat.id, 'Nothing has started yet. Waiting before trying again: it may still be loading');
      }
    }
  }

  /**
   * The title to play for what was asked for, and the server's description
   * of it — and of what was asked for, when that was something else: a show
   * or a season.
   */
  async #pick(id: string): Promise<{ key: string; meta: PlexMetadata; asked: PlexMetadata | null }> {
    const meta = await this.#server.metadata(id, { includeOnDeck: '1', includeGuids: '1' });
    const kind: PlexKind = kindOf(meta.type);
    switch (kind) {
      case 'movie':
      case 'episode':
      case 'clip':
        return { key: id, meta, asked: null };
      case 'show': {
        // The episode to carry on with is the server's to say; only a show
        // with none — never started, or finished — falls back to a queue.
        const key = onDeckOf(meta) ?? (await this.#queued(id));
        return { key, meta: await this.#server.metadata(key, { includeGuids: '1' }), asked: meta };
      }
      case 'season': {
        const key = await this.#queued(id);
        return { key, meta: await this.#server.metadata(key, { includeGuids: '1' }), asked: meta };
      }
      default:
        throw new Error('Zuno can be sent a film or an episode, not that');
    }
  }

  /** What a play queue of something starts with: how Plex's own apps decide which episode a season plays. */
  async #queued(id: string): Promise<string> {
    const queue = await this.#server.queue({ id }, false);
    const selected = queue.Metadata?.find((item) => item.playQueueItemID === queue.playQueueSelectedItemID)
      ?? queue.Metadata?.[0];
    const key = selected?.ratingKey;
    if (typeof key !== 'string' || !ID_RE.test(key)) throw new Error('Plex did not create a play queue for that');
    return key;
  }

  /**
   * Choose the audio and the subtitles a title plays with, on the server.
   *
   * Every id is checked against what Plex lists for this very title first;
   * nothing a panel sent goes upstream on its say-so. The choice is made on
   * the part that lists the stream — a title with more than one copy has
   * more than one — and "no subtitles", which no part lists, on the part
   * `session` is playing, or the first.
   */
  async choose(meta: PlexMetadata, picks: { audio?: string; subtitles?: string }, session: PlexMetadata | null): Promise<void> {
    const parts = (meta.Media ?? []).flatMap((media) => media.Part ?? []).filter(hasId);
    const playing = session?.Media?.[0]?.Part?.[0]?.id;
    const chosen = new Map<number, Record<string, string>>();
    const pick = (type: 2 | 3, id: string | undefined, param: string): void => {
      if (id === undefined || !STREAM_ID_RE.test(id) || !hasStream(meta, type, id)) return;
      const part = type === 3 && id === '0'
        ? (parts.find((candidate) => candidate.id === playing) ?? parts[0])
        : parts.find((candidate) => (candidate.Stream ?? []).some((s) => s.streamType === type && String(s.id) === id));
      if (part) chosen.set(part.id, { ...(chosen.get(part.id) ?? {}), [param]: id });
    };
    pick(2, picks.audio, 'audioStreamID');
    pick(3, picks.subtitles, 'subtitleStreamID');
    for (const [part, query] of chosen) {
      await this.#server.send('PUT', `/library/parts/${part}`, { ...query, allParts: '1' });
    }
  }

  /**
   * Bring a title's page up without playing it.
   *
   * By its TMDB id when Plex has one for a film or a show — the link Zuno
   * documents for a page — and otherwise by server and rating key. A season
   * or an episode has no page of its own by TMDB id: asked for that way, it
   * is its show's.
   */
  async show(seat: Seat, id: string, via: 'item' | 'tmdb' | undefined): Promise<Sent> {
    if (via !== 'item') {
      const found = await this.#tmdbFor(id, via === 'tmdb');
      if (found) return this.send(seat, tmdbLink(found.media, found.id));
      if (via === 'tmdb') throw new Error('Plex has no TMDB id for that, so Zuno cannot be shown it that way');
    }
    await this.#server.identity();
    return this.send(seat, itemLink(this.#server.machineId, id, false));
  }

  async #tmdbFor(id: string, asked: boolean): Promise<{ media: 'movie' | 'tv'; id: number } | null> {
    const meta = await this.#server.metadata(id, { includeGuids: '1' });
    const kind = kindOf(meta.type);
    if (kind === 'movie' || kind === 'show') {
      const tmdb = tmdbOf(meta);
      return tmdb === null ? null : { media: kind === 'movie' ? 'movie' : 'tv', id: tmdb };
    }
    if (!asked || (kind !== 'season' && kind !== 'episode')) return null;
    const show = kind === 'season' ? meta.parentRatingKey : meta.grandparentRatingKey;
    // Plex's own answer, and still only ever a number in a path.
    if (typeof show !== 'string' || !ID_RE.test(show)) return null;
    const tmdb = tmdbOf(await this.#server.metadata(show, { includeGuids: '1' }));
    return tmdb === null ? null : { media: 'tv', id: tmdb };
  }
}

/** The episode the server says a show carries on with, when it says: the first it names that is one to ask for. */
function onDeckOf(show: PlexMetadata | null): string | null {
  const deck = show?.OnDeck?.Metadata;
  const next = (Array.isArray(deck) ? deck : deck ? [deck] : [])
    .find((item) => typeof item.ratingKey === 'string' && ID_RE.test(item.ratingKey));
  return next?.ratingKey ?? null;
}

function textOf(raw: unknown): string | null {
  return typeof raw === 'string' && raw !== '' ? raw : null;
}

function hasId(part: PlexPart): part is PlexPart & { id: number } {
  return typeof part.id === 'number' && Number.isSafeInteger(part.id) && part.id >= 0;
}
