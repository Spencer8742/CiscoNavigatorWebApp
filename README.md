# Cisco Navigator Panel

A smart home, media and photo dashboard built specifically for the **Cisco Room
Navigator** running RoomOS, in Persistent Web App mode.

It is designed as an appliance, not as a website that happens to be shown on a
touchscreen: a left navigation rail, direct-manipulation controls, real-time
state over a single WebSocket, and a photo screensaver that takes over when the
room goes quiet.

```
Home  ·  Rooms  ·  Controls  ·  Media  ·  Photos  ·  Settings
```

---

## Why it is built this way

Every significant decision comes from a **verified** RoomOS constraint, not
from an assumption about "some Chromium". The device is not a desktop browser:

| Constraint | Consequence |
|---|---|
| Chromium **102** floor (Qt WebEngine) | No `:has()`, container queries, `color-mix()`, `oklch()`, CSS nesting, View Transitions |
| Memory-capped — **the web view is terminated** on overrun | Every cache is bounded and evicted; originals are never fetched |
| Cisco: *"avoid drop shadows"*, *"resize images on the server"* | Zero `box-shadow`; the backend picks the image size |
| Only `transform`/`opacity` are hardware accelerated | Nothing else is ever animated |
| **Web storage wiped daily** by default | No state lives only on the panel; the auth token is recoverable from the provisioned URL |
| Single tab; `window.open` replaces the page | No external links, no popups, no OAuth redirects |
| Kiosk mode — **the user cannot exit or reload** | Global error boundary with self-recovery; no failure path can blank the screen |
| Soft keyboard has no numeric/date/colour modes | Essentially no text input; config lives in a YAML file on the server |
| Emoji are monochrome and partial | Zero emoji; all icons are inline SVG |

Full detail, with citations: **[`docs/ROOMOS.md`](docs/ROOMOS.md)**.

## Architecture in one picture

```
Room Navigator ──── one origin, HTTPS ────▶ navigator-panel (Node)
  Preact + signals                            │  holds ALL credentials
  ~92 KB gz                                   ├──▶ Home Assistant  (WebSocket)
  no credentials                              ├──▶ Sonos           (SOAP + events)
                                              ├──▶ Immich          (REST)
                                              ├──▶ Plex            (REST + Companion)
                                              ├──▶ Seerr           (REST)
                                              ├──▶ Zuno            (links out, webhook in)
                                              ├──▶ Cisco RoomOS    (xAPI WebSocket)
                                              ├──▶ LG webOS TVs    (SSAP WebSocket)
                                              ├──▶ Samsung displays (MDC, TCP 1515)
                                              ├──▶ Hosts over SSH  (fixed commands)
                                              └──▶ Elgato Key Lights
```

Everything reaches its upstream **through the backend**, and on a RoomOS
device that is not a preference. The page is served over HTTPS, so it may not
fetch `http://192.168.1.x` at all — mixed content is blocked before CORS is
even consulted, and an Elgato Key Light sends no CORS headers either way.
One origin makes both problems disappear and keeps every address in a config file
rather than in the page.

The panel is a renderer. The backend is the system of record: it holds the
tokens, keeps one warm WebSocket to Home Assistant, absorbs upstream outages,
and sends a **complete snapshot in the first frame** after every reconnect — so
recovering from RoomOS's nightly storage wipe is invisible.

Full rationale, including why Preact over React/Svelte/vanilla and why the
backend is not optional: **[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)**.

## Quick start

### Unraid

Install the template from Unraid's *Terminal* (the Template field on Add
Container is a dropdown of installed templates — there is no URL box):

```bash
mkdir -p /boot/config/plugins/dockerMan/templates-user
wget -O /boot/config/plugins/dockerMan/templates-user/my-navigator-panel.xml \
  https://raw.githubusercontent.com/Spencer8742/CiscoNavigatorWebApp/main/unraid/navigator-panel.xml
```

Then *Docker* → **Add Container** → pick **navigator-panel** from the Template
dropdown. Fill in your panel token and Home Assistant URL + token, hit Apply.
A documented `dashboard.yaml` is written to
`/mnt/user/appdata/navigator-panel/` on first start — edit it to list your
entities and the panel updates within a second, no restart.

No terminal? [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md#1a-unraid) lists the
fields to enter by hand.

Pushes to `main` publish a new image automatically, so updating is **Force
Update** in the Docker tab (or the *Auto Update Applications* plugin).

### Anywhere else

```bash
cp .env.example .env                    # add tokens
docker compose -f docker-compose.prebuilt.yml up -d
```

Then provision the Navigator with `https://your-host/?t=<PANEL_TOKEN>` in
Persistent Web App mode. Step by step, including TLS and on-device DevTools:
**[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)**.

### Development

```bash
npm install
npm run dev     # panel :5173, backend :8099
npm test        # integration tests against a mock Home Assistant
```

The test suite runs a real backend process against a mock Home Assistant that
speaks the actual protocol — compressed `a`/`c`/`r` diffs, `+`/`-` nesting,
float-second timestamps, coalesced multi-message frames — so the parts that
are easy to get quietly wrong are checked rather than assumed.

Vite proxies `/api`, `/img` and `/ws` to the backend, so the panel is
same-origin in development exactly as it is on the device — CORS cannot work
in dev and then break in production.

## Configuration

One file, `config/dashboard.yaml`, hot-reloaded on save. No entity ID appears
anywhere in the UI code.

```yaml
rooms:
  - id: living_room
    name: Living Room
    icon: sofa
    entities:
      # Bare id: uses Home Assistant's friendly_name
      - light.living_room_ceiling
      # Or override the name, for when HA's is too long for a tile
      - entity: light.living_room_lamps_dimmer_switch_2
        name: Lamps
      - climate.living_room

home:
  favorites:
    - entity: light.kitchen_ceiling
      name: Kitchen
    - lock.front_door
  scenes: [scene.movie_night, scene.all_off]
```

Every entity list takes either form, mixed freely. Override the name when
Home Assistant's is written for a list rather than a 13rem tile — "Living
Room Ceiling Light Bulb 3" is accurate and unreadable.

It is also a **security allow-list**: the backend refuses any service call
targeting an entity that is not on the dashboard, so a tampered panel cannot
reach a door that was never there. A room saved from Settings (below) puts its
things on the dashboard as well — its lights, switches, blinds, heating,
speakers, scenes and sensors. **Locks, garage doors and gates are only ever
put there by this file.**

### Rooms without the file

You do not have to write `rooms:` by hand. **Settings → Rooms** lists the
house's rooms, with **Add a room**, **Edit** and arrows to put them in order:

- Give a room a name and an icon, then press the things that belong in it. The
  list is what Home Assistant has, by name; the ones that look like this
  room's — in the Home Assistant area with its name, or with its name in
  theirs — are at the top. Search and the *Lights / Switches / Blinds / …*
  keys narrow it. A new room can also start from a Home Assistant area, which
  fills it with that area's lights and controls in one press.
- **Rename** calls a thing something shorter in this room; the arrows order
  it; **✕** takes it out. Nothing changes until **Save**.
- **Remove room** takes the room off every panel. Its things stay in Home
  Assistant.

A room saved here is on every panel at once, on the Rooms page and as a room
a panel can be given in Room mode — exactly like one written in the file.

`dashboard.yaml` is never written to. What you change in Settings is kept in
`rooms.json` beside it, and the two are reconciled room by room: a room you
later edit in the file is the file's again, a room you add to the file
appears, and everything else stays as Settings left it. **Undo all of it**, at
the foot of the list, deletes `rooms.json` and goes back to the file alone.

Locks, garage doors and gates are not in the list. A panel on a wall can be
touched by anyone in the room, so what it can add is limited to things that
are safe to add from a wall; a door is put on the dashboard by whoever can
edit the file. One that the file already names can be moved between rooms
from Settings like anything else.

The same file holds the **Controls** pages — see below — under `controls:`.

See [`config/dashboard.example.yaml`](config/dashboard.example.yaml) for the
fully documented reference.

## Settings

Everything a panel can be told by tapping is under **Settings**, one part at a
time: *Appearance*, *Home & idle*, *Pages*, *Rooms*, *Room mode*, *Devices*, *Plex*,
*Notifications* and *Status* are named down the side (across the top on a phone), and
only the chosen part is shown, each about a screen long. A group of switches
says what it is; what it means is behind the **ⓘ** key at the end of its
heading. *Status* is the diagnostics — what is connected, which build is
running, what the device reports — and carries a dot when an update is
waiting or a link is down. A part with nothing in it is not listed: a Room
Navigator has no *Notifications*, a house without Plex no *Plex*.

### Setting a panel up from your computer

A panel never has to be set up standing at the panel. Open the server's
address in a browser on a computer and go to **Settings → Panels**: every
panel is listed by the name in its address (`?panel=living-room`), with
whether it is on, what kind of device it is and the size of its screen.
**Set up** opens that panel in the browser — its own pages, drawn with its
own settings — under a strip across the top that says whose it is.

Change whatever you like. Nothing reaches the panel yet: the strip counts
what has been changed, and **Save to panel** sends it. The server stores the
settings under the panel's name and the panel on the wall takes them at
once; a panel that is off has them the next time it starts. **Discard**
throws the changes away, **Panels** goes back to the list, **Done** leaves.
Arranging a page with *Edit layout* works there as well, and is saved by the
editor's own Save.

The browser is not the panel while it does this. It is not counted as the
panel being connected, where it wanders is not recorded as where the panel
was left, and it does none of what a panel does for its room — browsing Plex
there puts nothing on the television, and nothing is dimmed for a film.

**Add a panel** names one that does not exist yet, so it can be set up before
the device is ever switched on; **Copy address** beside a panel copies the
address to put into the device. Panels with no name in their address all use
the *Shared settings*, which are set up the same way — so give each panel a
name to set it up on its own. See
[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md#panel--giving-a-panel-its-own-settings).

### Room mode: a panel that belongs to one room

A panel on the wall of the living room does not need a page for every room in
the house, and the person standing at it does not want to learn which page
the television is on. **Settings → Room mode** gives the panel to one room.
Its pages are replaced by a single screen that asks one thing — **Watch** or
**Listen** — and keeps the room's own controls along the bottom whatever the
answer:

- **Watch** is the television, all of it in one place: your Plex library on
  the left, and the Apple TV's remote beside it, always there. Start a film
  and the library gives way to what is playing; open another app with the
  remote and the same space shows that instead. *Library* brings the shelves
  back without stopping anything.
- **Listen** is the room's speaker: what is on it, and *Find music*,
  *Recently played* and *Up next*. In a house with more than one speaker
  there is a fourth key, *Other rooms*, which joins the others to this one
  and sets each one's volume — the same sheet the Media page has.
- **Along the bottom**, always: the room's lights (one key that opens every
  light and control in the room as tiles), the scenes you chose, the blinds,
  the heating, and **Everything off** — lights, music and television,
  pressed twice so that a sleeve does not do it. Blinds and heating are left
  as they are.

The panel does not ask when it does not have to. With a film on it opens on
Watch; with music on, Listen; with both idle, the question, each door with a
*Carry on* key for what was last on and that film's or album's artwork behind
it. Left alone until the idle screen comes
up, it forgets where the last person left it and starts from what the room
is doing. A room with only a television, or only a speaker, never asks at
all, and a room with neither is its lights.

**Setting it up is a handful of questions, one per screen**, and most are
already answered:

1. **Which room** — a panel named `?panel=living-room` opens on *Living Room*.
2. **Which TV** — the Apple TV with the room's name is chosen for you, and
   says so. *No TV in this room* is an answer too.
3. **What it listens on** — the same, for the Sonos speaker; and whether the
   TV is heard through that speaker, which is what makes the remote's volume
   keys turn the speaker up and down.
4. **Which scenes go on the bar** — the room's own to begin with, the
   house's offered after them. Up to eight.
5. **What to show when idle** — what is playing, photos, both, or the
   landscape.
6. **Finish** — everything it is about to do, on one screen. Press a line to
   go back and change it.

A question the house has no answers to is not asked: with no Apple TV set up
there is no TV step, and the last screen says how to get Watch later. Nothing
is changed until the last step — *Cancel*, or walking away, leaves the panel
exactly as it was — and the same setup can be run again at any time, opening
on the answers it was given rather than fresh guesses. It works from a
computer as well ([above](#setting-a-panel-up-from-your-computer)), where the
room is drawn in the browser and reaches the panel on **Save to panel**.

The last screen offers to **hide Settings**, and for a panel in a hallway
that is the right answer: the rail goes with it, and the room is the whole
screen. Holding the top right corner for two seconds brings Settings back
until the panel next goes idle. **Turn room mode off** there returns every
page as it was; nothing about the ordinary panel is lost by trying it.

### Dimming while the TV plays

A panel beside the sofa is the brightest thing in the room once a film
starts. **Settings → Home & idle → While the TV is playing** turns that
panel's screen down for as long as something is playing on the television in
its room: **Dim** can still be read, **Very dim** is a faint glow, **Black**
shows nothing. It is the panel's own setting, off until chosen, so the panel
in the hall is left alone.

- It dims a few seconds after the panel was last touched, over whatever it is
  showing, and comes back about twenty seconds after the film is paused or
  stops — long enough that the gap between two episodes does not light the
  room.
- A touch lights it at once, and that touch does nothing else: no key under
  the finger is pressed, and the idle screen, if that is what was showing,
  stays up with its Pause key where it was.
- "The television in its room" is the one the panel plays on: the one chosen
  in the Room mode setup or under Plex, else the Apple TV named like the
  panel. Plex playing there counts, and so does anything else the Apple TV
  says is playing. Music does not dim a panel.
- It is the picture that is turned down, not the backlight, which a web page
  cannot reach on RoomOS. On the Navigator's LCD, black still glows a little.

### Timers

**Timer**, beside the clock on Home, opens the timer popup. With nothing
running it opens on a keypad: type the length the way a microwave takes it
(`5` `0` `0` is five minutes, `1` `3` `0` `00` an hour and a half) and press
**Start**, or press **1**, **5**, **10** or **15 min** to start one at once.
A name is optional. No keyboard comes up unless the name is tapped: the
figures are keys on the popup, because the Navigator's own keyboard has no
numeric mode.

- Once a timer is running the Home key is its countdown, with `+2` beside it
  when two more are behind it. Pressing it opens the popup on the timers:
  pause, add a minute, remove, and **+** for another. A panel runs up to
  twelve.
- The countdown is on the idle screen too, under the clock on every view of
  it (photos, the landscape, Now Playing, a film), so a panel with a timer
  running idles when it always would. Pressing the countdown there opens the
  popup; a touch anywhere else wakes the panel as before.
- When a timer ends the panel wakes, the popup opens over whatever page it
  is on, and it stays lit until the timer is dismissed. A dismissed timer is
  forgotten once the popup closes.
- A Navigator makes no sound for it unless the device allows the web view to:
  `xConfiguration WebEngine Features Peripherals AudioOutput: On`
  ([`docs/ROOMOS.md` §9](docs/ROOMOS.md)). With that at its default the end
  of a timer is seen and not heard.
- Timers belong to the panel they were set on and are kept in its own
  storage, so a reload does not lose one. **Settings → Home & idle → Clock,
  date, weather and timer** takes the key off a panel that should not have
  it. On a Home page that has been arranged in the layout editor, the key
  waits in the editor's tray until it is placed.

There is no voice control: the microphone key, the Assist popup and the wake
word were removed, and a timer is set by hand on every panel.

The panel is a web app and nothing else. The Android app that wrapped it for
an Echo Show has been removed; that device, like any other, opens the
panel's address in a browser.

## The look

Two looks, chosen per panel in **Settings → Appearance** and stored on the
server like every other preference:

- **Ambient** (the default) — one drawn landscape behind every screen, a
  floating dock of icons where the rail was, and glass for every card.
- **Classic** — the flat look.

Both follow the Auto / Light / Dark **Theme**. In Ambient the theme is also
the time of day in the picture: every scene is drawn once and coloured twice,
by day (light glass, dark type) and at dusk (dark glass, white type), and on
Auto the picture's day ends when the theme's does.

A panel kept on Controls has no navigation to draw, so in Ambient its dock
carries the Controls pages instead of a strip across the top.

### Scenes

Five landscapes, picked from their pictures under **Settings → Appearance**:

| Scene | What is in it |
| --- | --- |
| **Mountains** | Peaks, a long ridge, the sun behind it, a lake. |
| **Desert** | Mesas along the horizon, a big sun half down, dunes and saguaros. |
| **Coast** | A headland with a lighthouse, sea stacks, the sun on the water, a boat. |
| **City** | Two rows of towers against a low sun, a bridge, the river. |
| **Hills** | Farmland, a house and a windmill, balloons going over. |

Each is four screens wide. Panels standing in a row each show their own part:
set **Position** to where a panel stands, counting from the left (1–4), give
every panel in the row the same scene, and the view runs on from one screen to
the next whatever page each is on. A panel on its own gets the third part,
where the sun is.

A scene is a few kilobytes of vector paths, not a photograph, and nothing in
it moves: it is rasterised once and costs the compositor one texture
([`docs/ROOMOS.md`](docs/ROOMOS.md) §2). There is still no blur and no shadow
anywhere.

Ambient has its own colours for what is on. A **light** that is on is a
yellow key, on Rooms, Home and a Controls page alike; anything else that is
on or chosen — a switch, the input a screen is showing, the page in the dock —
is blue, and so is every slider. Both are the same by day and at night. Set
`ui.accent` in `dashboard.yaml` to anything but the stock blue and that is
used for the sliders and the accent instead; the two "on" colours stay.

### The landscape as the screensaver

**Settings → Home & idle → Screensaver → Landscape** makes the idle screen the scene and
nothing else: no slideshow, no track, only the clock if it is switched on (it
keeps to the sky, and changes sides every ten minutes). A row of panels idles
as one view. It needs no photo library and works in either look; in Classic,
choosing it brings up the scene and position pickers.

The **Slideshow** and **Now Playing** buttons still show photographs and the
track: a screensaver started by hand shows what the button says, whatever the
idle screen is set to.

### Playback devices, and what plays on the idle screen

The Apple TVs share one page in the navigation — a tab each, with its
remote, and Plex's controls while Plex is playing there. **Settings → Devices** chooses which of them a panel
has, per panel, and a device switched off is gone from that panel altogether:
no tab, and nowhere Plex there offers to play, move things to, or show as a
room. So the panel in the living room can be given the Living Room and nothing
else — its page is then simply called *Living Room* — and the one in the office
all of them.

While something plays in a panel's room, that panel idles on it: the poster,
the title, how far in it is and when it ends when the screensaver is set to
**Music**, the title in the corner when it is set to **Both**. Under the
title are a **Pause** key and, from the credits on, the **next episode** —
the only things on an idle screen that are pressed rather than woken; a touch
anywhere else wakes the panel as before. A film paused there keeps the idle
screen for five minutes, with Play where Pause was. **Settings → Plex → Show
on the idle screen** turns all of it off for a panel. A panel's room is an Apple TV
or, chosen under **Settings → Plex → This panel's room**, another Plex
player such as Plex HTPC on the computer beside it; Macs play through Plex
HTPC, since playing in IINA was removed.

The Plex page leads with the libraries and the one to carry on with. Across
the top, a key for each library — *Movies*, *TV Shows* — and under them the
top of Continue Watching as a banner across the page, with a single
**Resume** key that starts it in this panel's room. Then what is part-watched
and what was added lately. **Settings → Plex → Libraries** chooses which
libraries a panel has: one switched off — a library of trailers, the home
videos — has no key, and none of its titles on the page or in a search.
Pressing a title anywhere else opens it: the
poster grows out of the card that was pressed, the title's own wide art takes
the place of the landscape behind the whole panel, and the places it can be
played are on the page. A season lists its episodes by their own frames, with
a line of what happens in each. A library sorted by title has the alphabet
down its side: hold it, slide to a letter, let go.

Each panel has a room: Play starts a title on that room's Apple TV without
asking where, and the panel then *is* its remote — it opens by itself, over
the library. On it: a scrub bar that shows the frame under your finger, how
much is left and when that is (*42 min left · Ends at 9:42 PM*), chapters,
Skip Intro (pressed for you, if you like), audio and subtitles — including
fetching a subtitle the file does not have — a sleep timer, *Move to* another
room, and volume. A strip along the foot of the page shows what every room
has on.

Volume is whatever makes the sound in the room. **Settings → Plex → Sound in
this room** names a Sonos speaker — a soundbar the television plays through —
and the remote gets its volume bar and a mute key. With none chosen it has the
player's own: Plex HTPC's volume bar and mute, or an Apple TV's volume up and
down keys. An Apple TV has no mute and does not say how loud it is, so neither
is drawn for one.

Search is not only the library. Connect [Seerr](https://github.com/seerr-team/seerr)
(or Overseerr / Jellyseerr) under **Settings → Plex → Requests** — its
address and API key — and a search also looks for any film or TV show there
is. Each result says where it stands: **In Plex**, *Partly in Plex*,
*Requested*, or a **+** for one that can be asked for. One that is in Plex
opens as Plex's own page, ready to play; the rest open a page with a
**Request** key; for a show you pick which seasons first, and nothing is
picked until you do. The same
section has a switch per panel, for the panel that should only find what is
already there. See
[Requests](docs/DEPLOYMENT.md#requests--what-is-not-in-plex-through-seerr).

**Settings → Plex → Show server details** is for the panel that is only for
watching: off, the server's name is not the page's heading, the Server
activity list (who is watching what, and whether it is being converted) is
gone, and the remote does not say "Direct play" or "Transcoding".

### Zuno: the same library, in another app on the Apple TV

[Zuno](https://docs.zunoplayer.app) is another app for the same Plex
library, and it does not answer Plex's remote control. Set
`ZUNO_ENABLED=true` beside the Plex settings and each panel can choose,
under **Settings → Plex → Plays in**, which app its Plex page plays in on an
Apple TV: **Plex** or **Zuno**. The page is the same either way — the same
library, the same rooms along its foot. With Zuno chosen, Play starts the
title in Zuno, and the remote that opens is Zuno's: the keys Zuno says it
takes and no others, with a scrub bar, Skip Intro and chapters where it
takes a seek. What is on is put together from the Apple TV, your Plex
server and, if you set it up, Zuno's own webhook.

A title is started in Zuno the way a person would start it: its page is
opened on the Apple TV, OK is pressed there, and your Plex server is asked
whether what started is what was asked for — anything else is stopped and
the page tried again. While that goes on the remote says *Starting … in
Zuno* and which step it is at. It takes a few seconds, and up to a minute
for a title that is slow to load.

Only some of it has been tried on a real Apple TV. Zuno documents its links
for people, not for other software, so Settings → Plex is also where you
find out what yours answers to: a **Check**, keys that try a seek and a
skip, and a list of what was sent and what was then seen. What it cannot do
— switch a track without starting again, choose the version, set a volume
level — and how to set it up are under
[Zuno](docs/DEPLOYMENT.md#zuno--the-same-library-played-in-zuno-on-an-apple-tv).

## Controls: the macro pages

The Room Bar this was built alongside used to run a RoomOS macro,
`companion_bridge.js`, that mapped Navigator UI Extension widget taps onto HTTP
calls — Bitfocus Companion, Home Assistant webhooks, Elgato Key Lights. The
macro, the panel XML and the `HttpClient` configuration all lived **on the
device**, and a factory reset destroyed every one of them with no single
artefact to put back.

The Controls screen is that macro, inverted. The device holds one URL; the
buttons live in `config/dashboard.yaml`. Bitfocus Companion, which the macro
drove, is gone as well — every key talks to the device it drives, over that
device's own protocol:

```yaml
controls:
  keylights:
    - { id: key_left,  name: Key Left,  host: 192.168.1.201 }
    - { id: key_right, name: Key Right, host: 192.168.1.148 }

  appleTvs:
    - id: living_room_apple_tv
      name: Living Room Apple TV
      host: 192.168.1.80
      shortcuts:
        - { name: Plex, app: com.plexapp.plex }
        - { name: YouTube, app: com.google.ios.youtube }

  roomos:
    - { id: desk_pro, name: Desk Pro, host: 192.168.1.19, username: panel }

  pages:
    - id: deskpro
      name: Desk Pro
      icon: phone
      items:
        - { name: Wake,     icon: phone,     tone: accent, wide: true, roomos: desk_pro, command: Standby Deactivate }
        - { name: Share,    icon: share,     roomos: desk_pro, action: next }
        - { name: Focus,    icon: moon,      webhook: office_focus }
        - { name: Meeting,  entity: scene.office_meeting }
        - { light: all, name: Key Lights }   # power + brightness + temperature
```

A button reaches a Cisco device's xAPI (any xCommand, or the presentation),
an LG television, a Samsung display over MDC, an Apple TV, a fixed command on a host over SSH, a Home
Assistant webhook or service call, or an Elgato Key Light — or several of
those in order, with `wait:` between them. Every step of a multi-step key runs
even if an earlier one fails, and the key reports what failed. A bare `light:`
item is not a button at all — it is the full light control, with live state —
and a bare `display:` item is a Samsung display's power toggle, mute and
volume slider, read back from the display.

A page can carry a whole room without becoming a wall of keys:

```yaml
    - id: office
      name: Office
      icon: office
      columns: 6
      size: fit                 # the rows share the panel's height
      items:
        - { id: office_on,  name: Office On,  icon: power, tone: green,  actions: [...] }
        - { id: office_off, name: Office Off, icon: moon,  tone: danger, actions: [...] }
        - { display: dell,  name: Monitor, span: 2 }   # power, and its inputs as keys
        - { tv: office_lg,  name: TV,      span: 2 }
        - { display: room_samsung, name: Room Display, span: 3 }
        - { volume: room_kit_mini, name: Room Kit,     span: 3 }
        - { name: Lamp, icon: bulb, entity: light.desk_lamp, service: toggle }
        - { light: all, name: Key Lights, span: 6 }    # one row: power, brightness, temperature
```

- **`span:`** is how many columns a card takes, so several share a row; without
  it a card takes the rest of its row. On a narrower screen the count is capped
  at the columns that fit.
- A **`display:` or `tv:` card shows the screen's listed inputs as keys**, the
  current one lit from the screen's own report, so a page needs no input keys
  beside the card (`inputs: false` leaves them out). **A name is in the same
  place on every card**: two screens that both list Mac Studio and Laptop draw
  them the same way round, whichever way each screen's own `inputs:` has them.
  The order is the one the names first come up in, reading the pages from the
  first and each page's cards from the top, so the first card's screen decides
  and a later screen's own extras follow. On a `size: fit` page with the
  height the keys get a row of their own under the name.
- **`tone:`** colours a key: `accent`, `green` or `danger`. `green` is for the
  key that turns a room on, beside the `danger` one that turns it off.
- A key that **toggles one Home Assistant light is lit while the light is on**,
  from Home Assistant's state rather than the press; hold it for brightness and
  colour.
- **`size: fit`** makes every key and card as tall as still leaves the whole
  page on screen, between the standard height and `lg`.
- A page whose only item is a **`device:` tile is that device's page**: the tile
  fills it, and its state and power key sit in the screen's head beside the page
  tabs rather than under a second heading.

### A panel for one page of Controls

Every panel has every page of Controls until it is told otherwise. **Settings
→ Pages → Controls pages on this panel** has a switch for each page, kept per
panel, and a page switched off there is gone from that panel: it is not on the
strip across the top of Controls, not in the dock, and neither a restart nor
the link in a notification brings the panel back to it. The pages themselves,
and every other panel, are untouched.

So a Navigator beside a Desk Pro can be that device's panel and nothing else:

1. Under **Visible pages**, leave **Controls** the only page on. The
   navigation bar goes, as it does for any panel with one page.
2. Under **Controls pages on this panel**, leave **Desk Pro** the only page
   on. The strip of pages goes too; what is left is that one screen.
3. Turn **Show Settings** off. The way back in is to press and hold the
   top-right corner of the screen for two seconds.

A panel left with that one screen is full screen from then on: a device tile
takes the whole of it, as it does under the full-screen key, and the key
itself is gone from the corner because there is nothing left for it to hide.
Holding the corner brings the navigation, Settings and the key back.

It can all be done from a computer, under **Settings → Panels → Set up**. With
one page left the navigation calls Controls by that page's name, and the
*meeting about to start* prompt, where it is set to show over every screen, is
only for the devices on that panel's pages. With every page on — the default —
a page added to `dashboard.yaml` later appears by itself; once a panel has a
list of its own, a new page is off there until it is switched on. Switch every
page off and the panel has no Controls page at all.
Passwords and SSH keys come from `.env`, never this file, because this file is
sent to the panel.

**Apple TVs need the container on host networking.** AirPlay's remote control
channel, which carries now-playing metadata, is not a plain outbound
connection: the RTSP session names this end by its own address and the Apple
TV opens a connection back to it. On Docker's default bridge network that
address is a `172.17.x.x` the LAN cannot route to, so the Apple TV never
answers — and the timeout that follows looks exactly like a pairing problem.
Replace the `ports:` block in `docker-compose.yml` with `network_mode: host`;
the probe below checks this first and says so when it is wrong.

**An Apple TV does not have to be written in the file.** Settings → Devices →
**Add an Apple TV** has the server look for the Apple TVs on its network; give
the one you want the name of its room, press **Add**, then **Pair** it and
type the PIN it shows. That is the whole of it, and it works from a phone. One
the search does not list — the server is on another network, or on Docker's
bridge — can be looked for by its address instead. An Apple TV added this way
is every panel's, exactly as one from the file is, and can be renamed or
removed in the same place. It is kept in `added-devices.json` beside
`dashboard.yaml`, which the app never writes to: an Apple TV in the file is
renamed and removed in the file, and if the same address is in both, the
file's entry is the one used. App shortcuts are still only for an Apple TV
written in the file.

**The same goes for Key Lights, LG TVs and Samsung displays.** Each has its
own group under Settings → Devices, with its own **Add** key:

| Device | How it is found | What happens after Add |
|---|---|---|
| Elgato Key Light | Announces itself (mDNS), or by address | Follows every key and card that controls all the lights. |
| LG webOS TV | Answers a search while it is on (SSDP), or by address | Asks on its own screen to be allowed: accept with its remote. **Pair** on its row asks again. |
| Samsung display (MDC) | By address only | Works at once, unless it uses Secure MDC (below). |

What the server checks before it offers anything is one harmless read in the
device's own protocol; nothing is switched and no password is sent. A panel can
only add an address the server itself found answering as that kind of device.

- **Switching an LG TV on** needs its MAC address. The server reads it when it
  finds the set (from the set's own answer, or from the server's neighbour
  table on host networking). Where it could not, the TV's row has a box to
  type it into; until then the TV can be switched off but not on.
- **A Samsung display that uses Secure MDC** needs its PIN in `.env` as
  `MDC_PIN_<ID>`, the id shown on its row in capitals
  (`MDC_PIN_WALL_DISPLAY`). The shared `MDC_PIN` is only ever sent to
  displays written in `dashboard.yaml`, never to an address added from a
  panel.
- **Putting a new TV's or display's keys on a page** is done with **Edit
  layout** on a Controls page, in Chrome on a computer: its power and input
  keys are in the list of keys to add. A full `tv:` or `display:` card, and a
  list of named inputs, are still written in the file.
- **Cisco devices, SSH hosts and DDC monitors** stay in the file: they need a
  password or a key, and those are not sent to an address a panel supplies.

A panel only ever asks the server to look; it cannot hand it an address to
connect to. What gets added is something the server itself found answering as
an Apple TV within the last fifteen minutes.

Configured Apple TVs appear on their own page with pairing, power, directional
navigation, Home/Back, playback, skipping, volume, live media metadata and
allow-listed app shortcuts. Each shortcut names an installed app's bundle id;
the backend verifies both the configuration and the Apple TV's installed app
list before launching it. Pairing credentials are stored in
`/config/apple-tv.json` and never sent to the panel.

**The remote moves around the Apple TV with four arrows and OK.** One press of
an arrow is one step, on any screen and however the network is doing, and an
arrow that is held keeps stepping, about six a second, until it is let go. A
hold stops by itself after about eight seconds, so a wall panel that never
hears a finger lift cannot walk focus across the television for ever. The
arrows need nothing but the direction commands, which every Apple TV protocol
carries.

**Swipe pad** (Settings › Devices › *Apple TV remote on this panel*) swaps the
arrows for a pad to swipe across, as on Apple's own remote. It is quicker over
a long list on a screen that follows a finger smoothly, a phone or a tablet.
A Room Navigator reports a finger unevenly enough that the same swipe moves
focus one tile or four, which is why the arrows are what a panel starts with.
Each panel keeps its own choice.

**The swipe pad is the remote's touch surface.** A swipe is sent to the Apple TV
while the finger is still down, so the television follows the finger and coasts
from a flick the way it does under Apple's own remote. The pad *is* the
surface: its longer side runs the length of the Apple TV's, travel counts the
same across and down, and a finger on the pad is one touch from the moment it
moves to the moment it lifts, however long the swipe. A finger that slows and
lets go lifts at rest — the roll of a fingertip leaving the glass is not passed
on as a flick — while one that leaves at speed still coasts. One that slides
off the end of the pad has lifted there, still moving, and is a new touch if it
comes back. A touch that never moves is a press of Select.

An Apple TV told of a touch at the very edge of its surface sends focus back
the way it came, so the pad stops a little short of every edge.
`APPLE_TV_TOUCH_EDGE` (default `50`, of the surface's 1000) keeps it further
in, if a swipe to the end of the pad still turns focus back.

A major tvOS update can leave those stored credentials in place while the
Apple TV stops honouring them, so the device still answers a scan and still
looks paired but refuses every command. When that happens the panel says the
pairing was rejected and offers the Pair button again — remove the panel under
**Settings › General › AirPlay and HomeKit › ...** on the Apple TV, then pair
from the panel. To see what a set is actually doing, ask it directly:

```sh
docker exec navigator-panel /opt/pyatv/bin/python \
  /app/dist/apple-tv-bridge.py --probe 192.168.1.50 /config/apple-tv.json
```

It scans, lists each protocol with whether credentials are stored, connects,
and exercises the Companion and media sessions that the remote and the
now-playing card use, timing each step. Nothing it does changes what is on
screen and nothing appears on the TV. When the connect itself fails it then
tries each protocol alone, so the output names the one at fault rather than
only reporting that something is. Add `--debug` for pyatv's own log, which
shows the individual Companion commands and which of them stalls.

Connecting is slow on hardware that leaves Companion commands unanswered —
pyatv allows five seconds each and a connect sends nine of them. The bridge
waits 30 seconds by default, and the probe says so when a set needs longer:

```yaml
    environment:
      - APPLE_TV_CONNECT_TIMEOUT=60
```

Button presses are not charged for that. They use a shorter budget and report
"still connecting" rather than waiting out a reconnect the poller is already
making in the background.

**Pairing from a terminal.** The panel only offers to pair a protocol it
believes is unpaired, and credentials the Apple TV has quietly stopped
honouring still look paired from here — so a set can end up with no way back
through the panel, and no PIN on screen when you try. This clears the stored
credentials for one protocol and pairs it again, which is what makes the Apple
TV show a code:

```sh
docker exec -it navigator-panel /opt/pyatv/bin/python \
  /app/dist/apple-tv-bridge.py --pair 192.168.1.50 /config/apple-tv.json airplay
```

`-it` matters: it prompts for the code. Name `companion` (the remote buttons),
`airplay` (now playing), `raop` or `mrp`, or leave it off to be asked. Restart
the container afterwards so the bridge picks the new credentials up.

**When Companion stops answering entirely.** Companion drives the buttons on a
healthy Apple TV, but it is not the only thing that can: MRP carries every
direction, playback and volume command, and power with it. Only the screensaver
button, app shortcuts, the links Zuno is sent and the touch surface are
Companion's alone. pyatv fails a
whole connect if any one protocol fails, so a set whose buttons MRP could still
drive looks completely dead — the bridge drops Companion instead and keeps the
rest. The arrows are unaffected, and the swipe pad still works without the
touch surface: a swipe presses the direction buttons, one for each fifth of
the surface it crosses.
The panel says what is unavailable, and the Companion-only buttons refuse with
a reason rather than looking broken. `APPLE_TV_COMPANION=force` keeps Companion
even when it is what is stopping the connection; `disable` never uses it.

This needs AirPlay to be working, which on a container means host networking —
see above. Without it there is nothing to fall back to.

**When the buttons stop after a tvOS update.** A Companion connect opens with
`_systemInfo`, which tells the Apple TV who is calling. pyatv's defaults claim
an iPhone X on iOS 14.7.1 with a device id of `FF:70:79:61:74:76` — an address
whose first octet has the multicast bit set, so not a valid unicast MAC at all.
A newer tvOS declining to answer that is a plausible reason for every button to
stop at once, and the way to find out is to ask the device:

```sh
docker exec navigator-panel /opt/pyatv/bin/python \
  /app/dist/apple-tv-bridge.py --identities 192.168.1.50 /config/apple-tv.json
```

It tries each candidate over Companion alone, writes nothing, and reports which
ones answered — including pyatv's defaults, so a device that is happy with them
says so rather than sending you off changing settings. Set whichever worked with
`APPLE_TV_CLIENT_DEVICE_ID`, `APPLE_TV_CLIENT_MODEL`, `APPLE_TV_CLIENT_NAME`,
`APPLE_TV_CLIENT_MAC`, `APPLE_TV_CLIENT_OS_VERSION` or `APPLE_TV_CLIENT_OS_BUILD`.
The suggested address is derived from the device, not random, so it survives a
restart and stays the identity the Apple TV paired with.

**When only now playing is broken.** AirPlay carries a "remote control
channel" that tunnels MRP, and that is what now-playing metadata rides on.
When it will not start, pyatv fails the whole connection — Companion with it —
so a set that would take every button press looks completely dead. The bridge
notices that particular failure and reconnects without the tunnel: the buttons
work, the now-playing card says why it is empty, and pairing media access
again restores it. `APPLE_TV_MRP_TUNNEL=disable` skips the tunnel from the
start; `force` insists on it and turns the fallback off.

Two properties are worth stating explicitly:

- **The panel names a button, never a request.** It sends `deskpro.hangup`;
  the backend resolves that against this file. A screen on a wall that anyone
  in the room can touch is trusted to drive the dashboard, not to compose HTTP
  requests to your LAN — the same reasoning as the entity allow-list above,
  and `entity:` buttons go through that guard unchanged.
- **A macro button does not pretend to have state.** An xCommand reports only
  that it was accepted and Home Assistant answers `200` for a webhook that
  does not exist, so a tap confirms that the request went and nothing more.
  Key lights are drawn as a control; a key that steps through a TV's or a
  Desk Pro's inputs shows the one the device reports is on screen.

What this screen **cannot** do is read the Room Bar itself. RoomOS does inject
a bound `xapi` object in Persistent Web App mode, but its supported surface is
small — bookings, LED control, room analytics, system identity — and call
state, mic mute and driving a paired codec are not in it
([`docs/ROOMOS.md`](docs/ROOMOS.md) §8). Those need a device-side macro or an
authenticated jsxapi socket, which is precisely the thing this replaced. Start
without them; add one only if a specific button demands it.

### Recovering from a factory reset

```bash
scripts/provision-roombar.sh --host 192.168.1.243 \
  --url 'https://panel.example.com/?t=<PANEL_TOKEN>'
```

Idempotent, so it also answers "is this device configured the way the repo
says?". It sets the web engine on, turns off RoomOS's nightly storage wipe,
sets the standby delay and points the device at the panel. Everything else is
already in this repository. `--dry-run` prints the XML without sending it.

## Status

| Phase | | |
|---|---|---|
| 0 | Constraints research and architecture | ✅ |
| 1 | Shell: build system, backend, design system, navigation, diagnostics | ✅ |
| 2 | Home Assistant connectivity | ✅ |
| 3 | Real-time entity state | ✅ |
| 4 | Entity controls (light, climate, cover, …) | ✅ |
| 5 | Media player / Now Playing | ✅ |
| 6 | Immich gallery | ✅ |
| 7 | Photo slideshow | ✅ |
| 8 | Idle and screensaver | ✅ |
| 9 | Controls: direct RoomOS, TV, Apple TV, SSH, webhooks and key lights — replaces the RoomOS macro and Companion | ✅ |
| 10 | Failure hardening | 🟡 proxies survive panels that drop mid-image, the hub drops panels that stop reading and answers requests whose handler throws, and the panel replaces a half-open socket at once and checks it on wake |
| 11 | Performance pass on-device | ⬜ |
| 12 | Deployment polish | 🟡 CI, GHCR images, Unraid template and the device provisioning script done |
| 13 | Sonos direct — replaced Music Assistant | ✅ [`docs/SONOS.md`](docs/SONOS.md) |
| 14 | iPhone / iPad home-screen app and push notifications | 🟡 framework and `/api/notify` done; categories to add — [`docs/DEPLOYMENT.md` §3b](docs/DEPLOYMENT.md#3b-iphone-and-ipad--the-home-screen-app-and-notifications) |

Each phase is verified working before the next begins.

## Performance budget

Enforced, not aspirational.

| Metric | Budget | Now |
|---|---|---|
| Shell JS (gzip) | < 160 KB (CI) | **74.3 KB** — sent as **63 KB** brotli |
| CSS (gzip) | < 32 KB (CI) | **16.7 KB** — sent as **14 KB** brotli |
| HA state change → DOM update | — | **5–34 ms** |
| Cold load → interactive | < 1.5 s | — |
| Touch → visual feedback | < 100 ms | one frame |
| Steady-state heap | < 60 MB, flat over 24 h | — |
| Requests after first paint | 0 until the user acts | 0 |

## Project layout

```
.github/    CI (typecheck, tests, bundle budget) + GHCR image publish
docs/       ROOMOS.md · ARCHITECTURE.md · DEPLOYMENT.md · SONOS.md
unraid/     Unraid container template
config/     dashboard.yaml — rooms, favourites, scenes, albums, control pages
scripts/    provision-roombar.sh — reapply the device side after a reset
shared/     types and helpers used verbatim by both ends
panel/      frontend (Preact + signals, Vite, target chrome102)
  domains/    ← add a Home Assistant domain here, nowhere else
              registry.tsx = how it looks · controls.tsx = how it works
server/     backend  (Node 22; ws, yaml, ssh2 + two small parsers)
  ha/         WebSocket client · state store · service allow-list
  sonos/      Sonos, direct on the LAN · topology, events, control, browsing
  immich/     REST client · playlist · image proxy (originals unreachable)
  cast/       Cast v2 — keeps Google Nest Hubs showing the dashboard
  controls/   the macro keys · Elgato Key Lights · HA webhooks
  roomos/     Cisco xAPI over WebSocket — commands and live presentation
  ssh/        fixed commands on a host, with its key pinned on first use
  push/       Web Push (RFC 8291/8292) to home-screen devices · /api/notify
  test/       integration tests + mock Home Assistant and Immich
```

## Licence

MIT
