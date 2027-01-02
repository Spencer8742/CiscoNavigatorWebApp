import { useEffect, useRef, useState } from 'preact/hooks';
import { Artwork, artUrl } from '~/components/Artwork.tsx';
import { Icon } from '~/components/Icon.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { boxOf, useGrowFrom, useStageArt } from '~/components/titlePage.ts';
import type { Box } from '~/components/titlePage.ts';
import { seerr, zuno } from '~/net/socket.ts';
import {
  seerrChosenSeasons,
  seerrKey,
  seerrLine,
  seerrMark,
  seerrOpenSeasons,
  seerrRequestLabel,
} from '~/state/seerr.ts';
import { plexHome, plexTargetName } from '~/state/plex.ts';
import { markActivity, prefs, showToast } from '~/state/ui.ts';
import { zunoPlaysOn } from '~/state/zuno.ts';
import type { PlexItem, SeerrDetails, SeerrItem, SeerrState } from '@shared/protocol.ts';

/**
 * What is not in the library, under what is.
 *
 * A search of the Plex page asks Plex for what it has and, beside that,
 * Seerr for everything there is. The two are separate questions on purpose:
 * Plex answers from its own disk in a blink, Seerr from the internet when it
 * gets round to it, and the first must not wait for — or fail with — the
 * second. So the library's results are on screen at once and these shelves
 * arrive under them.
 *
 * Every title here says where it stands: in Plex, asked for, or neither. One
 * that is in Plex opens as Plex's own page, to be played. Anything else
 * opens a page to ask for it from (`RequestPage`).
 */

/** Where the titles asked for since a search was made now stand, by `seerrKey`. */
export type SeerrMarks = Record<string, SeerrState>;

export function SeerrShelves({ query, libraries, bare, marks, onOpen }: {
  query: string;
  /** The libraries this panel has, as its Plex search sends them. */
  libraries: string[] | null;
  /** The library had nothing for this search: these shelves are the whole answer. */
  bare: boolean;
  marks: SeerrMarks;
  onOpen: (item: SeerrItem, from: Box | null) => void;
}) {
  const [sections, setSections] = useState<{ title: string; items: SeerrItem[] }[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const shown = JSON.stringify(libraries);

  useEffect(() => {
    let stale = false;
    setSections(null);
    setError(null);
    if (query.length < 2) {
      setSections([]);
      return;
    }
    seerr({ kind: 'search', query, libraries })
      .then((r) => {
        if (!stale && r.kind === 'search') setSections(r.sections);
      })
      .catch((err: unknown) => {
        if (!stale) setError(err instanceof Error ? err.message : 'Seerr did not answer');
      });
    return () => {
      stale = true;
    };
  }, [query, shown, attempt]);

  const nothing = bare ? (
    <div class="browse-state">
      <Icon name="search" size="2rem" weight={1.6} />
      <p class="browse-state-title">
        {query.length < 2 ? 'Type at least two letters' : `Nothing found for “${query}”`}
      </p>
    </div>
  ) : null;

  // Said the way the library's own failure is, with the same way out: the
  // library's results, if there were any, are still on screen above it.
  if (error) {
    return (
      <div class="browse-state" role="status">
        <Icon name="alert" size="2rem" weight={1.6} />
        <p class="browse-state-title">Could not look beyond the library</p>
        <p class="browse-state-hint">{error}</p>
        <Pressable class="pager-btn" onPress={() => setAttempt((n) => n + 1)} ariaLabel="Ask Seerr again">
          <Icon name="refresh" size="1.1rem" />
          <span>Try again</span>
        </Pressable>
      </div>
    );
  }

  if (sections === null) return <p class="browse-note" role="status">Looking beyond the library…</p>;

  if (sections.length === 0) return nothing;

  return (
    <>
      {bare ? <p class="browse-note">Nothing in the library for “{query}”.</p> : null}
      {sections.map((section) => (
        <div key={section.title} class="plex-section is-shelf">
          <div class="group-section">{section.title}</div>
          <div class="plex-shelf">
            {section.items.map((item) => (
              <RequestCard key={seerrKey(item)} item={item} state={marks[seerrKey(item)] ?? item.state} onOpen={onOpen} />
            ))}
          </div>
        </div>
      ))}
    </>
  );
}

/**
 * A poster for something Seerr found, with where it stands written across
 * its foot. One nobody has is marked with a plus instead: the thing to do
 * about it is to ask.
 */
function RequestCard({ item, state, onOpen }: {
  item: SeerrItem;
  state: SeerrState;
  onOpen: (item: SeerrItem, from: Box | null) => void;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const mark = seerrMark(state);
  return (
    <Pressable
      class="plex-card is-poster"
      onPress={() => onOpen({ ...item, state }, boxOf(ref.current))}
      ariaLabel={`${item.title}${item.year ? `, ${item.year}` : ''}. ${mark ?? 'Not in Plex. Request it'}`}
    >
      <span class="plex-poster" ref={ref}>
        <Artwork src={item.art} icon={item.media === 'movie' ? 'film' : 'tv'} />
        {mark ? (
          <span class="plex-pill truncate" data-state={state}>{mark}</span>
        ) : (
          <span class="plex-poster-badge"><Icon name="plus" size="0.95rem" weight={2.6} /></span>
        )}
      </span>
      <span class="plex-card-title truncate">{item.title}</span>
      <span class="plex-card-sub truncate">{item.year ?? (item.media === 'movie' ? 'Movie' : 'TV show')}</span>
    </Pressable>
  );
}

/* ── A title to ask for ─────────────────────────────────────────────────── */

/**
 * One title Seerr knows, with the screen to itself: what it is on the left,
 * and on the right where it stands and the key that asks for it.
 *
 * The same page a title in the library has (PlexBrowser.tsx `TitlePage`) —
 * the same layout, the poster grown out of the card, the art behind the
 * panel — so that finding something that is not there feels like finding
 * something that is, with a different thing to press.
 *
 * A film is asked for whole. A show is asked for by season, and somebody
 * has to say which: nothing is picked to begin with, so the key reads
 * "Choose seasons" until one is. All of a long show is a lot to fetch, and
 * should be a decision, not what a single press does.
 *
 * On a panel that plays in Zuno, the title can also be put on the
 * television: Zuno opens a film's or a show's own page from its TMDB id,
 * which is the id Seerr knows it by, whether or not the library has it. It
 * goes to this panel's room (state/plex.ts `plexHome`), when that is an
 * Apple TV.
 */
export function RequestPage({ item: opened, from, libraries, onBack, onPlex, onRequested }: {
  item: SeerrItem;
  from: Box | null;
  libraries: string[] | null;
  onBack: () => void;
  /** Open what the library has of it, as Plex's own page. */
  onPlex: (item: PlexItem) => void;
  /** It was asked for: whatever lists it should say so. */
  onRequested: (item: SeerrItem, state: SeerrState) => void;
}) {
  const poster = useRef<HTMLDivElement>(null);
  const ambient = prefs.value.look === 'ambient';
  const [details, setDetails] = useState<SeerrDetails | null>(null);
  /** Seerr would not say more about it. The page stands, but a show cannot be asked for without its seasons. */
  const [unread, setUnread] = useState(false);
  const [attempt, setAttempt] = useState(0);
  /** Null until somebody picks: see `seerrChosenSeasons` for what that means. */
  const [picked, setPicked] = useState<number[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The Show in Zuno key is waiting for the Apple TV to take the link. */
  const [showing, setShowing] = useState(false);
  const item = details?.item ?? opened;
  const show = item.media === 'tv';
  const home = plexHome.value;
  const tv = home !== null && zunoPlaysOn(home) ? home : null;
  const tvName = plexTargetName(tv) ?? 'the Apple TV';

  useStageArt(opened.backdrop);
  useGrowFrom(poster, from);

  useEffect(() => {
    let stale = false;
    setUnread(false);
    seerr({ kind: 'details', id: opened.id, media: opened.media, libraries })
      .then((r) => {
        if (!stale && r.kind === 'details') setDetails(r.details);
      })
      .catch(() => {
        if (!stale) setUnread(true);
      });
    return () => {
      stale = true;
    };
  }, [opened.id, opened.media, attempt]);

  const seasons = details?.seasons ?? [];
  const open = seerrOpenSeasons(seasons);
  const chosen = seerrChosenSeasons(seasons, picked);
  // A show is only ever asked for by the seasons somebody chose, so one
  // whose seasons are not known has no key: there is nothing to choose.
  const askable = show ? open.length > 0 : item.state === 'none';
  const waiting = show && details === null && !unread;
  const every = open.length > 0 && chosen.length === open.length;

  const toggle = (number: number): void => {
    markActivity();
    setPicked(chosen.includes(number) ? chosen.filter((n) => n !== number) : [...chosen, number]);
  };

  const request = (): void => {
    if (busy || !askable || (show && chosen.length === 0)) return;
    markActivity();
    setBusy(true);
    setError(null);
    seerr({
      kind: 'request',
      id: item.id,
      media: item.media,
      ...(show ? { seasons: chosen } : {}),
      libraries,
    })
      .then((r) => {
        if (r.kind !== 'requested') return;
        const now = r.details?.item.state ?? r.state;
        if (r.details) setDetails(r.details);
        else if (details) setDetails({ ...details, item: { ...details.item, state: now } });
        else setDetails({ item: { ...opened, state: now }, tagline: null, facts: [], ratings: [], genres: [], seasons: [] });
        // What was left out was left out on purpose: it is not picked for them now.
        setPicked([]);
        onRequested(item, now);
        showToast(r.state === 'pending' ? `${item.title} is waiting for approval` : `${item.title} requested`);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Seerr did not take the request'))
      .finally(() => setBusy(false));
  };

  const showInZuno = (): void => {
    if (showing || tv === null) return;
    markActivity();
    setShowing(true);
    // Said as a play's failure is: a toast, not the line under the request,
    // which is about the request.
    zuno({ kind: 'tmdb', id: item.id, media: item.media, target: tv })
      // "Sent": the Apple TV took a link, and what Zuno made of it is on the television.
      .then(() => showToast(`Sent to Zuno on ${tvName}`))
      .catch((err: unknown) => showToast(err instanceof Error ? err.message : 'Could not show it in Zuno', 'error'))
      .finally(() => setShowing(false));
  };

  const facts = [item.year ? String(item.year) : null, show ? 'TV show' : 'Movie', ...(details?.facts ?? [])]
    .filter((fact): fact is string => fact !== null);
  // In Plex, but nowhere this panel may open: say why there is nothing to press.
  const hidden = item.plex === null && libraries !== null && (item.state === 'available' || item.state === 'partial');

  return (
    <section class="plex-page" aria-label={item.title}>
      {!ambient && item.backdrop ? (
        <div class="plex-page-art" aria-hidden="true">
          <img src={artUrl(item.backdrop)} alt="" decoding="async" />
        </div>
      ) : null}

      <Pressable class="plex-page-back" onPress={onBack} ariaLabel="Back">
        <Icon name="chevronLeft" size="1.5rem" weight={2.2} />
      </Pressable>

      <div class="plex-page-lead">
        <div class="plex-page-poster" ref={poster}>
          <Artwork src={item.art} icon={show ? 'tv' : 'film'} iconSize="2.5rem" />
        </div>
        <div class="plex-page-words">
          <h1 class="plex-page-title">{item.title}</h1>
          <p class="plex-page-facts truncate">{facts.join(' · ')}</p>
          {details?.ratings.length ? (
            <p class="plex-page-badges">
              {details.ratings.map((rating) => (
                <span key={rating.source} class="plex-rating">
                  {rating.source} <strong>{rating.value}</strong>
                </span>
              ))}
            </p>
          ) : null}
          {details?.tagline ? <p class="plex-page-tagline truncate">{details.tagline}</p> : null}
          {item.summary ? <p class="plex-page-summary">{item.summary}</p> : null}
          {details?.genres.length ? <p class="plex-page-credits truncate">{details.genres.join(', ')}</p> : null}
        </div>
      </div>

      <div class="plex-page-side">
        <div class="plex-page-list scroll">
          {askable ? (
            <Pressable
              class="play-option is-primary plex-play-here"
              onPress={request}
              disabled={busy || (show && chosen.length === 0)}
              ariaLabel={show ? seerrRequestLabel(seasons, chosen) : `Request ${item.title}`}
            >
              {busy ? <span class="spinner plex-spinner" /> : <Icon name="plus" size="1.3rem" weight={2.2} />}
              <span class="truncate">
                {busy ? 'Requesting…' : show ? seerrRequestLabel(seasons, chosen) : 'Request'}
              </span>
            </Pressable>
          ) : null}

          {show && unread ? (
            <Pressable class="play-option" onPress={() => setAttempt((n) => n + 1)} ariaLabel="Ask Seerr for the seasons again">
              <Icon name="refresh" size="1.3rem" />
              <span class="truncate">Try again</span>
            </Pressable>
          ) : null}

          {item.plex ? (
            <Pressable
              class="play-option"
              onPress={() => onPlex(item.plex as PlexItem)}
              ariaLabel={`Open ${item.title} in Plex`}
            >
              <Icon name="play" size="1.3rem" />
              <span class="truncate">{item.state === 'available' ? 'Open in Plex' : 'Open what is in Plex'}</span>
            </Pressable>
          ) : null}

          {tv !== null ? (
            <Pressable
              class="play-option"
              onPress={showInZuno}
              disabled={showing}
              ariaLabel={`Show ${item.title} in Zuno on ${tvName}`}
            >
              {showing ? <span class="spinner plex-spinner" /> : <Icon name="tv" size="1.3rem" />}
              <span class="plex-target">
                <span class="truncate">Show in Zuno</span>
                <small class="truncate">{showing ? 'Opening Zuno…' : tvName}</small>
              </span>
            </Pressable>
          ) : null}

          {/* Where it stands, and under that each season: one list, so a
              show reads top to bottom as "this much is here, this much is
              coming, this much you could ask for". */}
          <div class="rows">
            <div class="rows-row">
              <span class="rows-key">{show ? 'This show' : 'This film'}</span>
              <span class="rows-val" data-tone={TONE[item.state]}>
                {waiting ? 'Asking Seerr…' : seerrLine(item.state)}
              </span>
            </div>
            {hidden ? (
              <div class="rows-row">
                <span class="rows-key">It is in a library this panel does not show.</span>
              </div>
            ) : null}
            {show && unread ? (
              <div class="rows-row">
                <span class="rows-key">Seerr did not list its seasons, so there is nothing to choose yet.</span>
              </div>
            ) : null}
            {show && details !== null && seasons.length === 0 && item.state === 'none' ? (
              <div class="rows-row">
                <span class="rows-key">It has no seasons to request yet.</span>
              </div>
            ) : null}
            {/* The long way round is one press: every season still to be
                had, or none of them. Still a choice somebody made. */}
            {open.length > 1 ? (
              <Pressable
                as="div"
                class="rows-row"
                onPress={() => {
                  markActivity();
                  setPicked(every ? [] : open);
                }}
                disabled={busy}
                ariaLabel={every ? 'Clear the seasons chosen' : `Select all ${open.length} seasons`}
              >
                <span class="rows-key">{chosen.length === 0 ? 'Choose seasons' : `${chosen.length} of ${open.length} chosen`}</span>
                <span class="browse-filter">{every ? 'Clear' : 'Select all'}</span>
              </Pressable>
            ) : null}
            {seasons.map((season) => {
              const episodes = `${season.episodes} episode${season.episodes === 1 ? '' : 's'}`;
              if (season.state !== 'none') {
                return (
                  <div key={season.number} class="rows-row">
                    <span class="rows-key truncate">{season.title}</span>
                    <span class="rows-val" data-tone={TONE[season.state]}>{seerrMark(season.state)}</span>
                  </div>
                );
              }
              // Still to be had: the whole row is the key, and the chip at
              // its end says whether this season has been picked.
              const on = chosen.includes(season.number);
              return (
                <Pressable
                  key={season.number}
                  as="div"
                  class="rows-row"
                  onPress={() => toggle(season.number)}
                  disabled={busy}
                  ariaPressed={on}
                  ariaLabel={`${season.title}, ${episodes}. ${on ? 'Selected' : 'Not selected'}`}
                >
                  <span class="rows-key truncate">{season.title} · {episodes}</span>
                  <span class={on ? 'browse-filter is-active' : 'browse-filter'}>
                    {on ? <Icon name="check" size="0.9rem" weight={2.4} /> : null}
                    {on ? 'Selected' : 'Select'}
                  </span>
                </Pressable>
              );
            })}
          </div>

          {error ? <p class="apple-tv-error" role="alert">{error}</p> : null}
        </div>
      </div>
    </section>
  );
}

/** How a state is coloured where it is said in words: in Plex is good news, the rest is only news. */
const TONE: Record<SeerrState, string | undefined> = {
  available: 'ok',
  partial: 'ok',
  processing: undefined,
  pending: undefined,
  none: undefined,
};
