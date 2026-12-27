import { useCallback, useEffect, useRef } from 'preact/hooks';
import type { ComponentChildren, RefCallback } from 'preact';
import { Icon } from '~/components/Icon.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { useLeave } from '~/lib/leave.ts';
import { markActivity, sheetsOpen } from '~/state/ui.ts';

/**
 * The detail sheet: a card that fades in over the screen with an entity's
 * full controls, and fades out again when it is closed.
 *
 * A sheet rather than a separate route, because the context matters — you
 * opened *this* light from *this* room, and the dashboard staying visible
 * behind it says so. It also means dismissing is a tap anywhere outside,
 * which is far more forgiving on a wall panel than hunting for a back button.
 *
 * Notes:
 *  - Enters and leaves with `transform`/`opacity` only. No height or top
 *    animation.
 *  - Leaving is not this component's doing: its parent stops rendering it,
 *    and `useSheetLayer` keeps the node on screen for the length of the fade
 *    (lib/leave.ts). So every caller gets the fade without knowing of it.
 *  - The scrim is a flat colour by default; blur only when `ui.blur` is on,
 *    via the `--scrim` token (docs/ROOMOS.md §2).
 *  - Any interaction inside counts as activity, so the screensaver cannot
 *    take over while someone is mid-adjustment.
 */

export interface SheetProps {
  title: string;
  subtitle?: string;
  onClose: () => void;
  children?: ComponentChildren;
  actions?: ComponentChildren;
}

export function Sheet({ title, subtitle, onClose, children, actions }: SheetProps) {
  const panel = useRef<HTMLDivElement | null>(null);
  const layer = useSheetLayer();

  // Escape closes it. Irrelevant on the Navigator, essential when developing
  // in a desktop browser.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div class="sheet-layer" ref={layer} onPointerDown={() => markActivity()}>
      {/* Scrim. Pointer-down (not click) so dismissal feels immediate. */}
      <div class="sheet-scrim" onPointerDown={onClose} />

      <div class="sheet" ref={panel} role="dialog" aria-label={title} aria-modal="true">
        <div class="sheet-head">
          <div class="sheet-titles">
            <h2 class="sheet-title truncate">{title}</h2>
            {subtitle ? <div class="sheet-subtitle truncate">{subtitle}</div> : null}
          </div>
          {actions}
          <Pressable class="sheet-close p-sm" onPress={onClose} ariaLabel="Close">
            <Icon name="close" size="1.4rem" weight={2} />
          </Pressable>
        </div>

        <div class="sheet-body scroll">{children}</div>
      </div>
    </div>
  );
}

/**
 * The ref every sheet's layer carries, this component's and the hand-built
 * ones alike (the music browser, the queue, the pickers they open).
 *
 * It does two things a layer cannot do for itself: fades it out after its
 * component has gone (lib/leave.ts), and keeps `sheetsOpen` true to what is
 * on screen, which is how the nav comes to dim with the page.
 */
export function useSheetLayer(): RefCallback<HTMLDivElement> {
  const fade = useLeave<HTMLDivElement>();
  return useCallback(
    (node: HTMLDivElement | null) => {
      fade(node);
      // After the commit, and after leave() has put a closing layer back.
      queueMicrotask(countSheets);
    },
    [fade],
  );
}

/** The layers on screen that are not on their way out, in document order. */
function openLayers(): Element[] {
  // Counted from the document rather than kept as a tally: a tally that
  // missed one close would leave the nav dimmed, and unusable, for good.
  // `closest` and not a class test, because a picker inside a closing sheet
  // is going with it and carries no mark of its own.
  return [...document.querySelectorAll('.sheet-layer')].filter((layer) => !layer.closest('.is-leaving'));
}

function countSheets(): void {
  sheetsOpen.value = openLayers().length;
}

/**
 * The nav's share of the scrim.
 *
 * A sheet's layer is the page, and stops where the nav begins: one drawn
 * inside a screen cannot reach past it, and the rest are held to the same
 * box so that every card is centred in the same space. Left at that, the
 * page dims and the bar does not, which on a light theme is a bright band
 * along one edge of a dimmed panel.
 *
 * So the nav is covered separately: one of these for each sheet that is
 * open, because each sheet dims the page again and the bar has to keep up.
 * They fade in and out on the same clock as the scrims they stand in for.
 *
 * A press here is a press outside the card, and does what one anywhere else
 * outside it does. It is handed to the scrim of the sheet on top rather
 * than closing anything itself, so a sheet that refuses to close just now
 * (one that is busy) refuses here too.
 */
export function NavScrim() {
  const count = sheetsOpen.value;
  const pieces = [];
  for (let i = 0; i < count; i++) pieces.push(<NavScrimPiece key={i} />);
  return <>{pieces}</>;
}

function NavScrimPiece() {
  const piece = useLeave<HTMLDivElement>();
  return <div class="nav-scrim" ref={piece} onPointerDown={pressOutside} />;
}

function pressOutside(): void {
  markActivity();
  const layers = openLayers();
  const top = layers[layers.length - 1];
  // Nothing open after all: the count was stale, and this corrects it.
  if (!top) countSheets();
  else top.querySelector(':scope > .sheet-scrim')?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
}

/** A labelled group inside a sheet. */
export function SheetSection({
  label,
  children,
}: {
  label?: string;
  children?: ComponentChildren;
}) {
  return (
    <div class="sheet-section">
      {label ? <div class="sheet-section-label">{label}</div> : null}
      {children}
    </div>
  );
}

/**
 * A row of mutually exclusive options — HVAC modes, fan presets, sources.
 *
 * Wraps rather than scrolls: a horizontally scrolling strip of options on a
 * touch panel hides choices behind a gesture nobody discovers.
 */
export function OptionRow({
  options,
  value,
  onSelect,
  ariaLabel,
}: {
  options: { value: string; label: string; icon?: string }[];
  value: string | undefined;
  onSelect: (value: string) => void;
  ariaLabel?: string;
}) {
  return (
    <div class="option-row" role="group" aria-label={ariaLabel}>
      {options.map((opt) => (
        <Pressable
          key={opt.value}
          class={opt.value === value ? 'option is-selected' : 'option'}
          onPress={() => onSelect(opt.value)}
          ariaPressed={opt.value === value}
          ariaLabel={opt.label}
        >
          {opt.icon ? <Icon name={opt.icon} size="1.1rem" weight={1.8} /> : null}
          <span class="truncate">{opt.label}</span>
        </Pressable>
      ))}
    </div>
  );
}

/** A big primary on/off control for the top of a sheet. */
export function PowerButton({
  on,
  onPress,
  disabled,
  labelOn = 'On',
  labelOff = 'Off',
}: {
  on: boolean;
  onPress: () => void;
  disabled?: boolean;
  labelOn?: string;
  labelOff?: string;
}) {
  return (
    <Pressable
      class={on ? 'power-button is-on' : 'power-button'}
      onPress={onPress}
      disabled={disabled}
      ariaPressed={on}
      ariaLabel={on ? labelOn : labelOff}
    >
      <Icon name="power" size="1.5rem" weight={2} />
      <span>{on ? labelOn : labelOff}</span>
    </Pressable>
  );
}
