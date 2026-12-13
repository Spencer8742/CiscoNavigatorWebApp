import { signal } from '@preact/signals';
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import type { ComponentChildren, JSX } from 'preact';
import type { LayoutBox, PageLayout } from '@shared/protocol.ts';
import { PAGE_LAYOUT_LIMITS } from '@shared/protocol.ts';
import { Icon } from '~/components/Icon.tsx';
import { markActivity, narrow, prefs, showToast } from '~/state/ui.ts';
import { setPageLayout } from '~/net/socket.ts';
import { deviceInfo } from '~/lib/device.ts';
import {
  PAGE_BOX_ID,
  clampBox,
  contentScale,
  fitPage,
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
}

/**
 * Whether dragging pulls toward nearby neighbours and grid lines. On by default;
 * the toolbar switches it, and holding Alt suspends it for one drag. Kept for
 * the visit only — it is a way of working, not part of a layout.
 */
const snapping = signal(true);

/** The page being edited, if any. Only one at a time, on purpose. */
export const layoutEdit = signal<EditState | null>(null);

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

function setFrame(on: boolean): void {
  const root = document.documentElement;
  if (on) root.setAttribute('data-layout-frame', '');
  else root.removeAttribute('data-layout-frame');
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
  return prefs.value.layoutEditing && !narrow.value && !deviceInfo().isRoomNavigator;
}

export function Arrange({
  layoutKey,
  label,
  elements,
  flow,
  beforeMeasure,
  class: className,
}: {
  layoutKey: string;
  label: string;
  elements: LayoutElement[];
  flow: ComponentChildren;
  /** Tag flow nodes with `data-layout-id` that the page could not tag in JSX. */
  beforeMeasure?: (container: HTMLElement) => void;
  class?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const edit = layoutEdit.value?.key === layoutKey ? layoutEdit.value : null;
  const saved = narrow.value ? undefined : prefs.value.pageLayouts[layoutKey];
  const layout = edit?.draft ?? saved;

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
      draft = measureBoxes(ref.current, elements.map((e) => e.id));
    }
    // The shape of the page this layout is a picture of.
    if (!draft[PAGE_BOX_ID]) draft[PAGE_BOX_ID] = pageBox(area.width, area.height, area.rem);
    layoutEdit.value = { key: layoutKey, draft, selected: null };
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
        {elements.map((element) => {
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
      {edit ? <Toolbar label={label} elements={elements} edit={edit} canvas={canvas} /> : null}
    </div>
  );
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
            <button
              type="button"
              class="free-hide"
              aria-label={`Hide ${element.label}`}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                updateBox(element.id, { ...box, hidden: true });
                select(null);
              }}
            >
              <Icon name="minus" size="0.75rem" weight={2.6} />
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
}: {
  label: string;
  elements: LayoutElement[];
  edit: EditState;
  canvas: Canvas;
}) {
  // Keyboard nudging for the selected element: arrows move it by half a
  // percent, Shift by two; Delete hides it; Escape lets go of it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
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
        updateBox(id, { ...box, hidden: true });
        select(null);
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

  return (
    <div class="layout-bar" role="toolbar" aria-label={`Arrange ${label}`}>
      <span class="layout-bar-title truncate">Arranging {label}</span>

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
            setPageLayout(edit.key, edit.draft);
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
