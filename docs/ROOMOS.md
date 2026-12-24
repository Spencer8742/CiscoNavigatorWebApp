# RoomOS Web Engine — Verified Constraints

Everything in this file was checked against Cisco's own developer documentation
(`cisco-ce/roomos.cisco.com`, `doc/Features/WebEngine.md`,
`doc/Features/WebAppsOnNavigator.md`, `doc/WhatsNew/ReleaseNotesRoomOS_26.md`)
rather than assumed. Where a fact could **not** be verified from a primary
source it is marked **[unverified]** and the app is designed so that being
wrong about it is harmless.

This document is the input to every design decision in `ARCHITECTURE.md`.
Read it before "optimising" anything.

---

## 1. Browser engine

| Property | Value | Source |
|---|---|---|
| Engine | Chromium via **Qt WebEngine**, V8 JavaScript | WebEngine.md |
| Version | Tracks Cisco's Qt bumps; **not** current Chrome. Documented as Chromium **102** as of April 2023, plus backported security patches | WebEngine.md |
| Tabs / windows | **Exactly one.** `window.open` *replaces* the current page | WebEngine.md |
| User agent | `Mozilla/5.0 (Linux; RoomOS; <device> ...) QtWebEngine/... Chrome/<ver> Safari/537.36` | WebEngine.md |
| Seen on a Room Navigator | `QtWebEngine/6.8.0 Chrome/122.0.6261.171`, December 2026 | Settings → User agent, on the device |

**Consequence:** we target a *floor* of Chromium 102, not "latest Chromium".
Cisco's own summary is: *"develop with a slightly older iPad web browser in
mind."* The one Navigator measured reported 122; the floor stays where the
documentation puts it, because which RoomOS release made that jump is not
published and a panel on an older one is still a panel.

### Baseline we build to

Build target is pinned to `chrome102` in `panel/vite.config.ts`. Anything
newer must be feature-detected or avoided.

**JavaScript — safe at 102:** ES2022 syntax, class fields & private methods,
optional chaining, nullish coalescing, top-level `await`, `Array.prototype.at`,
`Object.hasOwn`, `findLast`, `structuredClone`, `AbortController`,
`ResizeObserver`, `IntersectionObserver`, WebSockets, Web Workers,
WebAssembly, `requestIdleCallback`.

**JavaScript — NOT available at 102, do not use:**

| Feature | Landed in |
|---|---|
| `Array.prototype.toSorted` / `toReversed` / `with` | 110 |
| `Promise.withResolvers` | 119 |
| `Object.groupBy` / `Map.groupBy` | 117 |
| `Array.fromAsync` | 121 |
| View Transitions API | 111 |
| `navigator.scheduling.isInputPending` (partial) | assume no |

**CSS — safe at 102:** custom properties, flexbox, grid, `clamp()`/`min()`/`max()`,
`aspect-ratio`, `gap`, `inset`, `backdrop-filter`, `content-visibility`,
`overscroll-behavior`, `scroll-snap`, `conic-gradient`, `@supports`,
`prefers-reduced-motion`.

**CSS — NOT available at 102, do not use:**

| Feature | Landed in |
|---|---|
| `:has()` | 105 |
| Container queries (`@container`) | 105 |
| `color-mix()` | 111 |
| `oklch()` / `lab()` / `lch()` | 111 |
| Native CSS nesting | 112 |
| `text-wrap: balance` | 114 |
| `@property` | 85 (safe, but unused) |
| Subgrid | 117 |

This is why the stylesheet in `panel/src/styles/` is written with explicit
custom properties and flat selectors and looks slightly "old-fashioned". That
is deliberate — it is the only way the panel renders correctly on the device.

---

## 2. Performance envelope

Direct quote from Cisco:

> Because real-time audio/video is the main priority of the Webex devices, the
> web engine has lower priority than the main video features and is
> restricted, both in memory and CPU usage. If the web page requires more
> memory than allowed, Chromium will try to optimise usage with the memory
> pressure handler. Failing this, the web view will eventually be terminated
> and show an error page.

RoomOS 11 added a diagnostic message specifically for *"situations where the
web app consumes excessive memory, leading to crashes in the integrated web
engine."*

Cisco's exact memory/CPU budget is **not published** and varies by device and
current system load. **[unverified]** Their own wording, from the same guide:

> The exact amount of cores and memory available depends on the device type -
> typically newer devices offer more - as well as the current load on the
> system, such as a call with many participants, machine learning features
> etc.

and their advice, which is the honest conclusion:

> Test as early as possible on the hardware you are developing for - the
> performance is usually never as good as a developer expects.

**Settings reports the JavaScript heap, not the device's memory budget.**
`usedJSHeapSize` and `jsHeapSizeLimit` describe V8's heap only. Decoded images,
compositor textures and other native allocations are not included. Compare
heap, DOM nodes, listeners and process memory over time on the actual panel;
a low heap reading does not rule out memory pressure.

Secondary sources (Cisco Community, **[unverified]**) report Room Navigators
shipping with 2 GB of RAM early on and 4 GB later, and one developer seeing
crashes with an app around 150-200 MB. Useful for scale, not to be relied on.
Note what that scale means: a ~90 KB gzipped bundle is nowhere near it. **The
risk here is runtime memory -- decoded images and unbounded caches -- not code
size**, and the two should not be confused when deciding what this panel can
afford.

**Consequences, all of which are load-bearing in this design:**

1. **Memory pressure can cause pauses and slowdown before a crash.** The
   panel is expected to run for weeks. Caches must be bounded and evicted,
   and asynchronous work must not restore resources after teardown.
2. Decoded images dominate memory. A 4000×3000 JPEG costs ~48 MB *decoded*
   regardless of its file size. We never load Immich originals. Ever.
3. Cisco's own performance advice, followed literally in this codebase:
   - Avoid images larger than needed; **resize them on the server**
   - Reduce the number of layers with opacity
   - **Avoid drop shadows**
   - Avoid huge canvases
   - Use only hardware-accelerated CSS animations
   - Avoid doing much work in event handlers, delegate to async tasks
   - Use `requestAnimationFrame`, not `setInterval`, for animation

### Animation

> Both CSS transitions and web animations are supported and hardware
> accelerated whenever possible. This typically means the `transform` and
> `opacity` CSS property. Try to avoid doing animations that requires DOM or
> layout operations.

**Rule for this project: animate `transform` and `opacity` only.** No
animated `width`, `height`, `top`, `left`, `filter`, `box-shadow`, or
`background-position`. Sliders move a child with `transform: translate3d()`,
they do not animate `width`.

**Second rule, learned the hard way: nothing animates `infinite` on a screen
the panel rests on.**

"Hardware accelerated" answers *what each frame costs*, not *how many frames
there are*. A composited `transform` animation still produces one frame per
vsync for as long as it runs, and the renderer cannot reach idle while it
does. Cisco deprioritises the web engine behind the video pipeline, so a
renderer that never idles is a renderer that is slow to answer a touch.

This was not theoretical. Logs pulled from a Room Navigator on ce26.7.1.12
(`FOC2927J5B3`, 21 h uptime) showed:

| Evidence | Reading |
|---|---|
| `QtWebEngineProcess` CPU | **745 min over 21 h 24 m — ~58% of a core, flat** |
| Resident memory | 157 MB, steady |
| `webmem-watcher` | never fired, on this or any of the five previous boots |
| PoE draw / CPU temp | flat across the day apart from the backlight dimming at 21:00 |

Steady CPU with steady memory rules out a leak and points at something
running all the time. It was two `infinite alternate` drift animations on the
screensaver — the screen a wall panel shows for almost its entire life. They
moved a clock 1.5 rem over 90 seconds, about a quarter of a pixel per frame:
invisible as motion, and permanent as load.

The fix is to **step the value on a state change instead of animating it**.
The screensaver already had a natural cadence — it cycles the overlay corner
on every photo — so the drift became another discrete offset on the same
event, with a transition that runs once and stops. Same burn-in protection,
compositor quiet in between. Where there is no such event (the clock-only
screensaver, with Immich off), the position comes from the once-a-minute
clock signal rather than from a new timer.

Guarded by `panel/test/idle-cost.test.mjs`, which fails on any `infinite`
animation outside a short allow-list of spinners that stop on their own.

A related trap, same shape: a running `AudioContext` keeps an audio render
quantum ticking and holds Chromium's out-of-process audio service open for
as long as it is running. In a tab that lasts minutes it does not matter.
Here the page lives for weeks, so a context resumed once and never suspended
is another thing running forever — see `panel/src/components/TimerAlerts.tsx`.

### `backdrop-filter`

Supported by the engine, but it forces an offscreen pass per layer on a GPU
that is simultaneously doing video. It is available in this app as an opt-in
(`ui.blur: true` in the config) and is **off by default**. Cisco explicitly
warns about layer count and drop shadows; blur is the same class of cost.

---

## 3. WebGL

> WebGL is turned off by default, but can be enabled with
> `xConfiguration WebEngine Features WebGL`.

**We do not use WebGL.** Requiring a non-default device configuration to render
a home dashboard is a reliability liability, and nothing here needs it. Canvas
2D is used in exactly one place (ThumbHash placeholder decoding, ~8 KB of
pixels at a time).

---

## 4. Networking

| Capability | Status |
|---|---|
| WebSockets | **Supported** (WebEngine.md feature list) |
| Web Workers | Supported |
| WebAssembly | Supported |
| Fetch / XHR | Supported, standard CORS rules apply |
| Service Workers | Not stated either way. **[unverified]** — treated as unavailable |
| Offline operation | **Not possible.** *"currently the web views are disabled if the device does not have network"* |
| Downloads / uploads | **Not supported** |
| Notifications API | **Not supported** |
| PDF rendering | **Not supported** |

**Consequences:**

- Service Workers are **not** part of the caching strategy. All caching is
  HTTP-cache-based (`Cache-Control` / `ETag` set by our own backend) plus an
  in-memory LRU. This works on every engine version and cannot get "stuck"
  serving a stale build — a real risk with SW on a panel you cannot easily
  reach.
- Because the device drops the web view entirely when the network is gone,
  "offline mode" is about surviving *backend* outages, not *network* outages.
  Our backend is on the same LAN as the panel; Home Assistant and Immich may
  be elsewhere. The backend absorbs their outages.

### Certificates and CORS

> For root CAs, we use the same bundle as RoomOS. You can also add custom CA
> bundles, and disable built-in ones in the device's web portal.

So a private CA **is** workable: install your internal root CA on the device
via its web portal, then serve the panel over HTTPS with a cert from that CA.

RoomOS does not publish a hard HTTPS-only requirement for web apps
**[unverified]**, and plain HTTP does load. We still recommend HTTPS and the
deployment docs cover it, because:

- A page served over HTTPS cannot open a `ws://` (insecure) socket, and a page
  served over HTTP cannot be upgraded later without changing the device config.
  Picking HTTPS once avoids a mixed-content trap.
- Cisco tightened certificate handling in RoomOS 11 (OCSP "fail-open" was made
  explicit), which signals the direction of travel.

**CORS is designed away entirely.** The panel makes requests to exactly one
origin: the origin it was served from. No preflights, no CORS headers, no
credentials in cross-origin requests. See `ARCHITECTURE.md` §3.

---

## 5. Storage and data lifetime

This is the single most surprising RoomOS behaviour and it dictates the
authentication design.

> **Web apps: data is persisted but by default deleted once every day.** This
> can be disabled by setting `xConfiguration RoomCleanup AutoRun ContentType
> WebData` to `Off`. This is recommended for personal devices at home. All web
> apps share the same profile, so you cannot delete data for web apps
> individually.

Also: `xCommand WebEngine DeleteStorage` wipes it manually at any time.

**Consequences:**

1. `localStorage`, cookies, IndexedDB and the HTTP cache on the panel can all
   vanish at **any** daily cleanup, and *will* by default.
2. Therefore **no application state may live only on the panel.** The dashboard
   config, the entity state, the slideshow position, and the selected media
   player all live server-side or are re-derivable in under a second.
3. Therefore **session-cookie authentication is not durable.** If the panel
   token were a cookie, the panel would log itself out every night at 04:00
   and show a login screen to a wall-mounted device with no keyboard user.
4. `localStorage` is still used, but only as an *optimisation* (last known
   route, cached config ETag). Losing it costs one extra request, never
   correctness. Cisco's own advice — *"Use local storage to store temporary
   user data, to prevent data loss if the web view is closed unexpectedly"* —
   is followed in that spirit.

`docs/DEPLOYMENT.md` instructs setting `RoomCleanup AutoRun ContentType
WebData: Off`, which Cisco explicitly recommends for personal devices. The app
is nonetheless correct without it.

---

## 6. Touch

> the Webex board supports up to 10 simultaneous touch events.
> Note that the ordering of touch events is not stable, so use the touch event
> `identifier` to keep track of simultaneous touches.
> The traditional `onclick` event is also supported.

Two-finger zoom is on by default "for accessibility and convenience" and must
be suppressed per-element with `preventDefault`, with this caveat:

> Be careful doing this on the whole document though, as prevent default on
> for example form elements such as input fields and textareas might cause
> them to behave poorly.

**Consequences:**

- Pointer Events are used, not raw touch events, and every drag handler keys
  off `pointerId` (the Pointer Events equivalent of `identifier`) so unstable
  event ordering is a non-issue.
- Zoom/pan suppression is applied to interactive surfaces (cards, sliders,
  the slideshow), **not** to `document`. Inputs in Settings keep native
  behaviour.
- `touch-action: manipulation` removes the ~300 ms click delay and double-tap
  zoom without breaking scroll. `touch-action: none` on slider tracks only.
- `:active` styling alone is not reliable feedback under a finger; we drive
  press states from `pointerdown` and give every control a `transform: scale()`
  response within one frame.

### Soft keyboard

> The RoomOS soft keyboard behaves similarly to the touch keyboards on Android
> and iOS, and pops up any time an input field gets focus. [...] It does not
> support specialised formats such as numeric, calendar and colour picker.
> A vertical soft keyboard does not encourage a lot of text input.

**Consequence:** the UI has essentially no text entry. There are no
`<input type="number">`, `date`, or `color` controls anywhere — brightness,
temperature and colour are all set by direct-manipulation touch controls.
Settings is read-mostly; the dashboard is configured by a YAML file on the
server, not by typing on the panel.

---

## 7. Viewport and screen

For the main room displays Cisco documents a **logical viewport of 1920×1080**,
rendered at native 4K on 4K panels (Retina-style), with the viewport meta tag
honoured:

> `<meta name="viewport" content="width=960, initial-scale=1">`

The Room Navigator is a 10.1" panel. Its exact **CSS** viewport in Persistent
Web App mode is **[unverified]** — Cisco's public datasheets are not reachable
from this environment and the WebEngine doc's 1920×1080 figure is written about
room displays. The device's physical panel is widely reported as 1280×800.
Cisco's own Navigator sample app (`cisco-ce/roomos-samples`,
`navigator/navigator-webapp/index.html`) pins no width at all:

```html
<meta name="viewport" content="initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
```

**Consequence — and this is why the uncertainty does not matter:** the layout
is fully fluid and resolution-independent. No pixel dimension is hard-coded.
The root font size is derived from the viewport:

```css
html { font-size: clamp(14px, min(1.25vw, 2vh), 21px); }
```

At 1280×800 that resolves to 16 px; at 1920×1080 to 21 px — larger text on the
larger, further-away screen, which is the behaviour you want anyway. Everything
else is expressed in `rem`. The app therefore renders correctly at 1280×800,
1920×1080, or anything in between, and Settings shows the *actual* measured
viewport so the on-device value can be confirmed in five seconds.

Note also from the RoomOS 26 release notes: *"Web Engine supports 1080p and
above. Full-screen web views at 720p are not supported."* — relevant if you
also run this on a room display.

---

## 8. Persistent Web App mode (the deployment target)

From `WebAppsOnNavigator.md`:

> Run web applications on Room Navigator by selecting Persistent Web App mode
> during onboarding [...] The app that you select displays on the Room
> Navigator's entire screen, replacing the RoomOS user interface, and it can't
> be dismissed by users.

- This *is* the kiosk/fullscreen behaviour. The Fullscreen API is not needed
  and is not called.
- There is no browser chrome, no back button, and no way for a user to exit.
  **A crash or a white screen is unrecoverable without physical access.** This
  is the reason for the global error boundary, the watchdog, and the rule that
  no API failure may ever unmount the shell.
- JSXAPI is injected automatically in this mode — the page gets a bound
  `xapi` object with no connection code. The supported surface is small
  (bookings, LED control, room analytics, system identity). We use only
  `xStatus SystemUnit ...` for the Settings diagnostics panel, and only if
  present, so the app runs identically in a desktop browser during development.
- A useful extra on the Navigator: `xCommand UserInterface LedControl Color Set`
  can tint the device's light bar. Wired up as an optional status indicator.

### Standby / burn-in

In Kiosk mode the device *"will never enter half wake state, but it will go to
standby after the specified number of minutes."* The Navigator's panel is an
IPS LCD, so burn-in risk is far lower than OLED, but persistent static
elements over weeks are still not ideal. The screensaver therefore drifts its
overlay elements slowly across the screen (`transform` only) and repositions
them on each photo change — see `panel/src/screens/Screensaver`.

---

## 9. Fonts, icons, media

- **Only the RoomOS system sans-serif is guaranteed.** Web fonts (`@font-face`,
  woff2) are supported. This app uses a system font stack by default so first
  paint costs zero extra bytes, with a documented hook to self-host a woff2.
- **Emoji support is limited — "only a sub-set, and in monochrome only."**
  Therefore: no emoji in the UI, ever. All icons are inline SVG paths shipped
  in the bundle.
- Video, as Cisco puts it: WebM and MPEG-4, hardware accelerated, "not
  recommended to go beyond 1080p". **HLS is not natively supported**; Cisco's
  own note is that a page "may work if they use a JavaScript library to
  enable HLS support", which means Media Source Extensions.
- **A Room Navigator does not play H.264 or AAC.** Measured on the device
  (December 2026, Qt WebEngine 6.8.0 / Chromium 122): `canPlayType` and
  `MediaSource.isTypeSupported` both say no to
  `video/mp4; codecs="avc1.64001f, mp4a.40.2"`, and playing such a file ends
  in `DEMUXER_ERROR_NO_SUPPORTED_STREAMS: FFmpegDemuxer: no supported
  streams` — the container opens and nothing in it has a decoder. That is
  Qt WebEngine as Qt ships it: the licensed codecs are a build option
  (`-webengine-proprietary-codecs`) that is off unless whoever builds it
  turns it on, and no page, flag or setting adds a decoder afterwards. The
  stock Qt WebEngine 6.8.0 from PyPI (`PySide6` 6.8.0.2), run on a desk,
  gives the same two answers and the same error to the letter.
- **What such a build does play is the royalty-free set**: VP9, VP8 and AV1
  with Opus, in WebM, from an address and through Media Source alike — on that
  stock 6.8.0. **[unverified on the device]** until someone runs **Settings →
  Video playback** on a Navigator. It plays five seconds of each format both
  ways (and of H.264, so the screen says where the panel stands), because the
  two paths are separate code in the engine: Qt WebEngine 6.8 built against a
  system FFmpeg has failed to open Opus from an address (QTBUG-132762), in a
  demuxer the stream path does not use, and how Cisco builds theirs is not
  known. Then it plays one second of 720p at a film's 2 Mbit/s five times over
  and counts the frames it dropped, because bars are no work to decode and a
  film is. It also reports whether the engine has a hardware decoder for each
  format — stock Qt offers one only through VA-API, which Chromium uses on
  Intel graphics alone, so expect none — and whether it lists a sound output
  at all. See `panel/src/media/playback-test.ts`.
- **Played from its address, a track the engine cannot decode is not an
  error.** It is dropped and the rest plays: VP9 with AAC beside it is a
  silent film, with nothing for an error handler to catch. Media Source is
  stricter and refuses such a stream outright. The test reads the
  decoded-byte counters for that reason, and anything that converts video
  for the panel has to convert the sound too.
- **So a Plex stream cannot be shown as Plex sends it.** Plex's transcoder
  (1.43) encodes video as H.264 or HEVC and nothing else, and no client
  profile it ships targets WebM. Video for this panel has to be converted
  again, to VP9 or VP8 with Opus, by something that has an encoder — which the
  backend's image does not.
- **A WebM made by ffmpeg with Opus in it cannot be appended to Media Source
  whole.** ffmpeg interleaves packets by the time they carry and then writes
  Opus up to 7 ms later, to make room for the codec's lead-in, so sound
  blocks land after picture blocks they were placed before; Chromium's
  stream parser stops at the first block that runs backwards
  (`CHUNK_DEMUXER_ERROR_APPEND_FAILED: Got a block with a timecode before
  the previous block`). Played from its address the same file is fine. A
  stream therefore carries picture and sound in a buffer each, as DASH does.
- Audio autoplay: the standard Chrome "requires user interaction" policy is
  **not** applied. Audio and video can autoplay. We don't need this, but it
  means no autoplay-unlock workarounds are required.
- **A page on a Navigator is silent until a setting says otherwise.**
  `xConfiguration WebEngine Features Peripherals AudioOutput` — "whether to
  allow audio playback from the web browser (web engine) on the Room
  Navigator" — defaults to **Off** (xAPI schema; there by RoomOS 11.14).
  Demos from Cisco's WXSD team set it On, or tell the installer to, before
  a Navigator web view makes a sound (`wxsd-sales/userguide-macro` for
  YouTube videos, `wxsd-sales/pwa-webapp` for speech). What the engine does
  with sound while it is Off, what it sounds like On, and whether it comes
  out of the Navigator or the device it is paired to, are not published:
  **[unverified]**, and for whoever is standing at the panel to say. The
  playback test plays a tone with each format's clip, both ways, for that
  (the film-rate second is silent), and its counters cannot tell: stock Qt
  WebEngine 6.8.0 on a machine with no sound device at all decodes the
  track and counts it just the same.
- Favicon for the web-app tile must be **between 60 and 1200 px**; smaller
  icons are silently ignored. We ship a 192 px PNG plus `apple-touch-icon`,
  which is the first thing RoomOS looks for.

---

## 10. Debugging on-device

```
xConfiguration WebEngine RemoteDebugging: On
```

Then open `http://<device-ip>:9222` in desktop Chrome — **IP address, not
hostname; http, not https.** This gives the full Chrome DevTools, including
the performance profiler and heap snapshots, against the live panel. Cisco
notes a prominent warning bar is displayed while it is on, and to turn it off
afterwards.

This is the only way to get real numbers. Cisco's advice is blunt and correct:

> the performance is usually never as good as a developer expects, especially
> if doing initial development on a beefy laptop.

`docs/DEPLOYMENT.md` includes a profiling checklist to run against the device
before declaring any performance work finished.

---

## Summary of design rules extracted from this document

1. Target Chromium 102. No `:has()`, no container queries, no `color-mix()`,
   no `oklch()`, no CSS nesting, no View Transitions.
2. Animate `transform` and `opacity` only.
3. No drop shadows. Blur is opt-in and off by default.
4. No WebGL. No Service Worker. No PDF, downloads, uploads, or notifications.
5. Every cache is bounded and evicted. Assume a crash on leak.
6. Never fetch a full-resolution image.
7. Panel storage is wiped daily by default — no state may live only on the panel.
8. One origin only. CORS is designed out, not worked around.
9. Pointer Events keyed by `pointerId`; `preventDefault` scoped to elements,
   never `document`.
10. Almost no text input; nothing that needs a numeric, date or colour keyboard.
11. Fully fluid layout; no hard-coded pixel dimensions.
12. The app cannot be dismissed or reloaded by the user. It must not be able
    to die.

---

## Sources

- [`cisco-ce/roomos.cisco.com` — `doc/Features/WebEngine.md`](https://github.com/cisco-ce/roomos.cisco.com/blob/master/doc/Features/WebEngine.md)
- [`cisco-ce/roomos.cisco.com` — `doc/Features/WebAppsOnNavigator.md`](https://github.com/cisco-ce/roomos.cisco.com/blob/master/doc/Features/WebAppsOnNavigator.md)
- [`cisco-ce/roomos.cisco.com` — `doc/WhatsNew/ReleaseNotesRoomOS_26.md`](https://github.com/cisco-ce/roomos.cisco.com/blob/master/doc/WhatsNew/ReleaseNotesRoomOS_26.md)
- [`cisco-ce/roomos.cisco.com` — `doc/WhatsNew/ReleaseNotesRoomOS_11.md`](https://github.com/cisco-ce/roomos.cisco.com/blob/master/doc/WhatsNew/ReleaseNotesRoomOS_11.md)
- [`cisco-ce/roomos-samples` — `navigator/navigator-webapp`](https://github.com/cisco-ce/roomos-samples/tree/main/navigator/navigator-webapp)
- [Configure a persistent web app on Room Navigator](https://help.webex.com/en-us/article/ohq3u6/Configure-a-persistent-web-app-on-Room-Navigator)
- [Best practices for using the Web Engine](https://help.webex.com/en-us/article/pdybr5/Best-Practices-For-Using-the-Web-Engine)
