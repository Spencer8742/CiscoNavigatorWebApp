import { useEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { Slider } from '~/components/Slider.tsx';
import { formatDuration } from '~/lib/format.ts';

/**
 * Track position, and a way to move it.
 *
 * ## Why the position is computed here rather than pushed
 *
 * A speaker reports its position only when something changes.
 * Forwarding that would mean a message per second per speaker, waking the
 * panel's render loop continuously to move a bar a pixel — on a device whose
 * CPU sits behind a video pipeline and which is meant to idle into a
 * screensaver.
 *
 * So the backend sends the elapsed time *and the moment it was measured*, and
 * this component extrapolates: position = elapsed + (now − measuredAt). It
 * ticks locally at 1 Hz while playing and stops entirely when paused. The
 * result is a bar that moves smoothly on almost no traffic, and which
 * re-anchors exactly whenever a real update does arrive.
 */

/** What is shown over the bar for a moment a finger is on: a frame from there, a name for it, or both. */
export interface Peek {
  src: string | null;
  label: string | null;
}

export function Progress({
  elapsed,
  elapsedAt,
  duration,
  running,
  onSeek,
  peek,
  class: cls = '',
}: {
  elapsed: number | null;
  elapsedAt: number | null;
  duration: number | null;
  running: boolean;
  onSeek?: (seconds: number) => void;
  /**
   * Asked for the moment under the finger while the bar is being dragged —
   * a film's preview frame and the chapter it is in. Nothing is asked, and
   * nothing drawn, while nobody is touching it.
   */
  peek?: (seconds: number) => Peek;
  class?: string;
}) {
  const [now, setNow] = useState(() => Date.now());
  /** Set while a finger is on the bar, so ticks cannot fight the drag. */
  const [scrubbing, setScrubbing] = useState<number | null>(null);

  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);

  const base = elapsed ?? 0;
  const drift = running && elapsedAt ? Math.max(0, (now - elapsedAt) / 1000) : 0;
  const knownDuration = duration !== null && duration > 0;
  const position = scrubbing ?? (knownDuration ? Math.min(duration, base + drift) : base + drift);

  return (
    <div class={`np-progress ${cls}`}>
      <span class="np-time">{formatDuration(Math.round(position))}</span>
      {onSeek && knownDuration ? (
        <Scrub peek={peek ? peekAt(peek, scrubbing, duration) : null}>
          <Slider
            value={Math.round(position)}
            min={0}
            max={Math.round(duration)}
            step={1}
            ariaLabel="Track position"
            // No readout over the bar: the time on its left is this number
            // already, and follows the finger while it drags. A second copy
            // floated above the far end, and its row pushed the bar down out
            // of line with the two times beside it.
            onChange={(v, final) => {
              if (final) {
                setScrubbing(null);
                onSeek(v);
              } else {
                setScrubbing(v);
              }
            }}
          />
        </Scrub>
      ) : (
        <div
          class="np-progress-track"
          role="progressbar"
          aria-label="Track position"
          aria-valuemin={0}
          aria-valuemax={knownDuration ? Math.round(duration) : undefined}
          aria-valuenow={knownDuration ? Math.round(position) : undefined}
          data-indeterminate={knownDuration ? undefined : ''}
        >
          <div
            class="np-progress-fill"
            style={knownDuration ? { transform: `scaleX(${position / duration})` } : undefined}
          />
        </div>
      )}
      <span class="np-time">{knownDuration ? formatDuration(Math.round(duration)) : '--:--'}</span>
    </div>
  );
}

/** How often the frame over the bar may change while a finger moves along it. */
const PEEK_EVERY_MS = 160;

interface PeekNow extends Peek {
  /** Where along the bar, 0 to 1. */
  at: number;
  time: string;
}

function peekAt(peek: (seconds: number) => Peek, scrubbing: number | null, duration: number): PeekNow | 'idle' {
  if (scrubbing === null) return 'idle';
  return { ...peek(scrubbing), at: scrubbing / duration, time: formatDuration(Math.round(scrubbing)) };
}

/**
 * The bar, and — for a film — what is under the finger on it.
 *
 * A bar with nothing to peek at is the slider alone, exactly as it was: the
 * wrapper is only there to hang the picture from.
 */
function Scrub({ peek, children }: { peek: PeekNow | 'idle' | null; children: ComponentChildren }) {
  if (peek === null) return <>{children}</>;
  return (
    <div class="np-scrub">
      {peek !== 'idle' && (peek.src || peek.label) ? <ScrubPeek peek={peek} /> : null}
      {children}
    </div>
  );
}

/**
 * The frame and the chapter over the bar, following the finger.
 *
 * The finger moves every few milliseconds and each move names a different
 * frame; fetching them all would be a few hundred requests for pictures
 * nobody saw. So the picture changes at most every `PEEK_EVERY_MS`, to
 * whichever frame the finger is on by then — while the time and the chapter,
 * which cost nothing, keep up with it.
 *
 * The frame's box is hidden until one has actually loaded: a server that has
 * made no thumbnails for a file after all shows the chapter and the time
 * over the bar, not an empty rectangle.
 */
function ScrubPeek({ peek }: { peek: PeekNow }) {
  const src = useThrottled(peek.src, PEEK_EVERY_MS);
  const [loaded, setLoaded] = useState(false);
  const percent = Math.max(0, Math.min(100, peek.at * 100));
  return (
    // Kept off the ends, so that half of it is never outside the card.
    <div class="np-peek" style={{ left: `clamp(3rem, ${percent}%, calc(100% - 3rem))` }} aria-hidden="true">
      {src ? (
        <span class="np-peek-frame" hidden={!loaded}>
          <img src={src} alt="" draggable={false} onLoad={() => setLoaded(true)} onError={() => setLoaded(false)} />
        </span>
      ) : null}
      <span class="np-peek-text">
        {peek.label ? <span class="np-peek-label truncate">{peek.label}</span> : null}
        <span class="tnum">{peek.time}</span>
      </span>
    </div>
  );
}

/** `value`, but changing at most every `ms` — and always ending on the last one given. */
function useThrottled<T>(value: T, ms: number): T {
  const [shown, setShown] = useState(value);
  const last = useRef(0);
  useEffect(() => {
    const timer = setTimeout(() => {
      last.current = Date.now();
      setShown(value);
    }, Math.max(0, last.current + ms - Date.now()));
    return () => clearTimeout(timer);
  }, [value, ms]);
  return shown;
}
