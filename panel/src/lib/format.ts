/**
 * Formatting helpers.
 *
 * Intl.* formatter construction is expensive and this runs on a CPU that is
 * deprioritised behind a video pipeline, so every formatter is memoised.
 * Rebuilding a DateTimeFormat once per second for a ticking clock is exactly
 * the kind of quiet waste that shows up as jank on this hardware.
 */

const dtCache = new Map<string, Intl.DateTimeFormat>();
const numCache = new Map<string, Intl.NumberFormat>();

/** Used when the configured locale is rejected; the one theme.ts uses too. */
const FALLBACK_LOCALE = 'en-GB';

/** Each bad locale/zone is reported once, not once per formatter shape. */
const warned = new Set<string>();

/**
 * Build a formatter, degrading instead of throwing.
 *
 * `ui.locale` and `ui.timezone` come straight from config, and Chromium 102
 * rejects things a newer engine accepts: `en_GB` (underscore) is a
 * RangeError, and so is a zone its older tzdata lacks (`Europe/Kyiv`). The
 * Home clock formats on every render, so a throw here reaches the
 * ErrorBoundary, which reloads, which throws again -- a reload loop on every
 * panel that nobody at the wall can break. A clock in the wrong locale or in
 * the device's own zone is a far better failure than no panel at all.
 *
 * Tries, in order: as configured; the fallback locale (the locale was bad);
 * no `timeZone`, so the device's own clock, as theme.ts does (the zone was
 * bad); both. The result is cached under the caller's key, so a bad config
 * costs these attempts once, not once a second.
 */
function build<O extends object, F>(make: (locale: string, opts: O) => F, locale: string, opts: O): F {
  try {
    return make(locale, opts);
  } catch (err) {
    const zone = (opts as { timeZone?: string }).timeZone;
    const noZone: O = { ...opts, timeZone: undefined };
    const attempts: [string, O][] = [[FALLBACK_LOCALE, opts], [locale, noZone], [FALLBACK_LOCALE, noZone]];
    for (const [l, o] of attempts) {
      try {
        const f = make(l, o);
        if (!warned.has(`${locale}|${zone}`)) {
          warned.add(`${locale}|${zone}`);
          console.warn('[panel] locale or timezone rejected:', locale, zone, err);
        }
        return f;
      } catch {
        // Try the next, safer combination.
      }
    }
    throw err;
  }
}

function dtf(locale: string, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = locale + '|' + JSON.stringify(opts);
  let f = dtCache.get(key);
  if (!f) {
    f = build((l, o) => new Intl.DateTimeFormat(l, o), locale, opts);
    dtCache.set(key, f);
  }
  return f;
}

function nf(locale: string, opts: Intl.NumberFormatOptions): Intl.NumberFormat {
  const key = locale + '|' + JSON.stringify(opts);
  let f = numCache.get(key);
  if (!f) {
    f = build((l, o) => new Intl.NumberFormat(l, o), locale, opts);
    numCache.set(key, f);
  }
  return f;
}

export interface TimeOpts {
  locale: string;
  timezone: string;
  hour12: boolean;
}

/**
 * "14:32" or "2:32" — no seconds; a wall clock that ticks is noise.
 *
 * **The meridiem is deliberately excluded**, even in 12-hour mode. Every
 * caller renders it separately via `formatMeridiem`, in smaller type beside
 * the digits, because "PM" at clock size looks like part of the time. Letting
 * `Intl` include it here produced "2:32 PM PM" on both clocks.
 *
 * Nor can it simply be sliced off the end: some locales lead with it
 * (`下午2:32`), so the day-period part is removed structurally.
 */
export function formatTime(d: Date, { locale, timezone, hour12 }: TimeOpts): string {
  const parts = dtf(locale, {
    // A 12-hour clock reading "02:32" looks like a 24-hour one that has gone
    // wrong; a 24-hour clock reading "2:32" looks unpadded. Each gets the
    // convention it is expected in.
    hour: hour12 ? 'numeric' : '2-digit',
    minute: '2-digit',
    hour12,
    timeZone: timezone,
  }).formatToParts(d);

  return parts
    .filter((p) => p.type !== 'dayPeriod')
    .map((p) => p.value)
    .join('')
    .trim();
}

/** "9:42 PM" on a 12-hour clock, "21:42" on a 24-hour one — a time in a sentence, with nothing set small. */
export function formatClock(d: Date, opts: TimeOpts): string {
  const time = formatTime(d, opts);
  const meridiem = opts.hour12 ? formatMeridiem(d, opts) : '';
  return meridiem ? `${time} ${meridiem}` : time;
}

/** "PM" — rendered small next to a 12h clock, omitted for 24h. */
export function formatMeridiem(d: Date, { locale, timezone }: TimeOpts): string {
  const parts = dtf(locale, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
    timeZone: timezone,
  }).formatToParts(d);
  return parts.find((p) => p.type === 'dayPeriod')?.value ?? '';
}

/** "Friday, 15 August" */
export function formatDate(d: Date, { locale, timezone }: TimeOpts): string {
  return dtf(locale, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    timeZone: timezone,
  }).format(d);
}

/** "Wed 30 Sep" — a day heading in a list of dates. */
export function formatDayShort(d: Date, { locale, timezone }: TimeOpts): string {
  return dtf(locale, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: timezone,
  }).format(d);
}

/** "Aug 2024" — for the photo overlay. */
export function formatPhotoDate(iso: string, { locale, timezone }: TimeOpts): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return dtf(locale, { month: 'short', year: 'numeric', timeZone: timezone }).format(d);
}

/** Temperature with the unit the entity reported. Always one decimal or none. */
export function formatTemp(value: number, unit: string, locale: string): string {
  const decimals = Math.abs(value) < 100 ? 1 : 0;
  return (
    nf(locale, { minimumFractionDigits: decimals, maximumFractionDigits: decimals }).format(
      value,
    ) + unit
  );
}

export function formatNumber(value: number, locale: string, decimals = 0): string {
  return nf(locale, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(value);
}

/**
 * Up to `maxDecimals`, with trailing zeros dropped.
 *
 * This is the right default for readouts: 20.4 stays "20.4" but a thermostat
 * target of 22 reads "22", not "22.0". Doing it through Intl rather than
 * string-trimming keeps it correct in locales where the decimal separator is
 * a comma.
 */
export function formatDecimal(value: number, locale: string, maxDecimals = 1): string {
  return nf(locale, {
    minimumFractionDigits: 0,
    maximumFractionDigits: maxDecimals,
  }).format(value);
}

/** Seconds → "3:07" / "1:02:07". Used for media position. */
export function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
  return h > 0
    ? `${h}:${mm}:${String(sec).padStart(2, '0')}`
    : `${mm}:${String(sec).padStart(2, '0')}`;
}

/** "just now" / "4 min ago" / "2 h ago" / "3 d ago" */
export function formatRelative(epochMs: number, now = Date.now()): string {
  const delta = Math.max(0, now - epochMs);
  const mins = Math.floor(delta / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

/**
 * "light.living_room_ceiling" -> "Living Room Ceiling".
 *
 * Only a fallback: Home Assistant's `friendly_name` attribute wins whenever
 * it is present, which is nearly always.
 */
export function humanizeEntityId(entityId: string): string {
  const objectId = entityId.slice(entityId.indexOf('.') + 1);
  return objectId
    .split('_')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

export function domainOf(entityId: string): string {
  const i = entityId.indexOf('.');
  return i === -1 ? '' : entityId.slice(0, i);
}
