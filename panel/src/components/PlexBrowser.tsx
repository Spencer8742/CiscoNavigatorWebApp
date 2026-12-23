import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Artwork, artUrl } from '~/components/Artwork.tsx';
import { Icon } from '~/components/Icon.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { plex } from '~/net/socket.ts';
import { formatDuration } from '~/lib/format.ts';
import { markActivity, prefs, showToast, stageArt } from '~/state/ui.ts';
import { PLEX_PAGE } from '@shared/protocol.ts';
import type { PlexItem, PlexKind, PlexResult, PlexTarget } from '@shared/protocol.ts';

/**
 * Browse Plex, then choose where to play what you found.
 *
 * Everything comes off the Plex server at the moment it is asked for — no
 * library is kept here — and one page is held at a time, replaced rather than
 * appended, for the same memory reasons as the music browser
 * (components/Browse.tsx, docs/ROOMOS.md §2).
 *
 * Playing is a second step on purpose. "Where" is the whole point of this
 * screen: the same film could go to the living room or the bedroom, and the
 * Apple TV currently selected above is only the likely answer, not the
 * certain one.
 *
 * A title opens into a page of its own (`TitlePage`): its poster grows out of
 * the card that was pressed, its wide art takes the place of whatever was
 * behind the screen, and the places it can be played are on the page rather
 * than in a sheet over it. A library is still a list.
 */

/** Where something was on screen, in viewport pixels. */
interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** One level of the drill-down. */
interface Crumb {
  id: string;
  title: string;
  library: boolean;
  /** The title this level is, drawn as its page. Null for a library or folder. */
  item: PlexItem | null;
  /** Where its poster was when it was pressed, for the page to grow from. */
  from: Box | null;
}

/** A single thing to play, opened over the list it was found in. */
interface Focus {
  item: PlexItem;
  from: Box | null;
}

/** Whether a kind opens into a page of its own rather than a list or a sheet. */
function hasPage(item: PlexItem): boolean {
  return SHAPE[item.kind] !== null;
}

export function PlexBrowser({ preferred }: { preferred: string | null }) {
  const [path, setPath] = useState<Crumb[]>([]);
  const [offset, setOffset] = useState(0);
  const [result, setResult] = useState<PlexResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [chosen, setChosen] = useState<PlexItem | null>(null);
  const [focus, setFocus] = useState<Focus | null>(null);
  const here = path[path.length - 1] ?? null;

  useEffect(() => {
    let stale = false;
    setLoading(true);
    setError(null);
    plex(here ? { kind: 'open', id: here.id, library: here.library, offset } : { kind: 'home' })
      .then((r) => {
        if (stale) return;
        setResult(r);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (stale) return;
        setResult(null);
        setError(err instanceof Error ? err.message : 'Could not load Plex');
        setLoading(false);
      });
    return () => {
      stale = true;
    };
  }, [here?.id, offset, attempt]);

  const open = (item: PlexItem, from: Box | null = null): void => {
    markActivity();
    if (!item.browsable) {
      // One thing to play. Its page goes OVER the list rather than replacing
      // it, so coming back is to the same place in the same list, not to the
      // top of a list fetched again.
      if (hasPage(item)) setFocus({ item, from });
      else setChosen(item);
      return;
    }
    setPath((p) => [
      ...p,
      {
        id: item.id,
        title: item.title,
        library: item.kind === 'library',
        item: hasPage(item) ? item : null,
        from,
      },
    ]);
    setOffset(0);
  };

  const back = (): void => {
    markActivity();
    setPath((p) => p.slice(0, -1));
    setOffset(0);
  };

  const pick = (item: PlexItem): void => {
    markActivity();
    setChosen(item);
  };

  const title = here ? here.title : result?.kind === 'home' ? result.server : 'Plex';
  const covered = focus !== null;

  const state = loading ? (
    <div class="browse-state"><div class="spinner" aria-label="Loading" /></div>
  ) : error ? (
    <div class="browse-state">
      <Icon name="alert" size="2rem" weight={1.6} />
      <p class="browse-state-title">{error}</p>
      <Pressable class="pager-btn" onPress={() => setAttempt((n) => n + 1)} ariaLabel="Try again">
        <Icon name="refresh" size="1.1rem" />
        <span>Try again</span>
      </Pressable>
    </div>
  ) : null;

  const list =
    result?.kind !== 'list' ? null : result.items.length ? (
      // Films, shows, seasons and albums get a poster wall, the way
      // Plex itself shows a library. Episodes and songs stay rows: one
      // show's poster repeated down a season says nothing.
      result.items.every((item) => item.kind !== 'episode' && SHAPE[item.kind] !== null) ? (
        <div class="plex-grid">
          {result.items.map((item) => <Card key={item.id} item={item} onOpen={open} onPick={pick} />)}
        </div>
      ) : (
        result.items.map((item) => <Row key={item.id} item={item} onOpen={open} onPick={pick} />)
      )
    ) : (
      <div class="browse-state">
        <Icon name="tv" size="2rem" weight={1.6} />
        <p class="browse-state-title">Nothing here</p>
      </div>
    );

  const pager =
    !loading && result?.kind === 'list' && (offset > 0 || result.more) ? (
      <div class="browse-pager">
        <Pressable
          class="pager-btn"
          onPress={() => setOffset(Math.max(0, offset - PLEX_PAGE))}
          disabled={offset === 0}
          ariaLabel="Previous page"
        >
          <Icon name="chevronLeft" size="1.1rem" weight={2.2} />
          <span>Back</span>
        </Pressable>
        <span class="pager-count">Page {Math.floor(offset / PLEX_PAGE) + 1}</span>
        <Pressable
          class="pager-btn"
          onPress={() => setOffset(offset + PLEX_PAGE)}
          disabled={!result.more}
          ariaLabel="Next page"
        >
          <span>More</span>
          <Icon name="chevronRight" size="1.1rem" weight={2.2} />
        </Pressable>
      </div>
    ) : null;

  return (
    <>
      {here?.item ? (
        // A show, a season: its page, with what is in it beside it.
        <TitlePage
          key={here.id}
          item={here.item}
          from={here.from}
          covered={covered}
          onBack={back}
          action={
            here.item.playable ? (
              <Pressable
                class="plex-play-all"
                onPress={() => pick(here.item as PlexItem)}
                ariaLabel={`Play all of ${here.title}`}
              >
                <Icon name="play" size="1rem" />
                <span>Play all</span>
              </Pressable>
            ) : null
          }
        >
          <div class="plex-page-list scroll">
            {state ?? list}
          </div>
          {pager}
        </TitlePage>
      ) : (
        <>
          <div class={covered ? 'screen-head is-covered' : 'screen-head'} aria-hidden={covered || undefined}>
            <h1 class="screen-title">Plex</h1>
          </div>
          <div class={covered ? 'screen-body scroll is-covered' : 'screen-body scroll'} aria-hidden={covered || undefined}>
            <section class="plex">
              <header class="plex-head">
                {here ? (
                  <Pressable class="sheet-back p-sm" onPress={back} ariaLabel="Back">
                    <Icon name="chevronLeft" size="1.4rem" weight={2.2} />
                  </Pressable>
                ) : null}
                <h2 class="plex-title truncate">{title}</h2>
              </header>

              <div class="plex-body">
                {state ??
                  (result?.kind === 'home'
                    ? result.sections.map((section) =>
                        section.title === 'Libraries' ? (
                          <div key={section.title} class="plex-section">
                            <div class="group-section">{section.title}</div>
                            {section.items.length ? (
                              <div class="plex-libraries">
                                {section.items.map((item) => (
                                  <Row key={item.id} item={item} onOpen={open} onPick={pick} />
                                ))}
                              </div>
                            ) : (
                              <p class="browse-note">This Plex server has no movie or TV libraries.</p>
                            )}
                          </div>
                        ) : (
                          <div key={section.title} class="plex-section is-shelf">
                            <div class="group-section">{section.title}</div>
                            <div class="plex-shelf">
                              {section.items.map((item) => (
                                <Card key={item.id} item={item} onOpen={open} onPick={pick} />
                              ))}
                            </div>
                          </div>
                        ),
                      )
                    : list)}
              </div>

              {pager}
            </section>
          </div>
        </>
      )}

      {focus ? (
        // A film, an episode: its page, with where to play it beside it.
        <TitlePage key={focus.item.id} item={focus.item} from={focus.from} onBack={() => setFocus(null)}>
          <div class="plex-page-list scroll">
            <PlayTargets item={focus.item} preferred={preferred} />
          </div>
        </TitlePage>
      ) : null}

      {chosen ? <PlayOn item={chosen} preferred={preferred} onClose={() => setChosen(null)} /> : null}
    </>
  );
}

/**
 * A row: opens when it has contents, plays when it is one thing.
 *
 * A season or an album is both, so like the music browser it gets both
 * targets — the row opens it, the button on the right plays it whole.
 */
function Row({ item, onOpen, onPick }: RowProps) {
  const both = item.browsable && item.playable;
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div class="browse-row" ref={ref}>
      <Pressable
        as="div"
        class="browse-main"
        onPress={() => onOpen(item, boxOf(ref.current?.querySelector('.browse-cover')))}
        ariaLabel={item.browsable || hasPage(item) ? `Open ${item.title}` : `Play ${item.title}`}
      >
        <Artwork src={item.art} icon={KIND_ICON[item.kind]} />
        <div class="browse-meta">
          <div class="browse-name truncate">{item.title}</div>
          <div class="browse-sub truncate">{detail(item)}</div>
        </div>
        {item.browsable ? <Icon name="chevronRight" size="1.1rem" weight={2} /> : null}
        {item.watched ? <Icon name="check" size="1.1rem" weight={2.2} class="plex-watched" /> : null}
      </Pressable>
      {both || (!item.browsable && item.playable) ? (
        <Pressable class="browse-play p-sm" onPress={() => onPick(item)} ariaLabel={`Play ${item.title}`}>
          <Icon name="play" size="1.1rem" />
        </Pressable>
      ) : null}
    </div>
  );
}

/**
 * A poster: on the Continue Watching and Recently Added shelves, and in an
 * opened library. Video is 2:3 like a one-sheet, music is a square sleeve.
 */
function Card({ item, onOpen }: RowProps) {
  const progress = item.resume && item.duration ? Math.min(1, item.resume / item.duration) : 0;
  const ref = useRef<HTMLSpanElement>(null);
  return (
    <Pressable
      class={SHAPE[item.kind] === 'poster' ? 'plex-card is-poster' : 'plex-card'}
      onPress={() => onOpen(item, boxOf(ref.current))}
      ariaLabel={item.title}
    >
      <span class="plex-poster" ref={ref}>
        <Artwork src={item.art} icon={KIND_ICON[item.kind]} />
        {item.watched && !progress ? (
          <span class="plex-poster-badge"><Icon name="check" size="0.9rem" weight={2.6} /></span>
        ) : null}
        {progress > 0 ? (
          <span class="plex-progress"><span style={{ transform: `scaleX(${progress})` }} /></span>
        ) : null}
      </span>
      <span class="plex-card-title truncate">{item.kind === 'episode' && item.subtitle ? item.subtitle.split(' · ')[0] : item.title}</span>
      <span class="plex-card-sub truncate">
        {item.kind === 'episode' ? item.title : (item.subtitle ?? '')}
      </span>
    </Pressable>
  );
}

interface RowProps {
  item: PlexItem;
  /** Open it: into a list, or into its page. `from` is where its picture is now. */
  onOpen: (item: PlexItem, from: Box | null) => void;
  /** Play it without looking at it first. */
  onPick: (item: PlexItem) => void;
}

function boxOf(el: Element | null | undefined): Box | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 ? { left: r.left, top: r.top, width: r.width, height: r.height } : null;
}

/* ── A title's page ─────────────────────────────────────────────────────── */

/**
 * One title, with the screen to itself.
 *
 * Laid out like the Ambient Home screen: the title low on the left, what you
 * can do about it in a column of glass on the right. The poster is the thing
 * that was pressed, grown; the wide art goes behind the whole panel, in place
 * of the landscape, so the dock and the glass do not change and it still
 * reads as the same panel looking at something else.
 *
 * The growing is a FLIP: the poster is laid out where it ends up, moved back
 * with a transform to where the card was, and released. Only `transform` and
 * `opacity` ever animate (docs/ROOMOS.md §2), and with motion turned down in
 * the config the durations collapse and it simply appears.
 */
function TitlePage({
  item,
  from,
  covered = false,
  onBack,
  action,
  children,
}: {
  item: PlexItem;
  from: Box | null;
  /** Another page is open over this one. */
  covered?: boolean;
  onBack: () => void;
  /** A button under the summary: "Play all". */
  action?: ComponentChildren;
  /** The column on the right. */
  children: ComponentChildren;
}) {
  const poster = useRef<HTMLDivElement>(null);
  const ambient = prefs.value.look === 'ambient';
  const progress = item.resume && item.duration ? Math.min(1, item.resume / item.duration) : 0;

  // Behind the whole panel while this page is open, and whatever was there
  // before once it is not: an episode opened from its season's page hands
  // the picture back to the season.
  useEffect(() => {
    const before = stageArt.peek();
    stageArt.value = item.backdrop;
    return () => {
      stageArt.value = before;
    };
  }, [item.backdrop]);

  useLayoutEffect(() => {
    const el = poster.current;
    if (!el || !from) return;
    const to = el.getBoundingClientRect();
    if (to.width <= 0 || to.height <= 0) return;
    // Centre to centre, one scale: a square thumbnail growing into a poster
    // must not be stretched into one on the way.
    const scale = Math.max(from.width / to.width, 0.05);
    const dx = from.left + from.width / 2 - (to.left + to.width / 2);
    const dy = from.top + from.height / 2 - (to.top + to.height / 2);
    el.style.transition = 'none';
    el.style.transform = `translate(${dx}px, ${dy}px) scale(${scale})`;
    // Read once so the starting position is committed before it is released.
    void el.offsetWidth;
    const frame = requestAnimationFrame(() => {
      el.style.transition = '';
      el.style.transform = '';
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  const facts = [item.subtitle ?? KIND_LABEL[item.kind]];
  if (item.resume && item.duration) facts.push(`${formatDuration(item.duration - item.resume)} left`);
  else if (item.watched) facts.push('Watched');

  return (
    <section
      class={covered ? 'plex-page is-covered' : 'plex-page'}
      aria-label={item.title}
      aria-hidden={covered || undefined}
    >
      {/* Classic has nothing behind the screen to hand the art to, so the
          page keeps it. */}
      {!ambient && item.backdrop ? (
        <div class="plex-page-art" aria-hidden="true">
          <img src={artUrl(item.backdrop)} alt="" decoding="async" />
        </div>
      ) : null}

      <Pressable class="plex-page-back" onPress={onBack} ariaLabel="Back">
        <Icon name="chevronLeft" size="1.5rem" weight={2.2} />
      </Pressable>

      <div class="plex-page-lead">
        <div
          class={SHAPE[item.kind] === 'square' ? 'plex-page-poster is-square' : 'plex-page-poster'}
          ref={poster}
        >
          <Artwork src={item.art} icon={KIND_ICON[item.kind]} iconSize="2.5rem" />
          {progress > 0 ? (
            <span class="plex-progress"><span style={{ transform: `scaleX(${progress})` }} /></span>
          ) : null}
        </div>
        <div class="plex-page-words">
          <h1 class="plex-page-title">{item.title}</h1>
          <p class="plex-page-facts truncate">{facts.join(' · ')}</p>
          {item.summary ? <p class="plex-page-summary">{item.summary}</p> : null}
          {action ? <div class="plex-page-action">{action}</div> : null}
        </div>
      </div>

      <div class="plex-page-side">{children}</div>
    </section>
  );
}

/* ── Choosing where ─────────────────────────────────────────────────────── */

/**
 * "Play on…": every place this could go, with the Apple TV you were looking
 * at first.
 *
 * An Apple TV that is asleep or showing another app is still listed — waking
 * it and opening Plex is part of playing there — so the wait after a tap can
 * be several seconds. The row says so while it happens rather than leaving a
 * tap that seems to have done nothing.
 */
function PlayOn({ item, preferred, onClose }: { item: PlexItem; preferred: string | null; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <div class="sheet-layer is-nested" onPointerDown={() => markActivity()}>
      <div class="sheet-scrim" onPointerDown={busy ? undefined : onClose} />
      <div class="sheet play-sheet" role="dialog" aria-label={`Play ${item.title}`} aria-modal="true">
        <div class="sheet-head">
          <div class="sheet-titles">
            <h2 class="sheet-title truncate">{item.title}</h2>
            <div class="sheet-subtitle truncate">{detail(item)}</div>
          </div>
          <Pressable class="sheet-close p-sm" onPress={onClose} ariaLabel="Close">
            <Icon name="close" size="1.4rem" weight={2} />
          </Pressable>
        </div>

        <div class="sheet-body scroll">
          <PlayTargets item={item} preferred={preferred} onBusy={setBusy} onPlayed={onClose} />
        </div>
      </div>
    </div>
  );
}

/**
 * Where to start, and the list of places to play. The whole of the "Play on"
 * sheet, and the right-hand column of a film's or an episode's own page.
 */
function PlayTargets({
  item,
  preferred,
  onBusy,
  onPlayed,
}: {
  item: PlexItem;
  preferred: string | null;
  onBusy?: (busy: boolean) => void;
  onPlayed?: () => void;
}) {
  const [targets, setTargets] = useState<PlexTarget[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [resume, setResume] = useState(item.resume !== null);

  useEffect(() => {
    let stale = false;
    plex({ kind: 'targets' })
      .then((r) => {
        if (stale || r.kind !== 'targets') return;
        setTargets([...r.targets].sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred)));
      })
      .catch((err: unknown) => {
        if (!stale) setError(err instanceof Error ? err.message : 'Could not find players');
      });
    return () => {
      stale = true;
    };
  }, []);

  const mark = (id: string | null): void => {
    setBusy(id);
    onBusy?.(id !== null);
  };

  const play = (target: PlexTarget): void => {
    if (busy) return;
    markActivity();
    mark(target.id);
    setError(null);
    plex({ kind: 'play', id: item.id, target: target.id, resume })
      .then(() => {
        showToast(`Playing ${item.title} on ${target.name}`);
        mark(null);
        onPlayed?.();
      })
      .catch((err: unknown) => {
        mark(null);
        setError(err instanceof Error ? err.message : 'Could not start playback');
      });
  };

  return (
    <>
      {item.resume !== null ? (
        <div class="segmented plex-resume" role="group" aria-label="Where to start">
          <Pressable
            class={resume ? 'seg-item is-active' : 'seg-item'}
            onPress={() => setResume(true)}
            ariaPressed={resume}
            ariaLabel="Resume"
          >
            Resume from {formatDuration(item.resume)}
          </Pressable>
          <Pressable
            class={!resume ? 'seg-item is-active' : 'seg-item'}
            onPress={() => setResume(false)}
            ariaPressed={!resume}
            ariaLabel="Start over"
          >
            Start over
          </Pressable>
        </div>
      ) : null}

      <div class="sheet-section-label">Play on</div>
      {targets === null && !error ? (
        <div class="browse-state"><div class="spinner" aria-label="Finding players" /></div>
      ) : null}
      {targets?.length === 0 ? (
        <p class="browse-note">
          Nothing to play on. Add an Apple TV under <code>controls.appleTvs</code>, mark a Mac
          under <code>controls.ssh</code> with <code>infuse: true</code> or <code>iina: true</code>, or open Plex on a player on
          this network.
        </p>
      ) : null}
      {targets?.map((target, index) => (
        <Pressable
          key={target.id}
          class={index === 0 && preferred && target.id === preferred ? 'play-option is-primary' : 'play-option'}
          onPress={() => play(target)}
          disabled={busy !== null && busy !== target.id}
          ariaLabel={`Play on ${target.name}`}
        >
          {busy === target.id ? <span class="spinner plex-spinner" /> : <Icon name={target.appleTv ? 'tv' : 'play'} size="1.3rem" />}
          <span class="plex-target">
            <span class="truncate">{target.name}</span>
            <small class="truncate">
              {busy === target.id
                ? target.appleTv ? 'Opening Plex…' : 'Starting…'
                : target.product}
            </small>
          </span>
        </Pressable>
      ))}
      {error ? <p class="apple-tv-error">{error}</p> : null}
    </>
  );
}

function detail(item: PlexItem): string {
  const parts: string[] = [];
  if (item.subtitle) parts.push(item.subtitle);
  else parts.push(KIND_LABEL[item.kind]);
  if (item.resume && item.duration) parts.push(`${formatDuration(item.duration - item.resume)} left`);
  return parts.join(' · ');
}

const KIND_LABEL: Record<PlexKind, string> = {
  library: 'Library',
  movie: 'Movie',
  show: 'TV show',
  season: 'Season',
  episode: 'Episode',
  artist: 'Artist',
  album: 'Album',
  track: 'Song',
  clip: 'Video',
  folder: 'Folder',
};

/** How a kind is drawn as a card, or null when it is only ever a row. */
const SHAPE: Record<PlexKind, 'poster' | 'square' | null> = {
  library: null,
  movie: 'poster',
  show: 'poster',
  season: 'poster',
  episode: 'poster',
  artist: 'square',
  album: 'square',
  track: null,
  clip: 'poster',
  folder: null,
};

const KIND_ICON: Record<PlexKind, string> = {
  library: 'list',
  movie: 'tv',
  show: 'tv',
  season: 'tv',
  episode: 'tv',
  artist: 'media',
  album: 'disc',
  track: 'media',
  clip: 'tv',
  folder: 'list',
};
