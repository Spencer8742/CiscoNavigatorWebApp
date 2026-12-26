import { logger } from '~/lib/log.ts';
import { artUrl, parseTrackMetadata } from '~/sonos/didl.ts';
import { parseLastChange } from '~/sonos/events.ts';
import { flag, integer, seconds } from '~/sonos/soap.ts';
import { textOf } from '~/sonos/xml.ts';
import type { XmlNode } from '~/sonos/xml.ts';
import type { SonosClient } from '~/sonos/client.ts';
import type { SonosEvent, SonosEvents } from '~/sonos/events.ts';
import type { SonosZone } from '~/sonos/topology.ts';
import type { MediaArt } from '~/http/media-art.ts';
import type { NowPlaying, Player, PlayerQueue } from '@shared/protocol.ts';

const log = logger('sonos-store');

/**
 * Every Sonos zone, shaped into the protocol the panel speaks.
 *
 * ## Events, not polling
 *
 * The speakers push (`events.ts`), so a volume knob turned in the Sonos app
 * reaches the panel in milliseconds and an idle household costs nothing at
 * all. When those pushes cannot reach us — almost always Docker bridge
 * networking — `#tick` falls back to polling rather than letting the screen
 * go quietly stale.
 *
 * What remains on a timer while events work is **reconciliation**, every five
 * minutes and only while a panel is connected. That is not the poll wearing a
 * hat: subscription renewal already detects a dead subscription, but a single
 * dropped `NOTIFY` on a busy Wi-Fi network leaves one value wrong with
 * nothing to correct it.
 *
 * ## Anything user-visible is published before anything else
 *
 * An event is folded in and published; reconciling subscriptions and
 * re-reading state happen afterwards, coalesced. Doing it the other way round
 * is what made grouping feel slow — a seven-zone re-read is ~40 requests, one
 * regroup emits several topology events, and the screen was waiting behind
 * all of it for something it had already been told.
 *
 * ## One thing events do not carry
 *
 * `AVTransport` tells us the track, its duration and the transport state, but
 * **not the position within it**. So a track change is followed by one
 * `GetPositionInfo` to anchor `elapsed`/`elapsedAt`, from which the panel
 * extrapolates a smooth bar. Coalesced, because a track change delivers
 * several events in a burst.
 */

/**
 * How often the timer wakes up. What it DOES depends on whether events work.
 *
 * Gated on a panel being connected, like the key-light poll — a container
 * running before the Navigator is provisioned talks to nobody.
 */
const TICK_MS = 5000;

/**
 * Reconciliation, while events are arriving. See the note above.
 *
 * Slow because it is a safety net, not the mechanism: a single dropped
 * `NOTIFY` leaves one value wrong with nothing to correct it.
 */
const RECONCILE_MS = 300_000;

/**
 * How often to try subscribing again while events are NOT arriving.
 *
 * A minute rather than every tick: re-subscribing is a request per speaker
 * per service, and the thing that usually changes to fix this is a container
 * being restarted with `SONOS_CALLBACK_HOST` set — not a retry.
 */
const RESUBSCRIBE_MS = 60_000;

/** Long enough to absorb a burst of events, short enough to feel immediate. */
const PUBLISH_DEBOUNCE_MS = 120;

/** A track change arrives as several events; anchor the position once. */
const POSITION_DEBOUNCE_MS = 400;

/**
 * One grouping change produces a topology event per speaker involved.
 *
 * Long enough to let a whole regroup settle, short enough that the follow-up
 * read is not noticeably behind. Nothing user-visible waits on this — the
 * panel is given the new topology the moment the first event lands.
 */
const TOPOLOGY_DEBOUNCE_MS = 600;

/**
 * After asking for a regroup: when to ask the household whether it happened.
 *
 * A topology event normally answers within a second or two and these find
 * nothing left to do. They are for the household that cannot push to us (the
 * Docker bridge network, mostly), where the alternative was the next full
 * read, up to a minute away. Each is one request, and they stop as soon as
 * the household agrees.
 */
const REGROUP_CHECKS_MS = [700, 1800, 3500, 6000];

/**
 * After a command, with no events: when to go and look at what it did.
 *
 * The first catches what is immediate (paused, skipped); the later ones catch
 * a new track, which a speaker takes a second or more to start. With events
 * the speaker says all of this itself and none of these run.
 */
const FOLLOW_UP_MS = [150, 1200, 3000];

/**
 * Concurrent SOAP calls during a full read.
 *
 * A ten-zone household is ~30 requests. Firing them all at once works on a
 * good day and produces timeouts on a busy network, which then read as
 * speakers going unavailable.
 */
const CONCURRENCY = 6;

export interface SonosStoreEvents {
  onChange(players: Player[], queues: PlayerQueue[]): void;
  /**
   * Push started or stopped working.
   *
   * Worth a health broadcast of its own: recovering from polling to live is
   * invisible otherwise, and somebody who has just set `SONOS_CALLBACK_HOST`
   * wants to see it take effect without reloading anything.
   */
  onUpdatesChange(mode: 'live' | 'polling'): void;
}

export interface SonosStoreDeps {
  client: SonosClient;
  events: SonosEvents;
  art: MediaArt;
  listeners: SonosStoreEvents;
  /** Nothing is reconciled while no panel is watching. */
  hasPanels: () => boolean;
}

/** Per-zone facts. Volume, mute and tone are per speaker, always. */
interface ZoneState {
  volume: number | null;
  muted: boolean;
  reachable: boolean;
  /**
   * Tone controls, −10 to +10, and loudness.
   *
   * Per speaker rather than per group for the same reason volume is: they
   * describe the room the speaker is standing in. A grouped pair of speakers
   * in a kitchen and a bathroom want different bass and the same music.
   *
   * Null until a speaker has reported them, which it does unprompted in its
   * first `RenderingControl` event — so these cost no round trip at all.
   */
  bass: number | null;
  treble: number | null;
  loudness: boolean | null;
}

/** Per-group facts, owned by the coordinator and shared by its members. */
interface GroupState {
  state: string;
  media: NowPlaying | null;
  tracks: number;
  index: number | null;
  shuffle: boolean;
  repeat: string;
  /**
   * When the sleep timer will stop this group, as epoch ms.
   *
   * Stored as an INSTANT rather than the remaining seconds Sonos reports, so
   * it stays correct without being re-read: a duration would be wrong one
   * second after it arrived and would need a timer here to keep it honest.
   */
  sleepAt: number | null;
}

export class SonosStore {
  readonly #client: SonosClient;
  readonly #events: SonosEvents;
  readonly #art: MediaArt;
  readonly #listeners: SonosStoreEvents;
  readonly #hasPanels: () => boolean;

  readonly #zones = new Map<string, ZoneState>();
  readonly #groups = new Map<string, GroupState>();

  #dirty = false;
  #publishTimer: ReturnType<typeof setTimeout> | undefined;
  #reconcileTimer: ReturnType<typeof setInterval> | undefined;
  #positionTimer: ReturnType<typeof setTimeout> | undefined;
  #topologyTimer: ReturnType<typeof setTimeout> | undefined;
  #regroupTimers: ReturnType<typeof setTimeout>[] = [];
  readonly #followUps = new Map<string, ReturnType<typeof setTimeout>[]>();
  /** How many times we have altered each queue's contents. See `PlayerQueue.rev`. */
  readonly #queueRev = new Map<string, number>();
  /**
   * How many times each group's track has been replaced by an EVENT.
   *
   * A position read is a question asked at one moment and answered at
   * another. If an event named a newer track in between, the answer is the
   * older one, and letting it win puts the previous song back on screen.
   */
  readonly #trackSeq = new Map<string, number>();
  #positionWanted = new Set<string>();
  #refreshing = false;
  /**
   * A topology change arrived while something else held `#refreshing`.
   *
   * `#reconcileTopology` cannot run then, and before this it simply returned:
   * nothing ran it again, so a regroup that landed during a refresh, a poll
   * or another reconcile never re-shaped the subscriptions. A speaker that
   * had just become its own coordinator got no AVTransport subscription and
   * sat on screen as idle until the five-minute reconcile. Whoever releases
   * `#refreshing` runs it now instead (`#release`).
   */
  #topologyDirty = false;
  /** When the last full read finished, so `#tick` can pace itself. */
  #lastFullRead = 0;
  /** Last reported update mode, so a change is announced exactly once. */
  #lastMode: 'live' | 'polling' | null = null;
  /** Set by `dispose()`, so a run finishing during shutdown queues nothing. */
  #disposed = false;

  constructor(deps: SonosStoreDeps) {
    this.#client = deps.client;
    this.#events = deps.events;
    this.#art = deps.art;
    this.#listeners = deps.listeners;
    this.#hasPanels = deps.hasPanels;
  }

  start(): void {
    if (!this.#client.enabled) return;
    this.#disposed = false;

    // Read once immediately and ungated: the household must be known BEFORE
    // the first panel connects, or its `hello` frame carries an empty speaker
    // list and the Media screen sits blank in front of somebody.
    void this.refresh();

    clearInterval(this.#reconcileTimer);
    this.#reconcileTimer = setInterval(() => this.#tick(), TICK_MS);
    this.#reconcileTimer.unref();
  }

  /**
   * Record a sleep timer that was just set, without asking for it back.
   *
   * The `SleepTimerGeneration` event says a timer changed but never says to
   * what, and `GetRemainingSleepTimerDuration` is a round trip to learn a
   * number we chose ourselves a moment ago. So the command writes it here and
   * the panel sees the countdown start immediately.
   */
  noteSleep(coordinator: string, minutes: number): void {
    const group = this.#groups.get(coordinator);
    if (!group) return;
    this.#groups.set(coordinator, {
      ...group,
      sleepAt: minutes > 0 ? Date.now() + minutes * 60_000 : null,
    });
    this.#touch();
  }

  /**
   * A command just changed what a group is doing.
   *
   * `queue` says it altered the queue's CONTENTS, which the panel cannot tell
   * from the count and the position alone (see `PlayerQueue.rev`).
   *
   * And where the speakers cannot push to us, go and look at the result
   * rather than wait for the poll: otherwise a song picked on the panel plays
   * within a second and the screen names the previous one for five.
   */
  commanded(coordinator: string, queue = false): void {
    if (this.#disposed) return;
    if (queue) {
      this.#queueRev.set(coordinator, (this.#queueRev.get(coordinator) ?? 0) + 1);
      this.#touch();
    }
    if (this.#events.healthy) return;

    for (const timer of this.#followUps.get(coordinator) ?? []) clearTimeout(timer);
    this.#followUps.set(
      coordinator,
      FOLLOW_UP_MS.map((ms) => {
        const timer = setTimeout(() => void this.#look(coordinator), ms);
        timer.unref();
        return timer;
      }),
    );
  }

  /** Read one group now. Only ever used where no event will say the same. */
  async #look(uuid: string): Promise<void> {
    const zone = this.#client.household.zones.get(uuid);
    if (this.#disposed || !zone || zone.coordinator !== zone.uuid) return;
    await this.#readGroup(zone);
    if (!this.#disposed) this.#touch();
  }

  /**
   * Record a volume or mute a speaker just ACCEPTED, without waiting to be told.
   *
   * With events the speaker says so itself a moment later and this changes
   * nothing. Without them (the Docker bridge network) the next anyone hears of
   * it is the poll, up to five seconds on, and every push in between carries
   * the old level: the slider somebody just let go of slides back to where it
   * was, and jumps forward again when the poll lands.
   */
  noteLevel(uuid: string, change: { volume?: number; muted?: boolean }): void {
    const zone = this.#zones.get(uuid);
    if (!zone) return;
    this.#zones.set(uuid, { ...zone, ...change });
    this.#touch();
  }

  /**
   * How state is currently arriving.
   *
   * Shown on the Settings screen, because the difference is the difference
   * between a panel that keeps up and one that lags by seconds — and because
   * "polling" is a fact about the deployment (almost always Docker bridge
   * networking) that nobody can guess from the symptoms.
   */
  get updates(): 'live' | 'polling' {
    return this.#events.healthy ? 'live' : 'polling';
  }

  /**
   * One timer, two behaviours.
   *
   * **This is the fallback that keeps the panel working when events do not
   * arrive.** Speakers push, and when that works there is nothing to do here
   * but reconcile occasionally. When it does not — a container on a bridge
   * network the speakers cannot reach back into, a firewall, a VLAN — the
   * alternative to polling is a panel that responds to taps and never
   * notices anything anyone else does, which is worse than a few requests a
   * second on a LAN.
   *
   * Subscribing is retried while degraded, so fixing the network or setting
   * `SONOS_CALLBACK_HOST` restores push without a restart.
   */
  #tick(): void {
    if (!this.#hasPanels()) return;

    const since = Date.now() - this.#lastFullRead;

    if (this.#events.healthy) {
      if (since >= RECONCILE_MS) void this.refresh();
      return;
    }

    // Events are not reaching us. Keep the panel current the slow way, and
    // keep trying to make that unnecessary.
    if (since >= RESUBSCRIBE_MS) void this.refresh();
    else void this.poll();
  }

  /**
   * Re-read state without touching the topology or the subscriptions.
   *
   * The polling half of `#tick`. Deliberately lighter than `refresh()`: the
   * household does not change every five seconds, and re-subscribing that
   * often would be a request storm rather than a fallback.
   */
  async poll(): Promise<void> {
    if (this.#refreshing) return;
    this.#refreshing = true;
    try {
      await this.#readAll();
      this.#publishNow();
    } catch (err) {
      log.debug('Sonos poll failed:', err);
    } finally {
      this.#release();
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.#topologyDirty = false;
    clearInterval(this.#reconcileTimer);
    clearTimeout(this.#publishTimer);
    clearTimeout(this.#positionTimer);
    clearTimeout(this.#topologyTimer);
    for (const timer of this.#regroupTimers) clearTimeout(timer);
    this.#regroupTimers = [];
    for (const timers of this.#followUps.values()) for (const timer of timers) clearTimeout(timer);
    this.#followUps.clear();
    this.#reconcileTimer = undefined;
    this.#publishTimer = undefined;
    this.#positionTimer = undefined;
    this.#topologyTimer = undefined;
  }

  clear(): void {
    this.#zones.clear();
    this.#groups.clear();
    this.#publishNow();
  }

  /** True when this id is a zone Sonos actually told us about. */
  hasPlayer(uuid: string): boolean {
    return this.#client.household.zones.has(uuid);
  }

  /* ── Events ────────────────────────────────────────────────────────────*/

  /**
   * Fold one pushed event into the store.
   *
   * Everything here is a write into a map plus a debounced publish. The one
   * exception is a topology change, which has to re-shape the subscriptions
   * themselves — a speaker that just joined a group no longer speaks for its
   * own transport.
   */
  async applyEvent(event: SonosEvent): Promise<void> {
    switch (event.service) {
      case 'ZoneGroupTopology': {
        const xml = event.properties.get('ZoneGroupState');
        if (!xml) return;
        if (!this.#client.adoptTopology(xml)) return;

        log.debug('Topology changed');
        this.#groupsMoved();
        return;
      }

      case 'RenderingControl': {
        const change = parseLastChange(event.properties.get('LastChange') ?? '');
        if (change.size === 0) return;

        const previous = this.#zones.get(event.uuid);
        const volume = integer(change.get('Volume') ?? null);
        const muteRaw = change.get('Mute');
        const loudRaw = change.get('Loudness');

        this.#zones.set(event.uuid, {
          volume: volume ?? previous?.volume ?? null,
          muted: muteRaw === undefined ? (previous?.muted ?? false) : flag(muteRaw),
          reachable: true,
          /*
           * A `LastChange` carries only what CHANGED, so an absent field means
           * "unchanged" rather than "unset" — hence the fall-through to the
           * previous value on every one of these rather than a fresh null.
           */
          bass: integer(change.get('Bass') ?? null) ?? previous?.bass ?? null,
          treble: integer(change.get('Treble') ?? null) ?? previous?.treble ?? null,
          loudness: loudRaw === undefined ? (previous?.loudness ?? null) : flag(loudRaw),
        });
        this.#touch();
        return;
      }

      case 'AVTransport': {
        const change = parseLastChange(event.properties.get('LastChange') ?? '');
        if (change.size === 0) return;
        this.#applyTransport(event.uuid, change);
        return;
      }
    }
  }

  /**
   * The groups changed, or are about to: draw them now, tidy up afterwards.
   *
   * Called for a topology event, and by the commands the moment they ask for
   * a regroup (`client.expectGroups`), which is what makes a tap on "Kitchen"
   * show the Kitchen in the group at once rather than when the household gets
   * round to announcing it.
   *
   * Publishing comes FIRST. The household already describes every zone, group
   * and coordinator, so the panel can draw it right now. Everything after is
   * reconciliation, and putting it first is what made grouping feel slow: a
   * full re-read of a seven-zone household is ~40 requests, grouping emits
   * several topology events, and the screen was waiting behind all of it.
   */
  #groupsMoved(): void {
    /*
     * A follower has no transport of its own, so anything remembered about it
     * from before it joined is dropped. Kept, it comes back the moment the
     * speaker leaves the group: a room shown playing whatever it last played
     * on its own, perhaps hours ago, until the next read corrects it.
     */
    for (const zone of this.#client.household.zones.values()) {
      if (zone.coordinator !== zone.uuid) this.#groups.delete(zone.uuid);
    }
    this.#publishNow();
    this.#scheduleTopologyWork();
  }

  /**
   * A regroup was just asked for (or taken back): draw it, and keep asking
   * the household until it agrees.
   *
   * `handover` names a coordinator that is leaving its own group and the
   * member expected to lead what is left. The music stays with the group, so
   * what was playing is carried across rather than the remaining rooms going
   * blank until they are read.
   */
  regrouped(handover?: { from: string; to: string }): void {
    if (handover) {
      const playing = this.#groups.get(handover.from);
      if (playing) {
        this.#groups.set(handover.to, playing);
        this.#groups.delete(handover.from);
      }
    }
    this.#groupsMoved();

    for (const timer of this.#regroupTimers) clearTimeout(timer);
    this.#regroupTimers = REGROUP_CHECKS_MS.map((ms) => {
      const timer = setTimeout(() => void this.#checkGroups(), ms);
      timer.unref();
      return timer;
    });
  }

  /** Ask the household whether a regroup we are still waiting for has happened. */
  async #checkGroups(): Promise<void> {
    if (this.#disposed) return;
    // Announced already, and events are how we would hear of anything more.
    if (this.#events.healthy && !this.#client.awaitingGroups) return;
    const before = groupsOf(this.#client.household);
    try {
      if (!(await this.#client.rereadTopology())) return;
    } catch (err) {
      log.debug('Re-reading the groups failed:', err);
      return;
    }
    if (this.#disposed) return;
    if (groupsOf(this.#client.household) !== before || !this.#client.awaitingGroups) {
      this.#groupsMoved();
    }
  }

  #applyTransport(uuid: string, change: Map<string, string>): void {
    const zone = this.#client.household.zones.get(uuid);
    if (!zone) return;
    // A follower's own transport says STOPPED while it is audibly playing, and
    // one that has just been told to join says so for a moment before the
    // subscription to it is dropped. Only a coordinator speaks for a group,
    // and only once the speakers agree that it is one (`client.leads`).
    if (zone.coordinator !== zone.uuid || !this.#client.leads(uuid)) return;

    const previous = this.#groups.get(uuid);
    const mode = change.has('CurrentPlayMode')
      ? playMode(change.get('CurrentPlayMode') ?? null)
      : { shuffle: previous?.shuffle ?? false, repeat: previous?.repeat ?? 'off' };

    const metadata = change.get('CurrentTrackMetaData');
    const media =
      metadata === undefined
        ? (previous?.media ?? null)
        : this.#mediaFromEvent(metadata, change, zone.host, previous?.media ?? null);

    if (metadata !== undefined) this.#trackSeq.set(uuid, (this.#trackSeq.get(uuid) ?? 0) + 1);

    const track = integer(change.get('CurrentTrack') ?? null);

    const next: GroupState = {
      state: change.has('TransportState')
        ? playbackState(change.get('TransportState') ?? null)
        : (previous?.state ?? 'idle'),
      media,
      tracks: integer(change.get('NumberOfTracks') ?? null) ?? previous?.tracks ?? 0,
      // Sonos counts tracks from 1; the protocol and the panel count from 0.
      index: track === null ? (previous?.index ?? null) : track < 1 ? null : track - 1,
      shuffle: mode.shuffle,
      repeat: mode.repeat,
      /*
       * `SleepTimerGeneration` bumps whenever the timer is set or cleared, but
       * the event never carries the remaining time. So this keeps what it had
       * and the command that changed it writes the new instant directly —
       * which is exact, where a re-read would be a round trip late.
       */
      sleepAt: previous?.sleepAt ?? null,
    };

    this.#groups.set(uuid, next);

    /*
     * A new track, or a transport that just started, needs a fresh position
     * anchor — the event carries the duration but never the position, so
     * without this the panel would extrapolate from the previous track's
     * offset and draw a bar that starts halfway through.
     */
    const trackChanged = media?.title !== previous?.media?.title || track !== previous?.index;
    if (trackChanged || next.state !== previous?.state) {
      this.#wantPosition(uuid);
    }

    this.#touch();
  }

  /**
   * Now-playing from a `LastChange`, rather than from `GetPositionInfo`.
   *
   * `elapsed` is deliberately carried over from the previous read rather than
   * reset: the anchor is refreshed a moment later by `#wantPosition`, and
   * zeroing it here would make every progress bar jump to the start and back.
   */
  #mediaFromEvent(
    metadata: string,
    change: Map<string, string>,
    host: string,
    previous: NowPlaying | null,
  ): NowPlaying | null {
    const track = parseTrackMetadata(metadata);
    if (!track) return null;

    const title = track.streamContent ?? track.title;
    if (!title) return null;

    const sameTrack = previous?.title === title;

    return {
      title,
      artist: track.artist ?? (track.streamContent ? track.title : null),
      album: track.album,
      art: this.#art.register(artUrl(track.artUri, host)),
      // Some music services leave CurrentTrackDuration blank even though the
      // same duration is present on TrackMetaData's playable `res` element.
      duration: seconds(change.get('CurrentTrackDuration') ?? null) ?? track.duration,
      elapsed: sameTrack ? previous.elapsed : null,
      elapsedAt: sameTrack ? previous.elapsedAt : null,
    };
  }

  /**
   * Reconcile subscriptions and state after the topology moved.
   *
   * Coalesced, because one grouping change produces a topology event per
   * speaker involved and each would otherwise re-subscribe and re-read the
   * whole household. Nothing here is user-visible — the panel already has the
   * new grouping — so it can afford to wait for the burst to finish.
   */
  #scheduleTopologyWork(): void {
    if (this.#topologyTimer) return;

    this.#topologyTimer = setTimeout(() => {
      this.#topologyTimer = undefined;
      void this.#reconcileTopology();
    }, TOPOLOGY_DEBOUNCE_MS);
    this.#topologyTimer.unref();
  }

  async #reconcileTopology(): Promise<void> {
    if (this.#refreshing) {
      // Not dropped: run once whatever holds the flag lets go of it.
      this.#topologyDirty = true;
      return;
    }
    this.#refreshing = true;
    this.#topologyDirty = false;
    try {
      // Subscriptions first: grouping moves which speaker owns the transport,
      // and the new subscription delivers that speaker's current state
      // unprompted — which is most of what the read below would have fetched.
      await this.#resubscribe();
      await this.#readGroups();
      this.#publishNow();
    } catch (err) {
      log.debug('Reconciling after a topology change failed:', err);
    } finally {
      this.#release();
    }
  }

  /**
   * Let go of `#refreshing`, and run topology work that waited on it.
   *
   * Every holder of the flag ends here — `refresh()`, `poll()` and
   * `#reconcileTopology()` itself, since a regroup can land while a reconcile
   * is still subscribing for the previous one. Re-run unconditionally rather
   * than guessing whether the run that just ended happened to see the change:
   * the household is read from the client at the moment the work runs, and
   * re-shaping subscriptions that are already right costs nothing.
   */
  #release(): void {
    this.#refreshing = false;
    if (!this.#topologyDirty || this.#disposed) return;
    this.#topologyDirty = false;
    void this.#reconcileTopology();
  }

  /**
   * Re-read the coordinators only.
   *
   * Grouping cannot change a speaker's volume or mute, so re-reading every
   * zone after it is two requests per speaker spent confirming what we
   * already knew. Transport genuinely does move, so that half is kept.
   */
  async #readGroups(): Promise<void> {
    const zones = [...this.#client.household.zones.values()];
    const coordinators = zones.filter((z) => z.coordinator === z.uuid);

    const live = new Set(zones.map((z) => z.uuid));
    for (const uuid of [...this.#groups.keys()]) {
      if (!live.has(uuid)) this.#groups.delete(uuid);
    }
    for (const uuid of [...this.#zones.keys()]) {
      if (!live.has(uuid)) this.#zones.delete(uuid);
    }

    await mapLimit(
      coordinators.map((zone) => () => this.#readGroup(zone)),
      CONCURRENCY,
    );
  }

  /** Coalesce position reads: a track change arrives as several events. */
  #wantPosition(uuid: string): void {
    this.#positionWanted.add(uuid);
    if (this.#positionTimer) return;

    this.#positionTimer = setTimeout(() => {
      this.#positionTimer = undefined;
      const wanted = [...this.#positionWanted];
      this.#positionWanted.clear();
      void this.#readPositions(wanted);
    }, POSITION_DEBOUNCE_MS);
    this.#positionTimer.unref();
  }

  async #readPositions(uuids: string[]): Promise<void> {
    const zones = this.#client.household.zones;
    const tasks = uuids
      .map((uuid) => zones.get(uuid))
      .filter((zone): zone is SonosZone => zone !== undefined)
      .map((zone) => async () => {
        try {
          const asked = this.#trackSeq.get(zone.uuid) ?? 0;
          const position = await this.#client.call(zone.host, 'AVTransport', 'GetPositionInfo', {
            InstanceID: 0,
          });
          // An event named a track while this was out, so this answer may
          // describe the one before it. That event asked for a read of its own.
          const overtaken = (this.#trackSeq.get(zone.uuid) ?? 0) !== asked;
          this.#anchorPosition(zone.uuid, position, zone.host, overtaken);
        } catch (err) {
          log.debug(`Position for ${zone.name} failed:`, err);
        }
      });

    if (tasks.length === 0) return;
    await mapLimit(tasks, CONCURRENCY);
    this.#touch();
  }

  #anchorPosition(uuid: string, position: XmlNode, host: string, overtaken = false): void {
    const group = this.#groups.get(uuid);
    if (!group) return;

    /*
     * The same response also carries the track itself, and reading it is what
     * keeps the panel current.
     *
     * A `LastChange` does not always include `CurrentTrackMetaData` -- some
     * services send the transport state and the track NUMBER and nothing
     * else. When that happened `#applyTransport` kept the previous track
     * (correctly: an absent field means unchanged, not empty) and the title,
     * artist and artwork on screen stayed stale until the next full read --
     * which, while events are healthy, is RECONCILE_MS away. Five minutes.
     *
     * The position read that a track change already schedules answers this
     * for free: `GetPositionInfo` returns `TrackMetaData` and we were reading
     * only the clock out of it. Nothing new is asked of the speaker, and the
     * worst case drops to POSITION_DEBOUNCE_MS.
     */
    const fresh = this.#mediaFromPosition(position, host);
    if (fresh && fresh.title !== group.media?.title) {
      // Asked before the event that named the track we hold: this is the
      // OLDER answer, and the clock in it belongs to the other song too.
      if (overtaken) return;
      // A different track than the event left us holding, so this response is
      // the newer truth -- and it already carries its own position anchor.
      group.media = fresh;
      return;
    }

    if (!group.media) return;

    const elapsed = seconds(textOf(position, 'RelTime'));
    group.media = {
      ...group.media,
      elapsed,
      // The moment it was measured, so the panel extrapolates a smooth bar
      // between events rather than stepping.
      elapsedAt: elapsed === null ? null : Date.now(),
      // A live stream reports NOT_IMPLEMENTED for both; keep whichever the
      // event gave us rather than overwriting a real duration with null.
      duration: group.media.duration ?? seconds(textOf(position, 'TrackDuration')),
    };
  }

  /* ── Full read ─────────────────────────────────────────────────────────*/

  /**
   * Re-read the household and everything in it, then re-shape subscriptions.
   *
   * Runs at startup, on reconnect, and every five minutes as reconciliation.
   * Skips overlapping runs rather than queueing: a refresh still going when
   * the next one is due means the household is slow, and stacking another
   * thirty requests behind it is how slow becomes unreachable.
   */
  async refresh(): Promise<void> {
    if (this.#refreshing) return;
    this.#refreshing = true;
    try {
      const ok = await this.#client.refresh();
      if (!ok) {
        this.clear();
        return;
      }
      await this.#resubscribe();
      await this.#readAll();
      this.#publishNow();
    } catch (err) {
      log.warn('Failed to read Sonos state:', err);
    } finally {
      this.#lastFullRead = Date.now();
      this.#release();
    }
  }

  async #resubscribe(): Promise<void> {
    const zones = [...this.#client.household.zones.values()];
    if (zones.length === 0) return;
    await this.#events.sync(zones, zones[0]?.host ?? '');
  }

  async #readAll(): Promise<void> {
    const zones = [...this.#client.household.zones.values()];
    const coordinators = zones.filter((z) => z.coordinator === z.uuid);

    // Drop state for zones that have gone away, so a removed speaker does not
    // leave its old values behind to be published forever.
    const live = new Set(zones.map((z) => z.uuid));
    for (const uuid of [...this.#zones.keys()]) {
      if (!live.has(uuid)) this.#zones.delete(uuid);
    }
    for (const uuid of [...this.#groups.keys()]) {
      if (!live.has(uuid)) this.#groups.delete(uuid);
    }

    const tasks: (() => Promise<void>)[] = [
      ...zones.map((zone) => () => this.#readZone(zone)),
      ...coordinators.map((zone) => () => this.#readGroup(zone)),
    ];
    await mapLimit(tasks, CONCURRENCY);
  }

  async #readZone(zone: SonosZone): Promise<void> {
    try {
      const [volume, mute] = await Promise.all([
        this.#client.call(zone.host, 'RenderingControl', 'GetVolume', {
          InstanceID: 0,
          Channel: 'Master',
        }),
        this.#client.call(zone.host, 'RenderingControl', 'GetMute', {
          InstanceID: 0,
          Channel: 'Master',
        }),
      ]);

      const previous = this.#zones.get(zone.uuid);

      this.#zones.set(zone.uuid, {
        // Sonos volume is already 0-100, the same scale the protocol uses.
        // Converting it anywhere is how a slider sets 1% of what was asked.
        volume: integer(textOf(volume, 'CurrentVolume')),
        muted: flag(textOf(mute, 'CurrentMute')),
        reachable: true,
        /*
         * Tone is NOT read here. It arrives unprompted in the speaker's first
         * `RenderingControl` event and never changes on its own afterwards, so
         * asking for it would add three requests per speaker to every
         * reconcile to learn something already on its way.
         */
        bass: previous?.bass ?? null,
        treble: previous?.treble ?? null,
        loudness: previous?.loudness ?? null,
      });
    } catch (err) {
      log.debug(`${zone.name} did not answer:`, err);
      const previous = this.#zones.get(zone.uuid);
      // Keep the last known values but stop claiming they are current.
      this.#zones.set(zone.uuid, {
        volume: previous?.volume ?? null,
        muted: previous?.muted ?? false,
        reachable: false,
        bass: previous?.bass ?? null,
        treble: previous?.treble ?? null,
        loudness: previous?.loudness ?? null,
      });
    }
  }

  async #readGroup(zone: SonosZone): Promise<void> {
    // Mid-regroup, what it would say is about the group it is leaving or has
    // not yet taken over. It is read once the household has settled.
    if (!this.#client.leads(zone.uuid)) return;
    try {
      const [transport, position, media, settings, sleep] = await Promise.all([
        this.#client.call(zone.host, 'AVTransport', 'GetTransportInfo', { InstanceID: 0 }),
        this.#client.call(zone.host, 'AVTransport', 'GetPositionInfo', { InstanceID: 0 }),
        this.#client.call(zone.host, 'AVTransport', 'GetMediaInfo', { InstanceID: 0 }),
        this.#client.call(zone.host, 'AVTransport', 'GetTransportSettings', { InstanceID: 0 }),
        /*
         * Tolerated separately, because it is the least important of the five
         * and must not be able to take the other four with it. `Promise.all`
         * rejects as a unit, so an older speaker that does not implement this
         * action would otherwise lose its transport state, its track and its
         * queue — a blank Media screen because of a sleep timer nobody set.
         */
        this.#client
          .call(zone.host, 'AVTransport', 'GetRemainingSleepTimerDuration', { InstanceID: 0 })
          .catch(() => null),
      ]);

      const track = integer(textOf(position, 'Track'));
      const mode = playMode(textOf(settings, 'PlayMode'));

      this.#groups.set(zone.uuid, {
        state: playbackState(textOf(transport, 'CurrentTransportState')),
        media: this.#mediaFromPosition(position, zone.host),
        tracks: integer(textOf(media, 'NrTracks')) ?? 0,
        index: track === null || track < 1 ? null : track - 1,
        shuffle: mode.shuffle,
        repeat: mode.repeat,
        sleepAt: sleep ? sleepInstant(textOf(sleep, 'RemainingSleepTimerDuration')) : null,
      });
    } catch (err) {
      log.debug(`${zone.name} transport did not answer:`, err);
      this.#groups.delete(zone.uuid);
    }
  }

  #mediaFromPosition(position: XmlNode, host: string): NowPlaying | null {
    const track = parseTrackMetadata(textOf(position, 'TrackMetaData'));
    if (!track) return null;

    /*
     * For a live stream the station sits in `dc:title` and the song in
     * `r:streamContent`, so preferring the stream line is what stops a radio
     * station showing the same text for an hour. For a file both agree and
     * `streamContent` is absent.
     */
    const title = track.streamContent ?? track.title;
    if (!title) return null;

    const elapsed = seconds(textOf(position, 'RelTime'));

    return {
      title,
      artist: track.artist ?? (track.streamContent ? track.title : null),
      album: track.album,
      art: this.#art.register(artUrl(track.artUri, host)),
      duration: seconds(textOf(position, 'TrackDuration')) ?? track.duration,
      elapsed,
      elapsedAt: elapsed === null ? null : Date.now(),
    };
  }

  /* ── Shaping ───────────────────────────────────────────────────────────*/

  snapshot(): { players: Player[]; queues: PlayerQueue[] } {
    const zones = [...this.#client.household.zones.values()];

    const players: Player[] = zones.map((zone) => this.#describe(zone, zones));
    players.sort((a, b) => a.name.localeCompare(b.name));

    const queues: PlayerQueue[] = [];
    for (const zone of zones) {
      // One queue per group, owned by its coordinator. A follower has no queue
      // of its own while it is grouped.
      if (zone.coordinator !== zone.uuid) continue;
      const group = this.#groups.get(zone.uuid);
      queues.push({
        id: zone.uuid,
        name: zone.name,
        count: group?.tracks ?? 0,
        index: group?.index ?? null,
        shuffle: group?.shuffle ?? false,
        repeat: group?.repeat ?? 'off',
        rev: this.#queueRev.get(zone.uuid) ?? 0,
      });
    }

    return { players, queues };
  }

  #describe(zone: SonosZone, all: SonosZone[]): Player {
    const state = this.#zones.get(zone.uuid);
    const group = this.#groups.get(zone.coordinator);
    const leading = zone.coordinator === zone.uuid;

    return {
      id: zone.uuid,
      name: zone.name,
      type: zone.kind,
      available: state?.reachable ?? false,
      // A follower plays exactly what its coordinator plays, so it reports the
      // group's state rather than its own — which for a grouped Sonos speaker
      // is always STOPPED and would draw a paused speaker that is audibly on.
      state: group?.state ?? 'idle',
      // Sonos speakers have no power concept. The panel already draws no power
      // button when this is null.
      powered: null,
      volume: state?.volume ?? null,
      muted: state?.muted ?? false,
      bass: state?.bass ?? null,
      treble: state?.treble ?? null,
      loudness: state?.loudness ?? null,
      // The timer belongs to the GROUP, so a follower shows its coordinator's
      // — which is the one that will actually stop the music.
      sleepAt: group?.sleepAt ?? null,
      // A group of one is not a group: a lone speaker listing itself as its
      // own member reads oddly in "Playing on".
      members: zone.group.length > 1 ? zone.group : [],
      syncedTo: leading ? null : zone.coordinator,
      /*
       * Sonos groups anything with anything, so this is every OTHER zone.
       * Phase 1 deliberately left it empty because nothing could honour a
       * grouping request yet; phase 3 can, so the panel gets its group bar.
       */
      canGroupWith: all.filter((z) => z.uuid !== zone.uuid).map((z) => z.uuid),
      queueId: zone.coordinator,
      groupVolume: this.#groupVolume(zone),
      media: group?.media ?? null,
    };
  }

  /**
   * The level of the whole group: the mean of its speakers' own volumes.
   *
   * Which is also a lone speaker's own volume, so the panel can draw one
   * slider from this whether or not anything is grouped. Speakers that have
   * not reported a volume are left out rather than counted as silent.
   */
  #groupVolume(zone: SonosZone): number | null {
    const members = zone.group.length > 0 ? zone.group : [zone.uuid];
    let sum = 0;
    let count = 0;
    for (const id of members) {
      const volume = this.#zones.get(id)?.volume;
      if (volume === null || volume === undefined) continue;
      sum += volume;
      count += 1;
    }
    return count === 0 ? null : Math.round(sum / count);
  }

  /* ── Publishing ────────────────────────────────────────────────────────*/

  #touch(): void {
    /*
     * A full read publishes once, at the end.
     *
     * Subscribing makes each speaker send its current state immediately, so
     * those events land while `#readAll` is still working through the rest of
     * the household. Publishing on one of them puts a half-read household on
     * screen — some speakers with volumes, some without — for as long as the
     * remaining reads take. Nothing is lost by waiting: the events have
     * already been written into the maps, and `#publishNow` sends everything.
     */
    if (this.#refreshing) return;

    this.#dirty = true;
    if (this.#publishTimer) return;
    this.#publishTimer = setTimeout(() => {
      this.#publishTimer = undefined;
      if (this.#dirty) this.#publishNow();
    }, PUBLISH_DEBOUNCE_MS);
    this.#publishTimer.unref();
  }

  #publishNow(): void {
    this.#dirty = false;

    const mode = this.updates;
    if (mode !== this.#lastMode) {
      this.#lastMode = mode;
      log.info(
        mode === 'live'
          ? 'Sonos updates are live — the speakers are pushing changes'
          : 'Sonos updates are POLLED — no events are reaching this backend',
      );
      this.#listeners.onUpdatesChange(mode);
    }

    const { players, queues } = this.snapshot();
    this.#listeners.onChange(players, queues);
  }
}

/* ── Helpers ─────────────────────────────────────────────────────────────*/

/** Sonos's transport states, in the vocabulary the panel already draws. */
function playbackState(raw: string | null): string {
  switch (raw) {
    case 'PLAYING':
      return 'playing';
    case 'PAUSED_PLAYBACK':
      return 'paused';
    case 'TRANSITIONING':
      return 'buffering';
    default:
      // STOPPED and NO_MEDIA_PRESENT both mean nothing is coming out of it.
      return 'idle';
  }
}

/**
 * Sonos folds shuffle and repeat into one `PlayMode` string.
 *
 * Note `SHUFFLE`, which means shuffle **and** repeat-all rather than shuffle
 * alone — `SHUFFLE_NOREPEAT` is the one that means what its name suggests.
 * Reading them the obvious way round makes the repeat button lie.
 */
/**
 * Sonos's remaining sleep time → the instant it will fire.
 *
 * `H:MM:SS` while a timer is running, and an EMPTY string when none is — not
 * `0:00:00`, and not `NOT_IMPLEMENTED`. Reading the empty case as a duration
 * gives zero, which is a timer that expired in the past and would draw a
 * countdown stuck at nothing.
 */
export function sleepInstant(raw: string | null): number | null {
  const left = seconds(raw);
  return left === null || left <= 0 ? null : Date.now() + left * 1000;
}

export function playMode(raw: string | null): { shuffle: boolean; repeat: string } {
  switch (raw) {
    case 'REPEAT_ALL':
      return { shuffle: false, repeat: 'all' };
    case 'REPEAT_ONE':
      return { shuffle: false, repeat: 'one' };
    case 'SHUFFLE':
      return { shuffle: true, repeat: 'all' };
    case 'SHUFFLE_NOREPEAT':
      return { shuffle: true, repeat: 'off' };
    case 'SHUFFLE_REPEAT_ONE':
      return { shuffle: true, repeat: 'one' };
    default:
      return { shuffle: false, repeat: 'off' };
  }
}

/** The inverse of `playMode`, for setting it. */
export function toPlayMode(shuffle: boolean, repeat: string): string {
  if (shuffle) {
    if (repeat === 'one') return 'SHUFFLE_REPEAT_ONE';
    return repeat === 'all' ? 'SHUFFLE' : 'SHUFFLE_NOREPEAT';
  }
  if (repeat === 'one') return 'REPEAT_ONE';
  return repeat === 'all' ? 'REPEAT_ALL' : 'NORMAL';
}

/** Who is grouped with whom, as one string, so two households can be compared. */
function groupsOf(household: { zones: Map<string, SonosZone> }): string {
  return [...household.zones.values()]
    .map((zone) => `${zone.uuid}>${zone.coordinator}`)
    .sort()
    .join(' ');
}

/** Run every task, at most `limit` of them at a time. */
async function mapLimit(tasks: (() => Promise<void>)[], limit: number): Promise<void> {
  let next = 0;
  const workers: Promise<void>[] = [];

  for (let i = 0; i < Math.min(limit, tasks.length); i += 1) {
    workers.push(
      (async () => {
        for (;;) {
          const task = tasks[next];
          next += 1;
          if (task === undefined) return;
          await task();
        }
      })(),
    );
  }

  await Promise.all(workers);
}
