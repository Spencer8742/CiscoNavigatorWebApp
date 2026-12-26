import { signal } from '@preact/signals';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { ComponentChildren, JSX } from 'preact';
import type { LayoutBox, PageButton, PageLayout } from '@shared/protocol.ts';
import { PAGE_BUTTON_LIMITS, PAGE_LAYOUT_LIMITS } from '@shared/protocol.ts';
import type { ActionGroup, ActionOption } from '@shared/actions.ts';
import { Icon, hasIcon } from '~/components/Icon.tsx';
import { markActivity, narrow, prefs, showToast } from '~/state/ui.ts';
import { setPageLayout } from '~/net/socket.ts';
import { deviceInfo } from '~/lib/device.ts';
import { isSetup } from '~/net/auth.ts';
import {
  PAGE_BOX_ID,
  clampBox,
  contentRegion,
  contentScale,
  fitPage,
  freeSpot,
  pageBox,
  measureBoxes,
  moveBox,
  reshapeBox,
  resizeBox,
  rootRem,
  snapMove,
  snapReshape,
  withBase,
  type Corner,
  type Guide,
} from '~/layout/geometry.ts';

/**
 * Free placement of a page's elements, and the editor that arranges them.
 *
 * A page that has never been arranged renders exactly as it always has: the
 * `flow` children, untouched. Arranging is opt-in twice over — the Settings
 * switch has to be on for this panel, and somebody has to press Edit.
 *
 * Once a page has a saved layout, its elements are placed absolutely, each in
 * a box given as percentages of this container, with its content drawn at
 * its natural size and scaled to fit — so a resized box is a bigger or
 * smaller version of the same element, not the same element with more room. Percentages, not pixels, so a
 * layout made in a desktop Chrome window lands in the same place on the
 * Navigator's own screen. The editor frames the page at the Navigator's
 * 16:10 shape while it is open (see `data-layout-frame` in screens.css), so
 * what you arrange is what the wall will show.
 *
 * A phone-width screen ignores saved layouts and keeps the stacked flow:
 * boxes sized for a 10-inch landscape panel do not fit a portrait phone.
 *
 * A page can also take KEYS that are not in its config — see `AddableKeys`.
 * They are part of the draft like the boxes are: added, renamed and removed
 * in the editor, and saved or thrown away with everything else by one Save
 * or Cancel.
 */

export interface LayoutElement {
  /** Stable id, unique within the page. Saved to disk — never change one lightly. */
  id: string;
  /** What the editor calls it. */
  label: string;
  /** The element's content when the page is free-placed. */
  render: () => ComponentChildren;
  /** Stretch the content to fill its box (keys, cards) rather than sit at the top. */
  fill?: boolean;
  /**
   * A key added in the editor rather than written in the config. Removing
   * one deletes it; anything else is only hidden, and waits in the tray.
   */
  added?: boolean;
}

/**
 * Keys a page lets the editor add: the actions on offer, and how to draw a
 * key carrying one. A page that passes nothing gets no Add key button.
 */
export interface AddableKeys {
  /** Everything that can be put on a key, grouped. Called as the picker opens. */
  catalog: () => ActionGroup[];
  /** Draw one added key. */
  render: (button: PageButton) => ComponentChildren;
  /**
   * The page's own keys, by element id. A new key takes the size of one of
   * these (or of the last key added) so it matches the keys beside it.
   */
  like?: readonly string[];
  /** A new key's natural size in rem, for a page with no key to copy. */
  size?: { w: number; h: number };
}

/**
 * An id from dashboard.yaml, made safe to use as a layout key or element id.
 *
 * The server only keeps ids of letters, digits and `_ . : -`; anything else
 * would be dropped there and the element would quietly fall off the page.
 */
export function layoutIdOf(id: string): string {
  return id.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 80) || '_';
}

/**
 * Tag the flow layout's nodes so the editor can measure them, for nodes a
 * page cannot tag in JSX (a component's own root, a grid's children).
 *
 * `selectors` maps an element id to a CSS selector inside the container;
 * `children` maps a selector to the ids of that node's children, in order.
 * Run only at measure time, so the cost is one query per element, once.
 */
export function tagFlow(
  container: HTMLElement,
  selectors: Record<string, string>,
  children: Record<string, readonly string[]> = {},
): void {
  for (const [id, selector] of Object.entries(selectors)) {
    container.querySelector(selector)?.setAttribute('data-layout-id', id);
  }
  for (const [selector, ids] of Object.entries(children)) {
    const parent = container.querySelector(selector);
    if (!parent) continue;
    ids.forEach((id, i) => parent.children[i]?.setAttribute('data-layout-id', id));
  }
}

interface EditState {
  key: string;
  draft: PageLayout;
  selected: string | null;
  /** The lines the element being dragged is held to, while it is. */
  guides?: Guide[];
  /** The page's added keys, as edited. Absent on a page that takes none. */
  buttons?: PageButton[];
}

/**
 * Whether dragging pulls toward nearby neighbours and grid lines. On by default;
 * the toolbar switches it, and holding Alt suspends it for one drag. Kept for
 * the visit only — it is a way of working, not part of a layout.
 */
const snapping = signal(true);

/** The page being edited, if any. Only one at a time, on purpose. */
export const layoutEdit = signal<EditState | null>(null);

/** Whether the Add key picker is open. Only ever while editing. */
const picking = signal(false);

/**
 * The arranged AREA's size in pixels, and what one rem is, right now.
 *
 * Kept in a signal so everything re-fits together when the window, or the
 * panel's own viewport, changes size. Only one page is ever mounted, so one
 * signal is enough. The layout's own page is fitted inside this area — see
 * `fitPage` — and boxes are percentages of that page.
 */
const page = signal({ width: 0, height: 0, rem: 16 });

/** The layout's page, in pixels inside the area, plus the current rem. */
interface Canvas {
  left: number;
  top: number;
  width: number;
  height: number;
  rem: number;
}

function canvasOf(layout: PageLayout): Canvas {
  const area = page.value;
  return { ...fitPage(layout[PAGE_BOX_ID], area.width, area.height), rem: area.rem };
}

function readPage(node: HTMLElement): void {
  const rect = node.getBoundingClientRect();
  const next = { width: rect.width, height: rect.height, rem: rootRem() };
  const now = page.peek();
  if (now.width !== next.width || now.height !== next.height || now.rem !== next.rem) page.value = next;
}

/** How near, in screen pixels, an edge has to come to a line to be caught by it. */
const SNAP_REACH_PX = 8;

/** Where an element goes when it is added back from the tray with no box of its own. */
const NEW_BOX: LayoutBox = { x: 5, y: 5, w: 30, h: 20 };

/** A new key's natural size in rem when the page has no key to copy: one md key. */
const KEY_SIZE = { w: 9, h: 7 };

function setFrame(on: boolean): void {
  const root = document.documentElement;
  if (on) root.setAttribute('data-layout-frame', '');
  else root.removeAttribute('data-layout-frame');
  if (!on) picking.value = false;
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}

function boxStyle(box: LayoutBox): JSX.CSSProperties {
  return { left: `${box.x}%`, top: `${box.y}%`, width: `${box.w}%`, height: `${box.h}%` };
}

/**
 * The content's own box: its natural size, scaled to fit.
 *
 * `zoom` rather than `transform: scale()`. Both make text, icons, padding
 * and radii grow as one picture, but tiles and keys sit on their own
 * compositor layers for their press animations, and a scaled layer is a
 * bitmap stretched — soft at 2x on a panel read from across a room. Zoom
 * scales the layout itself, so everything is drawn sharp at its final size.
 * It only changes when a layout is saved or the screen is resized, never
 * during an animation, so nothing is laid out per frame. Supported by every
 * Chromium (the Navigator's 102 included) and by Safari.
 *
 * Width and height are written in rem and so are scaled by the zoom along
 * with the content, which is exactly what makes the body fill its box.
 */
function bodyStyle(box: LayoutBox, canvas: Canvas): JSX.CSSProperties | undefined {
  if (!box.bw || !box.bh) return undefined;
  const scale = contentScale(box, canvas.width, canvas.height, canvas.rem);
  return {
    right: 'auto',
    bottom: 'auto',
    width: `${box.bw}rem`,
    height: `${box.bh}rem`,
    // Not clipped: the natural size is rounded on its way to disk, and a
    // hair lost there must not shave the last glyph off a readout.
    overflow: 'visible',
    zoom: Math.round(scale * 10000) / 10000,
  };
}

/** Whether this panel should offer the Edit button at all. */
function editorAvailable(): boolean {
  // The Navigator itself is the wrong place to arrange anything: it has no
  // pointer precision and nobody to read the toolbar from arm's length. The
  // switch is per panel, so the same panel opened in Chrome gets the button.
  // Somebody setting the panel up from a computer has it without the switch:
  // arranging the panel's pages is part of setting it up.
  return (prefs.value.layoutEditing || isSetup()) && !narrow.value && !deviceInfo().isRoomNavigator;
}

export function Arrange({
  layoutKey,
  label,
  elements,
  flow,
  beforeMeasure,
  addable,
  class: className,
}: {
  layoutKey: string;
  label: string;
  elements: LayoutElement[];
  flow: ComponentChildren;
  /** Tag flow nodes with `data-layout-id` that the page could not tag in JSX. */
  beforeMeasure?: (container: HTMLElement) => void;
  /** Let the editor add keys to this page. */
  addable?: AddableKeys;
  class?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const edit = layoutEdit.value?.key === layoutKey ? layoutEdit.value : null;
  const saved = narrow.value ? undefined : prefs.value.pageLayouts[layoutKey];
  const layout = edit?.draft ?? saved;
  const savedButtons = prefs.value.pageButtons[layoutKey] ?? [];
  // The draft's keys while editing — including none, once the last is
  // removed — and the saved ones otherwise.
  const buttons = addable ? (edit ? (edit.buttons ?? []) : savedButtons) : [];
  const all =
    addable && buttons.length > 0
      ? [...elements, ...buttons.map((b) => addedElement(b, addable))]
      : elements;

  // Before paint, so a scaled page never shows one frame at the wrong size.
  const free = !!layout;
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || !free) return;
    readPage(node);
    const observer = new ResizeObserver(() => readPage(node));
    observer.observe(node);
    return () => observer.disconnect();
  }, [free, layoutKey]);

  // Leaving the page, or switching Controls pages, abandons an edit rather
  // than leaving the frame and a draft behind for a page that is gone.
  useEffect(
    () => () => {
      if (layoutEdit.value?.key === layoutKey) {
        layoutEdit.value = null;
        setFrame(false);
      }
    },
    [layoutKey],
  );

  // Editing is activity. Without this the screensaver would take the screen
  // — and unmount the page, and the draft with it — while somebody is
  // thinking about where the clock should go.
  useEffect(() => {
    if (!edit) return;
    const timer = setInterval(markActivity, 20_000);
    return () => clearInterval(timer);
  }, [!!edit]);

  async function begin() {
    markActivity();
    setFrame(true);
    // Measure AFTER the frame has applied: the flow reflows into the 16:10
    // box, and the boxes have to describe that, not the window it was in.
    await nextFrame();
    let draft: PageLayout = {};
    if (ref.current) readPage(ref.current);
    const area = page.peek();
    if (saved) {
      // A layout saved before pages and scaling were recorded has neither a
      // page shape nor natural sizes. Give it this page and the sizes it is
      // drawn at now, so from here on it behaves like any other.
      const within = fitPage(saved[PAGE_BOX_ID], area.width, area.height);
      for (const [id, box] of Object.entries(saved)) {
        draft[id] = withBase({ ...box }, within.width, within.height, area.rem);
      }
    } else if (ref.current) {
      beforeMeasure?.(ref.current);
      draft = measureBoxes(ref.current, all.map((e) => e.id));
    }
    // The shape of the page this layout is a picture of.
    if (!draft[PAGE_BOX_ID]) draft[PAGE_BOX_ID] = pageBox(area.width, area.height, area.rem);
    layoutEdit.value = {
      key: layoutKey,
      draft,
      selected: null,
      ...(addable ? { buttons: savedButtons.map((b) => ({ ...b })) } : {}),
    };
  }

  const editButton =
    !edit && editorAvailable() ? (
      <button type="button" class="arrange-edit" onClick={() => void begin()}>
        <Icon name="grid" size="1.125rem" weight={1.8} />
        <span>Edit layout</span>
      </button>
    ) : null;

  if (!layout) {
    return (
      <div class={className ? `arrange ${className}` : 'arrange'} ref={ref}>
        {flow}
        {editButton}
      </div>
    );
  }

  const canvas = canvasOf(layout);

  return (
    <div
      class={className ? `arrange ${className}` : 'arrange'}
      data-free=""
      data-editing={edit ? '' : undefined}
      ref={ref}
    >
      {/* The layout's own page: the largest rectangle of the shape it was
          made on that fits here, centred. Every box is a percentage of it. */}
      <div
        class="arrange-canvas"
        ref={canvasRef}
        style={{
          left: `${canvas.left}px`,
          top: `${canvas.top}px`,
          width: `${canvas.width}px`,
          height: `${canvas.height}px`,
        }}
        onPointerDown={(e) => {
          // A press on empty canvas clears the selection.
          if (edit && e.target === e.currentTarget) select(null);
        }}
      >
        {all.map((element) => {
          const box = layout[element.id];
          if (!box || box.hidden) return null;
          return (
            <FreeItem
              key={element.id}
              element={element}
              box={box}
              editing={!!edit}
              selected={edit?.selected === element.id}
              canvas={canvas}
              canvasRef={canvasRef}
            />
          );
        })}
        {edit?.guides?.map((guide) => (
          <span
            key={`${guide.axis}${guide.at}`}
            class="arrange-guide"
            data-axis={guide.axis}
            style={guide.axis === 'x' ? { left: `${guide.at}%` } : { top: `${guide.at}%` }}
          />
        ))}
      </div>
      {editButton}
      {edit ? (
        <Toolbar label={label} elements={all} edit={edit} canvas={canvas} addable={addable} />
      ) : null}
      {edit && addable && picking.value ? (
        <KeyPicker addable={addable} buttons={buttons} onPick={(option) => addKey(option, addable, all, canvas)} />
      ) : null}
    </div>
  );
}

/** An added key, as an element the editor can place like any other. */
function addedElement(button: PageButton, addable: AddableKeys): LayoutElement {
  return {
    id: button.id,
    label: button.name || 'Unnamed key',
    fill: true,
    added: true,
    render: () => addable.render(button),
  };
}

function select(id: string | null): void {
  const edit = layoutEdit.value;
  if (edit && edit.selected !== id) layoutEdit.value = { ...edit, selected: id };
}

function updateBox(id: string, box: LayoutBox | null, guides?: Guide[]): void {
  const edit = layoutEdit.value;
  if (!edit) return;
  const draft = { ...edit.draft };
  if (box) draft[id] = box;
  else delete draft[id];
  layoutEdit.value = { ...edit, draft, guides };
}

function clearGuides(): void {
  const edit = layoutEdit.value;
  if (edit?.guides?.length) layoutEdit.value = { ...edit, guides: undefined };
}

/**
 * Put a new key carrying `option` on the page being edited, and select it.
 *
 * It takes the size of the last key added, or else of a key the page
 * already has, so it arrives looking like its neighbours — and the first
 * free spot big enough, so it does not land on top of one of them.
 */
function addKey(option: ActionOption, addable: AddableKeys, elements: LayoutElement[], canvas: Canvas): void {
  const edit = layoutEdit.value;
  if (!edit) return;
  const buttons = edit.buttons ?? [];
  if (buttons.length >= PAGE_BUTTON_LIMITS.perPage) {
    showToast(`A page can take ${PAGE_BUTTON_LIMITS.perPage} added keys`, 'error');
    return;
  }

  // An id nothing on the page has, written or added: the box is keyed by it.
  const taken = new Set([...elements.map((e) => e.id), ...Object.keys(edit.draft)]);
  let n = buttons.length + 1;
  while (taken.has(`added-${n}`)) n += 1;
  const id = `added-${n}`;

  const template = [...buttons.map((b) => b.id).reverse(), ...(addable.like ?? [])]
    .map((other) => edit.draft[other])
    .find((box): box is LayoutBox => !!box && !box.hidden);
  const natural = addable.size ?? KEY_SIZE;
  const size: LayoutBox = template
    ? { x: 0, y: 0, w: template.w, h: template.h, ...(template.bw && template.bh ? { bw: template.bw, bh: template.bh } : {}) }
    : {
        x: 0,
        y: 0,
        w: canvas.width > 0 ? ((natural.w * canvas.rem) / canvas.width) * 100 : 15,
        h: canvas.height > 0 ? ((natural.h * canvas.rem) / canvas.height) * 100 : 15,
      };
  const others = Object.entries(edit.draft)
    .filter(([other]) => other !== PAGE_BOX_ID)
    .map(([, box]) => box);
  const spot = freeSpot(others, size.w, size.h, { within: contentRegion(others) }) ?? { x: NEW_BOX.x, y: NEW_BOX.y };
  const box = withBase(clampBox({ ...size, ...spot }), canvas.width, canvas.height, canvas.rem);

  layoutEdit.value = {
    ...edit,
    draft: { ...edit.draft, [id]: box },
    buttons: [...buttons, { id, action: option.id, name: option.name, icon: option.icon }],
    selected: id,
    guides: undefined,
  };
  picking.value = false;
  markActivity();
}

/** Take an added key off the page for good: its box goes with it. */
function removeKey(id: string): void {
  const edit = layoutEdit.value;
  if (!edit?.buttons) return;
  const draft = { ...edit.draft };
  delete draft[id];
  layoutEdit.value = {
    ...edit,
    draft,
    buttons: edit.buttons.filter((b) => b.id !== id),
    selected: edit.selected === id ? null : edit.selected,
  };
}

function renameKey(id: string, name: string): void {
  const edit = layoutEdit.value;
  if (!edit?.buttons) return;
  layoutEdit.value = {
    ...edit,
    buttons: edit.buttons.map((b) => (b.id === id ? { ...b, name: name.slice(0, PAGE_BUTTON_LIMITS.nameMax) } : b)),
  };
}

function isAdded(id: string): boolean {
  return layoutEdit.value?.buttons?.some((b) => b.id === id) ?? false;
}

/** Every other element on the page that is showing: what a drag can line up with. */
function neighbours(id: string): LayoutBox[] {
  const draft = layoutEdit.value?.draft ?? {};
  return Object.entries(draft)
    .filter(([other, box]) => other !== id && other !== PAGE_BOX_ID && !box.hidden)
    .map(([, box]) => box);
}

interface Drag {
  pointer: number;
  corner: Corner | null;
  startX: number;
  startY: number;
  width: number;
  height: number;
  box: LayoutBox;
}

function FreeItem({
  element,
  box,
  editing,
  selected,
  canvas,
  canvasRef,
}: {
  element: LayoutElement;
  box: LayoutBox;
  editing: boolean;
  selected: boolean;
  canvas: Canvas;
  canvasRef: { current: HTMLDivElement | null };
}) {
  const drag = useRef<Drag | null>(null);

  function start(e: PointerEvent, corner: Corner | null) {
    if (e.button !== 0 || !canvasRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = canvasRef.current.getBoundingClientRect();
    drag.current = {
      pointer: e.pointerId,
      corner,
      startX: e.clientX,
      startY: e.clientY,
      width: rect.width,
      height: rect.height,
      box,
    };
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    select(element.id);
    markActivity();
  }

  function move(e: PointerEvent) {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId) return;
    const dx = ((e.clientX - d.startX) / d.width) * 100;
    const dy = ((e.clientY - d.startY) / d.height) * 100;
    const min = PAGE_LAYOUT_LIMITS.minSize;
    // Shift scales the whole element, text included, and is left alone: a
    // scale that jumped to meet a line would change both directions at once.
    if (d.corner && e.shiftKey) {
      updateBox(element.id, resizeBox(d.box, d.corner, dx, dy, min));
      return;
    }
    // Alt lets go of the snapping for as long as it is held.
    if (!snapping.value || e.altKey) {
      updateBox(element.id, d.corner ? reshapeBox(d.box, d.corner, dx, dy, min) : moveBox(d.box, dx, dy));
      return;
    }
    // The reach is the same distance on screen in both directions.
    const thresholdX = (SNAP_REACH_PX / d.width) * 100;
    const thresholdY = (SNAP_REACH_PX / d.height) * 100;
    const options = { others: neighbours(element.id), thresholdX, thresholdY };
    // A plain drag changes the shape and leaves text the size it is.
    const snapped = d.corner
      ? snapReshape(d.box, d.corner, dx, dy, options, min)
      : snapMove(d.box, dx, dy, options);
    updateBox(element.id, snapped.box, snapped.guides);
  }

  function end(e: PointerEvent) {
    if (drag.current?.pointer !== e.pointerId) return;
    drag.current = null;
    clearGuides();
  }

  const handlers = {
    onPointerMove: move,
    onPointerUp: end,
    onPointerCancel: end,
  };

  return (
    <div
      class={element.fill ? 'free-item free-fill' : 'free-item'}
      data-selected={selected ? '' : undefined}
      /* The name tag sits above the box so it never covers the element —
         except at the very top of the page, where above is off screen. */
      data-top={box.y < 4 ? '' : undefined}
      style={boxStyle(box)}
    >
      <div class="free-item-body" style={bodyStyle(box, canvas)}>
        {element.render()}
      </div>
      {editing ? (
        <div
          class="free-grab"
          onPointerDown={(e) => start(e, null)}
          {...handlers}
          aria-label={`Move ${element.label}`}
        >
          <span class="free-tag">
            <span class="free-label truncate">{element.label}</span>
            {/* A written element is hidden, and waits in the tray; an added
                key is removed, because the tray has nothing to put back. */}
            <button
              type="button"
              class="free-hide"
              aria-label={element.added ? `Remove ${element.label}` : `Hide ${element.label}`}
              title={element.added ? 'Remove this key' : 'Hide — it waits in the toolbar'}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                if (element.added) {
                  removeKey(element.id);
                } else {
                  updateBox(element.id, { ...box, hidden: true });
                  select(null);
                }
              }}
            >
              <Icon name={element.added ? 'close' : 'minus'} size="0.75rem" weight={2.6} />
            </button>
          </span>
          {(['n', 'e', 's', 'w', 'nw', 'ne', 'sw', 'se'] as const).map((corner) => (
            <span
              key={corner}
              class="free-handle"
              data-corner={corner}
              onPointerDown={(e) => start(e, corner)}
              {...handlers}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function Toolbar({
  label,
  elements,
  edit,
  canvas,
  addable,
}: {
  label: string;
  elements: LayoutElement[];
  edit: EditState;
  canvas: Canvas;
  addable: AddableKeys | undefined;
}) {
  // Keyboard nudging for the selected element: arrows move it by half a
  // percent, Shift by two; Delete hides it (or removes an added key);
  // Escape lets go of it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Typing a key's name is typing, not nudging: Backspace there must
      // delete a letter, not the key.
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
      if (picking.value) {
        if (e.key === 'Escape') picking.value = false;
        return;
      }
      const current = layoutEdit.value;
      const id = current?.selected;
      if (!current || !id) return;
      const box = current.draft[id];
      if (!box) return;
      const step = e.shiftKey ? 2 : 0.5;
      const delta: Record<string, [number, number]> = {
        ArrowLeft: [-step, 0],
        ArrowRight: [step, 0],
        ArrowUp: [0, -step],
        ArrowDown: [0, step],
      };
      const d = delta[e.key];
      if (d) {
        e.preventDefault();
        updateBox(id, moveBox(box, d[0], d[1]));
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        if (isAdded(id)) {
          removeKey(id);
        } else {
          updateBox(id, { ...box, hidden: true });
          select(null);
        }
      } else if (e.key === 'Escape') {
        select(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const offPage = elements.filter((el) => {
    const box = edit.draft[el.id];
    return !box || box.hidden;
  });

  const finish = () => {
    layoutEdit.value = null;
    setFrame(false);
    markActivity();
  };

  const selectedKey = edit.buttons?.find((b) => b.id === edit.selected) ?? null;

  /**
   * The keys as they will be saved. A name cleared and left empty gets its
   * action's own name back rather than saving a key with no label.
   */
  const keysToSave = (): PageButton[] | undefined => {
    if (!edit.buttons) return undefined;
    if (edit.buttons.every((b) => b.name.trim())) return edit.buttons;
    const names = new Map<string, string>();
    for (const group of addable?.catalog() ?? []) for (const o of group.options) names.set(o.id, o.name);
    return edit.buttons.map((b) => (b.name.trim() ? b : { ...b, name: names.get(b.action) ?? 'Key' }));
  };

  return (
    <div class="layout-bar" role="toolbar" aria-label={`Arrange ${label}`}>
      <span class="layout-bar-title truncate">Arranging {label}</span>

      {selectedKey ? (
        <label class="layout-name">
          <span class="layout-name-label">Name</span>
          <input
            type="text"
            class="layout-name-input"
            value={selectedKey.name}
            maxLength={PAGE_BUTTON_LIMITS.nameMax}
            spellcheck={false}
            aria-label="Key name"
            onInput={(e) => renameKey(selectedKey.id, (e.currentTarget as HTMLInputElement).value)}
            onKeyDown={(e) => {
              // Enter is done; Escape is done too, and lets go of the key.
              if (e.key === 'Enter' || e.key === 'Escape') (e.currentTarget as HTMLInputElement).blur();
              if (e.key === 'Escape') select(null);
            }}
          />
        </label>
      ) : null}

      {offPage.length > 0 ? (
        <div class="layout-bar-tray" aria-label="Not on the page">
          {offPage.map((el) => (
            <button
              type="button"
              key={el.id}
              class="layout-chip"
              onClick={() => {
                const box = edit.draft[el.id];
                const { width, height, rem } = canvas;
                updateBox(
                  el.id,
                  box ? { ...box, hidden: undefined } : withBase(clampBox(NEW_BOX), width, height, rem),
                );
                select(el.id);
              }}
            >
              <Icon name="plus" size="0.875rem" weight={2.4} />
              <span class="truncate">{el.label}</span>
            </button>
          ))}
        </div>
      ) : null}

      <div class="layout-bar-actions">
        {addable ? (
          <button
            type="button"
            class="layout-btn"
            aria-haspopup="dialog"
            aria-expanded={picking.value}
            onClick={() => {
              picking.value = !picking.value;
              markActivity();
            }}
          >
            <Icon name="plus" size="1rem" weight={2.2} />
            <span>Add key</span>
          </button>
        ) : null}
        <button
          type="button"
          class="layout-btn"
          aria-pressed={snapping.value}
          title="Pull elements onto nearby grid lines and each other's edges. Hold Alt while dragging to place freely."
          onClick={() => {
            snapping.value = !snapping.value;
          }}
        >
          <Icon name="grid" size="1rem" weight={2} />
          <span>Snap</span>
        </button>
        <button
          type="button"
          class="layout-btn"
          onClick={() => {
            setPageLayout(edit.key, null);
            finish();
            showToast(`${label} is back to its default layout`);
          }}
        >
          <Icon name="refresh" size="1rem" weight={2} />
          <span>Reset page</span>
        </button>
        <button type="button" class="layout-btn" onClick={finish}>
          <Icon name="close" size="1rem" weight={2} />
          <span>Cancel</span>
        </button>
        <button
          type="button"
          class="layout-btn is-primary"
          onClick={() => {
            setPageLayout(edit.key, edit.draft, keysToSave());
            finish();
            showToast(`${label} layout saved`);
          }}
        >
          <Icon name="check" size="1rem" weight={2.2} />
          <span>Save</span>
        </button>
      </div>
    </div>
  );
}

/**
 * The list of everything a new key can do, grouped by the device or page it
 * belongs to, with a filter on top — a config with a television, a Desk Pro,
 * two key lights and a dozen scenes offers well over fifty.
 *
 * Built when it opens rather than kept up to date: the catalog only changes
 * with the config, and names read from Home Assistant once are fine for the
 * length of one visit to this list.
 */
function KeyPicker({
  addable,
  buttons,
  onPick,
}: {
  addable: AddableKeys;
  buttons: readonly PageButton[];
  onPick: (option: ActionOption) => void;
}) {
  const [query, setQuery] = useState('');
  const groups = useMemo(() => addable.catalog(), [addable]);
  const filter = useRef<HTMLInputElement>(null);
  // Straight into the filter. The `autofocus` attribute would not do it: a
  // browser honours that once per page load, not for a dialog opened later.
  useEffect(() => filter.current?.focus(), []);
  const onPage = new Set(buttons.map((b) => b.action));

  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = groups
    .map((group) => {
      if (words.length === 0) return group;
      // Every word somewhere in the option or its group: "lg laptop" finds
      // the LG's Laptop input without knowing which field says which.
      const options = group.options.filter((o) => {
        const text = `${group.name} ${o.label} ${o.detail ?? ''} ${o.name}`.toLowerCase();
        return words.every((w) => text.includes(w));
      });
      return { ...group, options };
    })
    .filter((group) => group.options.length > 0);

  const close = () => {
    picking.value = false;
  };

  return (
    <div
      class="key-picker-scrim"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div class="key-picker" role="dialog" aria-label="Add a key">
        <div class="key-picker-head">
          <span class="key-picker-title">Add a key</span>
          <button type="button" class="key-picker-close" aria-label="Close" onClick={close}>
            <Icon name="close" size="1rem" weight={2.2} />
          </button>
        </div>
        <input
          type="search"
          class="key-picker-filter"
          placeholder="Filter — a device, an input, a scene…"
          value={query}
          spellcheck={false}
          ref={filter}
          aria-label="Filter actions"
          onInput={(e) => setQuery((e.currentTarget as HTMLInputElement).value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              close();
            }
            // Enter takes the first match, so typing "laptop" + Enter is the
            // whole gesture.
            const first = shown[0]?.options[0];
            if (e.key === 'Enter' && first) onPick(first);
          }}
        />
        <div class="key-picker-list">
          {shown.length === 0 ? (
            <div class="key-picker-empty">
              {groups.length === 0
                ? 'Nothing to add yet. Keys come from the devices, scenes and keys in dashboard.yaml.'
                : 'Nothing matches that.'}
            </div>
          ) : (
            shown.map((group) => (
              <section key={group.id} class="key-picker-group">
                <h3 class="key-picker-group-name">{group.name}</h3>
                {group.options.map((option) => (
                  <button
                    type="button"
                    key={option.id}
                    class="key-picker-option"
                    onClick={() => onPick(option)}
                  >
                    <span class="key-picker-icon">
                      <Icon name={hasIcon(option.icon) ? option.icon : 'grid'} size="1.125rem" weight={1.8} />
                    </span>
                    <span class="key-picker-text">
                      <span class="key-picker-label truncate">{option.label}</span>
                      {option.detail ? <span class="key-picker-detail truncate">{option.detail}</span> : null}
                    </span>
                    {onPage.has(option.id) ? <span class="key-picker-badge">On page</span> : null}
                  </button>
                ))}
              </section>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
