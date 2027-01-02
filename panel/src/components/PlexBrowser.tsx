import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Artwork, artUrl } from '~/components/Artwork.tsx';
import { Icon } from '~/components/Icon.tsx';
import { PlexActivity } from '~/components/PlexRemote.tsx';
import { RequestPage, SeerrShelves } from '~/components/PlexRequests.tsx';
import type { SeerrMarks } from '~/components/PlexRequests.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { OptionRow, Sheet, SheetSection, useSheetLayer } from '~/components/Sheet.tsx';
import { boxOf, useGrowFrom, useStageArt } from '~/components/titlePage.ts';
import type { Box } from '~/components/titlePage.ts';
import { isSetup } from '~/net/auth.ts';
import { plex, zuno } from '~/net/socket.ts';
import { formatDuration } from '~/lib/format.ts';
import { openPlexRemote, plexHome, plexPlayersById, plexTargetName, plexTargetShown } from '~/state/plex.ts';
import { seerrKey, seerrOn, seerrOpensPlex } from '~/state/seerr.ts';
import { markActivity, prefs, showToast } from '~/state/ui.ts';
import { openZunoRemote, zunoEnabled, zunoPlaysOn, zunoTakes } from '~/state/zuno.ts';
import { PLEX_PAGE, PLEX_QUERY_MAX } from '@shared/protocol.ts';
import type {
  PlexDetails,
  PlexFilter,
  PlexItem,
  PlexKind,
  PlexLetter,
  PlexRequest,
  PlexResult,
  PlexSort,
  PlexStream,
  PlexTarget,
  SeerrItem,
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
 * Once it has started the panel is its remote (`openPlexRemote`): whoever
 * pressed Play is about to want pause and the volume, not another film.
 *
 * The front page leads with the one thing most often wanted from it — carry
 * on with what was being watched — as a banner with a single key (`Hero`).
 *
 * A title opens into a page of its own (`TitlePage`): its poster grows out of
 * the card that was pressed, its wide art takes the place of whatever was
 * behind the screen, and what Plex knows about it — the cast, the ratings,
 * which file and which audio — is on the page beside the places to play it.
 * A library is still a list, with a row of filters over it.
 *
 * With a Seerr connected, a search also finds what the library does not have
 * (components/PlexRequests.tsx): shelves of everything there is under the
 * library's own results, each title marked with where it stands, and a page
 * to ask for it from.
 *
 * On a panel that plays in Zuno (`zunoPlays`, under Settings › Plex), Play
 * on an Apple TV starts the title in Zuno instead of in the Plex app
 * (state/zuno.ts `zunoPlaysOn`), and the remote that opens is Zuno's
 * (`openZunoRemote`). Everything else about this page is the same: it is
 * one library.
 */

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

/** Something Seerr found, opened over the search it was found in, to be asked for. */
interface Wanted {
  item: SeerrItem;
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
  const [wanted, setWanted] = useState<Wanted | null>(null);
  /** Where what has been asked for since the search was made now stands. */
  const [marks, setMarks] = useState<SeerrMarks>({});
  /** The row whose play key is waiting for its player to start. */
  const [starting, setStarting] = useState<string | null>(null);
  /** The front page's and a library's scrolling list; the letter rail stands beside it. */
  const scroller = useRef<HTMLDivElement>(null);
  const here = path[path.length - 1] ?? null;
  const offset = here?.offset ?? 0;

  // Which libraries this panel has. Sent with the question rather than
  // applied to the answer: what is from a library left off is taken out
  // before a shelf is cut to size, so the shelf is still full.
  const libraries = prefs.value.plexLibraries;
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
      ? { kind: 'search', query, libraries }
      : { kind: 'home', libraries };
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
   * Something Seerr found was pressed. What is all in Plex, somewhere this
   * panel shows, is opened as what it is there; anything else gets the page
   * that says where it stands and asks for it.
   */
  const want = (item: SeerrItem, from: Box | null): void => {
    if (seerrOpensPlex(item) && item.plex) {
      open(item.plex, from);
      return;
    }
    markActivity();
    setWanted({ item, from });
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
    if (zunoPlaysOn(home) && zunoTakes(item.kind)) {
      // Always `resume`: to Zuno, false is not "there is nowhere to resume
      // from" but "go back to the start once it is playing", and this key
      // never asked for that.
      zuno({ kind: 'play', id: item.id, target: home, resume: true })
        .then(() => {
          // "Sent", never "Playing": the Apple TV took a link, and what Zuno
          // made of it is only known from what is then seen to play.
          if (!openZunoRemote(home)) showToast(`Sent to Zuno on ${where}`);
        })
        .catch((err: unknown) => showToast(err instanceof Error ? err.message : 'Could not start playback', 'error'))
        .finally(() => setStarting(null));
      return;
    }
    plex({ kind: 'play', id: item.id, target: home, resume: item.resume !== null, of: item.kind })
      .then(() => {
        // The remote says what is playing and where; a toast as well would
        // be the same sentence twice.
        if (!openPlexRemote(home)) showToast(`Playing ${item.title} on ${where}`);
      })
      .catch((err: unknown) => showToast(err instanceof Error ? err.message : 'Could not start playback', 'error'))
      .finally(() => setStarting(null));
  };

  const rows: RowActions = { onOpen: open, onPick: pick, onPlay: playHere, starting };
  // The server's name heads its front page on a panel that shows what the
  // server is doing, and nowhere else: to whoever came to watch something it
  // is a hostname.
  const details = prefs.value.plexServerDetails;
  const links = !here && !query && result?.kind === 'home' ? result.libraries : [];
  const title = here ? here.title : query ? `“${query}”` : details && result?.kind === 'home' ? result.server : null;
  const covered = focus !== null || wanted !== null;
  // Whether this panel's search looks beyond the library too.
  const requests = seerrOn.value;
  // A season's episodes are told apart by their own frames; anywhere else an
  // episode is listed (a playlist), which show it is from matters as much.
  const inSeason = here?.of === 'season';
  // By title, a library has letters down its side to jump by.
  const lettered = here?.of === 'library' && !here.view && (here.filter.sort ?? 'title') === 'title';
  const total = result?.kind === 'list' ? result.total : null;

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
        result.items.map((item) =>
          item.kind === 'episode'
            ? <EpisodeRow key={item.id} item={item} inSeason={inSeason} {...rows} />
            : <Row key={item.id} item={item} {...rows} />,
        )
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
    sections.map((section) => (
      <div key={section.title} class="plex-section is-shelf">
        <div class="group-section">{section.title}</div>
        <div class="plex-shelf">
          {section.items.map((item) => <Card key={item.id} item={item} {...rows} />)}
        </div>
      </div>
    ));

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
        {/* Which ones, not which page: a jump to a letter lands part-way
            through what would have been a page. */}
        <span class="pager-count tnum">
          {offset + 1}–{offset + result.items.length} of {result.total}
        </span>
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
          {/* Search is beside the page's name, where it is on every page of
              the front and of its results: the row under it is then only
              ever a heading, and on a panel that shows no server's name the
              front page has no such row and the banner starts higher. */}
          <div
            class={covered ? 'screen-head plex-screen-head is-covered' : 'screen-head plex-screen-head'}
            aria-hidden={covered || undefined}
          >
            <h1 class="screen-title">Plex</h1>
            {here ? null : (
              <Search
                value={query}
                requests={requests}
                onSearch={(text) => {
                  markActivity();
                  setQuery(text);
                }}
              />
            )}
          </div>
          <div
            ref={scroller}
            class={`screen-body scroll${lettered ? ' has-letters' : ''}${covered ? ' is-covered' : ''}`}
            aria-hidden={covered || undefined}
          >
            <section class="plex">
              {here || query ? (
                <header class="plex-head">
                  <Pressable
                    class="sheet-back p-sm"
                    onPress={here ? back : () => setQuery('')}
                    ariaLabel={here ? 'Back' : 'Leave search'}
                  >
                    <Icon name="chevronLeft" size="1.4rem" weight={2.2} />
                  </Pressable>
                  <h2 class="plex-title truncate">{title ?? 'Plex'}</h2>
                </header>
              ) : title !== null || links.length ? (
                // The front page: the server's name, on a panel that shows
                // it, and beside it the way into each library. They were a
                // list at the foot of the page, under two shelves and below
                // the fold; "Movies" is the second thing anybody is here for.
                <header class="plex-head is-front">
                  {title !== null ? <h2 class="plex-title truncate">{title}</h2> : null}
                  {links.length ? (
                    <nav class="plex-links" aria-label="Libraries">
                      {links.map((library) => (
                        <Pressable
                          key={library.id}
                          class="plex-link"
                          onPress={() => open(library)}
                          ariaLabel={`Open ${library.title}`}
                        >
                          <Icon name={library.subtitle === 'TV Shows' ? 'tv' : 'film'} size="1.2rem" weight={1.8} />
                          <span class="truncate">{library.title}</span>
                        </Pressable>
                      ))}
                    </nav>
                  ) : null}
                </header>
              ) : null}

              {here?.of === 'library' ? (
                <LibraryTools crumb={here} onChange={(change) => tune({ ...change, offset: 0 })} />
              ) : null}

              <div class="plex-body">
                {state ??
                  (result?.kind === 'home' ? (
                    <>
                      {result.hero ? <Hero item={result.hero} {...rows} /> : null}
                      {shelves(withoutHero(result.sections, result.hero))}
                      {links.length === 0 ? (
                        <p class="browse-note">
                          {libraries === null
                            ? 'This Plex server has no movie or TV libraries.'
                            : 'This panel has every library switched off. Settings → Plex → Libraries chooses them.'}
                        </p>
                      ) : null}
                      {details ? <PlexActivity /> : null}
                    </>
                  ) : result?.kind === 'search' ? (
                    <>
                      {result.sections.length ? shelves(result.sections) : requests ? null : (
                        <div class="browse-state">
                          <Icon name="search" size="2rem" weight={1.6} />
                          <p class="browse-state-title">
                            {query.length < 2 ? 'Type at least two letters' : `Nothing found for “${query}”`}
                          </p>
                        </div>
                      )}
                      {/* What the library does not have, under what it does.
                          Asked separately, so the library's answer never
                          waits for Seerr's. */}
                      {requests ? (
                        <SeerrShelves
                          query={query}
                          libraries={libraries}
                          bare={result.sections.length === 0}
                          marks={marks}
                          onOpen={want}
                        />
                      ) : null}
                    </>
                  ) : list)}
              </div>

              {pager}
            </section>
          </div>
          {lettered && here && !covered ? (
            <Letters
              key={`${here.id}|${here.filter.unwatched === true}|${here.filter.genre ?? ''}`}
              crumb={here}
              scroller={scroller}
              offset={offset}
              total={total}
              onJump={(to) => tune({ offset: to })}
            />
          ) : null}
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

      {wanted && !focus ? (
        // Something that is not in the library, or not all of it: where it
        // stands, and the key that asks for it.
        <RequestPage
          key={seerrKey(wanted.item)}
          item={wanted.item}
          from={wanted.from}
          libraries={libraries}
          onBack={() => setWanted(null)}
          onPlex={(item) => {
            // Plex's page takes this one's place: back from there is back
            // to the search, which is where both were found.
            setWanted(null);
            open(item);
          }}
          onRequested={(item, state) => setMarks((m) => ({ ...m, [seerrKey(item)]: state }))}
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
function Search({ value, requests, onSearch }: {
  value: string;
  /** The search looks beyond the library too, for things to ask for. */
  requests: boolean;
  onSearch: (text: string) => void;
}) {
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
        placeholder={requests ? 'Search or request' : 'Search Plex'}
        aria-label={requests ? 'Search Plex, and everything that could be requested' : 'Search Plex'}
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

/**
 * An episode, in the list of its season: its own frame, its number and name,
 * how long it is, and a line of what happens.
 *
 * A season's rows used to carry the show's poster, every one the same, and
 * the show's name, every one the same; what tells episode four from episode
 * five is the picture and the sentence. Outside a season — a playlist of
 * episodes from several shows — the show is said as well.
 */
function EpisodeRow({ item, inSeason, onOpen, onPlay, starting }: RowProps & { inSeason: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const progress = item.resume && item.duration ? Math.min(1, item.resume / item.duration) : 0;
  const [show, number] = (item.subtitle ?? '').split(' · ');
  const episode = /\bE(\d+)$/.exec(number ?? '')?.[1];
  const facts: string[] = [];
  if (!inSeason && show) facts.push(show);
  if (!inSeason && number) facts.push(number);
  if (item.duration) facts.push(`${Math.max(1, Math.round(item.duration / 60))} min`);
  if (progress > 0 && item.resume && item.duration) facts.push(leftLabel(item.duration - item.resume));
  else if (item.watched) facts.push('Watched');

  return (
    <div class="browse-row plex-episode" ref={ref}>
      <Pressable
        as="div"
        class="browse-main"
        onPress={() => onOpen(item, boxOf(ref.current?.querySelector('.browse-cover')))}
        ariaLabel={`Open ${item.title}`}
      >
        <span class="plex-episode-still">
          <Artwork src={item.still ?? item.art} icon="tv" />
          {item.watched && !progress ? (
            <span class="plex-poster-badge"><Icon name="check" size="0.8rem" weight={2.6} /></span>
          ) : null}
          {progress > 0 ? (
            <span class="plex-progress"><span style={{ transform: `scaleX(${progress})` }} /></span>
          ) : null}
        </span>
        <div class="browse-meta">
          <div class="browse-name truncate">{inSeason && episode ? `${episode}. ${item.title}` : item.title}</div>
          <div class="browse-sub truncate">{facts.join(' · ')}</div>
          {item.summary ? <div class="plex-episode-summary">{item.summary}</div> : null}
        </div>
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

/** "42 min left", "1 h 5 min left": what remains of something part-watched, to the minute. */
function leftLabel(seconds: number): string {
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return `${minutes} min left`;
  const rest = minutes % 60;
  return rest ? `${Math.floor(minutes / 60)} h ${rest} min left` : `${minutes / 60} h left`;
}

/* ── The one to carry on with ───────────────────────────────────────────── */

/**
 * The front page without its hero said twice: the hero is the first poster
 * of the first shelf, so that shelf starts at its second — and goes
 * altogether when the hero was all it held.
 */
function withoutHero(
  sections: { title: string; items: PlexItem[] }[],
  hero: PlexItem | null,
): { title: string; items: PlexItem[] }[] {
  const first = sections[0];
  if (!hero || first?.items[0]?.id !== hero.id) return sections;
  const rest = first.items.slice(1);
  return rest.length ? [{ ...first, items: rest }, ...sections.slice(1)] : sections.slice(1);
}

/**
 * Carry on watching: the top of the front page, and one key.
 *
 * What somebody walks up to this page for, most evenings, is the next part
 * of the thing they were already watching. It was the first poster on the
 * first shelf, two presses from playing — open it, then Play. Here it is the
 * width of the page over the title's own wide picture, and Resume is one
 * press that starts it in this panel's room.
 *
 * The rest of the banner opens the title's page, as its poster did: that is
 * where "start over" and "play somewhere else" still are. The poster stays
 * in it because it is what the page grows out of (see `TitlePage`).
 *
 * Its words are light on dark in both themes: they sit on a photograph, and
 * the scrim under them is what makes that legible, not the theme.
 */
function Hero({ item, onOpen, onPlay, starting }: RowProps) {
  const poster = useRef<HTMLSpanElement>(null);
  const episode = item.kind === 'episode';
  const [show, ...rest] = (item.subtitle ?? '').split(' · ');
  // An episode is known by its show; its own name is the second line.
  const title = episode && show ? show : item.title;
  const line = episode ? [...rest, item.title].filter(Boolean).join(' · ') : item.subtitle;
  const resuming = item.resume !== null && item.duration !== null && item.duration > 0;
  const progress = resuming ? Math.min(1, (item.resume as number) / (item.duration as number)) : 0;
  const remaining = resuming
    ? leftLabel((item.duration as number) - (item.resume as number))
    : item.duration ? `${Math.max(1, Math.round(item.duration / 60))} min` : null;
  const verb = item.resume !== null ? 'Resume' : 'Play';
  const where = plexTargetName(plexHome.value);

  return (
    <div class="plex-hero">
      {item.backdrop ? (
        <img class="plex-hero-art" src={artUrl(item.backdrop)} alt="" decoding="async" draggable={false} />
      ) : null}
      <Pressable
        as="div"
        class="plex-hero-main"
        onPress={() => onOpen(item, boxOf(poster.current))}
        ariaLabel={`Open ${title}`}
      >
        <span class="plex-hero-poster" ref={poster}>
          <Artwork src={item.art} icon={KIND_ICON[item.kind]} iconSize="2rem" />
        </span>
        <span class="plex-hero-words">
          <span class="plex-hero-label">{item.resume !== null ? 'Continue watching' : 'Up next'}</span>
          <strong class="plex-hero-title">{title}</strong>
          {line ? <span class="plex-hero-line truncate">{line}</span> : null}
          {progress > 0 ? (
            <span class="plex-progress plex-hero-progress"><span style={{ transform: `scaleX(${progress})` }} /></span>
          ) : null}
        </span>
      </Pressable>
      <Pressable
        class="plex-hero-play"
        onPress={() => onPlay(item)}
        disabled={starting !== null}
        ariaLabel={`${verb} ${title}${where ? ` on ${where}` : ''}`}
      >
        {starting === item.id ? <span class="spinner plex-spinner" /> : <Icon name="play" size="1.5rem" />}
        <span class="plex-hero-play-text">
          <span>{starting === item.id ? 'Starting…' : verb}</span>
          {remaining ? <small class="tnum">{remaining}</small> : null}
        </span>
      </Pressable>
    </div>
  );
}

/* ── Jumping to a letter ────────────────────────────────────────────────── */

/**
 * The alphabet down the side of a library, to jump by.
 *
 * A library is shown a page at a time (docs/ROOMOS.md §2), which made the
 * letter W four presses of "More" away. Plex knows how many titles start
 * with each letter, so where W begins is a sum, and getting there is one
 * request for the page that starts at it.
 *
 * One touch surface rather than twenty-seven keys: letters stacked this
 * close are too small to aim at, so a finger put anywhere on the rail picks
 * the letter under it, a slide changes it, and lifting off goes there —
 * with the letter shown large beside the rail while the finger covers the
 * small one. Nothing is fetched until the finger lifts.
 *
 * The letters are asked for under the listing's own filter and shown only
 * when they add up to the listing's own count: if the two disagree about
 * how many titles there are, the offsets are for some other list, and no
 * rail is better than one that lands on the wrong letter.
 */
function Letters({ crumb, scroller, offset, total, onJump }: {
  crumb: Crumb;
  /** The list it stands beside, which it is as tall as. */
  scroller: { current: HTMLElement | null };
  /** Where the page being shown starts. */
  offset: number;
  /** How many titles the listing has, once it has said. */
  total: number | null;
  onJump: (offset: number) => void;
}) {
  const [letters, setLetters] = useState<{ letters: PlexLetter[]; total: number } | null>(null);
  const [held, setHeld] = useState<number | null>(null);
  const rail = useRef<HTMLDivElement>(null);
  const unwatched = crumb.filter.unwatched === true;
  const genre = crumb.filter.genre;

  useEffect(() => {
    let stale = false;
    plex({ kind: 'letters', id: crumb.id, filter: { ...(unwatched ? { unwatched } : {}), ...(genre ? { genre } : {}) } })
      .then((r) => {
        if (!stale && r.kind === 'letters') setLetters({ letters: r.letters, total: r.total });
      })
      // A library still pages without it.
      .catch(() => undefined);
    return () => {
      stale = true;
    };
  }, [crumb.id, unwatched, genre]);

  const list = letters?.letters ?? [];
  // Too few to jump between, or counted from a different list than the one
  // on screen. `total` null is the listing still loading: keep what there is.
  const usable = letters !== null && list.length >= 2 && (total === null || total === letters.total);

  // Beside the list and as tall as what can be seen of it, however that
  // changes: the row of rooms along the foot of the page comes and goes with
  // what is playing. It stands outside the list so that it does not scroll
  // away with it, which is why it has to be told where the list is.
  useLayoutEffect(() => {
    const el = rail.current;
    const beside = scroller.current;
    if (!el || !beside) return;
    const fit = (): void => {
      el.style.top = `${beside.offsetTop}px`;
      el.style.height = `${beside.clientHeight}px`;
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(fit);
    watch.observe(beside);
    return () => watch.disconnect();
  }, [usable]);

  if (!usable) return null;

  let current = 0;
  for (let i = 0; i < list.length; i++) if ((list[i] as PlexLetter).offset <= offset) current = i;

  const at = (clientY: number): number => {
    const box = rail.current?.getBoundingClientRect();
    if (!box || box.height <= 0) return current;
    return Math.max(0, Math.min(list.length - 1, Math.floor(((clientY - box.top) / box.height) * list.length)));
  };
  const jump = (index: number): void => {
    const to = list[index];
    if (to && to.offset !== offset) onJump(to.offset);
  };
  const shown = held ?? current;

  return (
    <div
      class="plex-letters"
      ref={rail}
      role="slider"
      tabIndex={0}
      aria-label="Jump to a letter"
      aria-orientation="vertical"
      aria-valuemin={0}
      aria-valuemax={list.length - 1}
      aria-valuenow={shown}
      aria-valuetext={list[shown]?.letter}
      data-held={held !== null ? '' : undefined}
      onPointerDown={(event) => {
        if (!event.isPrimary) return;
        markActivity();
        event.currentTarget.setPointerCapture(event.pointerId);
        setHeld(at(event.clientY));
      }}
      onPointerMove={(event) => {
        if (held === null) return;
        const next = at(event.clientY);
        if (next !== held) setHeld(next);
      }}
      onPointerUp={(event) => {
        if (held === null) return;
        const to = at(event.clientY);
        setHeld(null);
        jump(to);
      }}
      onPointerCancel={() => setHeld(null)}
      onKeyDown={(event) => {
        const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
        if (!step) return;
        event.preventDefault();
        markActivity();
        jump(Math.max(0, Math.min(list.length - 1, current + step)));
      }}
    >
      {list.map((entry, index) => (
        <span
          key={entry.letter}
          class={index === shown ? 'plex-letter is-current' : 'plex-letter'}
          aria-hidden="true"
        >
          {entry.letter}
        </span>
      ))}
      {held !== null ? (
        <span
          class="plex-letter-bubble"
          aria-hidden="true"
          style={{ top: `${((held + 0.5) / list.length) * 100}%` }}
        >
          {list[held]?.letter}
        </span>
      ) : null}
    </div>
  );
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

  // The wide art behind the whole panel, and the poster grown out of the
  // card that was pressed. See components/titlePage.ts.
  useStageArt(opened.backdrop);
  useGrowFrom(poster, from);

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
    // Never from a browser setting the panel up: looking through the library
    // at a desk must not put a film on the television in the room.
    if (isSetup() || !prefs.peek().plexShowOnTv || !DETAILED.has(opened.kind)) return;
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

      {/* A season's list is episodes, each with a frame and a sentence: it
          gets more of the page than a list of names does. */}
      <div class={item.kind === 'season' ? 'plex-page-side is-episodes' : 'plex-page-side'}>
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
  const layer = useSheetLayer();
  return (
    <div class="sheet-layer is-nested" ref={layer} onPointerDown={() => markActivity()}>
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
 *
 * Where Zuno is switched on, an Apple TV has two apps this could start in,
 * and which one a key means is `inZuno`: Zuno's, for a panel that plays in
 * Zuno (`zunoPlays`) and a kind of title Zuno is sent; Plex's
 * otherwise. Whichever this room's key is, the other app is the first thing
 * under it, so that neither is ever further than one press away. Zuno is
 * sent no Version: it picks the copy itself (its Settings → Playback →
 * Preferred Version), so while this room's key is Zuno's that choice is not
 * offered.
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
  /** Whether a play key for this target is Zuno's rather than Plex's. */
  const inZuno = (target: string): boolean => zunoPlaysOn(target) && zunoTakes(item.kind);
  const homeInZuno = home !== null && inZuno(home);
  // The other app on this room's Apple TV, as a key of its own: Zuno where
  // this room's key is Plex's, Plex where it is Zuno's. Whatever the setting
  // says, while Zuno is switched on. Busy is kept by key rather than by
  // target, because the two keys are one target.
  const otherApp =
    zunoEnabled.value && home !== null && homeName !== null && home.startsWith('atv:') && zunoTakes(item.kind)
      ? { key: `other:${home}`, target: home, name: homeName, zuno: !homeInZuno }
      : null;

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

  const play = (target: string, name: string, viaZuno = inZuno(target), key = target): void => {
    if (busy) return;
    markActivity();
    mark(key);
    setError(null);
    if (viaZuno) {
      zuno({
        kind: 'play',
        id: item.id,
        target,
        // Not `resume` as Plex is sent it. To Zuno, false is "go back to the
        // start once it is playing", so it is false only when Start over was
        // chosen on a title that has somewhere to start over from.
        resume: item.resume === null || resume,
        ...(audio !== null ? { audio } : {}),
        ...(subtitles !== null ? { subtitles } : {}),
      })
        .then(() => {
          // The sheet that opens is Zuno's remote, as it is Plex's for the
          // Plex app; "sent" is all that is known where the panel stays put.
          if (!openZunoRemote(target)) showToast(`Sent to Zuno on ${name}`);
          mark(null);
          onPlayed?.();
        })
        .catch((err: unknown) => {
          mark(null);
          setError(err instanceof Error ? err.message : 'Could not start playback');
        });
      return;
    }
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
        // On a player this panel shows, the panel is now its remote, and the
        // remote says all of this; anywhere else it is said in passing.
        if (!openPlexRemote(target)) showToast(`Playing ${item.title} on ${name}`);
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
  if (details && details.versions.length > 1 && !homeInZuno) {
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
          ariaLabel={homeInZuno ? `Play in Zuno on ${homeName}` : `Play on ${homeName}`}
        >
          {busy === home ? <span class="spinner plex-spinner" /> : <Icon name="play" size="1.3rem" />}
          <span class="plex-target">
            <span class="truncate">Play on {homeName}</span>
            {homeInZuno ? (
              // Said before it is pressed, too: this key is not the app the
              // page is named after.
              <small class="truncate">{busy === home ? 'Opening Zuno…' : 'In Zuno'}</small>
            ) : busy === home ? (
              <small class="truncate">{homeIsAppleTv ? 'Opening Plex…' : 'Starting…'}</small>
            ) : null}
          </span>
        </Pressable>
      ) : null}

      {choices.length ? (
        <div class="remote-pickers plex-choices">
          {choices.map((choice) => (
            <Pressable
              key={choice.key}
              class={open === choice.key ? 'remote-pick is-open' : 'remote-pick'}
              onPress={() => {
                markActivity();
                setOpen(open === choice.key ? null : choice.key);
              }}
              ariaLabel={CHOICE_LABEL[choice.key]}
              ariaPressed={open === choice.key}
            >
              <span class="remote-pick-label">{CHOICE_LABEL[choice.key]}</span>
              <span class="truncate">{choice.value}</span>
            </Pressable>
          ))}
        </div>
      ) : null}
      {details && open === 'version' && !homeInZuno ? (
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

      {home && others?.length === 0 && !otherApp ? null : (
        <div class="sheet-section-label">{home ? 'Also play on' : 'Play on'}</div>
      )}
      {otherApp ? (
        <Pressable
          class="play-option"
          onPress={() => play(otherApp.target, otherApp.name, otherApp.zuno, otherApp.key)}
          disabled={busy !== null && busy !== otherApp.key}
          ariaLabel={`Play in ${otherApp.zuno ? 'Zuno' : 'Plex'} on ${otherApp.name}`}
        >
          {busy === otherApp.key ? <span class="spinner plex-spinner" /> : <Icon name="tv" size="1.3rem" />}
          <span class="plex-target">
            <span class="truncate">Play in {otherApp.zuno ? 'Zuno' : 'Plex'}</span>
            <small class="truncate">
              {busy === otherApp.key ? (otherApp.zuno ? 'Opening Zuno…' : 'Opening Plex…') : otherApp.name}
            </small>
          </span>
        </Pressable>
      ) : null}
      {others === null && !error ? (
        <div class="browse-state"><div class="spinner" aria-label="Finding players" /></div>
      ) : null}
      {!home && others?.length === 0 ? (
        <p class="browse-note">
          Nothing to play on. Add an Apple TV under Settings › Devices, or open Plex on a player
          on this network — Plex HTPC on a computer, with Advertise as player on.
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
              {inZuno(target.id)
                ? busy === target.id ? 'Opening Zuno…' : `${target.product} · Zuno`
                : busy === target.id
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
