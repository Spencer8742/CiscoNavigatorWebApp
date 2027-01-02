import { logger, setLogLevel } from '~/lib/log.ts';

const log = logger('env');

/** Below this, a shared bearer token is guessable rather than secret. */
const MIN_TOKEN_LENGTH = 16;

/**
 * Environment parsing, validated once at boot.
 *
 * Fail-fast, with one important exception. A misconfigured HA or Immich URL
 * is a *runtime degradation* — the panel still boots, still shows the clock,
 * and the Settings screen tells you which link is down. A missing PORT or an
 * unreadable config path is a *startup error* and the process exits.
 *
 * That split matters for a wall-mounted device: if the container refuses to
 * start because Immich happens to be down, the panel shows nothing at all.
 * If it starts degraded, the panel is still a clock and a light switch.
 */

export interface Env {
  port: number;
  host: string;
  logLevel: string;
  configPath: string;

  /** Empty string disables panel authentication. */
  panelToken: string;

  ha: {
    url: string;
    token: string;
    insecureTls: boolean;
    /** False when URL or token is missing — the HA client stays parked. */
    enabled: boolean;
    /**
     * How long the link may be down before entities are shown as unavailable.
     * Long enough to ride out a Home Assistant restart without the dashboard
     * visibly flickering; short enough that a real outage stops the panel
     * claiming states it can no longer verify.
     */
    unavailableGraceMs: number;
  };

  /**
   * Sonos, spoken to directly on the LAN.
   *
   * No token and no URL: control is unauthenticated SOAP on port 1400 of every
   * speaker, so all this needs is one address to start from. From any single
   * player the backend learns the whole household — see sonos/topology.ts.
   */
  sonos: {
    /** One speaker's IP. The documented path; see docs/SONOS.md §5. */
    host: string;
    /** Fall back to SSDP when no host is set. Off unless asked for. */
    discovery: boolean;
    /**
     * Address the speakers should POST events back to.
     *
     * Normally derived from the socket that reached the first speaker, which
     * is right on a multi-homed host and across VLANs. It cannot see through
     * Docker's bridge NAT, which is the one case this exists for.
     */
    callbackHost: string;
    enabled: boolean;
  };

  /**
   * Spotify, for SEARCH ONLY.
   *
   * Playback runs through the household's own linked Spotify account — these
   * credentials never touch it. They are a free developer app used with the
   * client-credentials flow: server to server, no user login, no redirect,
   * and no access to anybody's account. See docs/SONOS.md §8.
   */
  spotify: {
    clientId: string;
    clientSecret: string;
    /** ISO country used for availability-filtered podcast results. */
    market: string;
    enabled: boolean;
  };

  immich: {
    url: string;
    apiKey: string;
    insecureTls: boolean;
    enabled: boolean;
  };

  /**
   * A Plex Media Server, for the Plex page and the Plex remote.
   *
   * The token never reaches the panel, nor any player: a player told to play
   * something is given a transient token from the server instead (see
   * plex/client.ts), and fetches the media from the server itself with it.
   * So the URL has to be one the PLAYERS can reach — a LAN address, not a
   * Docker service name.
   */
  plex: {
    url: string;
    token: string;
    enabled: boolean;
  };

  /**
   * Seerr, for requesting what the Plex library does not have.
   *
   * Optional here: it can be connected from Settings instead, and is then
   * kept beside the config. Set here, it wins and Settings only shows it.
   */
  seerr: {
    url: string;
    apiKey: string;
    enabled: boolean;
  };

  /**
   * Zuno, another app for the same Plex library on the same Apple TVs: a
   * panel can choose it as the app its Plex page plays in, and its Smart
   * Home setting calls a webhook here.
   *
   * Off unless asked for, and off without a Plex server whatever is asked:
   * everything Zuno is sent is a title from that server.
   */
  zuno: {
    /** ZUNO_ENABLED is on and Plex is configured. */
    enabled: boolean;
    /**
     * What Zuno's webhook has to present as its Bearer token. Empty, a call
     * is believed only from a configured Apple TV's own address — see
     * zuno/webhook.ts. Never the panel token: Zuno keeps it on the Apple TV.
     */
    webhookToken: string;
  };

  /**
   * Web Push to home-screen devices. Always on: with no keys given, the
   * backend makes a pair and keeps it beside the config. See push/index.ts.
   */
  push: {
    /** VAPID `sub`. Apple rejects pushes whose subject it cannot parse. */
    subject: string;
    /** Both set, or neither: a supplied pair, base64url. */
    publicKey: string;
    privateKey: string;
  };
}

function str(name: string, fallback = ''): string {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) {
    log.warn(`${name}="${raw}" is not a number; using ${fallback}`);
    return fallback;
  }
  return n;
}

function bool(name: string, fallback = false): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw === '1' || raw.toLowerCase() === 'true' || raw.toLowerCase() === 'yes';
}

/** Strips a trailing slash so URL joining is unambiguous everywhere else. */
function normalizeUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    // Validate now rather than at first request, so the error appears once at
    // boot instead of on every reconnect attempt.
    new URL(trimmed);
    return trimmed;
  } catch {
    log.error(`Invalid URL "${raw}" — ignoring`);
    return '';
  }
}

/**
 * The VAPID subject, which push services may use to contact whoever runs this
 * server. It must be a mailto: or https: URL; Apple refuses every push signed
 * with anything else, so a bad value falls back rather than failing later.
 */
const DEFAULT_PUSH_SUBJECT = 'https://github.com/spencer8742/cisconavigatorwebapp';

function pushSubject(raw: string): string {
  if (!raw) return DEFAULT_PUSH_SUBJECT;
  if (/^mailto:[^@\s]+@[^@\s]+$/i.test(raw) || /^https:\/\/[^\s]+$/i.test(raw)) return raw;
  log.warn(`PUSH_SUBJECT="${raw}" is not a mailto: or https: URL; using ${DEFAULT_PUSH_SUBJECT}`);
  return DEFAULT_PUSH_SUBJECT;
}

export function loadEnv(): Env {
  // Applied first so every warning below is emitted at the requested level.
  setLogLevel(str('LOG_LEVEL', 'info'));

  const haUrl = normalizeUrl(str('HA_URL'));
  const haToken = str('HA_TOKEN');
  const immichUrl = normalizeUrl(str('IMMICH_URL'));
  const immichKey = str('IMMICH_API_KEY');
  const plexUrl = normalizeUrl(str('PLEX_URL'));
  const plexToken = str('PLEX_TOKEN').trim();
  const seerrUrl = normalizeUrl(str('SEERR_URL'));
  const seerrKey = str('SEERR_API_KEY').trim();
  const zunoWanted = bool('ZUNO_ENABLED');
  const zunoToken = str('ZUNO_WEBHOOK_TOKEN').trim();
  // A bare address, not a URL: the port and paths are fixed by Sonos.
  const sonosHost = str('SONOS_HOST').trim();
  const sonosDiscovery = bool('SONOS_DISCOVERY');
  const spotifyId = str('SPOTIFY_CLIENT_ID').trim();
  const spotifySecret = str('SPOTIFY_CLIENT_SECRET').trim();

  const env: Env = {
    port: int('PORT', 8099),
    host: str('HOST', '0.0.0.0'),
    logLevel: str('LOG_LEVEL', 'info'),
    configPath: str('CONFIG_PATH', './config/dashboard.yaml'),
    panelToken: str('PANEL_TOKEN'),

    ha: {
      url: haUrl,
      token: haToken,
      insecureTls: bool('HA_INSECURE_TLS'),
      enabled: Boolean(haUrl && haToken),
      unavailableGraceMs: int('HA_UNAVAILABLE_GRACE_MS', 30_000),
    },

    sonos: {
      host: sonosHost,
      discovery: sonosDiscovery,
      callbackHost: str('SONOS_CALLBACK_HOST').trim(),
      // Opt-in on both counts. Turning SSDP on by default would have every
      // existing deployment start multicasting the moment it updates, to find
      // speakers nobody asked it to look for.
      enabled: Boolean(sonosHost) || sonosDiscovery,
    },

    spotify: {
      clientId: spotifyId,
      clientSecret: spotifySecret,
      market: /^[A-Za-z]{2}$/.test(str('SPOTIFY_MARKET', 'US'))
        ? str('SPOTIFY_MARKET', 'US').toUpperCase()
        : 'US',
      enabled: Boolean(spotifyId && spotifySecret),
    },

    immich: {
      url: immichUrl,
      apiKey: immichKey,
      insecureTls: bool('IMMICH_INSECURE_TLS'),
      enabled: Boolean(immichUrl && immichKey),
    },

    plex: {
      url: plexUrl,
      token: plexToken,
      enabled: Boolean(plexUrl && plexToken),
    },

    seerr: {
      url: seerrUrl,
      apiKey: seerrKey,
      enabled: Boolean(seerrUrl && seerrKey),
    },

    zuno: {
      // Zuno plays from the Plex server: without one there is nothing to send it.
      enabled: zunoWanted && Boolean(plexUrl && plexToken),
      webhookToken: zunoToken,
    },

    push: {
      subject: pushSubject(str('PUSH_SUBJECT').trim()),
      publicKey: str('VAPID_PUBLIC_KEY').trim(),
      privateKey: str('VAPID_PRIVATE_KEY').trim(),
    },
  };

  if (Boolean(env.push.publicKey) !== Boolean(env.push.privateKey)) {
    log.warn('Only one of VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY is set — ignoring both.');
    env.push.publicKey = '';
    env.push.privateKey = '';
  }

  if (!env.panelToken) {
    log.warn(
      'PANEL_TOKEN is empty — the panel API is UNAUTHENTICATED. Acceptable for ' +
        'bench testing on a trusted LAN; set a token before mounting this on a wall.',
    );
  } else if (env.panelToken.length < MIN_TOKEN_LENGTH) {
    // Nothing rate-limits a wrong token: the comparison is constant-time, but
    // a short shared secret can simply be enumerated from anywhere on the LAN.
    log.warn(
      `PANEL_TOKEN is only ${env.panelToken.length} characters. Anything on the LAN can guess a ` +
        `short token; use at least ${MIN_TOKEN_LENGTH} (\`openssl rand -hex 32\` gives 64).`,
    );
  }

  if (!env.ha.enabled) {
    log.warn('HA_URL / HA_TOKEN not set — Home Assistant features are disabled.');
  }

  if (!env.immich.enabled) {
    log.warn('IMMICH_URL / IMMICH_API_KEY not set — photo features are disabled.');
  }

  if (Boolean(seerrUrl) !== Boolean(seerrKey)) {
    log.warn('Only one of SEERR_URL / SEERR_API_KEY is set — ignoring it. Set both, or connect Seerr in Settings.');
  } else if (env.seerr.enabled && !/^https?:\/\//i.test(seerrUrl)) {
    log.warn(`SEERR_URL="${seerrUrl}" has to start with http:// or https:// — ignoring it.`);
    env.seerr.enabled = false;
  }

  // Nothing about Zuno is said, or done, unless it was asked for.
  if (zunoWanted) {
    if (!env.plex.enabled) {
      log.warn(
        'ZUNO_ENABLED is set but PLEX_URL / PLEX_TOKEN are not — Zuno plays from the Plex server, ' +
          'so it stays off. Set both.',
      );
    }
    if (zunoToken && zunoToken.length < MIN_TOKEN_LENGTH) {
      // The same arithmetic as for PANEL_TOKEN: nothing rate-limits a wrong one.
      log.warn(
        `ZUNO_WEBHOOK_TOKEN is only ${zunoToken.length} characters. Anything on the LAN can guess a ` +
          `short token; use at least ${MIN_TOKEN_LENGTH} (\`openssl rand -hex 32\` gives 64).`,
      );
    }
    if (zunoToken && zunoToken === env.panelToken.trim()) {
      log.warn(
        'ZUNO_WEBHOOK_TOKEN is the same as PANEL_TOKEN. Zuno keeps its token on the Apple TV, and the ' +
          'one that opens the whole panel does not belong there — give the webhook a token of its own.',
      );
    }
  }

  if (str('COMPANION_URL')) {
    log.warn(
      'COMPANION_URL is set but Companion support has been removed — every key now talks to ' +
        'its device directly. Remove the line from .env.',
    );
  }

  if (!env.sonos.enabled) {
    log.info(
      'SONOS_HOST not set — Sonos speakers will not appear. Set it to the IP address ' +
        'of one Sonos speaker, or set SONOS_DISCOVERY=1 to search the network.',
    );
  }

  if (env.ha.insecureTls || env.immich.insecureTls) {
    log.warn(
      'TLS certificate verification is disabled for one or more upstreams. ' +
        'Prefer mounting your CA bundle into the container instead.',
    );
  }

  return env;
}
