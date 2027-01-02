import { useEffect, useRef, useState } from 'preact/hooks';
import { Artwork } from '~/components/Artwork.tsx';
import { Icon } from '~/components/Icon.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { SettingsSection } from '~/components/SettingsSection.tsx';
import { Sheet, SheetSection } from '~/components/Sheet.tsx';
import { ZunoKey } from '~/components/ZunoKey.tsx';
import {
  zunoAsk,
  zunoKept,
  zunoKeyName,
  zunoQuery,
  zunoSearch,
  zunoSearched,
  zunoShelves,
  zunoShelvesKey,
  zunoShelvesWanted,
} from '~/components/zunoPage.ts';
import { plex, setPref } from '~/net/socket.ts';
import { markActivity, prefs, showToast } from '~/state/ui.ts';
import { ZUNO_QUERY_MAX, type PlexItem, type ZunoWay } from '@shared/protocol.ts';

/**
 * Play something: the library, as somewhere to start a title in Zuno from.
 *
 * It is the Plex server's library, asked the way the Plex page asks it —
 * the same front page, the same search, the libraries this panel has — and
 * it is not a second Plex page. There is no drilling down and no title page:
 * a row of what was being watched and a row of what is new, a search, and
 * pressing a poster offers to play it. Anything more is one page along.
 *
 * What the library answered is kept outside the component (zunoPage.ts), so
 * that coming back to the page does not ask again for what is still there.
 */

/** The question most recently put to the library, so an answer that arrives late is not kept over a later one. */
let asked = '';

export function ZunoLibrary({ target, name }: { target: string; name: string }) {
  // Sent with the question, as the Plex page sends it: a panel that left a
  // library off does not find its titles here either.
  const libraries = prefs.value.plexLibraries;
  const query = zunoSearched.value;
  const key = zunoShelvesKey(query, libraries);
  const store = query ? zunoKept.search : zunoKept.home;
  const kept = store.value?.key === key ? store.value : null;
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [picked, setPicked] = useState<PlexItem | null>(null);
  // The Apple TV the page is on now, for a reply that comes back to find it on another.
  const on = useRef(target);
  on.current = target;
  const input = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    // Nothing to ask is nothing failed, either. What the last question left
    // behind is not this one's: without this, leaving a search that failed
    // kept its "Ask Plex again" under shelves that had loaded, and the key
    // did nothing, there being nothing to ask again.
    if (!zunoShelvesWanted(store.peek(), key)) {
      setFailed(false);
      setLoading(false);
      return;
    }
    let gone = false;
    asked = key;
    setLoading(true);
    setFailed(false);
    plex(query ? { kind: 'search', query, libraries } : { kind: 'home', libraries })
      .then((result) => {
        // Kept even when the page has been left meanwhile: it is the answer,
        // and the next visit asks the same thing. Not when something else
        // has been asked since.
        if (asked === key && (result.kind === 'home' || result.kind === 'search')) {
          store.value = { key, at: Date.now(), shelves: zunoShelves(result.sections) };
        }
      })
      .catch((err: unknown) => {
        if (gone) return;
        setFailed(true);
        showToast(err instanceof Error ? err.message : 'Could not load Plex', 'error');
      })
      .finally(() => {
        if (!gone) setLoading(false);
      });
    return () => {
      gone = true;
    };
  }, [key, attempt]);

  // Submitted rather than live, and not focused when it appears, for the
  // reasons the Plex page's search gives.
  const submit = (): void => {
    markActivity();
    input.current?.blur();
    zunoSearched.value = zunoQuery(zunoSearch.value);
  };

  return (
    <SettingsSection
      title="Play something"
      help={
        <p>
          The Plex library, as this panel's Plex page has it. Pressing a title offers to play it
          in Zuno on {name}, or to bring its page up there. A show or a season plays the episode
          Plex would carry on with. Collections, playlists, trailers and music are left off: Zuno
          is sent a film or an episode.
        </p>
      }
    >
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
          value={zunoSearch.value}
          placeholder="Search the library"
          aria-label="Search the Plex library"
          enterkeyhint="search"
          autocomplete="off"
          autocorrect="off"
          spellcheck={false}
          maxLength={ZUNO_QUERY_MAX}
          onInput={(e) => {
            zunoSearch.value = (e.target as HTMLInputElement).value;
          }}
        />
        <Pressable class="browse-go" onPress={submit} ariaLabel="Search the library">
          Search
        </Pressable>
      </form>

      {query ? (
        <header class="plex-head zuno-found">
          <Pressable
            class="sheet-back p-sm"
            onPress={() => {
              markActivity();
              zunoSearch.value = '';
              zunoSearched.value = '';
            }}
            ariaLabel="Leave search"
          >
            <Icon name="chevronLeft" size="1.4rem" weight={2.2} />
          </Pressable>
          <h3 class="plex-title truncate">“{query}”</h3>
        </header>
      ) : null}

      {kept?.shelves.map((shelf) => (
        <div key={shelf.title} class="plex-section is-shelf">
          <div class="group-section">{shelf.title}</div>
          <div class="plex-shelf">
            {shelf.items.map((item) => (
              <Poster
                key={item.id}
                item={item}
                onPress={() => {
                  markActivity();
                  setPicked(item);
                }}
              />
            ))}
          </div>
        </div>
      ))}

      {kept ? (
        kept.shelves.length === 0 ? (
          <p class="browse-note zuno-note">
            {!query
              ? 'Nothing in the library to start from: no films or episodes on its front page.'
              : query.length < 2 ? 'Type at least two letters.' : `Nothing found for “${query}”.`}
          </p>
        ) : null
      ) : loading ? (
        <div class="browse-state zuno-loading"><div class="spinner" aria-label="Loading" /></div>
      ) : null}

      {failed && !loading ? (
        <Pressable class="pager-btn zuno-again" onPress={() => setAttempt((n) => n + 1)} ariaLabel="Ask Plex again">
          <Icon name="refresh" size="1.1rem" />
          <span>Ask Plex again</span>
        </Pressable>
      ) : null}

      {picked ? (
        <TitleSheet
          item={picked}
          target={target}
          name={name}
          onClose={() => setPicked(null)}
          // A reply closes the sheet that asked, and no other. A link can be
          // seconds on its way, and by then that sheet may have been closed
          // and another title's opened, or this title's on another Apple TV:
          // closed from under a finger, it puts the press on the poster behind.
          onSent={() => setPicked((now) => (now?.id === picked.id && on.current === target ? null : now))}
        />
      ) : null}
    </SettingsSection>
  );
}

/** A poster on a shelf, as the Plex page draws one. Pressing it asks what to do with it. */
function Poster({ item, onPress }: { item: PlexItem; onPress: () => void }) {
  const progress = item.resume && item.duration ? Math.min(1, item.resume / item.duration) : 0;
  const episode = item.kind === 'episode';
  return (
    <Pressable class="plex-card is-poster" onPress={onPress} ariaLabel={item.title}>
      <span class="plex-poster">
        <Artwork src={item.art} icon="tv" />
        {progress > 0 ? (
          <span class="plex-progress"><span style={{ transform: `scaleX(${progress})` }} /></span>
        ) : null}
      </span>
      <span class="plex-card-title truncate">{episode && item.subtitle ? item.subtitle.split(' · ')[0] : item.title}</span>
      <span class="plex-card-sub truncate">{episode ? item.title : (item.subtitle ?? '')}</span>
    </Pressable>
  );
}

/** How a title is started, as this panel has it (shared/protocol.ts `zunoLinkPlays`, `zunoItemLink`). */
function wayOf(): ZunoWay {
  return prefs.value.zunoLinkPlays ? (prefs.value.zunoItemLink ? 'item' : 'ratingKey') : 'page';
}

const WAYS: { way: ZunoWay; label: string }[] = [
  { way: 'page', label: 'Its page, then OK' },
  { way: 'ratingKey', label: 'Play link' },
  { way: 'item', label: 'Item link' },
];

/**
 * What to do with a title: play it, play it from the start, or bring its
 * page up on the television.
 *
 * Play says nothing of where it starts, because that is Zuno's to decide:
 * nothing it is sent takes a position, and a title with a place saved
 * carries on from it. "From the beginning" is the one thing that can be
 * asked for — the backend sends Zuno back to the start once it is playing —
 * so it is only offered where there is a saved place to go back from.
 *
 * Under the keys is how a title is started. That is here because this page
 * is also where it is found out what a given Zuno does. The choice is the
 * panel's own setting, so whichever plays is then how everything else this
 * panel starts is started — the Plex page's play keys, the next episode.
 */
function TitleSheet({ item, target, name, onClose, onSent }: {
  item: PlexItem;
  target: string;
  name: string;
  onClose: () => void;
  /** One of its keys has been answered: the sheet has done what it was opened for. */
  onSent: () => void;
}) {
  const via = wayOf();
  const whole = item.kind === 'show' || item.kind === 'season';
  // Named for this title on this Apple TV, so that the next title's sheet
  // does not take a request of this one's for its own.
  const key = (what: 'play' | 'over' | 'show'): string => zunoKeyName(what, target, item.id);
  const play = (what: 'play' | 'over', resume: boolean): void =>
    zunoAsk(key(what), { kind: 'play', id: item.id, target, resume, via }, onSent);
  const choose = (which: ZunoWay): void => {
    markActivity();
    setPref('zunoLinkPlays', which !== 'page');
    // Which of the two links is only a question when a link is what starts it.
    if (which !== 'page') setPref('zunoItemLink', which === 'item');
  };

  return (
    <Sheet title={item.title} subtitle={item.subtitle ?? undefined} onClose={onClose}>
      <SheetSection>
        <ZunoKey
          id={key('play')}
          icon="play"
          primary
          label="Play in Zuno"
          note={whole ? `The episode to carry on with, on ${name}` : `On ${name}`}
          onPress={() => play('play', true)}
        />
        {item.resume !== null ? (
          <ZunoKey
            id={key('over')}
            icon="prev"
            label="From the beginning"
            note="Sent back to the start once it is playing"
            onPress={() => play('over', false)}
          />
        ) : null}
        <ZunoKey
          id={key('show')}
          icon="tv"
          label="Show it on the TV"
          note="Its page in Zuno, without playing it"
          // A page is opened the way Zuno documents one: by its TMDB id
          // where Plex has it. The backend's choice, left to it — unless
          // this panel names titles by server and item.
          onPress={() => zunoAsk(key('show'), { kind: 'show', id: item.id, target, ...(via === 'item' ? { via } : {}) }, onSent)}
        />
      </SheetSection>
      <SheetSection label="Started by">
        <div class="segmented plex-resume" role="group" aria-label="How it is started">
          {WAYS.map(({ way, label }) => (
            <Pressable
              key={way}
              class={via === way ? 'seg-item is-active' : 'seg-item'}
              onPress={() => choose(way)}
              ariaPressed={via === way}
              ariaLabel={label}
            >
              {label}
            </Pressable>
          ))}
        </div>
        <p class="sheet-hint">
          {via === 'page'
            ? `Its page is opened on ${name} and OK is pressed there, on Play. What then starts is checked against `
              + 'the Plex server: anything else is stopped and the page tried again. Something already playing is '
              + 'stopped first. Each step is on the activity list.'
            : 'One of the two links Zuno documents as playing by themselves, with nothing pressed after it. On the '
              + 'Apple TV this was tried on, the play link opened Zuno at its front page and played nothing.'}
          {' '}The choice is kept, and is how the Plex page’s play keys start a title too.
        </p>
      </SheetSection>
    </Sheet>
  );
}
