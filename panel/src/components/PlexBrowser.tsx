import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Artwork, artUrl } from '~/components/Artwork.tsx';
import { Icon } from '~/components/Icon.tsx';
import { PlexActivity } from '~/components/PlexRemote.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { OptionRow, Sheet, SheetSection } from '~/components/Sheet.tsx';
import { plex } from '~/net/socket.ts';
import { formatDuration } from '~/lib/format.ts';
import { plexHome, plexPlayersById, plexTargetName, plexTargetShown } from '~/state/plex.ts';
import { markActivity, prefs, showToast, stageArt } from '~/state/ui.ts';
import { PLEX_PAGE, PLEX_QUERY_MAX } from '@shared/protocol.ts';
import type {
  PlexDetails,
  PlexFilter,
  PlexItem,
  PlexKind,
  PlexRequest,
  PlexResult,
  PlexSort,
  PlexStream,
  PlexTarget,
} from '@shared/protocol.ts';

/**
 * Browse Plex, then play what you found.
 *
 * Everything comes off the Plex server at the moment it is asked for — no
 * library is kept here — and one page is held at a time, replaced rather than
 * appended, for the same memory reasons as the music browser
 * (components/Browse.tsx, docs/ROOMOS.md §2).
 *
 * Each panel has a room (state/plex.ts `plexHome`), and Play means "here":
 * the play key on a row starts it on this room's Apple TV with nothing more
 * to choose. Everywhere else is on the title's own page, one tap further in.
 *
 * A title opens into a page of its own (`TitlePage`): its poster grows out of
 * the card that was pressed, its wide art takes the place of whatever was
 * behind the screen, and what Plex knows about it — the cast, the ratings,
 * which file and which audio — is on the page beside the places to play it.
 * A library is still a list, with a row of filters over it.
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
  /** What is being opened, which is where Plex keeps its contents. */
  of: PlexKind;
  /** The title this level is, drawn as its page. Null for a library or folder. */
  item: PlexItem | null;
  /** Where its poster was when it was pressed, for the page to grow from. */
  from: Box | null;
  /** Which page of it is showing; kept here so coming back is to the same page. */
  offset: number;
  /** A library's collections rather than its titles. */
  view?: 'collections';
  /** What narrows a library. */
  filter: PlexFilter;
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

export function PlexBrowser() {
  const [path, setPath] = useState<Crumb[]>([]);
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<PlexResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [chosen, setChosen] = useState<PlexItem | null>(null);
  const [focus, setFocus] = useState<Focus | null>(null);
  /** The row whose play key is waiting for its player to start. */
  const [starting, setStarting] = useState<string | null>(null);
  const here = path[path.length - 1] ?? null;
  const offset = here?.offset ?? 0;

  const request: PlexRequest = here
    ? {
        kind: 'open',
        id: here.id,
        of: here.of,
        offset,
        ...(here.view ? { view: here.view } : {}),
        ...(here.of === 'library' && !here.view ? { filter: here.filter } : {}),
      }
    : query
      ? { kind: 'search', query }
      : { kind: 'home' };
  const asked = JSON.stringify(request);

  useEffect(() => {
    let stale = false;
    setLoading(true);
    setError(null);
    plex(request)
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
  }, [asked, attempt]);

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
      { id: item.id, title: item.title, of: item.kind, item: hasPage(item) ? item : null, from, offset: 0, filter: {} },
    ]);
  };

  const back = (): void => {
    markActivity();
    setPath((p) => p.slice(0, -1));
  };

  /** Change something about the level being looked at: its page, its filter. */
  const tune = (change: Partial<Pick<Crumb, 'offset' | 'view' | 'filter'>>): void => {
    markActivity();
    setPath((p) => p.map((crumb, index) => (index === p.length - 1 ? { ...crumb, ...change } : crumb)));
  };

  const pick = (item: PlexItem): void => {
    markActivity();
    setChosen(item);
  };

  /**
   * Play it in this panel's room, now.
   *
   * With no room to play it in there is nothing to assume, so it asks —
   * which is also what happens on a panel with no Apple TV at all.
   */
  const playHere = (item: PlexItem): void => {
    markActivity();
    const home = plexHome.value;
    if (home === null) {
      setChosen(item);
      return;
    }
    if (starting) return;
    const where = plexTargetName(home) ?? 'the player';
    setStarting(item.id);
    plex({ kind: 'play', id: item.id, target: home, resume: item.resume !== null, of: item.kind })
      .then(() => showToast(`Playing ${item.title} on ${where}`))
      .catch((err: unknown) => showToast(err instanceof Error ? err.message : 'Could not start playback', 'error'))
      .finally(() => setStarting(null));
  };

  const rows: RowActions = { onOpen: open, onPick: pick, onPlay: playHere, starting };
  const title = here ? here.title : query ? `“${query}”` : result?.kind === 'home' ? result.server : 'Plex';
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
      // Films, shows, seasons and collections get a poster wall, the way
      // Plex itself shows a library. Episodes and songs stay rows: one
      // show's poster repeated down a season says nothing.
      result.items.every((item) => item.kind !== 'episode' && SHAPE[item.kind] !== null) ? (
        <div class="plex-grid">
          {result.items.map((item) => <Card key={item.id} item={item} {...rows} />)}
        </div>
      ) : (
        result.items.map((item) => <Row key={item.id} item={item} {...rows} />)
      )
    ) : (
      <div class="browse-state">
        <Icon name="tv" size="2rem" weight={1.6} />
        <p class="browse-state-title">
          {here?.filter.unwatched || here?.filter.genre ? 'Nothing matches' : 'Nothing here'}
        </p>
      </div>
    );

  const shelves = (sections: { title: string; items: PlexItem[] }[]): ComponentChildren =>
    sections.map((section) =>
      section.title === 'Libraries' ? (
        <div key={section.title} class="plex-section">
          <div class="group-section">{section.title}</div>
          {section.items.length ? (
            <div class="plex-libraries">
              {section.items.map((item) => <Row key={item.id} item={item} {...rows} />)}
            </div>
          ) : (
            <p class="browse-note">This Plex server has no movie or TV libraries.</p>
          )}
        </div>
      ) : (
        <div key={section.title} class="plex-section is-shelf">
          <div class="group-section">{section.title}</div>
          <div class="plex-shelf">
            {section.items.map((item) => <Card key={item.id} item={item} {...rows} />)}
          </div>
        </div>
      ),
    );

  const pager =
    !loading && result?.kind === 'list' && (offset > 0 || result.more) ? (
      <div class="browse-pager">
        <Pressable
          class="pager-btn"
          onPress={() => tune({ offset: Math.max(0, offset - PLEX_PAGE) })}
          disabled={offset === 0}
          ariaLabel="Previous page"
        >
          <Icon name="chevronLeft" size="1.1rem" weight={2.2} />
          <span>Back</span>
        </Pressable>
        <span class="pager-count">Page {Math.floor(offset / PLEX_PAGE) + 1}</span>
        <Pressable
          class="pager-btn"
          onPress={() => tune({ offset: offset + PLEX_PAGE })}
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
        // A show, a season, a collection: its page, with what is in it beside it.
        <TitlePage
          key={here.id}
          item={here.item}
          from={here.from}
          covered={covered}
          onBack={back}
          onOpen={open}
          onPlay={playHere}
          onPick={pick}
          starting={starting}
          onChanged={() => setAttempt((n) => n + 1)}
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
                {here || query ? (
                  <Pressable
                    class="sheet-back p-sm"
                    onPress={here ? back : () => setQuery('')}
                    ariaLabel={here ? 'Back' : 'Leave search'}
                  >
                    <Icon name="chevronLeft" size="1.4rem" weight={2.2} />
                  </Pressable>
                ) : null}
                <h2 class="plex-title truncate">{title}</h2>
                {here ? null : (
                  <Search
                    value={query}
                    onSearch={(text) => {
                      markActivity();
                      setQuery(text);
                    }}
                  />
                )}
              </header>

              {here?.of === 'library' ? (
                <LibraryTools crumb={here} onChange={(change) => tune({ ...change, offset: 0 })} />
              ) : null}

              <div class="plex-body">
                {state ??
                  (result?.kind === 'home' ? (
                    <>
                      {shelves(result.sections)}
                      <PlexActivity />
                    </>
                  ) : result?.kind === 'search' ? (
                    result.sections.length ? shelves(result.sections) : (
                      <div class="browse-state">
                        <Icon name="search" size="2rem" weight={1.6} />
                        <p class="browse-state-title">
                          {query.length < 2 ? 'Type at least two letters' : `Nothing found for “${query}”`}
                        </p>
                      </div>
                    )
                  ) : list)}
              </div>

              {pager}
            </section>
          </div>
        </>
      )}

      {focus ? (
        // A film, an episode: its page, with where to play it beside it.
        <TitlePage
          key={focus.item.id}
          item={focus.item}
          from={focus.from}
          onBack={() => setFocus(null)}
          onOpen={open}
          onPlay={playHere}
          onPick={pick}
          starting={starting}
          onChanged={() => setAttempt((n) => n + 1)}
        />
      ) : null}

      {chosen ? <PlayOn item={chosen} onClose={() => setChosen(null)} /> : null}
    </>
  );
}

/* ── Finding things ─────────────────────────────────────────────────────── */

/**
 * Search, in the header of the front page.
 *
 * Submitted rather than live, like the music search and for the same reason:
 * a request per letter, answered out of order, on a link this app cannot
 * assume is fast. Not focused when it appears — on a wall panel that would
 * put a keyboard over the page every time Plex is opened.
 */
function Search({ value, onSearch }: { value: string; onSearch: (text: string) => void }) {
  const [text, setText] = useState(value);
  const input = useRef<HTMLInputElement | null>(null);
  useEffect(() => setText(value), [value]);

  const submit = (): void => {
    input.current?.blur();
    onSearch(text.replace(/\s+/g, ' ').trim());
  };

  return (
    <form
      class="plex-search"
      role="search"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <Icon name="search" size="1.1rem" weight={1.9} />
      <input
        ref={input}
        class="browse-input"
        type="search"
        value={text}
        placeholder="Search Plex"
        aria-label="Search Plex"
        enterkeyhint="search"
        autocomplete="off"
        autocorrect="off"
        spellcheck={false}
        maxLength={PLEX_QUERY_MAX}
        onInput={(e) => setText((e.target as HTMLInputElement).value)}
      />
      <Pressable class="browse-go" onPress={submit} ariaLabel="Search">
        Search
      </Pressable>
    </form>
  );
}

const SORTS: { value: PlexSort; label: string }[] = [
  { value: 'title', label: 'Title' },
  { value: 'added', label: 'Recently added' },
  { value: 'released', label: 'Release date' },
  { value: 'rating', label: 'Rating' },
];

/**
 * What narrows a library: everything or only what is unwatched, its
 * collections instead, and — behind a sheet each, because both are lists —
 * the order and the genre.
 *
 * The genres are asked for the first time the sheet is opened and kept for
 * as long as this library is: they are the library's own, and a library has
 * the same ones a minute later.
 */
function LibraryTools({ crumb, onChange }: {
  crumb: Crumb;
  onChange: (change: Partial<Pick<Crumb, 'view' | 'filter'>>) => void;
}) {
  const [sheet, setSheet] = useState<'sort' | 'genre' | null>(null);
  const [genres, setGenres] = useState<{ id: string; title: string }[] | null>(null);
  const filter = crumb.filter;
  const collections = crumb.view === 'collections';

  useEffect(() => {
    if (sheet !== 'genre' || genres !== null) return;
    let stale = false;
    plex({ kind: 'genres', id: crumb.id })
      .then((r) => {
        if (!stale && r.kind === 'genres') setGenres(r.genres);
      })
      .catch(() => {
        if (!stale) setGenres([]);
      });
    return () => {
      stale = true;
    };
  }, [sheet, genres, crumb.id]);

  const set = (change: PlexFilter): void => onChange({ view: undefined, filter: { ...filter, ...change } });
  const sort = filter.sort ?? 'title';
  const genre = genres?.find((entry) => entry.id === filter.genre)?.title;

  return (
    <div class="plex-tools" role="group" aria-label="Filter this library">
      <Chip active={!collections && !filter.unwatched} onPress={() => set({ unwatched: false })}>All</Chip>
      <Chip active={!collections && filter.unwatched === true} onPress={() => set({ unwatched: true })}>Unwatched</Chip>
      <Chip active={collections} onPress={() => onChange({ view: 'collections' })}>Collections</Chip>
      {collections ? null : (
        <>
          <span class="plex-tools-gap" />
          <Chip active={sort !== 'title'} onPress={() => setSheet('sort')}>
            Sort: {SORTS.find((entry) => entry.value === sort)?.label}
          </Chip>
          <Chip active={filter.genre !== undefined} onPress={() => setSheet('genre')}>
            {filter.genre !== undefined ? (genre ?? 'Genre') : 'Any genre'}
          </Chip>
        </>
      )}

      {sheet === 'sort' ? (
        <Sheet title="Sort by" subtitle={crumb.title} onClose={() => setSheet(null)}>
          <SheetSection>
            <OptionRow
              ariaLabel="Sort by"
              options={SORTS}
              value={sort}
              onSelect={(value) => {
                set({ sort: value as PlexSort });
                setSheet(null);
              }}
            />
          </SheetSection>
        </Sheet>
      ) : null}

      {sheet === 'genre' ? (
        <Sheet title="Genre" subtitle={crumb.title} onClose={() => setSheet(null)}>
          <SheetSection>
            {genres === null ? (
              <div class="browse-state"><div class="spinner" aria-label="Loading genres" /></div>
            ) : (
              <OptionRow
                ariaLabel="Genre"
                options={[{ value: '', label: 'Any genre' }, ...genres.map((entry) => ({ value: entry.id, label: entry.title }))]}
                value={filter.genre ?? ''}
                onSelect={(value) => {
                  set({ genre: value === '' ? undefined : value });
                  setSheet(null);
                }}
              />
            )}
          </SheetSection>
        </Sheet>
      ) : null}
    </div>
  );
}

function Chip({ active, onPress, children }: { active: boolean; onPress: () => void; children: ComponentChildren }) {
  return (
    <Pressable class={active ? 'browse-filter is-active' : 'browse-filter'} onPress={onPress} ariaPressed={active}>
      {children}
    </Pressable>
  );
}

/* ── Rows and posters ───────────────────────────────────────────────────── */

interface RowActions {
  /** Open it: into a list, or into its page. `from` is where its picture is now. */
  onOpen: (item: PlexItem, from: Box | null) => void;
  /** Choose where to play it. */
  onPick: (item: PlexItem) => void;
  /** Play it in this room without looking at it first. */
  onPlay: (item: PlexItem) => void;
  /** The id of the item a play key is waiting on. */
  starting: string | null;
}

interface RowProps extends RowActions {
  item: PlexItem;
}

/**
 * A row: opens when it has contents or a page, and has a play key of its own
 * when it can be played.
 *
 * A season or a playlist is both, so like the music browser it gets both
 * targets — the row opens it, the key on the right plays it whole.
 */
function Row({ item, onOpen, onPlay, starting }: RowProps) {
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
      {item.playable ? (
        <Pressable
          class="browse-play p-sm"
          onPress={() => onPlay(item)}
          disabled={starting !== null}
          ariaLabel={`Play ${item.title}`}
        >
          {starting === item.id ? <span class="spinner plex-spinner" /> : <Icon name="play" size="1.1rem" />}
        </Pressable>
      ) : null}
    </div>
  );
}

/**
 * A poster: on the front page's shelves, in an opened library, and under a
 * film as its trailers.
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

function boxOf(el: Element | null | undefined): Box | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 ? { left: r.left, top: r.top, width: r.width, height: r.height } : null;
}

/* ── A title's page ─────────────────────────────────────────────────────── */

/** The kinds Plex keeps a full record of: a cast, ratings, files. */
const DETAILED = new Set<PlexKind>(['movie', 'show', 'season', 'episode']);

/**
 * One title, with the screen to itself.
 *
 * Laid out like the Ambient Home screen: the title low on the left, what you
 * can do about it in a column of glass on the right. The poster is the thing
 * that was pressed, grown; the wide art goes behind the whole panel, in place
 * of the landscape, so the dock and the glass do not change and it still
 * reads as the same panel looking at something else.
 *
 * The page is drawn at once from the row it was opened from and filled in
 * when Plex answers with the rest (`details`) — the ratings, who is in it,
 * which files there are — so nothing waits on a second request to appear.
 *
 * The growing is a FLIP: the poster is laid out where it ends up, moved back
 * with a transform to where the card was, and released. Only `transform` and
 * `opacity` ever animate (docs/ROOMOS.md §2), and with motion turned down in
 * the config the durations collapse and it simply appears.
 */
function TitlePage({
  item: opened,
  from,
  covered = false,
  onBack,
  onOpen,
  onPlay,
  onPick,
  starting,
  onChanged,
  children,
}: {
  item: PlexItem;
  from: Box | null;
  /** Another page is open over this one. */
  covered?: boolean;
  onBack: () => void;
  onOpen: RowActions['onOpen'];
  onPlay: RowActions['onPlay'];
  onPick: RowActions['onPick'];
  starting: string | null;
  /** Something about it was changed on the server; whatever lists it is stale. */
  onChanged: () => void;
  /** What is in it, for a show or a season. Left out, the column is where to play it. */
  children?: ComponentChildren;
}) {
  const poster = useRef<HTMLDivElement>(null);
  const ambient = prefs.value.look === 'ambient';
  const [details, setDetails] = useState<PlexDetails | null>(null);
  const [marking, setMarking] = useState(false);
  const [watchedNow, setWatchedNow] = useState<boolean | null>(null);
  // What Plex said last wins over the row: the row was read when the list was.
  const item = details?.item ?? opened;
  const watched = watchedNow ?? item.watched ?? null;
  const progress = !watchedNow && item.resume && item.duration ? Math.min(1, item.resume / item.duration) : 0;

  // Behind the whole panel while this page is open, and whatever was there
  // before once it is not: an episode opened from its season's page hands
  // the picture back to the season.
  useEffect(() => {
    const before = stageArt.peek();
    stageArt.value = opened.backdrop;
    return () => {
      stageArt.value = before;
    };
  }, [opened.backdrop]);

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

  useEffect(() => {
    if (!DETAILED.has(opened.kind)) return;
    let stale = false;
    plex({ kind: 'details', id: opened.id })
      .then((r) => {
        if (!stale && r.kind === 'details') setDetails(r.details);
      })
      // The page stands without them: it is still the title, and still playable.
      .catch(() => undefined);
    return () => {
      stale = true;
    };
  }, [opened.id]);

  /*
   * Put the same page on the television, when somebody is sitting in front
   * of it with Plex open and nothing on: the panel becomes the way to browse
   * and the big screen shows what is being looked at. Asked once per page,
   * and only of a player the backend says is ready and idle — it never wakes
   * a television to show it a film somebody is only reading about.
   */
  useEffect(() => {
    if (!prefs.peek().plexShowOnTv || !DETAILED.has(opened.kind)) return;
    const home = plexHome.peek();
    const player = home === null ? null : plexPlayersById.peek().get(home);
    if (!home || !player?.ready || player.playing) return;
    plex({ kind: 'show', id: opened.id, target: home }).catch(() => undefined);
  }, [opened.id]);

  const mark = (): void => {
    if (marking || watched === null) return;
    markActivity();
    const next = !watched;
    setMarking(true);
    plex({ kind: 'mark', id: item.id, watched: next })
      .then(() => {
        setWatchedNow(next);
        onChanged();
      })
      .catch((err: unknown) => showToast(err instanceof Error ? err.message : 'Plex did not take that', 'error'))
      .finally(() => setMarking(false));
  };

  const facts = [item.subtitle ?? KIND_LABEL[item.kind], ...(details?.facts ?? [])];
  if (progress > 0 && item.resume && item.duration) facts.push(`${formatDuration(item.duration - item.resume)} left`);
  else if (watched && SINGLE.has(item.kind)) facts.push('Watched');

  const credits: string[] = [];
  if (details?.directors.length) credits.push(`Directed by ${details.directors.join(', ')}`);
  if (details?.genres.length) credits.push(details.genres.join(', '));

  const next = details?.next ?? null;
  const home = plexHome.value;
  const whole = SINGLE.has(item.kind) ? 'Mark' : 'Mark all';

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
          {details && (details.badges.length || details.ratings.length) ? (
            <p class="plex-page-badges">
              {details.badges.map((badge) => <span key={badge} class="plex-badge">{badge}</span>)}
              {details.ratings.map((rating) => (
                <span key={rating.source} class="plex-rating">
                  {rating.source} <strong>{rating.value}</strong>
                </span>
              ))}
            </p>
          ) : null}
          {details?.tagline ? <p class="plex-page-tagline truncate">{details.tagline}</p> : null}
          {item.summary ? <p class="plex-page-summary">{item.summary}</p> : null}
          {credits.length ? <p class="plex-page-credits truncate">{credits.join(' · ')}</p> : null}

          {children ? (
            <div class="plex-page-action">
              {next ? (
                <Pressable
                  class="plex-play-all"
                  onPress={() => onPlay(next)}
                  disabled={starting !== null}
                  ariaLabel={`${next.resume !== null ? 'Resume' : 'Play'} ${next.title}`}
                >
                  {starting === next.id ? <span class="spinner plex-spinner" /> : <Icon name="play" size="1rem" />}
                  <span class="truncate">
                    {next.resume !== null ? 'Resume' : 'Play'} {next.subtitle?.split(' · ').pop() ?? next.title}
                  </span>
                </Pressable>
              ) : item.playable ? (
                <Pressable
                  class="plex-play-all"
                  onPress={() => onPlay(item)}
                  disabled={starting !== null}
                  ariaLabel={`Play all of ${item.title}`}
                >
                  {starting === item.id ? <span class="spinner plex-spinner" /> : <Icon name="play" size="1rem" />}
                  <span>Play all</span>
                </Pressable>
              ) : null}
              {next || item.playable ? (
                <Pressable
                  class="plex-page-more"
                  onPress={() => onPick(next ?? item)}
                  ariaLabel="Play somewhere else"
                >
                  <Icon name="tv" size="1.1rem" />
                  <span class="truncate">{home ? 'Elsewhere…' : 'Play on…'}</span>
                </Pressable>
              ) : null}
              {watched !== null ? (
                <Pressable class="plex-page-more" onPress={mark} disabled={marking} ariaLabel={`${whole} ${watched ? 'unwatched' : 'watched'}`}>
                  <Icon name="check" size="1.1rem" weight={2.2} />
                  <span class="truncate">{whole} {watched ? 'unwatched' : 'watched'}</span>
                </Pressable>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      <div class="plex-page-side">
        {children ?? (
          <div class="plex-page-list scroll">
            <PlayTargets item={item} details={details} />
            {watched !== null ? (
              <Pressable class="play-option plex-mark" onPress={mark} disabled={marking} ariaLabel={`Mark ${watched ? 'unwatched' : 'watched'}`}>
                <Icon name="check" size="1.3rem" weight={2.2} />
                <span>Mark {watched ? 'unwatched' : 'watched'}</span>
              </Pressable>
            ) : null}
            {details?.cast.length ? (
              <>
                <div class="sheet-section-label">Cast</div>
                <div class="plex-shelf plex-cast">
                  {details.cast.map((person) => (
                    <div key={`${person.name}:${person.role ?? ''}`} class="plex-person">
                      <Artwork src={person.art} icon="people" />
                      <span class="plex-person-name truncate">{person.name}</span>
                      {person.role ? <span class="plex-person-role truncate">{person.role}</span> : null}
                    </div>
                  ))}
                </div>
              </>
            ) : null}
            {details?.extras.length ? (
              <>
                <div class="sheet-section-label">Trailers and extras</div>
                <div class="plex-shelf plex-extras">
                  {details.extras.map((extra) => (
                    <Card
                      key={extra.id}
                      item={extra}
                      onOpen={(clip) => onPick(clip)}
                      onPick={onPick}
                      onPlay={onPlay}
                      starting={starting}
                    />
                  ))}
                </div>
              </>
            ) : null}
          </div>
        )}
      </div>
    </section>
  );
}

/* ── Choosing where ─────────────────────────────────────────────────────── */

/**
 * "Play on…": every place this could go, this panel's room first.
 *
 * For anything played from somewhere that has no page of its own to put the
 * places on — a trailer, "Elsewhere…" on a show.
 */
function PlayOn({ item, onClose }: { item: PlexItem; onClose: () => void }) {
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
          <PlayTargets item={item} details={null} onBusy={setBusy} onPlayed={onClose} />
        </div>
      </div>
    </div>
  );
}

type Choice = 'version' | 'audio' | 'subtitles';

const CHOICE_LABEL: Record<Choice, string> = { version: 'Version', audio: 'Audio', subtitles: 'Subtitles' };

/**
 * Where to start, which file and which sound, and the places to play it. The
 * whole of the "Play on" sheet, and the top of the column on a film's or an
 * episode's own page.
 *
 * This room is a button of its own, there before the list of players has
 * been asked for: the answer to "where" is known for it already. An Apple TV
 * that is asleep or showing another app is still offered — waking it and
 * opening Plex is part of playing there — so the wait after a tap can be
 * several seconds, and the button says so while it happens rather than
 * leaving a tap that seems to have done nothing.
 *
 * The choices are only there when there is one to make, and are sent only
 * when one was made: left alone, what plays is what Plex would have played.
 */
function PlayTargets({
  item,
  details,
  onBusy,
  onPlayed,
}: {
  item: PlexItem;
  /** The title's full record, when the page has it. Null in the sheet. */
  details: PlexDetails | null;
  onBusy?: (busy: boolean) => void;
  onPlayed?: () => void;
}) {
  const [targets, setTargets] = useState<PlexTarget[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [resume, setResume] = useState(item.resume !== null);
  const [open, setOpen] = useState<Choice | null>(null);
  const [version, setVersion] = useState<number | null>(null);
  const [audio, setAudio] = useState<string | null>(null);
  const [subtitles, setSubtitles] = useState<string | null>(null);
  const home = plexHome.value;
  const homeName = plexTargetName(home);

  useEffect(() => {
    let stale = false;
    plex({ kind: 'targets' })
      .then((r) => {
        if (!stale && r.kind === 'targets') setTargets(r.targets);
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

  const play = (target: string, name: string): void => {
    if (busy) return;
    markActivity();
    mark(target);
    setError(null);
    plex({
      kind: 'play',
      id: item.id,
      target,
      resume,
      of: item.kind,
      ...(version !== null ? { version } : {}),
      ...(audio !== null ? { audio } : {}),
      ...(subtitles !== null ? { subtitles } : {}),
    })
      .then(() => {
        showToast(`Playing ${item.title} on ${name}`);
        mark(null);
        onPlayed?.();
      })
      .catch((err: unknown) => {
        mark(null);
        setError(err instanceof Error ? err.message : 'Could not start playback');
      });
  };

  const picked = (streams: PlexStream[], id: string | null): string | undefined =>
    (id !== null ? streams.find((stream) => stream.id === id) : streams.find((stream) => stream.selected))?.label;

  const choices: { key: Choice; value: string }[] = [];
  if (details && details.versions.length > 1) {
    choices.push({ key: 'version', value: details.versions.find((v) => v.index === (version ?? 0))?.label ?? 'Default' });
  }
  if (details && details.audio.length > 1) {
    choices.push({ key: 'audio', value: picked(details.audio, audio) ?? 'Default' });
  }
  if (details && details.subtitles.length > 1) {
    choices.push({ key: 'subtitles', value: picked(details.subtitles, subtitles) ?? 'None' });
  }

  // Only the places this panel has: a device switched off for it in Settings
  // is not somewhere it offers to play.
  const others = targets?.filter((target) => target.id !== home && plexTargetShown(target.id)) ?? null;
  const homeIsAppleTv = home?.startsWith('atv:') === true;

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

      {home && homeName ? (
        <Pressable
          class="play-option is-primary plex-play-here"
          onPress={() => play(home, homeName)}
          disabled={busy !== null && busy !== home}
          ariaLabel={`Play on ${homeName}`}
        >
          {busy === home ? <span class="spinner plex-spinner" /> : <Icon name="play" size="1.3rem" />}
          <span class="plex-target">
            <span class="truncate">Play on {homeName}</span>
            {busy === home ? <small class="truncate">{homeIsAppleTv ? 'Opening Plex…' : 'Starting…'}</small> : null}
          </span>
        </Pressable>
      ) : null}

      {choices.length ? (
        <div class="iina-pickers plex-choices">
          {choices.map((choice) => (
            <Pressable
              key={choice.key}
              class={open === choice.key ? 'iina-pick is-open' : 'iina-pick'}
              onPress={() => {
                markActivity();
                setOpen(open === choice.key ? null : choice.key);
              }}
              ariaLabel={CHOICE_LABEL[choice.key]}
              ariaPressed={open === choice.key}
            >
              <span class="iina-pick-label">{CHOICE_LABEL[choice.key]}</span>
              <span class="truncate">{choice.value}</span>
            </Pressable>
          ))}
        </div>
      ) : null}
      {details && open === 'version' ? (
        <OptionRow
          ariaLabel="Version"
          options={details.versions.map((v) => ({ value: String(v.index), label: v.label }))}
          value={String(version ?? 0)}
          onSelect={(value) => {
            setVersion(Number(value));
            // The other file has its own tracks; a choice made among this
            // one's would name a stream that is not in it.
            setAudio(null);
            setSubtitles(null);
            setOpen(null);
          }}
        />
      ) : null}
      {details && open === 'audio' ? (
        <OptionRow
          ariaLabel="Audio"
          options={details.audio.map((stream) => ({ value: stream.id, label: stream.label }))}
          value={audio ?? details.audio.find((stream) => stream.selected)?.id}
          onSelect={(value) => {
            setAudio(value);
            setOpen(null);
          }}
        />
      ) : null}
      {details && open === 'subtitles' ? (
        <OptionRow
          ariaLabel="Subtitles"
          options={details.subtitles.map((stream) => ({ value: stream.id, label: stream.label }))}
          value={subtitles ?? details.subtitles.find((stream) => stream.selected)?.id}
          onSelect={(value) => {
            setSubtitles(value);
            setOpen(null);
          }}
        />
      ) : null}

      {home && others?.length === 0 ? null : (
        <div class="sheet-section-label">{home ? 'Also play on' : 'Play on'}</div>
      )}
      {others === null && !error ? (
        <div class="browse-state"><div class="spinner" aria-label="Finding players" /></div>
      ) : null}
      {!home && others?.length === 0 ? (
        <p class="browse-note">
          Nothing to play on. Add an Apple TV under <code>controls.appleTvs</code>, mark a Mac
          under <code>controls.ssh</code> with <code>iina: true</code>, or open Plex on a player on
          this network.
        </p>
      ) : null}
      {others?.map((target) => (
        <Pressable
          key={target.id}
          class="play-option"
          onPress={() => play(target.id, target.name)}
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

/** One file: what has a place to resume from and can be watched or not. */
const SINGLE = new Set<PlexKind>(['movie', 'episode', 'clip', 'track']);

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
  collection: 'Collection',
  playlist: 'Playlist',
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
  collection: 'poster',
  playlist: 'poster',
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
  collection: 'grid',
  playlist: 'list',
};
