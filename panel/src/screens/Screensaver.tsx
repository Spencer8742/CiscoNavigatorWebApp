import { useEffect, useRef, useState } from 'preact/hooks';
import { idleConfig, immichConfig, timeOpts, ui } from '~/config/index.ts';
import { now } from '~/state/clock.ts';
import {
  formatDate,
  formatMeridiem,
  formatPhotoDate,
  formatTime,
  type TimeOpts,
} from '~/lib/format.ts';
import { thumbHashCss } from '~/lib/thumbhash.ts';
import {
  advance,
  currentPhoto,
  currentSlide,
  photoUrl,
  photosEmpty,
  photosReady,
  releaseImages,
  setPairing,
} from '~/media/photos.ts';
import {
  defaultPlayerId,
  nowPlaying,
  speakers,
  weather,
  type SpeakerInfo,
} from '~/state/selectors.ts';
import { artUrl as proxiedArt } from '~/components/Artwork.tsx';
import { Icon } from '~/components/Icon.tsx';
import { PlexEnds } from '~/components/PlexRemote.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { Progress } from '~/components/Progress.tsx';
import { Scene } from '~/components/Backdrop.tsx';
import { IdleTimers } from '~/components/TimerKey.tsx';
import { getToken } from '~/net/auth.ts';
import { plexControl } from '~/net/socket.ts';
import { plexIdle, plexLine, plexNextDueIn } from '~/state/plex.ts';
import { theme } from '~/state/theme.ts';
import { prefs, screensaverAsk } from '~/state/ui.ts';
import type { PhotoRef, PlexPlayerState, PlexPlaying } from '@shared/protocol.ts';

/**
 * The screensaver: photographs, what is playing, or the landscape.
 *
 * "What is playing" is the film in this panel's room when there is one, and
 * otherwise the track on the speakers — see `Screensaver` for the order.
 *
 * ## Crossfade
 *
 * Two stacked `<img>` layers whose opacity swaps. Only `opacity` animates, so
 * the whole transition is a compositor operation — no layout, no repaint
 * (docs/ROOMOS.md §2). The incoming layer is only made visible after
 * `media/photos.ts` has *decoded* the image, so a fade never reveals a
 * half-drawn frame.
 *
 * ## Burn-in
 *
 * The panel is an IPS LCD, so burn-in risk is far lower than OLED — but this
 * thing runs for months with a clock in the same place. Overlay elements
 * therefore drift slowly (transform only) and take a new corner on each photo
 * change, so nothing static ever sits in one spot for long.
 *
 * ## Waking
 *
 * Any touch exits, handled by the global activity listener in `state/idle.ts`
 * rather than here — so a tap anywhere wakes the panel, including on the
 * overlays. The exceptions are marked `data-idle-keys` and are pressed, not
 * woken: the film's own keys (`PlexIdleKeys`), and the countdown.
 *
 * ## Timers
 *
 * A timer that is counting down is drawn under the clock on every view here
 * (`IdleTimers`), whatever else that view has been told to hide: somebody
 * who set a timer and walked off is looking at this screen for exactly that.
 * It goes with the clock so that it moves with it, for the same reason the
 * clock moves. It is the one thing on the idle screen that changes every
 * second, and only while a timer runs.
 */
export function Screensaver() {
  const mode = prefs.value.screensaverMode;
  /*
   * Started by hand, the screensaver shows what the button said it would:
   * "Slideshow" is photographs and "Now Playing" is the track, whatever the
   * idle screen is set to. Gone idle by itself, the mode decides.
   */
  const ask = screensaverAsk.value;

  if (ask === 'photos') return <PhotoScreensaver />;

  /*
   * `landscape` is the drawn scene and nothing from anywhere else: it never
   * starts the slideshow, so it asks nothing of Immich, and like `photos`
   * below it does not look at the speakers.
   */
  if (mode === 'landscape' && ask === null) return <LandscapeScreensaver />;

  /*
   * `photos` does not look at the speakers at all, rather than finding a
   * player and then declining to draw it. "Never automatically display now
   * playing" is the whole point of the setting, and the cheapest way to keep
   * that true is to have no player in hand to draw.
   */
  if (mode === 'photos' && ask === null) return <PhotoScreensaver />;

  const all = speakers.value;
  const preferred = all.find((speaker) => speaker.id === defaultPlayerId.value);
  const player =
    (preferred?.state === 'playing' && preferred.media ? preferred : undefined) ??
    all.find((speaker) => speaker.state === 'playing' && !speaker.syncedTo && speaker.media) ??
    all.find((speaker) => speaker.state === 'playing' && speaker.media);

  /*
   * A film in this panel's room is "something playing" too, and gone idle by
   * itself it comes first: the room's television is on, and its sound may
   * well be coming out of a speaker that therefore also says it is playing.
   * Asked for by hand it is the other way round — "Now Playing" is a button
   * on the music page, so it means the track when there is one.
   */
  const room = plexIdle.value;
  if (room && mode === 'music' && ask === null) return <PlexScreensaver player={room} />;

  // `both` keeps the slideshow and lets PhotoScreensaver overlay the track;
  // only `music`, or having asked for it, gives the whole screen over.
  if ((mode === 'music' || ask === 'music') && player?.media) {
    return <PlayingScreensaver player={player} />;
  }
  if (room && ask === 'music') return <PlexScreensaver player={room} />;
  // Nothing playing, so the idle screen falls back to what it shows without
  // music. It is never blank.
  return mode === 'landscape' ? <LandscapeScreensaver /> : <PhotoScreensaver />;
}

/**
 * The landscape and nothing in front of it but, if wanted, a clock.
 *
 * The scene and the position are the ones the Ambient look uses, so in that
 * look going idle is the controls leaving and the picture staying, and a row
 * of panels idles as one view. In Classic it is the same picture arriving.
 *
 * Nothing here moves or fetches: no slideshow is started, no photo decoded,
 * and the drawing is the texture the backdrop already was.
 *
 * The clock keeps to the sky, top left or top right, changing sides every
 * ten minutes on the clock tick the time display already has. The lower
 * corners belong to the land, which is a different colour in every scene
 * and tone, and type that has to be legible on all of them is legible on
 * none; the sky is always the scene's one even field.
 */
function LandscapeScreensaver() {
  const cfg = idleConfig.value;
  const d = now.value;
  const wander = cfg.burnInProtection ? Math.floor(d.getTime() / 600_000) : 0;
  const tone = theme.value;

  return (
    <div class="saver saver-landscape" data-tone={tone}>
      <Scene
        class="backdrop-scene"
        scene={prefs.value.backdropScene}
        tone={tone}
        slot={prefs.value.backdropSlot}
      />
      <SaverClock d={d} t={timeOpts.value} cfg={cfg} corner={wander % 2} drift={wander % 5} big />
    </div>
  );
}

/** Music takes over the idle screen while Sonos is actively playing. */
function PlayingScreensaver({ player }: { player: SpeakerInfo }) {
  const media = player.media;
  const d = now.value;
  const t = timeOpts.value;
  const token = getToken();
  const [artFailed, setArtFailed] = useState(false);
  const art = media?.art;
  const artUrl = art ? `${art}${token ? `&t=${encodeURIComponent(token)}` : ''}` : null;

  useEffect(() => setArtFailed(false), [art]);

  /*
   * Burn-in offset, stepped from the clock rather than animated.
   *
   * Music can hold this screen for hours, so it still needs to move — but
   * `now` already ticks once a minute for the time display, so taking the
   * position from it costs nothing. See screens.css for why the continuous
   * animation this replaced was not the free ride it looked like.
   */
  const drift = idleConfig.value.burnInProtection
    ? Math.floor(d.getTime() / 600_000) % 5
    : 0;

  return (
    <div class="saver saver-now-playing">
      {artUrl && !artFailed ? (
        <img class="saver-np-backdrop" src={artUrl} alt="" aria-hidden="true" />
      ) : null}
      <div class="saver-np-shade" />

      <div class="saver-np-layout" data-drift={drift}>
        <div class="saver-np-art" data-empty={!artUrl || artFailed ? '' : undefined}>
          {artUrl && !artFailed ? (
            <img
              key={artUrl}
              src={artUrl}
              alt={media?.title ?? 'Album artwork'}
              decoding="async"
              onError={() => setArtFailed(true)}
            />
          ) : (
            <Icon name="media" size="6rem" weight={1.1} />
          )}
        </div>

        <div class="saver-np-info">
          {prefs.value.nowPlayingScreensaverTime ? (
            <div class="saver-np-clock tnum">
              {formatTime(d, t)}
              {ui.value.clock === '12h' ? (
                <span class="saver-np-meridiem">{formatMeridiem(d, t)}</span>
              ) : null}
            </div>
          ) : null}
          {prefs.value.nowPlayingScreensaverDate ? (
            <div class="saver-np-date">{formatDate(d, t)}</div>
          ) : null}
          <IdleTimers />

          <div class="saver-np-track">
            <div class="saver-np-title">{media?.title ?? 'Now playing'}</div>
            {media?.artist ? <div class="saver-np-artist">{media.artist}</div> : null}
            {media?.album ? <div class="saver-np-album">{media.album}</div> : null}
          </div>

          {media && (media.duration !== null || media.elapsed !== null) ? (
            <Progress
              class="saver-np-progress"
              elapsed={media.elapsed}
              elapsedAt={media.elapsedAt}
              duration={media.duration}
              running
            />
          ) : null}

          <div class="saver-np-room">
            <Icon name="speaker" size="1.1rem" weight={1.7} />
            <span class="truncate">Playing on {player.name}</span>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * A film or an episode takes over the idle screen while it plays in this
 * panel's room: the poster, what it is, and how far in.
 *
 * The music screen's layout with a poster where the album was — the same
 * blurred picture behind, the same clock, the same slow shuffle against
 * burn-in — because it is the same answer to the same question.
 *
 * Under it are the two things worth doing from across the room without first
 * waking the panel and finding the remote: pause it, and — as the credits
 * start — go on to the next episode. A touch anywhere else wakes the panel,
 * as it always did. It stays for a few minutes after a pause (state/plex.ts
 * `plexPauseHeld`), so the key that paused it is the key that carries on.
 */
function PlexScreensaver({ player }: { player: PlexPlayerState }) {
  const playing = player.playing;
  const d = now.value;
  const t = timeOpts.value;
  const item = playing?.item;
  const poster = item?.art ?? null;
  // Behind it, the wide still when Plex has one: blurred, a still is colour
  // and light where a poster is mostly its title's lettering.
  const behind = item?.backdrop ?? poster;
  const [posterFailed, setPosterFailed] = useState(false);
  const [behindFailed, setBehindFailed] = useState(false);
  useEffect(() => setPosterFailed(false), [poster]);
  useEffect(() => setBehindFailed(false), [behind]);

  const drift = idleConfig.value.burnInProtection
    ? Math.floor(d.getTime() / 600_000) % 5
    : 0;

  if (!playing || !item) return null;
  const shown = poster && !posterFailed;

  return (
    <div class="saver saver-now-playing saver-plex">
      {behind && !behindFailed ? (
        <img
          class="saver-np-backdrop"
          src={proxiedArt(behind)}
          alt=""
          aria-hidden="true"
          onError={() => setBehindFailed(true)}
        />
      ) : null}
      <div class="saver-np-shade" />

      <div class="saver-np-layout" data-drift={drift}>
        <div class="saver-np-art saver-np-poster" data-empty={shown ? undefined : ''}>
          {shown ? (
            <img
              key={poster}
              src={proxiedArt(poster)}
              alt={item.title}
              decoding="async"
              onError={() => setPosterFailed(true)}
            />
          ) : (
            <Icon name="tv" size="6rem" weight={1.1} />
          )}
        </div>

        <div class="saver-np-info">
          {prefs.value.nowPlayingScreensaverTime ? (
            <div class="saver-np-clock tnum">
              {formatTime(d, t)}
              {ui.value.clock === '12h' ? (
                <span class="saver-np-meridiem">{formatMeridiem(d, t)}</span>
              ) : null}
            </div>
          ) : null}
          {prefs.value.nowPlayingScreensaverDate ? (
            <div class="saver-np-date">{formatDate(d, t)}</div>
          ) : null}
          <IdleTimers />

          <div class="saver-np-track">
            <div class="saver-np-title">{item.title}</div>
            {item.subtitle ? <div class="saver-np-artist">{item.subtitle}</div> : null}
          </div>

          {playing.duration !== null && playing.duration > 0 ? (
            <Progress
              class="saver-np-progress"
              elapsed={playing.position}
              elapsedAt={playing.positionAt}
              duration={playing.duration}
              running={playing.state === 'playing'}
            />
          ) : null}

          <div class="saver-np-room">
            <Icon name="tv" size="1.1rem" weight={1.7} />
            <span class="truncate">
              {playing.state === 'paused' ? 'Paused' : 'Playing'} on {player.name}
            </span>
            <PlexEnds playing={playing} class="saver-np-ends" />
          </div>

          <PlexIdleKeys player={player} playing={playing} />
        </div>
      </div>
    </div>
  );
}

/**
 * What can be pressed on the idle screen while a film plays: pause or play,
 * and the next episode once this one is ending.
 *
 * `data-idle-keys` is what lets them be pressed at all — state/idle.ts lets
 * a touch that lands in here through without waking the panel — so nothing
 * in here may call `markActivity`. Each is drawn only when the player takes
 * the command: an idle screen is the last place for a key that does nothing.
 *
 * The next episode is offered from the start of the credits where Plex has
 * marked them and otherwise for the last minute, on a timer set for exactly
 * then: the panel's clock ticks by the minute, and a minute late is after
 * the episode has ended.
 */
function PlexIdleKeys({ player, playing }: { player: PlexPlayerState; playing: PlexPlaying }) {
  const [, redraw] = useState(0);
  const paused = playing.state === 'paused';
  const dueIn = plexNextDueIn(playing);

  useEffect(() => {
    if (playing.state !== 'playing') return;
    const wait = plexNextDueIn(playing);
    if (wait === null || wait <= 0) return;
    const timer = setTimeout(() => redraw((n) => n + 1), wait + 200);
    return () => clearTimeout(timer);
  }, [playing.item.id, playing.state, playing.position, playing.positionAt, playing.duration, playing.next?.id]);

  const can = (control: 'play' | 'pause' | 'next'): boolean => playing.can.includes(control);
  const toggles = paused ? can('play') : can('pause');
  const next = dueIn === 0 && playing.next && can('next') ? playing.next : null;
  if (!toggles && !next) return null;

  return (
    <div class="saver-np-keys" data-idle-keys="">
      {toggles ? (
        <Pressable
          class="saver-np-key"
          onPress={() => plexControl(player.id, paused ? 'play' : 'pause')}
          ariaLabel={paused ? `Play on ${player.name}` : `Pause ${player.name}`}
        >
          <Icon name={paused ? 'play' : 'pause'} size="1.6rem" />
          <span>{paused ? 'Play' : 'Pause'}</span>
        </Pressable>
      ) : null}
      {next ? (
        <Pressable
          class="saver-np-next"
          onPress={() => plexControl(player.id, 'up_next')}
          ariaLabel={`Play next: ${next.title}`}
        >
          {next.art ? (
            <img class="saver-np-next-art" src={proxiedArt(next.art)} alt="" decoding="async" />
          ) : null}
          <span class="saver-np-next-words">
            <span class="saver-np-next-label">Up next</span>
            <span class="saver-np-next-title truncate">{next.title}</span>
          </span>
          <Icon name="next" size="1.3rem" />
        </Pressable>
      ) : null}
    </div>
  );
}

function PhotoScreensaver() {
  const cfg = idleConfig.value;
  const immich = immichConfig.value;
  const t = timeOpts.value;
  const d = now.value;

  const photo = currentPhoto.value;
  const slide = currentSlide.value;
  const ready = photosReady.value;

  /** Which of the two layers is currently on top. */
  const [front, setFront] = useState(0);
  const layers = useRef<(PhotoRef[] | null)[]>([null, null]);
  /** Corner index for the overlay, changed per photo to spread wear. */
  const [corner, setCorner] = useState(0);
  /**
   * Offset within the corner, also stepped per photo.
   *
   * Five against four corners so the cycles do not stay in step — twenty
   * positions before the pattern repeats. This replaces a continuous drift
   * animation; see the note in screens.css for why a permanently running
   * composited animation is not free on this device.
   */
  const [drift, setDrift] = useState(0);

  // Kick the slideshow off and keep it advancing.
  useEffect(() => {
    if (!immich.enabled) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    setPairing(immich.pairPortraits);

    const step = async (): Promise<void> => {
      if (cancelled) return;
      await advance();
      if (cancelled) return;
      timer = setTimeout(() => void step(), Math.max(5, immich.intervalSeconds) * 1000);
    };

    void step();

    return () => {
      cancelled = true;
      clearTimeout(timer);
      // Hand back the decoded bitmaps. The dashboard needs the memory more
      // than a slideshow nobody is watching.
      releaseImages();
    };
  }, [immich.enabled, immich.intervalSeconds, immich.pairPortraits]);

  // Swap layers whenever a new slide is ready.
  useEffect(() => {
    if (slide.length === 0) return;
    const back = front === 0 ? 1 : 0;
    if (layers.current[front]?.[0]?.id === slide[0]?.id) return;
    layers.current[back] = slide;
    setFront(back);
    if (cfg.burnInProtection) {
      setCorner((c) => (c + 1) % 4);
      setDrift((d) => (d + 1) % 5);
    }
  }, [slide]);

  /*
   * Without photos there is no slide change to step the overlay on, so the
   * position comes from the clock instead. `now` already ticks once a
   * minute for the time display, so this adds no timer and no extra render:
   * the overlay simply lands somewhere new every ten minutes.
   *
   * It has to come from somewhere. The drift this replaced was continuous,
   * so it covered the no-photo cases for free; stepping per photo does not.
   */
  const wander = cfg.burnInProtection ? Math.floor(d.getTime() / 600_000) : 0;

  if (immich.enabled && photosEmpty.value) {
    return (
      <div class="saver saver-empty">
        <div class="saver-message">
          <Icon name="photos" size="2.5rem" weight={1.4} />
          <div>No photos available from Immich</div>
        </div>
        <SaverClock d={d} t={t} cfg={cfg} corner={0} drift={wander % 5} />
      </div>
    );
  }

  // With Immich off, the screensaver is a clock — which is a perfectly good
  // thing for a wall panel to be, and better than refusing to idle at all.
  if (!immich.enabled) {
    return (
      <div class="saver saver-clock-only">
        <SaverClock d={d} t={t} cfg={cfg} corner={wander % 4} drift={wander % 5} big />
      </div>
    );
  }

  return (
    <div
      class="saver"
      // The average colour of the incoming photo, so the very first frame is
      // never black and a slow fetch never shows an empty screen.
      style={{ background: thumbHashCss(photo?.th) }}
    >
      {[0, 1].map((i) => {
        const refs = layers.current[i];
        const paired = (refs?.length ?? 0) > 1;
        return (
          <div
            key={i}
            class="saver-layer"
            data-front={i === front && ready ? '' : undefined}
            data-paired={paired ? '' : undefined}
            style={{ transitionDuration: `${immich.transitionMs}ms` }}
          >
            {(refs ?? []).map((ref) => (
              <img
                key={ref.id}
                class="saver-photo"
                src={photoUrl(ref.id, 'full')}
                alt=""
                decoding="async"
                style={{
                  // A paired portrait gets half the screen, which is close to
                  // its own aspect ratio — so it can fill without losing
                  // anything worth keeping. Alone, it must be contained or
                  // the crop eats the subject.
                  objectFit: paired || ref.w > ref.h ? 'cover' : 'contain',
                }}
              />
            ))}
          </div>
        );
      })}

      <div class="saver-overlays" data-corner={corner}>
        <SaverClock d={d} t={t} cfg={cfg} corner={corner} drift={drift} big />

        {cfg.overlays.photoInfo && photo ? <PhotoCaption photos={slide} t={t} /> : null}
      </div>
    </div>
  );
}

function SaverClock({
  d,
  t,
  cfg,
  corner,
  drift,
  big,
}: {
  d: Date;
  t: TimeOpts;
  cfg: typeof idleConfig.value;
  corner: number;
  drift: number;
  big?: boolean;
}) {
  const wx = weather.value;
  // The film in this room before the track on the speakers, as on the
  // full-screen view: see `Screensaver`.
  const film = plexIdle.value?.playing ?? null;
  const playing = film ? plexLine(film) : nowPlaying.value;

  return (
    <div
      class={big ? 'saver-info saver-info-big' : 'saver-info'}
      data-corner={corner}
      data-drift={drift}
    >
      {prefs.value.photoScreensaverTime ? (
        <div class="saver-time tnum">
          {formatTime(d, t)}
          {ui.value.clock === '12h' ? (
            <span class="saver-meridiem">{formatMeridiem(d, t)}</span>
          ) : null}
        </div>
      ) : null}

      {prefs.value.photoScreensaverDate ? <div class="saver-date">{formatDate(d, t)}</div> : null}

      <IdleTimers />

      <div class="saver-row">
        {prefs.value.photoScreensaverWeather && wx && !wx.unavailable ? (
          <span class="saver-chip">
            <Icon name={wx.icon} size="1.1rem" weight={1.6} />
            {wx.value}
          </span>
        ) : null}

        {/* Owned by the screensaver mode, not by `overlays.nowPlaying` in the
            YAML. `both` is a request for exactly this overlay, so honouring a
            config flag that could switch it off would make the setting lie;
            `photos` never reaches here with a track in hand, and `music` only
            renders photos when nothing is playing. */}
        {prefs.value.screensaverMode === 'both' && playing ? (
          <span class="saver-chip truncate">
            <Icon name={film ? 'tv' : 'media'} size="1.1rem" weight={1.6} />
            {playing}
          </span>
        ) : null}
      </div>
    </div>
  );
}

/**
 * One caption for the whole slide.
 *
 * With two photos there are two dates and two places, and printing all four
 * turns a quiet corner label into a paragraph. Duplicates collapse — a pair
 * from the same afternoon in the same city reads as one line, which is the
 * common case — and anything genuinely different is joined rather than
 * dropped, because silently captioning one photo with the other's location
 * would be worse than saying nothing.
 */
function PhotoCaption({ photos, t }: { photos: PhotoRef[]; t: TimeOpts }) {
  const unique = (values: (string | undefined)[]): string[] => [
    ...new Set(values.filter((v): v is string => Boolean(v))),
  ];

  const when = unique(photos.map((p) => (p.taken ? formatPhotoDate(p.taken, t) : undefined)));
  const place = unique(
    photos.map((p) => [p.city, p.country].filter(Boolean).join(', ') || undefined),
  );

  if (when.length === 0 && place.length === 0) return null;

  return (
    <div class="saver-caption">
      {when.length ? <span class="tnum">{when.join(' · ')}</span> : null}
      {when.length && place.length ? <span class="saver-dot">·</span> : null}
      {place.length ? <span class="truncate">{place.join(' · ')}</span> : null}
    </div>
  );
}
