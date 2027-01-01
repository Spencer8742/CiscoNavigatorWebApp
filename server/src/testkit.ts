/**
 * The backend's testable surface.
 *
 * The server ships as one bundled entry point with no exports, which is right
 * for a program and useless for testing a wire protocol: `dist/server.js`
 * starts listening the moment it is imported.
 *
 * Most of this project's tests spawn that real process and talk to it, which
 * is the honest way to test a bridge. The Cast protocol is the exception —
 * every interesting case (a device already showing the dashboard, a receiver
 * that takes its time registering its channel, a display that is switched
 * off) is a property of one short conversation, and driving those through a
 * whole server process would test the timer rather than the protocol.
 *
 * So this second, tiny bundle exposes exactly the pieces worth exercising
 * directly. It is a build artefact like `dist/server.js` and ships nowhere:
 * the container's entry point is unchanged.
 */

export { encodeFrame, decodeFrame, FrameReader } from '~/cast/protocol.ts';
export type { CastFrame } from '~/cast/protocol.ts';
export { CastDevice, DASHCAST_APP_ID } from '~/cast/device.ts';
export type { CastOutcome, CastTransport } from '~/cast/device.ts';
export { CastKeeper, splitHost } from '~/cast/keeper.ts';
export type { VisitResult } from '~/cast/keeper.ts';

/*
 * The webOS client, for the same reason as the Cast pieces above: every case
 * worth testing (a pairing prompt nobody has accepted yet, a stored key being
 * reused, a refusal that arrives dressed as a success, a television that is
 * simply off) is a property of one short conversation with a device.
 */
export { WebosClient } from '~/tv/webos.ts';
export { endpointsFor, failureOf, inputOfAppId, inputsOf } from '~/tv/protocol.ts';
export { magicPacket, parseMac, wakeTargets } from '~/tv/wol.ts';
export { ConfigStore } from '~/config/load.ts';
export { MeetingRefresher } from '~/ha/meetings.ts';
export { HaClient } from '~/ha/client.ts';
export { AppleTvBridge, swipeBridgeRequest, touchBridgeRequest } from '~/apple-tv/index.ts';
export { DeviceSetup } from '~/config/setup.ts';
export { RoomEditor, fileOnly } from '~/config/room-editor.ts';
export { mergeRooms } from '~/config/rooms.ts';
export { cachedEntityRegistry, readEntityRegistry } from '~/ha/registry.ts';
export { keyLightFinder, mdcFinder, webosFinder } from '~/config/finders.ts';
export { validHost, cleanName, cleanMac } from '~/config/added.ts';
export { mdnsBrowse, mdnsInstances, mdnsQuery, neighbourMac, ssdpBrowse } from '~/lib/discover.ts';

/*
 * Sonos XML, for the same reason again — with one addition that matters more
 * than the others. Sonos escapes XML inside XML (and, from phase 2, inside
 * that again), so a decoder that unescapes once too many or too few produces
 * plausible-looking output rather than an error. That is only checkable by
 * feeding it the nasty cases directly: an album called `Rock & Roll`, a zone
 * called `Ben & Jerry's`, and an already-escaped entity that must survive.
 */
export { decodeEntities, escapeXml, find, findAll, parseXml, textOf } from '~/sonos/xml.ts';
export type { XmlNode } from '~/sonos/xml.ts';
export { groupAgrees, parseZoneGroupState, withExpectedGroups } from '~/sonos/topology.ts';
export { groupLevel, scaleVolumes } from '@shared/volume.ts';
export type { Household, SonosZone } from '~/sonos/topology.ts';
export { parseTrackMetadata, artUrl } from '~/sonos/didl.ts';
export { seconds, flag, integer } from '~/sonos/soap.ts';

/*
 * The Sonos pieces with a lifecycle — the client that finds the household,
 * the store that keeps it current, and the event subscriptions — for the
 * cases that are about timing and order rather than the wire: a regroup that
 * lands while a refresh is running, a subscription that comes back after
 * shutdown began, speakers that all moved address at once.
 */
export { SonosClient } from '~/sonos/client.ts';
export { SonosStore } from '~/sonos/store.ts';
export { SonosEvents } from '~/sonos/events.ts';

export { SmapiClient, SmapiError } from '~/sonos/smapi.ts';
export { accountsFromUris } from '~/sonos/services.ts';
export { sonosUri, spotifyRef, imageOf, parseEmbed, SpotifySearch, spotifyAccountsIn } from '~/sonos/spotify.ts';
export { UriRegistry } from '~/sonos/uris.ts';

/*
 * Plex, for the same reason as the Cast pieces: playing something is one
 * short conversation between three parties (the server, plex.tv and a
 * player), and every interesting case is a property of that conversation.
 */
export { PlexClient, parseTimelines } from '~/plex/client.ts';
export { SleepTimers } from '~/plex/sleep.ts';
export { SeerrClient } from '~/seerr/client.ts';
export { MediaArt } from '~/http/media-art.ts';

/*
 * Zuno, for the same reason as Plex, and with one more: nothing in it has
 * been tried against an Apple TV, so what it does with each thing an Apple
 * TV, the Plex server and Zuno's webhook might say is only checkable here.
 * The link writers and the webhook's gate are pure and are fed the nasty
 * cases directly; the rest is one client with everything it asks injected.
 */
export { itemLink, playLink, screeningLink, searchLink, tmdbLink } from '~/zuno/links.ts';
export { admits as zunoAdmits, appleTvOf as zunoAppleTvOf, parseWebhook as parseZunoWebhook } from '~/zuno/webhook.ts';
export { attribute as zunoAttribute } from '~/zuno/sessions.ts';
export { ZunoClient } from '~/zuno/client.ts';

/*
 * The RoomOS xAPI client and the runner that uses it, for the same reason as
 * the webOS client: what matters is one conversation with a device — a
 * presentation that changes on the device's own screen, an instance that
 * older software will not accept — and the choice of which input comes next.
 */
export { RoomosClient } from '~/roomos/xapi.ts';
export { Controls } from '~/controls/index.ts';
export { SshRunner } from '~/ssh/runner.ts';

/*
 * Web Push: the encryption and signing are checked against an independent
 * decryption in the test, and the notifier against a mock push service.
 */
export { encryptPayload, generateVapidKeys, vapidAuthorization, vapidKeyObject } from '~/push/webpush.ts';
export { PushNotifier, PushRequestError, isKnownPushService } from '~/push/index.ts';
export { NotificationRules, inQuietHours, isAway, isInsecure } from '~/push/rules.ts';

/*
 * The robustness pieces: what a panel that disconnects, stalls or sends
 * nonsense does to the process. Each is a property of one connection, so
 * these are exercised directly rather than through a whole backend.
 */
export { streamUpstream } from '~/http/stream.ts';
export { fetchText, FetchTimeoutError } from '~/lib/fetch.ts';
export { StaticFiles, preferredEncoding } from '~/http/static.ts';
export { Hub } from '~/hub/index.ts';

/*
 * The Samsung MDC client: framing, the status read and its per-field
 * fallback, Secure MDC's PIN handshake, and power/volume/mute/input.
 */
export { MdcClient, encodeFrame as mdcEncode, decodeFrame as mdcDecode, sourceName as mdcSourceName } from '~/display/mdc.ts';
export { DdcClient, ddcSourceName } from '~/display/ddc.ts';
export { PrefsStore } from '~/config/prefs.ts';
