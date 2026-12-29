import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { computed } from '@preact/signals';
import { config, controlPages, controlsConfig } from '~/config/index.ts';
import { Empty } from '~/components/Empty.tsx';
import { Icon, hasIcon } from '~/components/Icon.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { pagesDocked } from '~/components/Nav.tsx';
import { Slider } from '~/components/Slider.tsx';
import {
  controlPage,
  kiosk,
  markActivity,
  narrow,
  openEntity,
  openSources,
  panelControlPages,
  pinnedToPage,
  prefs,
} from '~/state/ui.ts';
import { entity, peekEntity } from '~/state/entities.ts';
import {
  cardInputs,
  displayStateOf,
  keyLightFor,
  liveLabelOf,
  pressed,
  roomosStateOf,
  tvInputOf,
  tvStateOf,
} from '~/state/controls.ts';
import { pressControl, setDisplay, setKeyLight, setRoomosVolume } from '~/net/socket.ts';
import { KEY_LIGHT_MAX_KELVIN, KEY_LIGHT_MIN_KELVIN } from '@shared/protocol.ts';
import { DeviceHeadKeys, DeviceStatus, DeviceTile, type DeviceHeading } from '~/components/DeviceTile.tsx';
import { Arrange, layoutIdOf, type AddableKeys, type LayoutElement } from '~/layout/Arrange.tsx';
import { rootRem } from '~/layout/geometry.ts';
import { cardSpans, columnsThatFit, type GridCell } from '~/layout/grid.ts';
import {
  actionCatalog,
  buttonOf,
  displayActionId,
  tvActionId,
  type ActionGroup,
  type ActionOption,
} from '@shared/actions.ts';
import type {
  ControlButton,
  ControlDevice,
  ControlDisplay,
  ControlLight,
  ControlPage,
  ControlSources,
  ControlTv,
  ControlVolume,
} from '@shared/config.ts';
import type { KeyLightState, PageButton } from '@shared/protocol.ts';

/**
 * Controls — the macro pages.
 *
 * This is the RoomOS macro's UI Extension panels, rebuilt as a web page: the
 * Desk Pro call controls, the office lights, the Apple TV and the rest, each
 * tap going straight to the device it drives — the Desk Pro's xAPI, the
 * television, an Apple TV, a Mac over SSH, Home Assistant or an Elgato Key
 * Light — through the backend, which is the only thing that knows their
 * addresses.
 *
 * Two things it deliberately does NOT do:
 *
 * **It does not pretend a macro button has state.** An xCommand, an SSH
 * command and a webhook are one-way; there is no feedback to read back and no way to know
 * whether the thing at the far end happened. So a button confirms that the
 * request went, and nothing more. A toggle that shows "muted" when it only
 * knows it *asked* for mute is worse than a button. (A key that toggles one
 * Home Assistant light is lit while the light is on — from Home Assistant's
 * report of the light, never from the press; see `MacroButton`.)
 *
 * **It does not read the Room Bar.** RoomOS does inject a bound `xapi` object
 * in Persistent Web App mode, but the supported surface is small — bookings,
 * LED control, room analytics, system identity (docs/ROOMOS.md §8) — and does
 * not include call state, mic mute or driving a paired codec. Getting those
 * needs a device-side macro or an authenticated jsxapi socket, which is the
 * thing this screen exists to not need.
 */
export function Controls() {
  // The pages this panel was given, which is all of them unless somebody
  // chose (Settings → Pages). The strip, the dock and the page shown all
  // come from this list, so a page left out cannot be reached from here.
  const pages = panelControlPages.value;

  if (pages.length === 0) {
    return (
      <div class="screen screen-enter">
        <div class="screen-head">
          <h1 class="screen-title">Controls</h1>
          {/* Here too. A panel locked while the config had pages, and then
              edited down to none, would otherwise have no control on screen
              that could unlock it. */}
          <FullScreenLock />
        </div>
        <div class="screen-body scroll">
          {controlPages.value.length === 0 ? (
            <Empty icon="grid" title="No control pages configured">
              Add a <code>controls:</code> section to <code>config/dashboard.yaml</code>.
              A page is a list of buttons, each one a command to a Cisco device, a
              TV or Samsung display, an Apple TV or a Mac, a Home Assistant scene or webhook, or an
              Elgato Key Light.
            </Empty>
          ) : (
            // Not somewhere the navigation leads — Controls is not a page
            // while the panel has none of its pages — but a list can be
            // emptied from another browser while this screen is up.
            <Empty icon="grid" title="No Controls page on this panel">
              Choose the pages this panel has in Settings → Pages.
            </Empty>
          )}
        </div>
      </div>
    );
  }

  // A page that has been deleted from the config leaves the signal pointing at
  // nothing; fall back to the first rather than showing an empty screen.
  const active = pages.find((p) => p.id === controlPage.value) ?? pages[0]!;
  const layoutKey = `controls:${layoutIdOf(active.id)}`;
  // Keys added to this page in the layout editor. Drawn in the flow too, so
  // a phone, which ignores the arrangement, still has them.
  const added = prefs.value.pageButtons[layoutKey] ?? [];
  const ambient = prefs.value.look === 'ambient';
  /*
   * A page that is one device tile, and nothing else, is that device's page:
   * the tile fills it, and what would be the tile's own heading — its state,
   * who is in the room, its power key — is the screen's heading instead. One
   * row, where there used to be the page's name, the strip, and then the
   * device's name under both.
   *
   * Not on a phone, where the tile's heading is a line among many and the
   * head has no room for it.
   */
  const only = active.items.length === 1 && added.length === 0 ? active.items[0]! : null;
  const sole = only?.type === 'device' ? only : null;
  const subject = narrow.value ? null : sole;

  /* A page strip, not a nav level: the Controls screen is one destination
     and these are what is on it. One page is not a choice, so it gets no
     strip.

     The kiosk lock hides it too. "Locked to this page" has to mean this
     page: hiding the nav bar but leaving the strip would still let anyone
     wander off to Lights, which is most of what the lock is for. */
  const strip = pages.length > 1 && !kiosk.value && !pagesDocked.value;
  /* The strip sits IN the head, and names the page: the lit tab is the
     title. It used to be a row of its own under a title that said the same
     word, and on a device's page it sat above the title instead — so the
     strip moved when it was pressed. On a phone it keeps its own row; a
     head 390px wide has room for a title or a strip, not both. */
  const inline = strip && !narrow.value;

  return (
    <div class="screen screen-enter">
      <div class="screen-head controls-head">
        {/* In the Ambient look the page IS the title. "Controls" names the
            destination, which the dock already shows; the page is what the
            person looking at the screen wants named — by the strip when
            there is one, by its name when there is not. */}
        {ambient ? (
          inline ? null : (
            <h1 class="screen-title truncate">{sole?.name ?? active.name}</h1>
          )
        ) : (
          <>
            <h1 class="screen-title">Controls</h1>
            {inline ? null : <span class="screen-sub truncate">{active.name}</span>}
          </>
        )}
        {inline ? <PageTabs pages={pages} active={active.id} /> : null}
        {subject ? <DeviceStatus item={subject} /> : null}
        <div class="controls-head-end">
          {subject ? <DeviceHeadKeys item={subject} /> : null}
          {/* A panel that is this one page is full screen already, with
              nothing for the key to hide; see `pinnedToPage`. */}
          {pinnedToPage.value ? null : <FullScreenLock />}
        </div>
      </div>

      {strip && !inline ? <PageTabs pages={pages} active={active.id} /> : null}

      <Arrange
        layoutKey={layoutKey}
        label={active.name}
        elements={pageElements(active, subject ? 'none' : 'full')}
        beforeMeasure={(container) => tagPage(container, active, added)}
        addable={addableKeys(active)}
        flow={
          <div class="screen-body scroll" data-lone={subject ? '' : undefined}>
            {/* On a phone the tile keeps a heading, less the name the page
                has just said. */}
            <Page page={active} added={added} head={subject ? 'none' : sole ? 'state' : 'full'} />
          </div>
        }
      />
    </div>
  );
}

/*
 * Each key keeps the parent it has in the flow: a one-cell `.macro-grid`
 * with the page's size on it. The key face's height, the icon size and the
 * volume card's whole layout are written against that parent in
 * screens.css, so a key lifted out of it is a different, smaller key.
 */
function inGrid(node: ComponentChildren, large: boolean) {
  return (
    <div class="macro-grid macro-grid-free" data-size={large ? 'lg' : undefined}>
      {node}
    </div>
  );
}

/** Every item on a page, as an element the layout editor can place on its own. */
function pageElements(page: ControlPage, head: DeviceHeading): LayoutElement[] {
  const keys = page.items.filter(isGridItem);
  const lights = page.items.filter(isLight);
  const compact = keys.length > 0 || lights.length > 0;
  const large = page.size === 'lg';

  return page.items.map((item): LayoutElement => {
    const id = layoutIdOf(item.id);
    const label = item.name || item.id;
    switch (item.type) {
      case 'device':
        // Its heading may be in the screen's head; it is, wherever the tile is put.
        return { id, label, fill: true, render: () => <DeviceTile item={item} compact={compact} head={head} /> };
      case 'light':
        // The card it is in the flow: the one-row card if the page gives it
        // a width in the grid, the full card if not.
        return item.span > 0
          ? { id, label, fill: true, render: () => inGrid(<KeyLightCard item={item} span={0} />, large) }
          : { id, label, fill: true, render: () => <KeyLightCard item={item} /> };
      case 'sources':
        return { id, label, fill: true, render: () => inGrid(<SourcesButton item={item} />, large) };
      case 'display':
        return { id, label, fill: true, render: () => inGrid(<DisplayCard item={item} span={0} large={large} />, large) };
      case 'tv':
        return { id, label, fill: true, render: () => inGrid(<TvCard item={item} span={0} />, large) };
      case 'volume':
        return { id, label, fill: true, render: () => inGrid(<VolumeCard item={item} span={0} large={large} />, large) };
      default:
        return { id, label, fill: true, render: () => inGrid(<MacroButton button={item} />, large) };
    }
  });
}

/**
 * Every action a key can carry, by id — the derived ones and every key
 * written in the YAML — for drawing an added key. Names from Home Assistant
 * are not needed here (the key keeps its own), so this follows the config
 * and nothing else.
 */
const actionIndex = computed(() => {
  const map = new Map<string, ActionOption>();
  for (const group of actionCatalog(config.value)) for (const o of group.options) map.set(o.id, o);
  return map;
});

/**
 * What the layout editor may add to this page: the whole catalog, less the
 * keys this page already has — those are on it, or waiting in the tray.
 */
function addableKeys(page: ControlPage): AddableKeys {
  const large = page.size === 'lg';
  const own = new Set(page.items.map((i) => i.id));
  return {
    catalog: (): ActionGroup[] =>
      actionCatalog(config.value, {
        entityName: (id) => {
          const name = peekEntity(id)?.a['friendly_name'];
          return typeof name === 'string' && name ? name : undefined;
        },
      })
        .map((group) => ({ ...group, options: group.options.filter((o) => !own.has(o.id)) }))
        .filter((group) => group.options.length > 0),
    render: (button) => inGrid(<AddedKey button={button} />, large),
    like: page.items.filter((i) => i.type === 'button' || i.type === 'sources').map((i) => layoutIdOf(i.id)),
    size: large ? { w: 9, h: 13.5 } : { w: 9, h: 7 },
  };
}

/**
 * A key added in the layout editor: the same key a YAML one is, built from
 * the action it carries — same face, same tick, same live second line on a
 * `next` key, same long press into a light's sheet.
 *
 * Its action can stop existing — the television renamed, the scene dropped
 * from the dashboard. Then it says so and does nothing, rather than sending a
 * press the backend will refuse.
 */
function AddedKey({ button }: { button: PageButton }) {
  const option = actionIndex.value.get(button.action);
  if (!option) {
    return (
      <Pressable class="macro-btn p-lg" ariaLabel={`${button.name}: no longer available`} disabled>
        <span class="macro-btn-face">
          <Icon name={hasIcon(button.icon) ? button.icon : 'grid'} size="1.75rem" weight={1.6} class="macro-btn-icon" />
        </span>
        <span class="macro-btn-name truncate">{button.name}</span>
        <span class="macro-btn-sub truncate">Unavailable</span>
      </Pressable>
    );
  }
  return <MacroButton button={buttonOf(option, button.name || option.name, button.icon)} />;
}

/**
 * Tag the page's flow layout so the editor can measure where each item is.
 *
 * Done at measure time, on the DOM, rather than by threading an attribute
 * through every card component: `Page` renders device tiles, then one key
 * grid, then key lights, in that order, and that order is all this needs.
 */
function tagPage(container: HTMLElement, page: ControlPage, added: readonly PageButton[]): void {
  const body = container.querySelector('.screen-body');
  if (!body) return;
  // Added keys follow the written ones in the same grid, so they are tagged
  // as more of its cells.
  const keys: { id: string }[] = [...page.items.filter(isGridItem), ...added];
  const lights = page.items.filter(isLight);
  const devices = page.items.filter((i): i is ControlDevice => i.type === 'device');

  const children = Array.from(body.children);
  let at = 0;
  const tag = (node: Element | undefined, id: string) => node?.setAttribute('data-layout-id', layoutIdOf(id));

  for (const item of devices) tag(children[at++], item.id);
  if (keys.length > 0) {
    const grid = children[at++];
    keys.forEach((item, i) => {
      const cell = grid?.children[i];
      // A key is stretched to its row's height, so the key element itself
      // can be taller than anything drawn in it. Its face and its name are
      // the key; measure those. A card is exactly its own size.
      if (cell?.classList.contains('macro-btn')) {
        for (const part of Array.from(cell.children)) tag(part, item.id);
      } else {
        tag(cell, item.id);
      }
    });
  }
  for (const item of lights) tag(children[at++], item.id);
}

/**
 * Lock the panel to the page it is on.
 *
 * In the screen head rather than in a device tile, which is where it used to
 * be. There it only existed on a page that happened to declare a `device:`
 * item, so a page of lights or a room page could not be locked at all — and
 * a panel locked from the one page that had the button had no way back from
 * any other.
 *
 * **Always rendered while it can be on.** Locking hides the nav and the page
 * strip, so this is the only control left that can undo it. A version of
 * this that could be missing while the lock is on would be a panel on a wall
 * with no way out of the mode it is in. That is also why it sits in the head
 * and not in the scrolling body: it must not be possible to scroll the way
 * out off the screen.
 *
 * The one place it is left out is a panel kept to this one page
 * (`pinnedToPage`): that panel is full screen without it, the lock is taken
 * off there (state/ui.ts), and the way out is the corner every finished
 * panel has.
 */
function FullScreenLock() {
  const locked = kiosk.value;
  return (
    <Pressable
      class="screen-lock"
      onPress={() => {
        kiosk.value = !locked;
        markActivity();
      }}
      ariaLabel={locked ? 'Leave full screen' : 'Full screen, locked to this page'}
      ariaPressed={locked}
    >
      <Icon name={locked ? 'collapse' : 'expand'} size="1.375rem" weight={1.9} />
    </Pressable>
  );
}

function PageTabs({ pages, active }: { pages: ControlPage[]; active: string }) {
  return (
    <div class="control-tabs">
      {pages.map((page) => (
        <Pressable
          key={page.id}
          class={page.id === active ? 'control-tab is-active' : 'control-tab'}
          onPress={() => {
            controlPage.value = page.id;
            markActivity();
          }}
          ariaLabel={page.name}
          ariaPressed={page.id === active}
        >
          <Icon name={hasIcon(page.icon) ? page.icon : 'grid'} size="1.25rem" weight={1.7} />
          <span class="truncate">{page.name}</span>
        </Pressable>
      ))}
    </div>
  );
}

/** The narrowest a key gets, in rem — the `8rem` in `.macro-grid` (screens.css). */
const MIN_KEY_REM = 8;

/** `size: fit`: a key's face is never shorter than the standard one, nor taller than `lg`'s. */
const FIT_MIN_REM = 4.75;
const FIT_MAX_REM = 11;
/** ...and from this height a card has room for a second line: its inputs, under its name. */
const FIT_TALL_REM = 7.5;

/**
 * `size: fit` — set the height of every key face and card on the page so the
 * page fills the screen and no more.
 *
 * Each row of the grid has exactly one thing in it that is a face high: a
 * key's face, or a card. Everything else on the page — the names under the
 * keys, the gaps, a device tile above, a light card below — stays the size it
 * is. So the room left over, shared between the rows, is how much each face
 * can grow; it is one subtraction, and it is right the first time.
 *
 * Layout sizes throughout (`offsetTop`, `offsetHeight`), never
 * getBoundingClientRect: the screen is mid-transform while it slides in, and
 * a rect measured then is the wrong size.
 */
function fitFaces(grid: HTMLElement): void {
  const body = grid.parentElement;
  const first = body?.firstElementChild as HTMLElement | null | undefined;
  const last = body?.lastElementChild as HTMLElement | null | undefined;
  if (!body || !first || !last) return;

  const rows = new Set(Array.from(grid.children, (c) => (c as HTMLElement).offsetTop)).size;
  if (rows === 0) return;

  const rem = rootRem();
  const min = FIT_MIN_REM * rem;
  const now = parseFloat(grid.style.getPropertyValue('--face')) || min;
  const style = getComputedStyle(body);
  const room = body.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
  // The last thing's bottom margin is inside the scrolling height too.
  const used =
    last.offsetTop + last.offsetHeight - first.offsetTop + (parseFloat(getComputedStyle(last).marginBottom) || 0);
  const next = Math.floor(Math.min(FIT_MAX_REM * rem, Math.max(min, now + (room - used) / rows)));
  // Its own change of height comes straight back through the observer; a
  // pixel of rounding must not start it going round.
  if (Math.abs(next - now) >= 1) grid.style.setProperty('--face', `${next}px`);
  grid.toggleAttribute('data-tall', next >= FIT_TALL_REM * rem);
}

function Page({
  page,
  added,
  head,
}: {
  page: ControlPage;
  added: readonly PageButton[];
  /** How much heading a device tile draws for itself — see `DeviceHeading`. */
  head: DeviceHeading;
}) {
  /*
   * How many columns the grid really has. `columns:` is the most it will
   * have; a narrower screen gets fewer (see `.macro-grid`). A card's width is
   * counted in columns, so it has to be counted in the ones on screen: six
   * across on a Navigator is two on a phone, and a card three wide there
   * would push a third column off the side.
   *
   * Measured from the grid's own width, with the stylesheet's sum, rather
   * than read back from the laid-out tracks — those include any column a
   * too-wide card has already forced, which is the thing being prevented.
   */
  const grid = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState(0);
  const columns = page.columns;
  const hasGrid = page.items.some(isGridItem) || added.length > 0;
  useLayoutEffect(() => {
    const node = grid.current;
    if (!node) return;
    const measure = () => {
      const gap = parseFloat(getComputedStyle(node).columnGap) || 0;
      setFit(columnsThatFit(node.clientWidth, gap, MIN_KEY_REM * rootRem(), columns));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(measure);
    watch.observe(node);
    return () => watch.disconnect();
  }, [page.id, columns, hasGrid]);

  // `size: fit`: after every render — a key added, a card's width changed, a
  // second line appearing under a key — and whenever the page or the grid
  // changes size: the nav hidden by the lock, a window resized.
  const fitted = page.size === 'fit';
  useLayoutEffect(() => {
    const node = grid.current;
    if (node && fitted) fitFaces(node);
  });
  useLayoutEffect(() => {
    const node = grid.current;
    const body = node?.parentElement;
    if (!node || !body || !fitted || typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(() => fitFaces(node));
    watch.observe(body);
    watch.observe(node);
    return () => {
      watch.disconnect();
      node.style.removeProperty('--face');
      node.removeAttribute('data-tall');
    };
  }, [page.id, fitted, hasGrid]);

  if (page.items.length === 0 && added.length === 0) {
    return (
      <Empty icon="grid" title={`${page.name} has no buttons`}>
        Add an <code>items:</code> list to this page in{' '}
        <code>config/dashboard.yaml</code>.
      </Empty>
    );
  }

  /*
   * Keys and full key light cards are laid out separately, in that order,
   * however they are interleaved in the config.
   *
   * They are different shapes — a key is a square tap target, the full light
   * card is a wide one with two sliders — and mixing them in one grid gives
   * every row the height of the tallest thing in it. Grouping is what keeps
   * a page of six keys and one light from looking like a form.
   */
  // Source pickers sit in the key grid: they look like keys and are pressed
  // like keys. Only what happens next differs.
  // Cards sit in the grid too — a volume, a display, a television, and a key
  // light the page gives a width — each as tall as a key's face, so a card
  // beside the last key uses the space instead of leaving a gap and adding
  // another block below.
  const keys = page.items.filter(isGridItem);
  const spans = cardSpans(keys.map(cellOf), columns, fit);
  const span = (id: string) => spans.get(id) ?? 0;
  const lights = page.items.filter(isLight);
  const devices = page.items.filter((i): i is ControlDevice => i.type === 'device');
  const large = page.size === 'lg';

  return (
    <>
      {/* Device tiles come FIRST and take the height they need. A tile is the
          page's subject when there is one — a Desk Pro with its meetings and
          its live mute state is not a peer of a key that fires and forgets. */}
      {devices.map((item) => (
        <DeviceTile
          key={item.id}
          item={item}
          compact={keys.length > 0 || lights.length > 0}
          head={head}
        />
      ))}

      {keys.length > 0 || added.length > 0 ? (
        <div
          ref={grid}
          class="macro-grid"
          data-size={page.size === 'md' ? undefined : page.size}
          /*
           * The column count is set inline rather than through a CSS custom
           * property, because `repeat()` needs a literal integer and pushing
           * a variable into it is the kind of thing that works until it
           * quietly does not on Chromium 102.
           */
          /* The count, not the tracks: the grid in screens.css turns it into
             "at most this many, fewer when they would be too narrow". Writing
             the tracks here instead pinned four columns at every width, and
             an inline style is the one thing a media query cannot answer. */
          style={columns > 0 ? { '--cols': String(columns) } : undefined}
        >
          {keys.map((item) =>
            item.type === 'sources' ? (
              <SourcesButton key={item.id} item={item} />
            ) : item.type === 'display' ? (
              <DisplayCard key={item.id} item={item} span={span(item.id)} large={large} />
            ) : item.type === 'tv' ? (
              <TvCard key={item.id} item={item} span={span(item.id)} />
            ) : item.type === 'volume' ? (
              <VolumeCard key={item.id} item={item} span={span(item.id)} large={large} />
            ) : item.type === 'light' ? (
              <KeyLightCard key={item.id} item={item} span={span(item.id)} />
            ) : (
              <MacroButton key={item.id} button={item} />
            ),
          )}
          {added.map((button) => (
            <AddedKey key={button.id} button={button} />
          ))}
        </div>
      ) : null}

      {lights.map((item) => (
        <KeyLightCard key={item.id} item={item} />
      ))}
    </>
  );
}

function MacroButton({ button }: { button: ControlButton }) {
  const confirming = pressed.value.has(button.id);
  const live = liveLabelOf(button);
  // The input belongs in the accessible name too: the visible label is a
  // second line under the key, and a screen reader that only ever hears
  // "LG Input" is missing the half that changes.
  const ariaLabel = live ? `${button.name}, ${live.text}` : button.name;
  // A key that only drives one light opens that light's sheet when held —
  // brightness, colour, hue, effects — the same sheet its Rooms tile opens.
  const light = lightOf(button);
  /*
   * ...and one that TOGGLES that light shows whether it is on.
   *
   * The one key here with state, because it is the one whose far end reports
   * back: Home Assistant says what the light is doing, where an xCommand or a
   * webhook says nothing. The key lights from that report and never from the
   * press, so it cannot claim more than a Rooms tile does. Without it a row
   * of light keys says nothing about the room, and a page grows an "all off"
   * key beside the toggle because nobody can tell which press is which.
   *
   * Not a key that only turns a light on or off: that one does the same
   * thing whatever the light is doing, and lighting it would say otherwise.
   */
  const lit = light !== null && isToggle(button) ? entity(light).value?.s === 'on' : null;

  return (
    <Pressable
      // `wide: true` spans two columns, for the one action on a page that is
      // not a peer of the others — Join, on a page whose other buttons only
      // make sense during a call.
      class={button.wide ? 'macro-btn is-wide p-lg' : 'macro-btn p-lg'}
      onPress={() => {
        pressControl(button.id);
        markActivity();
      }}
      onLongPress={
        light
          ? () => {
              openEntity.value = light;
              markActivity();
            }
          : undefined
      }
      ariaLabel={ariaLabel}
      ariaPressed={lit ?? undefined}
    >
      {/* The tone drives colour and the confirmation is a separate
          attribute, so a danger button flashing its tick does not stop
          looking like a danger button. */}
      <span
        class="macro-btn-face"
        data-tone={button.tone}
        data-on={lit ? '' : undefined}
        data-confirm={confirming ? '' : undefined}
      >
        <Icon
          name={hasIcon(button.icon) ? button.icon : 'grid'}
          size="1.75rem"
          weight={1.6}
          class="macro-btn-icon"
        />
        <Icon name="check" size="1.75rem" weight={2.2} class="macro-btn-tick" />
        {/* The hint that holding does more, as on a Rooms tile: faint, in
            the face's corner, not a second target. */}
        {light ? (
          <span class="macro-btn-more" aria-hidden="true">
            <Icon name="dots" size="1rem" weight={2} />
          </span>
        ) : null}
      </span>
      <span class="macro-btn-name truncate">{button.name}</span>
      {/* What the television is actually on, under the key's own name. Only
          for a key that steps through inputs: everywhere else the panel has
          nothing to report and a second line would be decoration.

          `data-assumed` marks the weaker claim — the input this panel last
          selected, on a set that will not say what it is showing. It reads
          the same, quieter, because it is usually right and is worth showing;
          it is marked because it can be wrong and the panel should not
          pretend otherwise. */}
      {live !== null ? (
        <span class="macro-btn-sub truncate" data-assumed={live.assumed ? '' : undefined}>
          {live.text}
        </span>
      ) : null}
    </Pressable>
  );
}

/**
 * The light a key drives, when driving one Home Assistant light is ALL it
 * does. A key with several steps is an intention ("Office Power"), not a
 * light, and holding it should not open one of its parts.
 */
function lightOf(button: ControlButton): string | null {
  if (button.actions.length !== 1) return null;
  const [step] = button.actions;
  return step && step.kind === 'entity' && step.entity.startsWith('light.') ? step.entity : null;
}

/** Whether the key's one step is Home Assistant's `toggle` — see `lightOf`. */
function isToggle(button: ControlButton): boolean {
  const [step] = button.actions;
  return button.actions.length === 1 && step?.kind === 'entity' && step.service === 'toggle';
}

/**
 * A key light: power, brightness, colour temperature.
 *
 * The one control on this screen with real state, so it is the one that
 * behaves like a dashboard tile rather than a button. `all` is a single
 * control over every configured light — the backend fans it out, so two
 * lights either side of a desk cannot end up disagreeing because one command
 * of a pair failed.
 */
function KeyLightCard({ item, span }: { item: ControlLight; span?: number }) {
  const light = keyLightFor(item.light);
  /*
   * With a `span`, the card is in the key grid: one row the height of a key,
   * power and name and both sliders side by side, like the volume card it
   * then sits beside. Without, it is the full card under the keys.
   */
  const row = span !== undefined;
  const frame = row ? 'card keylight is-light macro-volume' : 'card keylight';
  const place = row ? { gridColumn: across(span) } : undefined;

  if (!light) {
    return (
      <div class={frame} style={place}>
        <div class="keylight-head">
          <div class="keylight-name truncate">{item.name}</div>
          <div class="keylight-state">Not configured</div>
        </div>
      </div>
    );
  }

  const off = !light.on;

  return (
    <div class={frame} style={place} data-off={off ? '' : undefined}>
      <div class="keylight-head">
        <Pressable
          class="keylight-power"
          onPress={() => {
            setKeyLight(item.light, 'toggle');
            markActivity();
          }}
          ariaLabel={`${item.name}: turn ${off ? 'on' : 'off'}`}
          ariaPressed={light.on}
          disabled={!light.reachable}
        >
          <Icon name="power" size="1.5rem" weight={1.9} />
        </Pressable>

        <div class="keylight-titles">
          <div class="keylight-name truncate">{item.name}</div>
          <div class="keylight-state">{describe(light)}</div>
        </div>
      </div>

      <Slider
        value={light.brightness}
        min={0}
        max={100}
        size={row ? undefined : 'lg'}
        class="slider-warm"
        disabled={!light.reachable}
        readout={`${light.brightness}%`}
        ariaLabel={`${item.name} brightness`}
        icon={<Icon name="bulb" size="1.125rem" />}
        onChange={(value, final) => {
          // Only the release is sent. Unlike a Home Assistant light, this is
          // an HTTP round trip per command to a device with no queue — a
          // continuous stream of them during a drag would arrive out of order
          // and leave the light wherever the losing packet said.
          if (final) {
            setKeyLight(item.light, 'brightness', value);
            markActivity();
          }
        }}
      />

      <Slider
        value={light.temperature}
        min={KEY_LIGHT_MIN_KELVIN}
        max={KEY_LIGHT_MAX_KELVIN}
        step={50}
        class="slider-temp"
        disabled={!light.reachable}
        readout={`${light.temperature}K`}
        ariaLabel={`${item.name} colour temperature`}
        icon={<Icon name="sun" size="1.125rem" />}
        onChange={(value, final) => {
          if (final) {
            setKeyLight(item.light, 'temperature', value);
            markActivity();
          }
        }}
      />
    </div>
  );
}

/**
 * A key that opens the input picker.
 *
 * Deliberately NOT a confirmation-tick key: opening a menu is its own
 * feedback, and a tick would claim a request went somewhere when nothing has
 * been sent yet.
 */
function SourcesButton({ item }: { item: ControlSources }) {
  const state = entity(item.entity).value;
  const unavailable = !state || state.s === 'unavailable';

  return (
    <Pressable
      class="macro-btn p-lg"
      onPress={() => {
        openSources.value = item.id;
        markActivity();
      }}
      ariaLabel={`${item.name}: choose input`}
      disabled={unavailable}
    >
      <span class="macro-btn-face">
        <Icon
          name={hasIcon(item.icon) ? item.icon : 'input'}
          size="1.75rem"
          weight={1.6}
          class="macro-btn-icon"
        />
      </span>
      {/* The key keeps its configured name. Showing the current input here
          instead was tried and is worse: the label stops saying what the key
          IS, and it changes identity when the TV reports nothing. The live
          value belongs in the sheet, which has room for it. */}
      <span class="macro-btn-name truncate">{item.name}</span>
    </Pressable>
  );
}

/**
 * A RoomOS device's volume: a mute key and a level slider, both read back
 * from the device.
 *
 * Laid out like a key light card on purpose — it is the same kind of thing,
 * a control with live state — with the device's own mute where the light's
 * power key is. The level is sent on release only: every step of a drag is
 * an xCommand to a codec, and a stream of them would arrive out of order and
 * leave the volume wherever the losing one said.
 */
/** What sits in the key grid: keys, and every card but the full key light card. */
type GridItem = ControlButton | ControlSources | ControlVolume | ControlDisplay | ControlTv | ControlLight;

function isGridItem(i: ControlPage['items'][number]): i is GridItem {
  return (
    i.type === 'button' ||
    i.type === 'sources' ||
    i.type === 'volume' ||
    i.type === 'display' ||
    i.type === 'tv' ||
    // A key light the page gives a width: the one-row card, in the grid.
    (i.type === 'light' && i.span > 0)
  );
}

/** What a grid item asks of its row — see `cardSpans` (layout/grid.ts). */
function cellOf(item: GridItem): GridCell {
  if (item.type === 'button') return { id: item.id, width: item.wide ? 2 : 1, card: false };
  if (item.type === 'sources') return { id: item.id, width: 1, card: false };
  return { id: item.id, width: item.span, card: true };
}

/** `grid-column` for a card: its columns, or the whole row. */
function across(span: number): string {
  return span > 0 ? `span ${span}` : '1 / -1';
}

function VolumeCard({ item, span, large }: { item: ControlVolume; span: number; large: boolean }) {
  const state = roomosStateOf(item.device);
  const reachable = Boolean(state?.reachable) && state?.volume !== null;
  const level = state?.volume ?? 0;
  const muted = state?.muted === true;

  return (
    <div
      class="card keylight is-volume macro-volume"
      data-off={muted || !reachable ? '' : undefined}
      style={{ gridColumn: across(span) }}
    >
      <div class="keylight-head">
        <Pressable
          class="keylight-power"
          onPress={() => {
            setRoomosVolume(item.id, muted ? 'unmute' : 'mute');
            markActivity();
          }}
          ariaLabel={`${item.name}: ${muted ? 'unmute' : 'mute'}`}
          ariaPressed={muted}
          disabled={!reachable}
        >
          <Icon name={muted ? 'mute' : 'volume'} size="1.5rem" weight={1.9} />
        </Pressable>

        <div class="keylight-titles">
          <div class="keylight-name truncate">{item.name}</div>
          <div class="keylight-state">
            {!reachable ? 'Unreachable' : muted ? `Muted · ${level}` : `${level}`}
          </div>
        </div>
      </div>

      <Slider
        value={level}
        min={0}
        max={100}
        size={large ? 'lg' : undefined}
        disabled={!reachable}
        readout={String(level)}
        ariaLabel={`${item.name} volume`}
        icon={<Icon name="volume" size="1.125rem" />}
        onChange={(value, final) => {
          if (final) {
            setRoomosVolume(item.id, 'level', value);
            markActivity();
          }
        }}
      />
    </div>
  );
}

/**
 * A Samsung display over MDC: power toggle, mute, volume — the Room Kit
 * Mini's volume card with the screen's power in front of it.
 *
 * Every value is the display's own answer. The backend re-reads it after
 * each command, so the toggle shows whether the screen IS on, not whether
 * the panel asked; a change from the display's own remote shows up at the
 * next poll.
 *
 * Volume is sent on release only, like the other sliders here: every step of
 * a drag would be a frame to a device that answers one at a time.
 */
export function DisplayCard({ item, span, large }: { item: ControlDisplay; span: number; large: boolean }) {
  const state = displayStateOf(item.display);
  const cfg = controlsConfig.value.displays.find((d) => d.id === item.display);
  const reachable = state?.reachable === true;
  const on = reachable && state?.power === true;
  const level = state?.volume ?? 0;
  const muted = state?.muted === true;
  const hasAudio = state?.volume !== null && state?.volume !== undefined;
  // `volume: false` / `mute: false` in the YAML: a monitor that shows its
  // volume but ignores writes to it gets no control that would do nothing.
  const showVolume = cfg?.volume !== false;
  const showMute = cfg?.mute !== false;

  /* The inputs the config lists, as keys in the card, the one the display
     says it is on lit. Two or more: one input is not a choice, and the line
     under the name already says what it is. In the order every card has
     them, so a name is in one place from card to card: see `cardInputs`. */
  const inputs = item.inputs && cfg && cfg.inputs.length > 1 ? cardInputs(cfg.inputs) : [];
  const current =
    on && state?.input ? (inputs.find((i) => squash(i.source) === squash(state.input!)) ?? null) : null;

  const status = !state
    ? 'Not configured'
    : !reachable
      ? 'Unreachable'
      : !on
        ? 'Off'
        : [
            showMute && muted ? 'Muted' : null,
            showVolume && hasAudio ? `Vol ${level}` : null,
            // Not twice: a lit key beside this line already names the input.
            state.input && !current ? inputLabel(item.display, state.input) : null,
          ]
            .filter(Boolean)
            .join(' · ') || 'On';

  return (
    <div
      class="card keylight is-volume is-display macro-volume"
      data-off={!on ? '' : undefined}
      style={{ gridColumn: across(span) }}
    >
      <div class="keylight-head" data-inputs={inputs.length > 0 ? '' : undefined}>
        {/* Power is enabled whenever the display answers at all — including
            in standby, which is exactly when it is needed. */}
        <Pressable
          class="keylight-power display-power"
          onPress={() => {
            setDisplay(item.id, on ? 'off' : 'on');
            markActivity();
          }}
          ariaLabel={`${item.name}: turn ${on ? 'off' : 'on'}`}
          ariaPressed={on}
          disabled={!state}
        >
          <Icon name="power" size="1.5rem" weight={1.9} />
        </Pressable>

        <div class="keylight-titles">
          <div class="keylight-name truncate">{item.name}</div>
          <div class="keylight-state truncate">{status}</div>
        </div>

        {inputs.length > 0 ? (
          <InputKeys
            name={item.name}
            inputs={inputs}
            current={current?.source ?? null}
            assumed={false}
            disabled={!state}
            actionId={(source) => displayActionId(item.display, `input:${source}`)}
          />
        ) : null}

        {showMute ? (
          <Pressable
            class="keylight-power display-mute"
            onPress={() => {
              setDisplay(item.id, muted ? 'unmute' : 'mute');
              markActivity();
            }}
            ariaLabel={`${item.name}: ${muted ? 'unmute' : 'mute'}`}
            ariaPressed={muted}
            disabled={!on || !hasAudio}
          >
            <Icon name={muted ? 'mute' : 'volume'} size="1.5rem" weight={1.9} />
          </Pressable>
        ) : null}
      </div>

      {showVolume ? (
        <Slider
          value={level}
          min={0}
          max={100}
          size={large ? 'lg' : undefined}
          disabled={!on || !hasAudio}
          readout={String(level)}
          ariaLabel={`${item.name} volume`}
          icon={<Icon name="volume" size="1.125rem" />}
          onChange={(value, final) => {
            if (final) {
              setDisplay(item.id, 'level', value);
              markActivity();
            }
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * An LG television as a card — the same card as a display's, so a TV and a
 * monitor on one page have the same power key: round, lit while the set IS
 * on, and read back from the set rather than from the press.
 *
 * The state comes from the backend's own checks on the set (server/src/tv),
 * which also see the TV's remote: switched off with it, this goes dark within
 * a few seconds. Off and unreachable read the same — a webOS set that is off
 * has no network to say otherwise with.
 *
 * The key sends the television's own `on` or `off` action, the ones the layout
 * editor offers as keys, so a card can run nothing a key could not. On is what
 * goes out while the set's state is not known: turning on a set that is on
 * does nothing, and turning off one the panel cannot see would be a guess.
 */
export function TvCard({ item, span }: { item: ControlTv; span: number }) {
  const state = tvStateOf(item.tv);
  const cfg = controlsConfig.value.tvs.find((t) => t.id === item.tv);
  const configured = cfg !== undefined;
  const on = state?.power === true;
  const input = on ? tvInputOf(item.tv) : null;
  // The listed inputs as keys in the card — see DisplayCard.
  const inputs = item.inputs && cfg && cfg.inputs.length > 1 ? cardInputs(cfg.inputs) : [];
  const current = on && state?.input ? (inputs.find((i) => i.source === state.input) ?? null) : null;

  const status = !configured
    ? 'Not configured'
    : state?.power === false
      ? 'Off'
      : !on
        ? 'Not connected'
        : current
          ? 'On'
          : (input?.text ?? 'On');

  return (
    <div
      class="card keylight is-volume is-display macro-volume"
      data-off={!on ? '' : undefined}
      style={{ gridColumn: across(span) }}
    >
      <div class="keylight-head" data-inputs={inputs.length > 0 ? '' : undefined}>
        <Pressable
          class="keylight-power display-power"
          onPress={() => {
            pressControl(tvActionId(item.tv, on ? 'off' : 'on'));
            markActivity();
          }}
          ariaLabel={`${item.name}: turn ${on ? 'off' : 'on'}`}
          ariaPressed={on}
          disabled={!configured}
        >
          <Icon name="power" size="1.5rem" weight={1.9} />
        </Pressable>

        <div class="keylight-titles">
          <div class="keylight-name truncate">{item.name}</div>
          {/* An input the panel chose on a set that will not confirm it is
              shown like the same claim on an input key: quieter. */}
          <div
            class="keylight-state truncate"
            data-assumed={input?.assumed && !current ? '' : undefined}
          >
            {status}
          </div>
        </div>

        {inputs.length > 0 ? (
          <InputKeys
            name={item.name}
            inputs={inputs}
            current={current?.source ?? null}
            assumed={input?.assumed === true}
            disabled={!configured}
            actionId={(source) => tvActionId(item.tv, `input:${source}`)}
          />
        ) : null}
      </div>
    </div>
  );
}

/**
 * A screen's inputs, as keys inside its card: one press to change input, and
 * the one it is on lit.
 *
 * In place of an input key beside the card for each — which is what a page
 * had to carry before, with the card's second line repeating whichever of
 * them was up. The lit key is the screen's own answer, read back like the
 * card's power; a press shows only that it went, until the screen says it
 * has changed.
 *
 * Each key presses the derived action a key added in the layout editor would
 * (`@display:dell:input:HDMI1`), so the card can send nothing a key on the
 * page could not.
 */
function InputKeys({
  name,
  inputs,
  current,
  assumed,
  disabled,
  actionId,
}: {
  name: string;
  inputs: readonly { source: string; name?: string }[];
  current: string | null;
  /** The lit one is only what this panel last chose — a set that will not say. */
  assumed: boolean;
  disabled: boolean;
  actionId: (source: string) => string;
}) {
  return (
    <div class="card-inputs" role="group" aria-label={`${name} input`}>
      {inputs.map((input) => {
        const id = actionId(input.source);
        const label = input.name ?? input.source;
        const lit = input.source === current;
        return (
          <Pressable
            key={input.source}
            class="card-input"
            onPress={() => {
              pressControl(id);
              markActivity();
            }}
            ariaLabel={`${name}: ${label}`}
            ariaPressed={lit}
            disabled={disabled}
          >
            <span
              class="card-input-face truncate"
              data-assumed={lit && assumed ? '' : undefined}
              data-confirm={pressed.value.has(id) ? '' : undefined}
            >
              {label}
            </span>
          </Pressable>
        );
      })}
    </div>
  );
}

/** `HDMI_1`, `hdmi1` and `HDMI 1` are one input: displays and configs do not agree on the spelling. */
function squash(s: string): string {
  return s.toUpperCase().replace(/[\s_-]/g, '');
}

/** The configured name for an input, else `HDMI1` → `HDMI 1`, `DISPLAY_PORT_1` → `DisplayPort 1`, `USB_C` → `USB-C`. */
function inputLabel(displayId: string, source: string): string {
  const cfg = controlsConfig.value.displays.find((d) => d.id === displayId);
  const named = cfg?.inputs.find((i) => squash(i.source) === squash(source))?.name;
  if (named) return named;
  return source
    .replace(/^HDMI(\d)/, 'HDMI $1')
    .replace(/^DISPLAY_PORT_(\d)/, 'DisplayPort $1')
    .replace(/^USB_C$/, 'USB-C')
    .replace(/^INPUT_(\d+)$/, 'Input $1')
    .replace(/_/g, ' ');
}

function describe(light: KeyLightState): string {
  if (!light.reachable) return 'Unreachable';
  if (!light.on) return 'Off';
  return `${light.brightness}% · ${light.temperature}K`;
}

/** A key light drawn as the full card, under the keys — one the page gives no width. */
function isLight(item: ControlPage['items'][number]): item is ControlLight {
  return item.type === 'light' && item.span <= 0;
}
