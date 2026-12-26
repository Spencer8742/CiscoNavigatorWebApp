import type {
  PlexChapter,
  PlexDetails,
  PlexItem,
  PlexKind,
  PlexMarker,
  PlexPerson,
  PlexStream,
  PlexVersion,
} from '@shared/protocol.ts';
import { ID_RE } from '~/plex/server.ts';
import type { ArtShape, PlexDirectory, PlexMedia, PlexMetadata, PlexStreamRaw } from '~/plex/server.ts';

/**
 * Plex's metadata, turned into what the panel draws.
 *
 * Nothing here talks to anything: each function takes what Plex said and a
 * way to register a picture, and returns the panel's own shape. That keeps
 * the rule "the panel never sees the server's address or its token" in one
 * place — `art` is the only way a picture gets out.
 */

export type ArtOf = (path: string | undefined, shape?: ArtShape) => string | null;

/** A summary is a paragraph on the panel; Plex's can be a page. */
const SUMMARY_MAX = 360;
/** The cast is a row of faces, not the credits. */
const CAST_MAX = 12;
const EXTRAS_MAX = 12;
/** More chapters than this is a file somebody cut by the minute, not a list to read. */
const CHAPTERS_MAX = 60;

export const PLAYABLE = new Set<PlexKind>(['movie', 'episode', 'clip', 'track', 'season', 'album', 'playlist']);
export const BROWSABLE = new Set<PlexKind>([
  'library', 'show', 'season', 'artist', 'album', 'folder', 'collection', 'playlist',
]);
export const AUDIO = new Set<PlexKind>(['artist', 'album', 'track']);
/** One file: what has a position, a duration and a set of streams. */
export const SINGLE = new Set<PlexKind>(['movie', 'episode', 'clip', 'track']);

export function kindOf(type: string | undefined): PlexKind {
  switch (type) {
    case 'movie': case 'show': case 'season': case 'episode':
    case 'artist': case 'album': case 'track': case 'clip':
    case 'collection': case 'playlist':
      return type;
    default:
      return 'folder';
  }
}

export function itemsOf(list: PlexMetadata[] | undefined, art: ArtOf): PlexItem[] {
  const out: PlexItem[] = [];
  for (const meta of list ?? []) {
    const item = itemOf(meta, art);
    if (item) out.push(item);
  }
  return out;
}

export function itemOf(meta: PlexMetadata, art: ArtOf): PlexItem | null {
  const id = meta.ratingKey;
  if (typeof id !== 'string' || !ID_RE.test(id)) return null;
  const kind = kindOf(meta.type);
  const single = SINGLE.has(kind);
  const viewOffset = typeof meta.viewOffset === 'number' ? meta.viewOffset : 0;
  const video = single && kind !== 'track';
  const group = kind === 'collection' || kind === 'playlist';
  return {
    id,
    kind,
    title: meta.title ?? 'Untitled',
    subtitle: subtitleOf(kind, meta),
    art: art(
      kind === 'episode' ? (meta.grandparentThumb ?? meta.thumb)
        : group ? (meta.thumb ?? meta.composite)
        : (meta.thumb ?? meta.parentThumb),
      AUDIO.has(kind) ? 'square' : 'poster',
    ),
    // Music has no page of its own to open into, so no picture is fetched
    // for one.
    backdrop: AUDIO.has(kind) ? null : art(meta.art ?? meta.grandparentArt ?? meta.parentArt, 'wide'),
    // An episode's own picture, beside its show's poster above: the poster is
    // what a shelf of mixed things wants, the frame what a season's list does.
    ...(kind === 'episode' ? { still: art(meta.thumb, 'still') } : {}),
    summary: summaryOf(meta),
    browsable: BROWSABLE.has(kind),
    playable: PLAYABLE.has(kind),
    duration: single && typeof meta.duration === 'number' ? Math.round(meta.duration / 1000) : null,
    resume: single && viewOffset > 5_000 ? Math.round(viewOffset / 1000) : null,
    ...(video ? { watched: (meta.viewCount ?? 0) > 0 } : {}),
    // A show or a season is watched when everything in it is — and says
    // nothing when Plex did not count, rather than claiming it is not.
    ...((kind === 'show' || kind === 'season') &&
    typeof meta.leafCount === 'number' && typeof meta.viewedLeafCount === 'number'
      ? { watched: meta.leafCount > 0 && meta.viewedLeafCount >= meta.leafCount }
      : {}),
  };
}

export function libraryOf(dir: PlexDirectory, art: ArtOf): PlexItem {
  const label = dir.type === 'movie' ? 'Movies' : 'TV Shows';
  return {
    id: dir.key as string,
    kind: 'library',
    title: dir.title ?? label,
    subtitle: label,
    art: art(dir.composite ?? dir.thumb),
    backdrop: null,
    summary: null,
    browsable: true,
    playable: false,
    duration: null,
    resume: null,
  };
}

/**
 * What a title is about, as one paragraph of plain text.
 *
 * A season rarely has a summary of its own and falls back to its show's. Cut
 * at a word, because it is sent with every item in a listing and only ever
 * drawn a few lines tall.
 */
export function summaryOf(meta: PlexMetadata): string | null {
  const raw = typeof meta.summary === 'string' && meta.summary.trim() ? meta.summary : meta.parentSummary;
  if (typeof raw !== 'string') return null;
  const text = raw.replace(/\s+/g, ' ').trim();
  if (!text) return null;
  if (text.length <= SUMMARY_MAX) return text;
  const cut = text.slice(0, SUMMARY_MAX);
  const space = cut.lastIndexOf(' ');
  return `${(space > SUMMARY_MAX * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.!?-]+$/, '')}…`;
}

export function subtitleOf(kind: PlexKind, meta: PlexMetadata): string | null {
  const parts: string[] = [];
  switch (kind) {
    case 'episode': {
      if (meta.grandparentTitle) parts.push(meta.grandparentTitle);
      const s = typeof meta.parentIndex === 'number' ? `S${meta.parentIndex}` : '';
      const e = typeof meta.index === 'number' ? `E${meta.index}` : '';
      if (s || e) parts.push(`${s}${s && e ? ' ' : ''}${e}`);
      break;
    }
    case 'season':
      if (meta.parentTitle) parts.push(meta.parentTitle);
      if (typeof meta.leafCount === 'number') parts.push(`${meta.leafCount} episodes`);
      break;
    case 'show':
      if (meta.year) parts.push(String(meta.year));
      if (typeof meta.childCount === 'number') parts.push(`${meta.childCount} season${meta.childCount === 1 ? '' : 's'}`);
      break;
    case 'movie':
      if (meta.year) parts.push(String(meta.year));
      if (typeof meta.duration === 'number') parts.push(`${Math.round(meta.duration / 60_000)} min`);
      break;
    case 'album':
      if (meta.parentTitle) parts.push(meta.parentTitle);
      if (meta.year) parts.push(String(meta.year));
      break;
    case 'track':
      if (meta.grandparentTitle) parts.push(meta.grandparentTitle);
      if (meta.parentTitle) parts.push(meta.parentTitle);
      break;
    case 'artist':
      parts.push('Artist');
      break;
    case 'collection':
      parts.push('Collection');
      if (typeof meta.childCount === 'number') parts.push(countOf(meta.childCount));
      break;
    case 'playlist':
      parts.push('Playlist');
      if (typeof meta.leafCount === 'number') parts.push(countOf(meta.leafCount));
      break;
    case 'clip':
      if (meta.subtype) parts.push(extraLabel(meta.subtype));
      if (typeof meta.duration === 'number') parts.push(`${Math.max(1, Math.round(meta.duration / 60_000))} min`);
      break;
    default:
      break;
  }
  return parts.length ? parts.join(' · ') : null;
}

function countOf(n: number): string {
  return `${n} item${n === 1 ? '' : 's'}`;
}

function extraLabel(subtype: string): string {
  switch (subtype) {
    case 'trailer': return 'Trailer';
    case 'behindTheScenes': return 'Behind the scenes';
    case 'deletedScene': return 'Deleted scene';
    case 'featurette': return 'Featurette';
    case 'interview': return 'Interview';
    case 'sceneOrSample': return 'Scene';
    default: return 'Extra';
  }
}

/** "S2 E5 · Title" — how the episode after this one is named on a button. */
export function episodeLabel(meta: PlexMetadata): string {
  return typeof meta.parentIndex === 'number' && typeof meta.index === 'number'
    ? `S${meta.parentIndex} E${meta.index} · ${meta.title ?? ''}`
    : meta.title ?? 'Next episode';
}

/* ── Streams ─────────────────────────────────────────────────────────────── */

/**
 * The audio tracks and subtitles of a file, as the panel offers them.
 *
 * `chosen` overrides Plex's own `selected` flags with what a player says it
 * is actually using — which is the truth once somebody has changed it with
 * the remote. Subtitles always start with "None" (id 0), selected when
 * nothing else is.
 */
export function streamsOf(
  meta: PlexMetadata,
  chosen: { audio?: string | null; subtitles?: string | null } = {},
): { audio: PlexStream[]; subtitles: PlexStream[] } {
  const raw = meta.Media?.[0]?.Part?.[0]?.Stream ?? [];
  const pick = (type: number, override: string | null | undefined): PlexStream[] => {
    const list = raw.filter((s) => s.streamType === type && typeof s.id === 'number');
    return list.map((s) => ({
      id: String(s.id),
      label: streamLabel(s),
      selected: override != null ? String(s.id) === override : s.selected === true,
    }));
  };
  const audio = pick(2, chosen.audio);
  const subs = pick(3, chosen.subtitles);
  const subtitles = subs.length
    ? [{ id: '0', label: 'None', selected: !subs.some((s) => s.selected) }, ...subs]
    : [];
  return { audio, subtitles };
}

export function streamLabel(stream: PlexStreamRaw): string {
  return stream.extendedDisplayTitle ?? stream.displayTitle ?? stream.title ?? stream.languageCode ?? 'Unknown';
}

/** Whether a stream id is one of this file's, of this type. Checked before it is sent anywhere. */
export function hasStream(meta: PlexMetadata, type: 2 | 3, id: string): boolean {
  if (type === 3 && id === '0') return true;
  for (const media of meta.Media ?? []) {
    for (const part of media.Part ?? []) {
      if ((part.Stream ?? []).some((s) => s.streamType === type && String(s.id) === id)) return true;
    }
  }
  return false;
}

/**
 * The streams to offer for what is playing: the session's own list — which
 * is the list for the file actually being played, and says which are on —
 * plus any subtitles the library has gained for that same file since. A
 * subtitle fetched while the film plays is in the library at once, and in
 * the session's list only when the server gets round to it.
 */
export function streamSource(session: PlexMetadata | null, meta: PlexMetadata): PlexMetadata {
  const part = session?.Media?.[0]?.Part?.[0];
  if (!session || !part?.Stream?.length) return meta;
  const same = (meta.Media ?? []).flatMap((media) => media.Part ?? [])
    .find((candidate) => typeof candidate.id === 'number' && candidate.id === part.id);
  const have = new Set(part.Stream.map((stream) => stream.id));
  const added = (same?.Stream ?? []).filter((stream) => stream.streamType === 3 && !have.has(stream.id));
  if (added.length === 0) return session;
  return { Media: [{ Part: [{ ...part, Stream: [...part.Stream, ...added.map((stream) => ({ ...stream, selected: false }))] }] }] };
}

/** Where something is now, from where it was when last read. */
export function positionAt(
  playing: { state: string; position: number; positionAt: number; duration: number | null },
  now: number,
): number {
  const moved = playing.state === 'playing' ? Math.max(0, (now - playing.positionAt) / 1000) : 0;
  const at = playing.position + moved;
  return playing.duration !== null ? Math.min(playing.duration, at) : at;
}

export function markersOf(meta: PlexMetadata): PlexMarker[] {
  const out: PlexMarker[] = [];
  for (const m of meta.Marker ?? []) {
    if (m.type !== 'intro' && m.type !== 'credits') continue;
    if (typeof m.startTimeOffset !== 'number' || typeof m.endTimeOffset !== 'number') continue;
    if (m.endTimeOffset <= m.startTimeOffset) continue;
    out.push({ kind: m.type, from: m.startTimeOffset / 1000, to: m.endTimeOffset / 1000 });
  }
  return out;
}

/**
 * A film's chapters, in order.
 *
 * Most files name theirs "Chapter 1", or not at all, so a missing name is
 * numbered rather than left blank. A chapter with no end runs to the start of
 * the next. One chapter is the whole film and is not a list.
 */
export function chaptersOf(meta: PlexMetadata, art: ArtOf): PlexChapter[] {
  const raw = (meta.Chapter ?? [])
    .filter((c) => typeof c.startTimeOffset === 'number' && c.startTimeOffset >= 0)
    .sort((a, b) => (a.startTimeOffset as number) - (b.startTimeOffset as number))
    .slice(0, CHAPTERS_MAX);
  if (raw.length < 2) return [];
  const length = typeof meta.duration === 'number' ? meta.duration : null;
  return raw.map((c, i) => {
    const from = c.startTimeOffset as number;
    const next = raw[i + 1]?.startTimeOffset;
    const end = typeof c.endTimeOffset === 'number' && c.endTimeOffset > from ? c.endTimeOffset : (next ?? length ?? from);
    return {
      title: c.tag?.trim() || `Chapter ${i + 1}`,
      from: from / 1000,
      to: Math.max(from, end) / 1000,
      art: art(c.thumb, 'still'),
    };
  });
}

/* ── A title's page ──────────────────────────────────────────────────────── */

export function detailsOf(meta: PlexMetadata, art: ArtOf): PlexDetails | null {
  const item = itemOf(meta, art);
  if (!item) return null;
  const media = meta.Media ?? [];
  const facts: string[] = [];
  if (meta.contentRating) facts.push(meta.contentRating);
  if (meta.studio) facts.push(meta.studio);
  if (item.kind === 'show' && typeof meta.leafCount === 'number') {
    const left = meta.leafCount - (meta.viewedLeafCount ?? 0);
    facts.push(left > 0 ? `${left} unwatched` : 'All watched');
  }

  const onDeck = meta.OnDeck?.Metadata;
  const next = Array.isArray(onDeck) ? onDeck[0] : onDeck;

  return {
    item,
    tagline: meta.tagline?.trim() || null,
    facts,
    badges: SINGLE.has(item.kind) && media[0] ? badgesOf(media[0]) : [],
    ratings: ratingsOf(meta),
    genres: tags(meta.Genre).slice(0, 4),
    directors: tags(meta.Director).slice(0, 3),
    cast: castOf(meta, art),
    versions: media.length > 1 ? media.map((m, index) => versionOf(m, index)) : [],
    ...(SINGLE.has(item.kind) ? streamsOf(meta) : { audio: [], subtitles: [] }),
    extras: itemsOf(meta.Extras?.Metadata, art).filter((extra) => extra.kind === 'clip').slice(0, EXTRAS_MAX),
    next: next ? itemOf(next, art) : null,
  };
}

function tags(list: { tag?: string }[] | undefined): string[] {
  return (list ?? []).map((entry) => entry.tag).filter((tag): tag is string => typeof tag === 'string' && tag.length > 0);
}

function castOf(meta: PlexMetadata, art: ArtOf): PlexPerson[] {
  const out: PlexPerson[] = [];
  for (const role of meta.Role ?? []) {
    if (!role.tag) continue;
    out.push({ name: role.tag, role: role.role?.trim() || null, art: art(role.thumb, 'face') });
    if (out.length >= CAST_MAX) break;
  }
  return out;
}

/**
 * Plex says where a rating came from in the image it would draw beside it:
 * `rottentomatoes://image.rating.ripe`, `imdb://image.rating`. The scale
 * follows from that — a tomato is out of a hundred, everything else of ten.
 */
function ratingsOf(meta: PlexMetadata): { source: string; value: string }[] {
  const out: { source: string; value: string }[] = [];
  const one = (value: number | undefined, image: string | undefined, fallback: string): void => {
    if (typeof value !== 'number' || !(value > 0)) return;
    const from = (image ?? '').split('://')[0] ?? '';
    const percent = from === 'rottentomatoes';
    out.push({
      source: from === 'rottentomatoes' ? (fallback === 'Critics' ? 'Tomatometer' : 'Audience')
        : from === 'imdb' ? 'IMDb'
        : from === 'themoviedb' ? 'TMDB'
        : from === 'thetvdb' ? 'TVDB'
        : fallback,
      value: percent ? `${Math.round(value * 10)}%` : value.toFixed(1),
    });
  };
  one(meta.rating, meta.ratingImage, 'Critics');
  one(meta.audienceRating, meta.audienceRatingImage, 'Audience');
  return out;
}

function resolutionOf(media: PlexMedia): string | null {
  const raw = (media.videoResolution ?? '').toLowerCase();
  if (!raw) return null;
  if (raw === '4k') return '4K';
  if (raw === 'sd') return 'SD';
  return /^\d+$/.test(raw) ? `${raw}p` : raw.toUpperCase();
}

/** The words on the box: resolution, HDR, and what the best audio is. */
export function badgesOf(media: PlexMedia): string[] {
  const out: string[] = [];
  const resolution = resolutionOf(media);
  if (resolution) out.push(resolution);
  const streams = media.Part?.[0]?.Stream ?? [];
  const video = streams.find((s) => s.streamType === 1);
  if (video?.DOVIPresent) out.push('Dolby Vision');
  else if (video?.colorTrc === 'smpte2084') out.push('HDR10');
  else if (video?.colorTrc === 'arib-std-b67') out.push('HLG');
  const audio = streams.find((s) => s.streamType === 2 && s.selected) ?? streams.find((s) => s.streamType === 2);
  const name = `${audio?.extendedDisplayTitle ?? ''} ${audio?.displayTitle ?? ''} ${audio?.title ?? ''}`;
  if (/atmos/i.test(name)) out.push('Atmos');
  else if (/dts[:-]?x/i.test(name)) out.push('DTS:X');
  const channels = audio?.channels ?? media.audioChannels;
  if (channels === 8) out.push('7.1');
  else if (channels === 6) out.push('5.1');
  else if (channels === 2) out.push('Stereo');
  return out;
}

function versionOf(media: PlexMedia, index: number): PlexVersion {
  const parts: string[] = [];
  const resolution = resolutionOf(media);
  if (resolution) parts.push(resolution);
  if (media.videoCodec) parts.push(media.videoCodec.toUpperCase());
  if (typeof media.bitrate === 'number' && media.bitrate > 0) {
    parts.push(media.bitrate >= 1000 ? `${(media.bitrate / 1000).toFixed(media.bitrate >= 10_000 ? 0 : 1)} Mbps` : `${media.bitrate} kbps`);
  }
  return { index, label: parts.length ? parts.join(' · ') : `Version ${index + 1}` };
}

/**
 * How the server is delivering a session, in a few words: nothing being
 * converted is "Direct Play", and anything else says what is.
 */
export function deliveryOf(meta: PlexMetadata): string | null {
  const transcode = meta.TranscodeSession;
  if (!transcode) return meta.Session || meta.Player ? 'Direct Play' : null;
  if (transcode.videoDecision === 'transcode') {
    return typeof transcode.height === 'number' && transcode.height > 0
      ? `Transcoding to ${transcode.height >= 2000 ? '4K' : `${transcode.height}p`}`
      : 'Transcoding';
  }
  if (transcode.audioDecision === 'transcode') return 'Direct Stream · audio converted';
  return 'Direct Stream';
}
