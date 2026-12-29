import { logger } from '~/lib/log.ts';
import { integer, SoapError } from '~/sonos/soap.ts';
import { toPlayMode } from '~/sonos/store.ts';
import { textOf, type XmlNode } from '~/sonos/xml.ts';
import type { SonosClient } from '~/sonos/client.ts';
import type { SonosStore } from '~/sonos/store.ts';
import type { SonosZone } from '~/sonos/topology.ts';
import type { UriRegistry } from '~/sonos/uris.ts';
import type { MediaShelf } from '~/sonos/shelf.ts';
import type { Enqueue, MusicCommand } from '@shared/protocol.ts';
import { scaleVolumes } from '@shared/volume.ts';

const log = logger('sonos-cmd');

/**
 * The guard between a panel and the speakers.
 *
 * Sonos's local API is administrative: the same port that pauses a track can
 * rename rooms (`DeviceProperties.SetZoneAttributes`), rewrite alarms
 * (`AlarmClock`), and write music-service account credentials
 * (`SystemProperties`). None of that is behind authentication on the LAN.
 *
 * So the guard is not an allow-list, it is a different shape:
 *
 * > **The panel names a verb. It never names a SOAP action.**
 *
 * There is no string a compromised panel can send that becomes an action this
 * file does not itself write. That is a stronger property than an allow-list
 * of upstream command names — with a list, the risk is that something
 * dangerous was overlooked; here the set is closed by construction.
 *
 * It is the same rule as `controls.pages`, where the panel sends
 * `deskpro.hangup` rather than a URL, for the same reason: a screen anyone in
 * the room can touch is trusted to drive the dashboard, not to compose
 * requests to the LAN.
 *
 * ## Coordinator routing
 *
 * Transport acts on the **group**; volume and mute act on the **speaker**.
 * Sending `Play` to a grouped follower is accepted and does nothing, which is
 * the single most common Sonos integration bug. Every transport verb is
 * therefore routed to `zone.coordinator` before it is sent.
 *
 * `docs/SONOS.md` §15 phase 3 called for refusing such a command instead.
 * Routing is the better answer: the panel legitimately shows a follower, and
 * its transport buttons should work rather than explain themselves.
 *
 * ## One thing at a time, per group
 *
 * Playing something is five requests to one speaker: empty the queue, add the
 * item, point the transport at the queue, seek to it, play. Two of those
 * running at once for the same group interleave, and the result is whichever
 * song lost the race: pick one track, pick another before the first has
 * started, and both are queued and the FIRST one plays. So everything that
 * touches a group's transport or queue waits its turn behind whatever that
 * group was asked before it (`#inOrder`). Volume and mute do not wait: they
 * belong to a speaker, they are one request, and a volume slider must not sit
 * behind a music service taking two seconds to answer.
 *
 * ## A refusal says who and what
 *
 * A guard's refusal is vague on purpose (`Not permitted`): a panel is not the
 * place to explain the shape of a guard. A SPEAKER's refusal is the opposite
 * case. "The speaker did not accept that" was the same sentence for a
 * playlist the speaker would not load, a pause a radio station cannot take
 * and a speaker that had gone off the network, and a photograph of it told
 * nobody which. So what a speaker turns down is said with its name, what was
 * asked of it and the code it answered with (`refusal`).
 */

/** A group cannot sensibly be larger than a household. */
const MAX_MEMBERS = 32;

/**
 * How long a speaker is given to answer when the answer depends on a music
 * service: taking a playlist into its queue, or tuning to a station. The
 * speaker asks the service before it replies, and a service having a slow
 * moment takes longer than the ten seconds everything else gets, after which
 * the speaker carried on and played it while the panel said it had not.
 */
const SERVICE_TIMEOUT_MS = 30_000;

/**
 * How long to wait before asking a speaker to play again, when it answered
 * the first time that it could not yet (UPnP 701). See `#start`.
 */
const START_RETRY_MS = [350, 900];

const REPEAT_MODES = new Set(['off', 'one', 'all']);

/** Verbs that change who is grouped with whom. They share one queue of their own. */
const GROUPING = new Set(['group', 'ungroup', 'handoff']);

/** Verbs that alter what a queue HOLDS, as opposed to where in it we are. */
const QUEUE_EDITS = new Set(['playItem', 'queueMove', 'queueRemove', 'queueClear']);

/** Verbs for one speaker and one request: nothing to wait behind. */
const IMMEDIATE = new Set([
  'volume',
  'mute',
  'groupVolume',
  'bass',
  'treble',
  'loudness',
  'power',
  'pin',
  'favorite',
]);

export class SonosCommands {
  readonly #client: SonosClient;
  readonly #store: SonosStore;
  readonly #uris: UriRegistry;
  readonly #shelf: MediaShelf;
  /** The last thing each group (or the grouping itself) was asked to do. */
  readonly #lanes = new Map<string, Promise<unknown>>();

  constructor(client: SonosClient, store: SonosStore, uris: UriRegistry, shelf: MediaShelf) {
    this.#client = client;
    this.#store = store;
    this.#uris = uris;
    this.#shelf = shelf;
  }

  /**
   * Validate and perform one verb. Returns a message for the panel, or null.
   *
   * Refusals are vague on purpose while the log line is specific: a panel is
   * not the place to explain the shape of a guard to whoever is standing in
   * front of it.
   */
  async run(cmd: MusicCommand): Promise<string | null> {
    if (!this.#client.enabled) return 'Sonos is not configured';
    if (this.#client.state !== 'connected') return 'Sonos is not reachable';

    const zone = this.#client.household.zones.get(cmd.player);
    if (!zone) {
      log.warn(`Refused ${cmd.verb}: "${cmd.player}" is not a known zone`);
      return 'Not permitted';
    }

    const attempt = async (): Promise<string | null> => {
      /*
       * Looked up again when its turn comes. The command ahead of it may have
       * been the one that regrouped this speaker, and a zone held from before
       * would send the transport to a coordinator that no longer leads it.
       */
      const now = this.#client.household.zones.get(cmd.player);
      if (!now) return 'Not permitted';
      try {
        const problem = await this.#perform(cmd, now);
        if (!IMMEDIATE.has(cmd.verb) && !GROUPING.has(cmd.verb)) {
          // Even when refused part-way: a queue may have been emptied before
          // the speaker turned the new item down, and the screen should say so.
          this.#store.commanded(now.coordinator, QUEUE_EDITS.has(cmd.verb));
        }
        return problem;
      } catch (err) {
        if (QUEUE_EDITS.has(cmd.verb)) this.#store.commanded(now.coordinator, true);
        const message = err instanceof Error ? err.message : String(err);
        log.warn(`${cmd.verb} on ${now.name} failed: ${message}`);
        return refusal(cmd.verb, now.name, err);
      }
    };

    if (IMMEDIATE.has(cmd.verb)) return attempt();
    return this.#inOrder(GROUPING.has(cmd.verb) ? 'groups' : zone.coordinator, attempt);
  }

  /**
   * Run `work` after everything already asked of the same lane has finished.
   *
   * A lane is one group's coordinator, or the grouping of the household as a
   * whole. A failure ahead does not stop what is behind it: each command
   * reports its own outcome, and the next is still what somebody asked for.
   */
  #inOrder<T>(lane: string, work: () => Promise<T>): Promise<T> {
    const ahead = this.#lanes.get(lane) ?? Promise.resolve();
    const mine = ahead.then(work, work);
    // What the next arrival waits on: this one finishing, however it ends.
    const settled = mine.then(
      () => undefined,
      () => undefined,
    );
    this.#lanes.set(lane, settled);
    void settled.then(() => {
      // Nobody queued behind it: forget the lane rather than keep one per
      // speaker that ever led a group.
      if (this.#lanes.get(lane) === settled) this.#lanes.delete(lane);
    });
    return mine;
  }

  async #perform(cmd: MusicCommand, zone: SonosZone): Promise<string | null> {
    /*
     * Transport is the coordinator's business. Resolving it here rather than
     * at each call site is what makes it impossible to forget — and forgetting
     * produces a command that is accepted and silently does nothing.
     */
    const lead = this.#coordinatorOf(zone);

    switch (cmd.verb) {
      case 'play':
        await this.#av(lead, 'Play', { Speed: '1' });
        return null;

      case 'pause':
        await this.#pause(lead);
        return null;

      case 'stop':
        await this.#av(lead, 'Stop');
        return null;

      case 'playPause': {
        // The store already knows, so this costs no round trip. Asking the
        // speaker would add one to every tap of the biggest button on screen.
        const playing = this.#store
          .snapshot()
          .players.find((p) => p.id === zone.uuid)?.state;
        if (playing === 'playing') await this.#pause(lead);
        else await this.#av(lead, 'Play', { Speed: '1' });
        return null;
      }

      case 'next':
      case 'previous':
        try {
          await this.#av(lead, cmd.verb === 'next' ? 'Next' : 'Previous');
          return null;
        } catch (err) {
          /*
           * 701 from a source with no tracks to move among (a radio station,
           * the TV), 711 from a queue at its last or first track. Neither is
           * a fault: it is the answer to "is there one", and it is no.
           */
          if (!isFault(err, 701) && !isFault(err, 711)) throw err;
          return cmd.verb === 'next'
            ? 'There is nothing after this to skip to'
            : 'There is nothing before this to go back to';
        }

      case 'seek': {
        if (!Number.isFinite(cmd.seconds) || cmd.seconds < 0) return 'Not permitted';
        await this.#av(lead, 'Seek', {
          Unit: 'REL_TIME',
          Target: hms(Math.floor(cmd.seconds)),
        });
        return null;
      }

      case 'volume': {
        const level = clampVolume(cmd.level);
        if (level === null) {
          log.warn(`Refused volume: ${String(cmd.level)} is out of range`);
          return 'Not permitted';
        }
        // Volume is per SPEAKER, not per group — sending this to a coordinator
        // would change one speaker while the user was looking at another.
        await this.#client.call(zone.host, 'RenderingControl', 'SetVolume', {
          InstanceID: 0,
          Channel: 'Master',
          DesiredVolume: level,
        });
        this.#store.noteLevel(zone.uuid, { volume: level });
        return null;
      }

      case 'mute':
        await this.#client.call(zone.host, 'RenderingControl', 'SetMute', {
          InstanceID: 0,
          Channel: 'Master',
          // Sonos writes booleans as 1/0, never true/false.
          DesiredMute: cmd.muted ? 1 : 0,
        });
        this.#store.noteLevel(zone.uuid, { muted: Boolean(cmd.muted) });
        return null;

      case 'shuffle':
      case 'repeat': {
        const current = this.#store.snapshot().queues.find((q) => q.id === lead.uuid);
        const shuffle = cmd.verb === 'shuffle' ? cmd.on : (current?.shuffle ?? false);
        const repeat = cmd.verb === 'repeat' ? cmd.mode : (current?.repeat ?? 'off');

        if (!REPEAT_MODES.has(repeat)) return 'Not permitted';

        // Sonos has one setting for both, so changing either means sending the
        // combination — which is why the other half is read back first.
        try {
          await this.#av(lead, 'SetPlayMode', { NewPlayMode: toPlayMode(shuffle, repeat) });
        } catch (err) {
          // 712 is "play mode not supported": a station plays in its own order.
          if (!isFault(err, 712) && !isFault(err, 701)) throw err;
          return 'Shuffle and repeat do not apply to what is playing';
        }
        return null;
      }

      case 'group':
        return this.#group(zone, lead, cmd.members);

      case 'ungroup':
        return this.#leave(zone);

      case 'power':
        // Not a refusal, an absence: Sonos speakers have no power concept, and
        // the panel already draws no power button for them.
        return 'Sonos speakers have no power control';

      case 'playItem': {
        const problem = await this.#playItem(lead, cmd.item, cmd.enqueue);
        if (!problem && (cmd.enqueue === 'play' || cmd.enqueue === 'replace')) {
          this.#shelf.remember(cmd.item, cmd.media);
        }
        return problem;
      }

      case 'pin':
        return this.#shelf.pin(cmd.item, cmd.media, cmd.on);

      case 'handoff':
        return this.#handoff(lead, cmd.target);

      case 'queueJump':
        return this.#playFromQueue(lead, cmd.index);

      case 'queueRemove':
        if (!isQueueId(cmd.item)) return 'Not permitted';
        await this.#av(lead, 'RemoveTrackFromQueue', { ObjectID: cmd.item, UpdateID: '0' });
        return null;

      case 'queueMove':
        return this.#moveQueueItem(lead, cmd.item, cmd.by);

      case 'queueClear':
        await this.#av(lead, 'RemoveAllTracksFromQueue');
        return null;

      case 'favorite':
        /*
         * Not a refusal, an absence. Sonos manages favourites in its own app
         * and exposes no way to add one locally — `FV:2` is readable and not
         * writable. The panel therefore never offers the button (it only does
         * when the current state is known), so this is the belt to that
         * braces.
         */
        return 'Favourites are managed in the Sonos app';

      case 'groupVolume': {
        const level = clampVolume(cmd.level);
        if (level === null) return 'Not permitted';
        return this.#groupVolume(lead, level);
      }

      case 'bass':
      case 'treble': {
        // Sonos's own range. Out of it the speaker faults rather than clamps.
        const level = clampTone(cmd.level);
        if (level === null) return 'Not permitted';
        await this.#client.call(
          zone.host,
          'RenderingControl',
          cmd.verb === 'bass' ? 'SetBass' : 'SetTreble',
          {
            InstanceID: 0,
            ...(cmd.verb === 'bass' ? { DesiredBass: level } : { DesiredTreble: level }),
          },
        );
        return null;
      }

      case 'loudness':
        await this.#client.call(zone.host, 'RenderingControl', 'SetLoudness', {
          InstanceID: 0,
          Channel: 'Master',
          DesiredLoudness: cmd.on ? 1 : 0,
        });
        return null;

      case 'crossfade':
        await this.#av(lead, 'SetCrossfadeMode', { CrossfadeMode: cmd.on ? '1' : '0' });
        return null;

      case 'sleep': {
        if (!Number.isFinite(cmd.minutes) || cmd.minutes < 0 || cmd.minutes > 1440) {
          return 'Not permitted';
        }
        const minutes = Math.floor(cmd.minutes);
        /*
         * An EMPTY string cancels, not `0:00:00` — which Sonos rejects. The
         * speaker holds the timer, so it survives this backend restarting;
         * that is the reason not to do it with a `setTimeout` here.
         */
        await this.#av(lead, 'ConfigureSleepTimer', {
          NewSleepTimerDuration: minutes === 0 ? '' : hms(minutes * 60),
        });
        this.#store.noteSleep(lead.uuid, minutes);
        return null;
      }

      case 'input':
        /*
         * `zone`, not `lead`. A TV socket is on ONE box: routing this to the
         * group's coordinator would select the coordinator's TV input when
         * somebody asked for the soundbar's. Setting a grouped speaker's own
         * transport takes it out of the group, which is what "play the TV in
         * here" means.
         */
        return this.#input(zone, cmd.source);
    }
  }

  /**
   * Move a whole group to one level, keeping the balance between its speakers.
   *
   * Each speaker is told its own new volume, worked out from where they all
   * are now (`scaleVolumes`): a speaker somebody turned down on purpose stays
   * quieter than the rest. It is the same arithmetic the panel uses to move
   * its sliders, so what the screen showed and what the speakers did agree.
   *
   * Sonos has a group volume of its own (`GroupRenderingControl`), which
   * scales from a snapshot the speakers took at some earlier moment. Used
   * without first refreshing that snapshot it scales from stale levels, and
   * the panel cannot predict the result either way.
   */
  async #groupVolume(lead: SonosZone, level: number): Promise<string | null> {
    const zones = this.#client.household.zones;
    const known = new Map(this.#store.snapshot().players.map((p) => [p.id, p.volume]));

    const members: { zone: SonosZone; volume: number }[] = [];
    for (const id of lead.group.length > 0 ? lead.group : [lead.uuid]) {
      const zone = zones.get(id);
      const volume = known.get(id);
      if (zone && typeof volume === 'number') members.push({ zone, volume });
    }
    if (members.length === 0) return `${lead.name} has not said how loud it is yet`;

    const targets = scaleVolumes(
      members.map((m) => m.volume),
      level,
    );
    const results = await Promise.allSettled(
      members.map(async (m, i) => {
        const volume = targets[i] ?? level;
        await this.#client.call(m.zone.host, 'RenderingControl', 'SetVolume', {
          InstanceID: 0,
          Channel: 'Master',
          DesiredVolume: volume,
        });
        this.#store.noteLevel(m.zone.uuid, { volume });
      }),
    );
    const failed = results.filter((r) => r.status === 'rejected').length;
    if (failed > 0) log.warn(`Group volume: ${failed} of ${members.length} speakers did not accept it`);
    return failed === members.length ? 'The speakers did not accept that' : null;
  }

  /**
   * Play one track that is already in the queue.
   *
   * Three things, not one. `Seek` alone only moves a pointer: on a speaker
   * that is paused it selects the track and stays silent, and on one whose
   * source is a radio station or the TV it is refused outright, because that
   * source has no tracks to seek among. Tapping a song in a list means "play
   * this", so the speaker is aimed back at its queue when it has to be, and
   * told to play.
   *
   * The seek is tried first because re-aiming a speaker that is already on its
   * queue starts it again from the first track for a moment.
   */
  async #playFromQueue(lead: SonosZone, index: unknown): Promise<string | null> {
    if (typeof index !== 'number' || !Number.isFinite(index) || index < 0) return 'Not permitted';
    // Sonos counts tracks from 1; the panel counts from 0.
    const seek = { Unit: 'TRACK_NR', Target: String(Math.floor(index) + 1) };

    try {
      await this.#av(lead, 'Seek', seek);
    } catch (err) {
      // 701 is "transition not available": the source is not the queue.
      // Anything else (a track number the queue no longer has) is the answer.
      if (!(err instanceof SoapError) || err.code !== 701) throw err;
      await this.#av(lead, 'SetAVTransportURI', {
        CurrentURI: `x-rincon-queue:${lead.uuid}#0`,
        CurrentURIMetaData: '',
      });
      await this.#av(lead, 'Seek', seek);
    }
    await this.#start(lead);
    return null;
  }

  /**
   * Point a speaker at a physical input, or back at its queue.
   *
   * Both input URIs are addressed to the speaker that HAS the socket — its own
   * uuid — which is why they are built from `lead` rather than named by the
   * panel. A speaker with no such input answers with a fault, and that refusal
   * is the honest answer: the alternative is a capability table that has to
   * know every Sonos model ever made.
   */
  async #input(zone: SonosZone, source: 'tv' | 'line' | 'queue'): Promise<string | null> {
    const uri =
      source === 'tv'
        ? `x-sonos-htastream:${zone.uuid}:spdif`
        : source === 'line'
          ? `x-rincon-stream:${zone.uuid}`
          : `x-rincon-queue:${zone.uuid}#0`;

    try {
      await this.#av(zone, 'SetAVTransportURI', { CurrentURI: uri, CurrentURIMetaData: '' });
      await this.#start(zone);
      return null;
    } catch (err) {
      log.warn(`${zone.name} refused the ${source} input: ${describe(err)}`);
      return source === 'queue'
        ? 'That speaker has nothing queued'
        : `${zone.name} has no ${source === 'tv' ? 'TV' : 'line-in'} input`;
    }
  }

  /**
   * Play something a browse produced.
   *
   * `item` is a key this backend minted, never a URI — see `uris.ts`. Which of
   * the sequences below runs is decided by `Playable.style`:
   *
   * - A **stream** has no end and cannot go in a queue at all. The speaker is
   *   pointed straight at it.
   * - A **track** goes into the queue, and the speaker is pointed at its queue.
   * - A **container** (a playlist, an album, an artist's songs) goes into the
   *   queue too: the speaker asks the service what is in it and queues all of
   *   that. Should the speaker decline, it is then pointed straight at the
   *   container instead, as a stream is.
   *
   * ## Why a container is tried both ways
   *
   * Each way has failed in a real household. Queued, a favourited playlist
   * once answered 200 with `NumTracksAdded: 0`, a refusal dressed as a
   * success, and `Play` came back UPnP 701 from an empty queue; so containers
   * were sent straight to `SetAVTransportURI`, and against a mock that was
   * the end of it. But a real speaker turns most of those down: pointing the
   * transport at a collection is the path that produces the 701 the Spotify
   * search results were moved back to the queue to avoid (`sonosUri`), and
   * every playlist and album in My Sonos was still on it, answering "the
   * speaker did not accept that" where a station beside it played.
   *
   * The queue is the way every other controller plays a collection, so it
   * goes first; the direct way stays behind it for the service that will not
   * queue. Only when a speaker has refused both is anybody told.
   */
  async #playItem(lead: SonosZone, key: string, enqueue: Enqueue): Promise<string | null> {
    const playable = this.#uris.get(key);
    if (!playable) {
      // Expected after a backend restart, or once a key has aged out. The row
      // is still on screen, so this is an instruction somebody can follow.
      return 'That item is no longer loaded — browse to it again';
    }

    /*
     * A local library container arrives with an object id and no URI of its
     * own — `A:ALBUM/The%20Wall` is an address in the ContentDirectory, not
     * something a speaker can fetch. `x-rincon-playlist:` is how that address
     * is turned into one, and it needs a speaker UUID to be relative to.
     */
    const uri =
      playable.uri ?? (playable.objectId ? `x-rincon-playlist:${lead.uuid}#${playable.objectId}` : null);
    if (!uri) return 'That item cannot be played';

    const playNow = enqueue === 'play' || enqueue === 'replace';

    /** Point the speaker straight at it and start: a stream, or a container the queue would not take. */
    const direct = async (): Promise<void> => {
      await this.#av(
        lead,
        'SetAVTransportURI',
        { CurrentURI: uri, CurrentURIMetaData: playable.metadata },
        SERVICE_TIMEOUT_MS,
      );
      await this.#start(lead);
    };

    /*
     * A stream replaces what is playing whichever option was chosen — there is
     * nothing sensible to queue it behind, so "add to queue" on a radio
     * station is treated as "play it" rather than refused.
     */
    if (playable.style === 'stream') {
      await direct();
      return null;
    }

    if (playNow) await this.#av(lead, 'RemoveAllTracksFromQueue');

    /*
     * `EnqueueAsNext` puts it after the current track; the first-track number
     * decides where. Zero means "at the end", which is what "add" means.
     */
    const next = enqueue === 'next' || enqueue === 'replace_next';
    let added: XmlNode | null = null;
    let fault: SoapError | null = null;
    try {
      added = await this.#av(
        lead,
        'AddURIToQueue',
        {
          EnqueuedURI: uri,
          EnqueuedURIMetaData: playable.metadata,
          DesiredFirstTrackNumberEnqueued: '0',
          EnqueueAsNext: next ? '1' : '0',
        },
        SERVICE_TIMEOUT_MS,
      );
    } catch (err) {
      // A fault is the speaker saying no to this item, and there may be
      // another way to hand it over. A speaker that did not answer at all is
      // not going to answer the other way either.
      if (!(err instanceof SoapError) || err.code === null) throw err;
      fault = err;
    }

    /*
     * Sonos answers 200 OK with `NumTracksAdded: 0` when it cannot resolve
     * what it was handed — a stale service token, a share that is offline.
     * Unchecked, the lines below aim the transport at an empty queue and
     * the failure surfaces as a bare 701 several steps from its cause.
     */
    const queued = added !== null && integer(textOf(added, 'NumTracksAdded')) !== 0;

    if (!queued) {
      const why = fault ? `UPnP ${fault.code}` : 'it added nothing';

      if (playable.style === 'container' && playNow) {
        log.info(`${lead.name} would not queue ${uri.slice(0, 80)} (${why}); pointing it straight at it`);
        try {
          await direct();
          return null;
        } catch (err) {
          if (!(err instanceof SoapError) || err.code === null) throw err;
          log.warn(`${lead.name} would not play ${uri.slice(0, 80)} directly either: ${err.message}`);
          // Neither way: report the first refusal, which was about the item.
        }
      }

      /*
       * 800 is the speaker refusing the item itself rather than the moment:
       * for a music service that is almost always the account the URI names
       * (`sid`, `sn`) or the token in its `<desc>`. Log both, since the bare
       * fault says nothing about which item or account was refused.
       */
      if (fault && fault.code !== 800) throw fault;
      if (fault) {
        const token = /SA_RINCON[^<>"'\s]*-Token/.exec(playable.metadata)?.[0] ?? 'none';
        log.warn(`${lead.name} refused to queue ${uri.slice(0, 160)} (UPnP 800, desc ${token})`);
        // Whoever built it may know why — Spotify search re-learns the account.
        this.#uris.noteRefusal(playable);
        // A favourite is registered without its service; the URI still names it.
        return playable.sid !== null || /[?&]sid=\d+/.test(uri)
          ? 'Sonos refused that — check the service is linked in the Sonos app'
          : `${lead.name} cannot play that`;
      }

      log.warn(`Nothing enqueued for ${uri.slice(0, 80)}`);
      return 'Sonos would not add that to the queue';
    }

    if (enqueue === 'add' || enqueue === 'next') return null;

    /*
     * Point the player at its own queue before playing.
     *
     * Without this a speaker that was on a radio station stays on it: the
     * queue now holds the album, and the transport is still pointed somewhere
     * else. `x-rincon-queue:<uuid>#0` is how a speaker is told "your source is
     * your queue", and forgetting it is a command that succeeds and changes
     * nothing audible.
     */
    await this.#av(lead, 'SetAVTransportURI', {
      CurrentURI: `x-rincon-queue:${lead.uuid}#0`,
      CurrentURIMetaData: '',
    });

    // Where Sonos actually put it, which is only 1 when the queue was cleared
    // first. Assuming 1 starts an "add and play" at somebody else's track.
    const first = (added ? integer(textOf(added, 'FirstTrackNumberEnqueued')) : null) ?? 1;
    await this.#av(lead, 'Seek', { Unit: 'TRACK_NR', Target: String(first) });
    await this.#start(lead);
    return null;
  }

  /**
   * Start a speaker that has just been given something to play.
   *
   * `Play` straight after a new source is the one request a speaker answers
   * "not yet" to: UPnP 701, no such transition, while it is still asking the
   * service for the first song of a station or the tracks of a playlist it
   * was handed a moment ago. Often it then starts by itself. Reported as a
   * failure, that was a toast saying the speaker had refused over the music
   * it was playing.
   *
   * So a 701 is looked into rather than believed: a speaker that is already
   * starting has done what was asked, and one that is not is asked twice
   * more, a moment apart. Any other answer is the answer.
   */
  async #start(zone: SonosZone): Promise<void> {
    let first: unknown;
    try {
      await this.#av(zone, 'Play', { Speed: '1' });
      return;
    } catch (err) {
      if (!isFault(err, 701)) throw err;
      first = err;
    }

    for (const wait of START_RETRY_MS) {
      if (await this.#starting(zone)) return;
      await sleep(wait);
      try {
        await this.#av(zone, 'Play', { Speed: '1' });
        return;
      } catch (err) {
        if (!isFault(err, 701)) throw err;
      }
    }
    if (await this.#starting(zone)) return;
    throw first;
  }

  /** Whether a speaker says it is playing, or on its way to. */
  async #starting(zone: SonosZone): Promise<boolean> {
    try {
      const info = await this.#av(zone, 'GetTransportInfo');
      const state = textOf(info, 'CurrentTransportState');
      return state === 'PLAYING' || state === 'TRANSITIONING';
    } catch {
      return false;
    }
  }

  /**
   * Pause, or for what cannot be paused, stop.
   *
   * A live station has no "where it was" to come back to, so a speaker on
   * one offers Stop and answers Pause with UPnP 701. To whoever pressed the
   * key those are one wish: make it quiet.
   */
  async #pause(lead: SonosZone): Promise<void> {
    try {
      await this.#av(lead, 'Pause');
    } catch (err) {
      if (!isFault(err, 701)) throw err;
      await this.#av(lead, 'Stop');
    }
  }

  /**
   * Move a queued track by a position shift.
   *
   * Sonos reorders by absolute positions rather than by a delta, and the
   * arithmetic differs by direction: moving DOWN has to account for the track
   * being lifted out first, so it inserts one further along than the naive
   * sum. Getting that wrong moves a track down by nothing at all.
   */
  async #moveQueueItem(lead: SonosZone, itemId: string, by: number): Promise<string | null> {
    if (!isQueueId(itemId)) return 'Not permitted';

    const from = positionOf(itemId);
    if (from === null) return 'Not permitted';

    let insertBefore: number;
    if (by === 0) {
      // "Play next": immediately after whatever is playing now.
      const current = this.#store.snapshot().queues.find((q) => q.id === lead.uuid)?.index ?? 0;
      insertBefore = current + 2;
    } else {
      insertBefore = by < 0 ? from + by : from + by + 1;
    }

    if (insertBefore < 1) insertBefore = 1;

    await this.#av(lead, 'ReorderTracksInQueue', {
      StartingIndex: String(from),
      NumberOfTracks: '1',
      InsertBefore: String(insertBefore),
      UpdateID: '0',
    });
    return null;
  }

  /**
   * Set the group `asked` is playing in to exactly these members.
   *
   * Absolute rather than incremental, matching `players/cmd/set_members` on
   * every other absolute setter — which is what makes removing a speaker the same
   * operation as adding one, and what stops two panels racing into a group
   * neither asked for.
   *
   * `asked` is whichever speaker the panel is showing, which need not be the
   * one that leads. A speaker can only follow a COORDINATOR, so joiners are
   * pointed at `leader`, never at the speaker that happened to be on screen;
   * and both of them are members whether or not the list says so.
   */
  async #group(asked: SonosZone, leader: SonosZone, members: unknown): Promise<string | null> {
    if (!Array.isArray(members) || members.length > MAX_MEMBERS) {
      log.warn(`Refused group: members is not a usable list`);
      return 'Not permitted';
    }

    const zones = this.#client.household.zones;
    const wanted = new Set<string>();
    for (const id of members) {
      if (typeof id !== 'string' || !zones.has(id)) {
        log.warn(`Refused group: "${String(id)}" is not a known zone`);
        return 'Not permitted';
      }
      // The leader is implied by the target; naming it as its own child is
      // what Sonos would reject.
      if (id !== leader.uuid) wanted.add(id);
    }
    if (asked.uuid !== leader.uuid) wanted.add(asked.uuid);

    const current = new Set(leader.group.filter((id) => id !== leader.uuid));

    const joining = [...wanted].filter((id) => !current.has(id));
    const leaving = [...current].filter((id) => !wanted.has(id));
    if (joining.length === 0 && leaving.length === 0) return null;

    /*
     * Say what the groups are about to be BEFORE telling the speakers.
     *
     * A speaker accepts a join at once and the household announces it one to
     * three seconds later; everything the speakers send in between still
     * describes the old groups. Without this the panel draws the join, loses
     * it to the next event, and draws it again when the topology catches up,
     * which is what "grouping is slow" looks like from the front.
     */
    const expected = new Map<string, string | null>();
    for (const id of joining) expected.set(id, leader.uuid);
    for (const id of leaving) expected.set(id, null);
    this.#client.expectGroups(expected);
    this.#store.regrouped();

    /*
     * All of it at once.
     *
     * Every speaker here is told something about ITSELF — a joiner is pointed
     * at the coordinator, a leaver is told to stand alone — so there is no
     * ordering between them. Doing it sequentially made regrouping four
     * speakers four round trips deep, which is felt as a slow button.
     *
     * Joining is `SetAVTransportURI` with the coordinator's own `x-rincon:`
     * URI: the speaker stops being its own source and starts following. It is
     * not an obvious API and it is the only way to do it locally.
     */
    const work: { id: string; call: Promise<unknown> }[] = [];

    for (const id of joining) {
      const zone = zones.get(id);
      if (!zone) continue;
      work.push({
        id,
        call: this.#client.call(zone.host, 'AVTransport', 'SetAVTransportURI', {
          InstanceID: 0,
          CurrentURI: `x-rincon:${leader.uuid}`,
          CurrentURIMetaData: '',
        }),
      });
    }

    for (const id of leaving) {
      const zone = zones.get(id);
      if (!zone) continue;
      work.push({
        id,
        call: this.#client.call(zone.host, 'AVTransport', 'BecomeCoordinatorOfStandaloneGroup', {
          InstanceID: 0,
        }),
      });
    }

    /*
     * `allSettled`, not `all`: one speaker that is asleep or unplugged must
     * not abandon the rest halfway, leaving a group nobody asked for. The
     * topology event that follows is the authority on what actually happened.
     */
    const results = await Promise.allSettled(work.map((w) => w.call));
    const refused = work.filter((_, i) => results[i]?.status === 'rejected').map((w) => w.id);

    if (refused.length === 0) return null;

    // Those speakers are where they were: stop drawing them where they are not.
    this.#client.forgetGroups(refused);
    this.#store.regrouped();
    log.warn(`Grouping: ${refused.length} of ${work.length} speakers did not accept the change`);
    return refused.length === work.length ? 'The speakers did not accept that' : null;
  }

  /**
   * Take one speaker out of whatever group it is in.
   *
   * When that speaker is the one LEADING, the others carry on without it, and
   * the household chooses which of them leads next. Until it says, the first
   * of them is drawn as leading and shown playing what the group was playing.
   */
  async #leave(zone: SonosZone): Promise<string | null> {
    if (zone.group.length <= 1) {
      // Alone as far as we know. Harmless to a speaker that is, and right for
      // one that joined a group a moment ago in somebody's Sonos app.
      await this.#av(zone, 'BecomeCoordinatorOfStandaloneGroup');
      return null;
    }

    const rest = zone.group.filter((id) => id !== zone.uuid);
    const next = zone.coordinator === zone.uuid ? rest[0] : undefined;

    this.#client.expectGroups(new Map([[zone.uuid, null]]));
    this.#store.regrouped(next ? { from: zone.uuid, to: next } : undefined);

    try {
      await this.#av(zone, 'BecomeCoordinatorOfStandaloneGroup');
      return null;
    } catch (err) {
      this.#client.forgetGroups([zone.uuid]);
      // Put back what was handed to the speaker that was going to lead.
      this.#store.regrouped(next ? { from: next, to: zone.uuid } : undefined);
      throw err;
    }
  }

  /** Transfer the playing queue to another room, leaving the old room behind. */
  async #handoff(leader: SonosZone, targetId: unknown): Promise<string | null> {
    if (typeof targetId !== 'string') return 'Not permitted';
    const target = this.#client.household.zones.get(targetId);
    if (!target || target.uuid === leader.uuid) return 'Not permitted';

    // A target already following this coordinator can be promoted directly.
    if (target.coordinator !== leader.uuid) {
      await this.#av(target, 'BecomeCoordinatorOfStandaloneGroup');
      await this.#av(target, 'SetAVTransportURI', {
        CurrentURI: `x-rincon:${leader.uuid}`,
        CurrentURIMetaData: '',
      });
    }

    await this.#client.call(leader.host, 'ZoneGroupTopology', 'DelegateGroupCoordinationTo', {
      NewCoordinator: target.uuid,
      RejoinGroup: '0',
    });
    // The groups have moved. Where the household cannot push that to us, ask.
    this.#store.regrouped();
    return null;
  }

  /** The zone a transport command must actually be sent to. */
  #coordinatorOf(zone: SonosZone): SonosZone {
    return this.#client.household.zones.get(zone.coordinator) ?? zone;
  }

  #av(
    zone: SonosZone,
    action: string,
    args: Record<string, string> = {},
    timeoutMs?: number,
  ): Promise<XmlNode> {
    return this.#client.call(zone.host, 'AVTransport', action, { InstanceID: 0, ...args }, timeoutMs);
  }
}

/* ── Helpers ─────────────────────────────────────────────────────────────*/

function clampVolume(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  const n = Math.round(raw);
  return n >= 0 && n <= 100 ? n : null;
}

/** Bass and treble, on Sonos's own −10 to +10 scale. */
function clampTone(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  const n = Math.round(raw);
  return n >= -10 && n <= 10 ? n : null;
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Whether a speaker answered with this UPnP fault. */
function isFault(err: unknown, code: number): boolean {
  return err instanceof SoapError && err.code === code;
}

/** What each verb was asking for, as the rest of "Kitchen would not …". */
const ASKED: Partial<Record<MusicCommand['verb'], string>> = {
  play: 'play',
  playPause: 'play or pause',
  pause: 'pause',
  stop: 'stop',
  next: 'skip',
  previous: 'go back',
  seek: 'move to there',
  volume: 'change its volume',
  mute: 'mute',
  shuffle: 'change shuffle',
  repeat: 'change repeat',
  ungroup: 'leave the group',
  playItem: 'play that',
  handoff: 'hand the music over',
  queueJump: 'play that',
  queueRemove: 'take that out of the queue',
  queueMove: 'move that in the queue',
  queueClear: 'clear the queue',
  bass: 'change its bass',
  treble: 'change its treble',
  loudness: 'change loudness',
  crossfade: 'change crossfade',
  sleep: 'set the sleep timer',
};

/**
 * What to say when a speaker turned something down, or never answered.
 *
 * The code is Sonos's own and is in the sentence on purpose: it is short, it
 * is what a search turns up an explanation for, and it is the one part of a
 * photograph of the panel that says which of a dozen causes this was. The
 * log line beside it has the action and the address.
 */
export function refusal(verb: MusicCommand['verb'], name: string, err: unknown): string {
  // No fault code: nothing came back that could be read as an answer.
  if (!(err instanceof SoapError) || err.code === null) return `${name} did not answer`;
  return `${name} would not ${ASKED[verb] ?? 'do that'} (Sonos error ${err.code})`;
}

/**
 * A queue object id, `Q:0/5`.
 *
 * Checked rather than trusted because it goes straight into a SOAP argument
 * that removes or reorders things: `RemoveTrackFromQueue` takes an ObjectID,
 * and an unchecked one would let the panel name a container elsewhere in the
 * ContentDirectory.
 */
function isQueueId(raw: unknown): raw is string {
  return typeof raw === 'string' && /^Q:\d+\/\d+$/.test(raw);
}

/** The 1-based position out of `Q:0/5`. */
function positionOf(queueId: string): number | null {
  const n = Number.parseInt(queueId.slice(queueId.lastIndexOf('/') + 1), 10);
  return Number.isFinite(n) && n >= 1 ? n : null;
}

/** Seconds to `H:MM:SS`, which is the only format Sonos's Seek accepts. */
export function hms(total: number): string {
  const s = Math.max(0, Math.floor(total));
  const hours = Math.floor(s / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}
