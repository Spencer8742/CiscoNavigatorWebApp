# Deployment

Three parts: run the backend, put it behind TLS, point the Navigator at it.

**On Unraid, skip to [§1a](#1a-unraid).**

---

## 1. Backend

### Docker Compose (from source)

```bash
git clone <your-fork> navigator-panel
cd navigator-panel

cp .env.example .env
cp config/dashboard.example.yaml config/dashboard.yaml

# Generate the panel token
openssl rand -hex 32
# → paste into PANEL_TOKEN in .env

# Then fill in HA_URL / HA_TOKEN and IMMICH_URL / IMMICH_API_KEY

docker compose up -d --build
docker compose logs -f
```

The container:

- serves the built panel and the API on `:8099`
- mounts `./config` at `/config`, and **seeds a documented `dashboard.yaml`
  there on first run** if the folder is empty. After that the backend only
  reads it; hot reload works through the mount
- restarts unless stopped, and is capped at 256 MB so a leak surfaces as a
  restart in `docker ps` rather than as host memory pressure
- **runs Node as uid 1000, not root.** The entrypoint starts as root only long
  enough to seed the config and fix ownership, then drops privileges via
  `su-exec`. Override with `PUID`/`PGID`; CI asserts the server process is not
  root
- rotates its own logs (3 × 10 MB)

Verify:

```bash
curl -s http://localhost:8099/api/health
# {"ok":true,"uptime":12,"panels":0}
```

### Getting the credentials

**Home Assistant token.** Create a *dedicated non-admin user* called `panel`
first — the token inherits that user's permissions, so a leak costs you one
revocable account rather than your own admin session. Log in as that user →
click the user name at the bottom of the sidebar → **Security** → **Long-lived
access tokens** → **Create token**. It is shown once.

**Immich API key.** Immich → **Account Settings** → **API Keys** → **New API
Key**. Grant **only** `asset.read` and `album.read`. No upload, no delete, no
admin — the panel only ever reads.

**Album IDs** come from the Immich album URL:
`https://immich.your.lan/albums/6f1c0b2e-…` → the UUID is the `id`.

**Immich version.** Developed against API 3.1.0 (Immich 1.133+). Older servers
work too: 1.133 renamed the archive filter from `isArchived` to `visibility`,
and since Immich rejects unknown properties outright rather than ignoring
them, the wrong one fails the whole query. The client detects that from the
400 and retries with the older field, so both eras work — but if you are on
1.132 or earlier, upgrading is the tidier fix.

To check a key and URL from the machine running the container, before
involving the panel at all:

```bash
# Should print a JSON array of assets. 401 = key problem;
# 400 naming a property = version mismatch; connection refused = URL problem.
curl -s -X POST "$IMMICH_URL/api/search/random" \
  -H "x-api-key: $IMMICH_API_KEY" -H 'content-type: application/json' \
  -d '{"size":1,"withExif":true,"visibility":"timeline"}'
```

### Updating

```bash
git pull
docker compose up -d --build
```

Connected panels see the socket close, reconnect within a second or two, and
receive a fresh snapshot. No user action, no visible interruption beyond a
brief amber connection dot.

### Docker Compose (published image, no build)

If you just want to run it:

```bash
docker compose -f docker-compose.prebuilt.yml up -d
```

This pulls `ghcr.io/spencer8742/cisconavigatorwebapp:latest`, published by
GitHub Actions on every push to `main`. Update with `pull` then `up -d`.

---

## 1a. Unraid

The image is published to GHCR **publicly**, so Unraid pulls it with no
credentials and no registry login.

### Why not a GitHub Action that deploys straight to Unraid?

Because the two ways to do it are both worse than this:

- **SSH from Actions** needs your Unraid box reachable from the internet (or a
  tunnel), plus root-level credentials for your NAS sitting in GitHub secrets.
- **A self-hosted runner on Unraid** gives any workflow in the repo arbitrary
  code execution on your server.

Push-to-registry, pull-from-Unraid gets the same "push code, it deploys"
outcome, with nothing inbound and no secrets that can reach your NAS. Adding a
`git push` → Unraid path later is easy if you already run Tailscale or
similar; ask and I'll wire it up.

### Install

**1. Generate a panel token** — on Unraid, *Terminal*:

```bash
openssl rand -hex 32
```

Keep it; you need it twice (container config, and the Navigator's URL).

**2. Install the template.** In Unraid's *Terminal*:

```bash
mkdir -p /boot/config/plugins/dockerMan/templates-user
wget -O /boot/config/plugins/dockerMan/templates-user/my-navigator-panel.xml \
  https://raw.githubusercontent.com/Spencer8742/CiscoNavigatorWebApp/main/unraid/navigator-panel.xml
```

> **The Template field on Add Container is a dropdown of already-installed
> templates, not a URL box.** There is no "paste a template URL" input in
> current Unraid — the file has to be on the flash drive first. This step is
> what puts it there.

**3. Add the container.** *Docker* tab → **Add Container** → choose
**navigator-panel** from the **Template** dropdown. Image, port, appdata path
and every environment variable are filled in with descriptions.

**4. Fill in four fields:**

| Field | Value |
|---|---|
| Panel Token | the token from step 1 |
| Home Assistant URL | `http://192.168.1.x:8123` (no trailing slash) |
| Home Assistant Token | a long-lived access token — see [Getting the credentials](#getting-the-credentials) |
| Immich URL / API Key | optional; leave blank to disable photos |
| Sonos Speaker IP | optional; **one** speaker's address — see [Sonos](#sonos) |

<details>
<summary><strong>No terminal access? Fill the form in by hand instead.</strong></summary>

*Docker* → **Add Container**, leave the Template dropdown alone, and set:

| Field | Value |
|---|---|
| Name | `navigator-panel` |
| Repository | `ghcr.io/spencer8742/cisconavigatorwebapp:latest` |
| Icon URL | `https://raw.githubusercontent.com/Spencer8742/CiscoNavigatorWebApp/main/panel/public/icon-192.png` |
| WebUI | `http://[IP]:[PORT:8099]/` |
| Extra Parameters | `--memory=256m` |
| Network Type | Bridge (the default) |

Then click **+ Add another Path, Port, Variable, Label or Device** once for
each row:

| Type | Name | Container path / key | Host path / value |
|---|---|---|---|
| Port | WebUI | `8099` | `8099`, TCP |
| Path | Config | `/config` | `/mnt/user/appdata/navigator-panel`, Read/Write |
| Variable | Panel Token | `PANEL_TOKEN` | your token from step 1 |
| Variable | HA URL | `HA_URL` | `http://192.168.1.x:8123` |
| Variable | HA Token | `HA_TOKEN` | your long-lived token |
| Variable | PUID | `PUID` | `99` |
| Variable | PGID | `PGID` | `100` |

`IMMICH_URL` and `IMMICH_API_KEY` are optional, as are `PLEX_URL` and
`PLEX_TOKEN` (see
[Plex](#plex--browse-on-the-panel-play-and-control-on-an-apple-tv)),
`SEERR_URL` and `SEERR_API_KEY` (see
[Requests](#requests--what-is-not-in-plex-through-seerr); these two can be
entered on the panel instead), `ZUNO_ENABLED` and `ZUNO_WEBHOOK_TOKEN` (see
[Zuno](#zuno--the-same-library-played-in-zuno-on-an-apple-tv)),
and `ROOMOS_PASSWORD` — set that one if the Controls keys drive a Desk Pro
or another Cisco device (`controls.roomos` in `dashboard.yaml`). The device's
certificate is pinned on first contact in `roomos-certs.json` in the config
directory, and a different one later is refused before the password is sent;
after resetting the device, delete its line from that file. A key that
runs a command over SSH needs `SSH_KEY_FILE_<ID>` too, pointing at a private
key you have put under the config directory. `SONOS_HOST` is optional too;
see [Sonos](#sonos) below. Key lights are configured in `dashboard.yaml`, not
here.

</details>

**5. Apply.** On first start the container writes a fully documented
`dashboard.yaml` into `/mnt/user/appdata/navigator-panel/`.

**6. Edit that file** to list your entities. Unraid's file manager works, or:

```bash
nano /mnt/user/appdata/navigator-panel/dashboard.yaml
```

It hot-reloads — save and connected panels update within a second. **No
container restart.** If you make a YAML syntax error the container keeps
running the last good config and logs the problem, so a typo can't take the
panel down.

**7. Point the Navigator at it** (Persistent Web App mode, see [§3](#3-provisioning-the-room-navigator)):

```
http://YOUR-UNRAID-IP:8099/?t=YOUR_PANEL_TOKEN&panel=office
```

> **The `?t=` part is not optional.** Without it the panel cannot authenticate
> and the server logs `Rejected unauthenticated WebSocket upgrade`. You only
> need the full URL once per device — the panel caches the token and strips it
> from the address bar. If you do forget it, the panel says so on screen and
> shows you the address to use, so this is self-correcting rather than a
> silent hang.

### Updating

Push to `main` → GitHub Actions builds and publishes → Unraid's *Docker* tab
shows **update ready** on the container. Click **Force Update**.

To do it automatically, install **Auto Update Applications** from Community
Applications and enable it for `navigator-panel`. During the pull the panel
shows an amber connection dot for a second or two and then reconnects on its
own — the backend closes panel sockets cleanly on SIGTERM specifically so a
deploy doesn't leave a wall-mounted device waiting out a heartbeat timeout.

To pin a specific build instead of tracking `latest`, change the repository to
a commit SHA tag:

```
ghcr.io/spencer8742/cisconavigatorwebapp:<full-commit-sha>
```

Every push publishes one, so rolling back is changing that string.

### Networking notes

- **Home Assistant on the same Unraid box?** Put both containers on the same
  custom Docker network and use HA's container name as the hostname. On
  `bridge`, use the Unraid host's LAN IP — `localhost` refers to the container
  itself.
- **Bridge is the right choice** here, unless you use Sonos. The panel needs
  one inbound port, and everything else it talks to is outbound — except Sonos
  speakers, which push events *to* the container. On bridge that needs
  `SONOS_CALLBACK_HOST` set to the Unraid host's LAN address; on `host`
  networking it is automatic. See [Sonos](#1b-sonos). Zuno's webhook comes
  in as well, but on the panel's own port, so there is nothing more to
  publish; on bridge, give it `ZUNO_WEBHOOK_TOKEN` — see
  [Zuno](#the-webhook--zuno-says-what-it-is-doing).

### File permissions

The container starts as root only long enough to seed the config and fix
ownership of the appdata folder, then drops to `PUID:PGID` (99:100, Unraid's
`nobody:users`) before running Node. CI asserts the server process is not
root. Leave PUID/PGID alone unless you know you need something else.

If the log says `WARNING: could not write ... (permissions?)`, the appdata
folder isn't writable. Fix it and restart:

```bash
mkdir -p /mnt/user/appdata/navigator-panel
chown -R 99:100 /mnt/user/appdata/navigator-panel
chmod -R 0775 /mnt/user/appdata/navigator-panel
```

The panel still starts in that state — it just shows an empty dashboard rather
than going dark.

---

## 1b. Sonos

Optional, and independent of everything above: skip it and the panel is
unchanged. Set it and your Sonos rooms appear on the Media screen.

The panel talks to Sonos **directly on your LAN** — no cloud account, no
developer key, no Home Assistant in the middle. Why the local protocol rather
than Sonos's cloud API is in [`SONOS.md`](./SONOS.md) §2.

> **Sonos is now the only music source.** Music Assistant has been removed —
> `MASS_URL` and `MASS_TOKEN` do nothing and can be deleted from your config.

### One address is all it needs

```bash
SONOS_HOST=192.168.1.51
```

From any single speaker the backend reads the whole household: every room,
every group, and every other speaker's address. So this is one line no matter
how many speakers you own, and unplugging the one you named does not break
anything — the others are already known.

**Find it** in the Sonos app: *Settings → System → About My System*, which
lists every product with its IP address. Any of them will do.

**Then give that speaker a DHCP reservation** on your router. This is the one
piece of setup outside the panel, and it matters: without it the address can
change on a lease renewal and the Media screen empties out for no visible
reason.

### Check UPnP is on

*Settings → App Preferences → Privacy → UPnP* in the Sonos app. It ships
enabled, but it is a toggle, and switching it off stops **every** local
integration — this panel, Home Assistant's Sonos integration, SoCo, all of
them. It is the first thing to check if nothing appears.

### Did it work?

*Settings → Status* on the panel, under **Connection**:

| Row says | Meaning |
|---|---|
| `Backend → Sonos: connected` | Working. Rooms are on the Media screen |
| `Backend → Sonos: disabled` | `SONOS_HOST` is empty |
| `Backend → Sonos: disconnected` | Read the **Sonos says** row beneath it — it names the actual reason rather than leaving you to guess |

The container log says the same thing on startup:

```
INFO [sonos] Sonos household: 4 zones (Bedroom, Kitchen, Living Room, Study)
```

### Networking — read this if volumes look stale

Sonos **pushes** changes rather than being polled, which means the speakers
connect **inward** to this backend. Nothing else in the app does but
[Zuno's webhook](#the-webhook--zuno-says-what-it-is-doing), which comes in on
the panel's own port. For Sonos it is the one part of the integration that
bridge networking breaks *silently*: commands still work, so the panel does
not look broken — it just stops keeping up.

| Deployment | What to do |
|---|---|
| **Host networking** | Nothing. The address is worked out automatically |
| **Bridge + published port** | Set `SONOS_CALLBACK_HOST` to the Docker **host's** LAN address |
| **Bridge, nothing set** | Volumes and tracks go stale. The Settings screen says so |

The address is normally derived by asking the kernel which of our addresses
reached the first speaker — right on a multi-homed host, right across VLANs,
and no guess about which interface faces the speakers. What it cannot see
through is Docker's bridge NAT, which is the entire reason the override exists.

The backend expects the first event within twenty seconds of subscribing (a
speaker sends current state the moment you subscribe). If nothing arrives it
reports that on the Settings screen with the address it handed out, rather than
leaving you to notice the numbers have stopped moving.

`SONOS_DISCOVERY=1` searches the network instead of naming an address, and is
best treated as a laptop convenience: discovery uses multicast, which does not
cross a bridge network either, so in a container it usually finds nothing —
and that failure looks like an empty Media screen rather than an error. Name
the address.

## Music services — use the accounts already connected to Sonos

Nothing to configure in this app. `Browse → My Sonos` shows Favourites, Sonos
Playlists, saved radio stations, and the local music library. Content saved
there plays through the provider accounts already connected in the Sonos app.

Add or remove providers in the Sonos app, then save the albums, playlists,
stations, or other content you want on the panel as Sonos Favourites or Sonos
Playlists. The panel reads those records directly from the household.

Sonos does not expose provider credentials or arbitrary provider catalogs to
third-party local controllers. Search covers Sonos Favourites and an indexed
local music library. Streaming providers remain available through content
saved in Sonos.

## Plex — browse on the panel, play and control on an Apple TV

Set `PLEX_URL` and `PLEX_TOKEN` and the panel gets a **Plex** page. It shows
Continue Watching, Recently Added, your playlists and your movie and TV
libraries (music is left to the Sonos screens), and it is a remote for
whatever Plex is playing in each room.

### What it does

- **Play goes to this panel's room.** Each panel has one Apple TV that is
  its own. The play key on a row starts that title there with nothing more
  to choose; a title's own page has a *Play on Living Room* button and every
  other player listed under it. A film with a saved position offers *Resume*
  or *Start over*.
- **The remote.** While Plex plays on an Apple TV, that Apple TV's card on
  the device page becomes Plex's: the poster, a scrub bar you can drag,
  back 10 s / play-pause / forward 30 s / previous / next / stop, **Skip
  Intro** and **Skip Credits** while Plex's markers are on screen, **Up
  Next** for an episode, and **audio** and **subtitle** pickers. The Apple
  TV remote's arrows stay beside it. The same remote opens from the Plex page.
- **Scrub previews and chapters.** Dragging the scrub bar shows the frame
  under your finger and the chapter it is in, and *Chapter* lists a film's
  chapters to jump to. The frames are the server's own *video preview
  thumbnails*: a library that does not generate them shows the chapter and
  the time over the bar and no picture.
- **Sleep timer.** *Sleep* stops a room in 15, 30, 45, 60 or 90 minutes, or
  at the end of the episode that is on. Playback stops and keeps its place;
  the Apple TV is not switched off. The timer belongs to the backend, so it
  goes off with every panel asleep — but it is not kept across a backend
  restart. Stopping by hand takes the timer off.
- **Skip intros automatically.** Settings › Plex has a switch, per panel:
  with it on, the panel presses Skip Intro for its own room a moment after
  an intro starts, once per episode — wind back into the intro and it
  plays. The panel does the pressing, so it happens while that panel is on.
- **On the idle screen.** While something plays in a panel's room, that
  panel idles on it instead of on music: the poster, the title, how far in
  it is and the clock when the screensaver is set to *Music*, and the title
  in the corner of the slideshow when it is set to *Both*. *Photos* and
  *Landscape* never show it, and a paused film gives the screen back to
  whatever the panel idles on otherwise. Settings › Plex › *Show on the idle
  screen* turns it off for a panel.
- **Find subtitles.** *Subtitles* › *Find subtitles…* asks your server what
  it can fetch for what is playing, in the panel's language, and a tap
  fetches one: the server downloads it, keeps it with the file and chooses
  it, and the player is told to show it. A player that will not switch to
  a track it did not load is started again at the same place. It uses the
  subtitle search your server already has (Settings › Agents on the server);
  with none set up, the list comes back empty.
- **Every room at a glance.** While anything is playing, a strip along the
  foot of the Plex page lists each room with what it has on and a pause and
  a stop key for it. It stays there while you browse.
- **Move between rooms.** *Move to Office* on the remote starts the same
  thing on the other Apple TV at the same place, then stops it here. If the
  other room will not start, it carries on where it was.
- **Show on TV while browsing.** Opening a title on the panel brings its
  page up on the room's Apple TV too — only while Plex is already open there
  with nothing playing. It never wakes a television. Settings › Plex turns
  it off.
- **Finding things.** Search from the front page. In a library: *All*,
  *Unwatched*, *Collections*, a sort order and a genre. With Seerr
  connected the search also finds what you do not have, and can
  [request it](#requests--what-is-not-in-plex-through-seerr).
- **A title's page** shows the rating, studio, what the file is (4K, Dolby
  Vision, Atmos), critic and audience scores, director, genres and cast;
  lets you choose the version, audio track and subtitles before it starts;
  lists trailers and extras; and marks it watched or unwatched.
- **Server activity**, at the foot of the front page: everything being
  watched from your server, by whom, on what, and whether it is playing
  directly or being transcoded.

### Setting it up

- `PLEX_URL` must be an address the **players** can reach, such as
  `http://192.168.1.20:32400`. Playback works the way casting between Plex
  apps does: the backend creates a play queue on your server and tells the
  player to fetch it, with a short-lived token from your server — never
  `PLEX_TOKEN` itself. A Docker service name or `localhost` will browse fine
  and then fail to play.
- **Apple TVs** — the ones in `controls.appleTvs` and the ones added under
  Settings → Devices → Add an Apple TV — are always listed. Playing on one
  wakes it, opens Plex on it (this uses the same Companion connection as the
  app shortcuts, so the Apple TV must be paired), waits for the app to
  answer, and then starts playback. Allow a few seconds.
- **In Plex on each Apple TV, turn on *Advertise as player*** (Plex ›
  Settings), and sign in to the same Plex account the token belongs to.
  That setting is what makes the app answer remote control. Without it the
  panel can still open Plex and — through the Apple TV itself — play, pause
  and step back and forward, but there is no scrub bar, no Skip Intro, no
  audio or subtitle choice and no moving between rooms, and a title cannot
  be started from the panel: Plex opens, and the panel says it did not
  answer.
- **Which room a panel is in.** By default a panel takes the Apple TV whose
  `id` matches its own — a panel opened as `…/?panel=office` and an Apple TV
  with `id: office` — then the only device the panel has, when Settings ›
  Playback devices leaves it one, and otherwise the one last opened.
  Settings › Plex › *This panel's room* sets it by hand, among the devices
  the panel has and the other Plex players that are open, such as Plex
  HTPC.
- **Which devices a panel has: a panel for each room.** The Apple TVs share
  one page in the navigation, with a tab for each. Settings › Devices has a switch per device, kept
  per panel, and a device switched off there is gone from that panel
  altogether: it has no tab, Plex does not offer it under *Play on* or
  *Move to*, it is not in the row of rooms along the foot of the Plex page,
  what is playing on it is left out of the activity list, and it is never
  the panel's own room. *Other Plex players* is the same switch for
  everything that is not in `dashboard.yaml` — a phone, a tablet, a
  television's own Plex app. So a panel on the living-room wall can be
  given the Living Room and nothing else: its page is then called *Living
  Room*, has no tabs, and Play starts things there without asking. A panel
  in the office can keep all of them. With every device on — the default —
  one added to `dashboard.yaml` later appears by itself; once a panel has a
  list of its own, a new device is off there until it is switched on. The
  page itself can still be left out of the navigation under *Visible pages*
  without taking the devices away from Plex.
- **Settings › Plex › Check Plex players** asks, for each Apple TV, the
  things that have to answer for it to be a Plex player, and says what came
  back: whether the Apple TV is on and showing Plex, whether Plex answers
  remote control at its address (port 32500), whether your server and
  plex.tv know it as a player, and what it says it is playing and can be
  asked to do. Run it with Plex open on the television. *Nothing is
  listening on port 32500* means Plex is not open or *Advertise as player*
  is off; *no answer* or *the address cannot be reached* means the backend
  cannot get to the Apple TV, which is a network question (the two have to
  be on networks that route to each other).
- The backend asks each player what it is doing every few seconds while a
  panel is connected and something is playing, and every ten seconds
  otherwise; nothing is asked of an Apple TV that is off. The server's own
  list of sessions fills in for a player that will not say.
- **Macs: Plex HTPC, not IINA.** Playing on a Mac in IINA, and the IINA
  tab on the device page, were removed: run Plex HTPC on the Mac instead,
  with *Advertise as player* on in its settings, and it is one of the
  *other Plex players* below. `iina:` and `screens:` under a `controls.ssh`
  host are ignored, with a line in the log saying so; remove them when
  convenient. The same goes for `infuse: true`, removed earlier.
- **Other Plex players** that are running on the LAN (Plex HTPC on a
  computer, a Shield, a smart TV app) are listed below the Apple TVs, as
  found by your server and by plex.tv, and get the same remote when they
  answer it. One of them can be a panel's room — Settings › Plex › *This
  panel's room* lists them while their app is open — which is how Plex HTPC
  on the computer beside a panel gets Play without asking, and the idle
  screen. While that app is closed the panel works its room out as it does
  by default, and goes back to the player when it opens.

The token never reaches the panel or a player; artwork is proxied like the
music browser's covers.

### Requests — what is not in Plex, through Seerr

Connect [Seerr](https://github.com/seerr-team/seerr) — or Overseerr or
Jellyseerr, which it replaces — and the Plex page's search looks beyond the
library. Under the library's own results come two more shelves, *Request a
movie* and *Request a TV show*: any film or show, each poster saying where
it stands.

| On the poster | Means |
|---|---|
| **In Plex** (green) | It is in your library. Pressing it opens Plex's own page, with Play. |
| **Partly in Plex** | Some seasons are there. Its page opens what is, and asks for the rest. |
| **Requested** | Asked for and approved; it is on its way. |
| **Awaiting approval** | Asked for, and waiting for somebody to approve it in Seerr. |
| **+** | Not in Plex and not asked for. |

Pressing one that is not in Plex opens its page — the art, the year, what it
is about — with a **Request** key. A show lists its seasons: the ones in
Plex and the ones already asked for say so, and each of the rest is picked
by pressing it. Nothing is picked to begin with — the key reads *Choose
seasons* until one is, then *Request Season 4* or *Request 3 seasons* — so
a long show is never fetched whole by one press. *Select all* is there for
when that is what is wanted. (A show with a single season left to be had
has it picked already; there is nothing to choose.) Specials are never
asked for.

**Setting it up.** On any panel: **Settings → Plex → Requests**. Enter
Seerr's address as the *backend* reaches it (`192.168.1.20:5055` is enough —
the scheme and the usual port are tried for you) and its API key, from Seerr
under *Settings → General → API Key*, and press **Connect**. The section
then shows the version that answered and the account requests are made as,
with **Check again** and **Disconnect**. Connecting is for the whole house;
the switch above it, *Search and request on this panel*, is per panel — off,
that panel's search is the library and nothing else, which suits a panel in
a child's room.

Or set `SEERR_URL` and `SEERR_API_KEY` in `.env`. Those win: Settings then
shows the connection and cannot change it.

Worth knowing:

- **Requests are made as the owner of the API key**, which is Seerr's admin,
  so they are approved at once unless that account has auto-approve switched
  off. The panel does not sign anybody in, and Seerr's per-user quotas do
  not apply to it.
- **"In Plex" does not depend on Seerr's last scan.** Seerr's word is taken
  first; the backend then asks your Plex server itself, matching on the
  TMDB id, so a title added a minute ago is marked. A title in a library
  that is switched off for the panel (Settings → Plex → Libraries) is still
  marked *In Plex*, with a line saying that is why it cannot be opened.
- **The key stays on the backend.** A connection made in Settings is kept in
  `seerr.json` beside `dashboard.yaml`, readable only by the backend's user,
  and is never sent back to a panel. Before the key is sent anywhere, the
  address has to answer as Seerr does; one that does not is refused, and so
  is one that redirects.
- **Posters come from `image.tmdb.org`**, fetched by the backend and passed
  on like Plex's own. A backend with no way out to the internet still
  searches and requests; the posters are blank.
- 4K requests are not made from the panel, and a request is not cancelled
  from it: both are done in Seerr.

## Zuno — the same library, played in Zuno on an Apple TV

[Zuno](https://docs.zunoplayer.app) is another app for a Plex library, and
some Apple TVs run it in place of Plex's own. It does not answer Plex's
remote control, so nothing the Plex page sends reaches it. Set
`ZUNO_ENABLED=true` beside `PLEX_URL` and `PLEX_TOKEN` and each panel can
choose, under Settings › Plex › *Plays in*, which app its Plex page plays
in on an Apple TV: **Plex** or **Zuno**. Zuno is driven by the routes there
are: the backend opens Zuno's own links on the Apple TV, presses the Apple
TV's remote for what is playing, and puts together what is on from the
Apple TV, your Plex server and Zuno itself.

There is no Zuno page. It is the Plex page — the same library, the same
rooms along its foot — and what changes with the choice is where Play
sends a title. The remote that is drawn for an Apple TV goes by what is
playing on it, not by the choice: while Zuno is playing there it is Zuno's
remote, with the keys Zuno takes and no others, on any panel.

> **Only some of this has been tried on a real Apple TV.** Zuno documents
> its links and its webhook for people — a Shortcut, a smart home — not for
> other software to build on, and this was written from that documentation
> and from the Apple TV's protocols. What has been reported from one Apple
> TV since: films and shows start from the Plex page and play, a title at
> its page and the right one; the remote's keys work, the Plex server lists
> what Zuno plays and Zuno's webhook arrives; tvOS asked *Open in Zuno?*
> the first time a link was sent and not again; and the link Zuno documents
> for playing a title opened Zuno at its front page and played nothing,
> which is why a title is started from its page — how is
> [below](#how-a-title-is-started). What yours answers to can be found out
> a part at a time under Settings › Plex, where what was sent and what was
> then seen are written down. A Zuno update can change what works.

### What it does

- **Plays in Zuno, from the Plex page.** Settings › Plex › *Plays in* is a
  choice per panel: *Plex* to begin with, or *Zuno*. With Zuno chosen, the
  Plex page's play keys send films, episodes, seasons and shows to Zuno
  when the player is an Apple TV. A show or a season plays the episode to
  carry on with. Trailers and extras still play in Plex, and so does
  everything on any other player. Whichever is chosen, a title's page
  offers the other app for the panel's own Apple TV under *Also play on* —
  *Play in Zuno*, or *Play in Plex* — so both are one press away. An Apple
  TV that is off is woken first. How a title is started is
  [below](#how-a-title-is-started).
- **The remote opens over the page**, as Plex's does, and it is Zuno's. It
  first says *Starting … in Zuno*, with the title and the step the backend
  is at — *Opened its page in Zuno*, *Pressed OK on its page*, *Nothing has
  started yet. Waiting before trying again* — because starting a title
  takes a few seconds, and up to a minute when it is slow to load. Under
  that are the Apple TV's arrows, OK and Back, for whatever is waiting on
  the television: a profile picker, or tvOS asking whether to open a link
  or to allow the local network. Once the title is seen playing it becomes
  the remote. If it is given up on, the remote closes and says why.
- **What is playing, from three places.** Zuno does not report to the panel
  as a Plex player does, so the backend puts it together. Your Plex
  server's list of sessions says which title it is, and with that come the
  markers, the chapters, the preview frames, the tracks and the next
  episode. The Apple TV says how far in it is, whether it is paused, and
  which commands Zuno takes. Zuno's webhook, if you set it up, says that
  something started, paused, reached its credits or finished. Labels on
  the remote say which of them spoke: *Plex server*, *Apple TV*, *Zuno*.
  Any one is enough for a title and a position; what belongs to the server
  needs the server to have named the title.
- **The remote has the keys Zuno says it takes**, and no others: play and
  pause, back and forward, previous and next, stop. Where Zuno takes a
  seek there is a scrub bar to drag, with the frame under your finger and
  the chapter it is in, *Chapters* to jump to, and **Skip Intro** and
  **Skip Credits** while the position is inside one of the server's
  markers; back and forward then go 10 and 30 seconds. Where it takes only
  a skip, how far each goes is Zuno's to decide — its own *Skip Back* and
  *Skip Forward* settings, not the panel's. **Up next** starts the next
  episode by name, so what starts is the episode the key named. Stop is
  always there: it is the remote's Stop where Zuno takes one, and Back —
  what a person would press — where it does not. Where the Apple TV cannot
  say what Zuno takes, the keys are play, pause, back and forward, on the
  assumption that a player does what players do. Plex's own keys for the
  same session — it lists one for what Zuno plays — are never drawn: Zuno
  does not take them.
- **The same remote everywhere.** While Zuno is what an Apple TV is
  playing, its cell in the row of rooms along the foot of the Plex page is
  marked *Zuno* and its two keys are Zuno's, and that Apple TV's card on
  the device page and, in Room mode, the room's screen show Zuno's remote
  too. That holds on every panel, whichever app it plays in.
- **Start over.** Zuno's link takes no position, and by its own
  documentation Zuno resumes what was part-watched. So *Start over* on a
  title's page starts the title and then sends it back to the start once
  it is seen playing, which needs Zuno to take a seek. If that has not
  happened within 45 seconds the activity list says so, and the title
  carries on from where it was.
- **Audio and subtitles, by starting again.** Nothing switches a track in
  Zuno from outside it. Choosing one on the panel saves the choice on your
  Plex server, starts the title again and goes back to where it was; the
  remote says *Starting … in Zuno* while it does. Whether Zuno then plays
  the server's choice or keeps its own is not known, and the picker says
  so.
- **Sleep timer.** The Plex page's: 15, 30, 45, 60 or 90 minutes, or the
  end of what is on. It belongs to the backend, and is not kept across a
  backend restart.
- **Move between Apple TVs.** *Move* starts the title in Zuno on the other
  Apple TV, sends it to the same place, and stops it here.
- **A stop that has to take.** A sleep timer and a move have nobody standing
  by to press again. When the title is still playing a moment after their
  stop, the session is ended on your Plex server instead; a server that
  refuses — it may want Plex Pass for this — is noted in the activity list.
- **Show in Zuno.** With Seerr connected, on a panel that plays in Zuno,
  the page of a title found there has *Show in Zuno*, which asks Zuno for
  its own page for it on the panel's Apple TV.
- **What Zuno answers to**, under Settings › Plex on a panel that plays in
  Zuno, for one of its Apple TVs at a time. *Check* looks at everything
  playing in Zuno depends on there, changing nothing, and says what came
  back: the Apple TV, whether Zuno is installed on it, which commands Zuno
  takes (run it with something playing), your Plex server, the session the
  server lists for it and how that was matched, and the webhook. A line
  that is not right says what to do about it. *Try a seek* and *Try a
  skip* move what is playing about thirty seconds on and say whether
  Zuno's position followed.
- **Zuno activity**, under it: each link that was sent, as it was sent;
  each key; each call from Zuno; what was then seen to come of a play —
  the Apple TV naming Zuno as the app playing, your server listing the
  session, Zuno's own call — or what to look at when nothing was; and what
  was refused. A link the Apple TV took without confirming is marked so:
  some versions of tvOS take a command and never answer, and the panel
  does not send a link twice to find out. Look at the television. The list
  holds the last thirty lines, and is the same on every panel.

A link and a remote are all there is, so parts of the Plex page have no
counterpart here:

- **Changing audio or subtitles without starting the title again.**
- **Choosing which version plays.** Zuno picks the copy itself (Zuno ›
  Settings › Playback › *Preferred Version*). The Plex page does not offer
  *Version* while this room's Play key is Zuno's, and a version chosen
  there is not sent with a title handed to Zuno.
- **Finding subtitles the file lacks.** Zuno's own Subtitles › *Search
  Online…* does that, on the television.
- **A volume level.** As for any Apple TV, the remote has volume up and
  down keys, or, in the panel's own room, the bar of the speaker chosen
  under Settings › Plex › *Sound in this room*. Zuno's own volume is
  neither read nor set.
- **Play queues, playlists and music.** A link starts one title.
- **Any player that is not an Apple TV.** The links are opened, and the keys
  pressed, through an Apple TV; Zuno on a phone, a tablet or a Mac is out
  of reach.

Two of the Plex page's settings do nothing for Zuno. *Skip intros
automatically* presses Plex's Skip Intro: in Zuno, set *When Skip Intro
Appears* to skip for you (Zuno › Settings › Playback). *Show on TV while
browsing* brings a title up in the Plex app, and only while Plex is open
there.

Zuno's own search, and joining a screening by its code, are not on the
panel: both are done in Zuno, with its remote.

### Setting it up

- **`ZUNO_ENABLED=true`, with Plex configured.** Zuno is sent titles from
  the same server, through the same `PLEX_URL` and `PLEX_TOKEN`. Switched
  on without them it does nothing, and the log says why.
- **Then choose it on each panel that should play in Zuno**: Settings ›
  Plex › *Plays in* › *Zuno*. The choice is there once Zuno is switched on
  and the panel has an Apple TV. A panel left on *Plex* plays as it always
  did. The Plex page has to be one of the panel's pages (Settings › Pages ›
  *Visible pages*): a panel that had the old Zuno page and had switched
  the Plex page off needs it switched back on.
- **The Apple TV must be paired, and the container on host networking.** A
  link is opened over the same Companion connection as the app shortcuts,
  so an Apple TV whose Companion is not answering cannot be sent one, and
  Play says so. The position, the seek and the list of what Zuno takes
  come over the Apple TV's now-playing channel, which needs host networking
  (the README's *Apple TVs need the container on host networking*). Without
  it the keys still go, but the Apple TV does not say what is playing or
  take a seek, and *Check* says that what Zuno answers to cannot be read.
- **In Zuno on each Apple TV**, sign in to the same Plex server and set a
  **Default Profile** (Zuno › Settings › Sources & Servers). Zuno then
  signs in to that profile by itself when it opens, so that a link does
  not land on a profile picker.
- **Whose choices.** An audio or subtitle choice made on the panel, and the
  saved position *Start over* goes by, are kept for the Plex
  account `PLEX_TOKEN` belongs to. They reach Zuno only when the profile it
  plays as is that account. *Check* names the account your server says is
  watching, beside the profile Zuno's webhook gives, so a difference can
  be seen.
- **Which Apple TV.** Wherever the Plex page plays: the panel's own room
  without asking, or the player picked on a title's page. Settings ›
  Devices decides which Apple TVs a panel has, and one switched off there
  is not offered. The check under Settings › Plex is for the panel's room
  to begin with; with more than one Apple TV on the panel there is a key
  for each.
- While a panel is connected, the backend asks your server for its sessions
  every three seconds when Zuno is open or playing on an Apple TV, and
  every ten seconds otherwise. A poll the server misses does not lose the
  title: the last answer stands for half a minute.

### How a title is started

Zuno documents two links that play a title. On the Apple TV this was tried
on, the play link opened Zuno at its front page and played nothing — and OK
pressed there plays whatever is under the cursor, which is usually the
first thing in *Continue Watching* and not the title that was asked for.
The link for a title's **page** did open the page. So that is how a title
is started in Zuno, the way a person would from there:

1. **What is playing on that Apple TV is stopped.** A page opens behind the
   player, and OK on a player pauses it.
2. **Zuno is opened first if it is not up** — the Apple TV was asleep,
   another app was playing, or Zuno has not been seen there for a couple of
   hours — and given seven seconds. A link that opens Zuno from nothing
   lands before Zuno is ready for one.
3. **The title's page is opened**, and three seconds later **OK is
   pressed**, which on a title's page is *Play* (*Resume*, for one part
   watched). A film's page is opened by its TMDB id. An episode has no
   such page: when it is the one its show carries on with, the show's page
   is opened, since Zuno puts that episode under the show's Play; any
   other episode, and a film Plex has no TMDB id for, is opened by server
   and rating key — which takes Zuno's id for a server to be your Plex
   server's machine identifier, and that is a guess.
4. **What starts is checked against your Plex server**, which names what
   Zuno is playing. The title asked for: done. Anything else is stopped at
   once and the page is opened again, this time given six seconds; if that
   fails too, the other link for the page is tried where there is one.
   After three tries, or the wrong title twice, it is given up: the remote
   closes saying why, and the activity list has it. A seek that was owed —
   *Start over* — is only ever sent to the title that was asked for.

   **A title that is slow to start is waited for.** Nothing having started
   is only concluded thirty seconds after OK — a minute, while the Apple TV
   says Zuno is loading — because trying again is not free: a title still
   loading, from a disk that had to spin up or as a copy being converted,
   would be backed out of to open its page again. Eight seconds in, the
   remote and the activity list say *Nothing has started yet. Waiting
   before trying again*. If OK really did start nothing, pressing it in
   that time — the remote has the Apple TV's OK key under that line — does
   what the panel would have done.

From the first of these steps to the last, every panel is told that the
title is on its way, and a remote that is open for that Apple TV says
*Starting … in Zuno* in place of what was playing there before, which is
on its way out.

Every step is on the activity list: *Stopping what is playing first*,
*Opened Zuno first*, the link, *Pressed OK on its page*, what the Plex
server and the Apple TV were then seen to be playing, *Zuno started X, not
Y: stopping it*, *Trying its page again*. Read against what the television
did, that says which step went wrong.

The check needs your Plex server to list Zuno's session for that Apple TV —
*Check* › *Plex's session* says whether it does. Without it, a title that
Zuno's webhook or the Apple TV says has started is taken for the right one,
and nothing is stopped. A trailer or a theme tune playing on the title's
page is not mistaken for the title: the Apple TV's word is only believed
when what it is playing is as long as what was asked for.

Two things in Zuno's own settings make this surer. **Instantly Play** (Zuno ›
Settings › Home & Interface) is what makes OK on a *Continue Watching* card
play it at once; turned off, an OK that lands on the front page opens a
page and plays nothing, and the panel simply tries again. And a **Default
Profile**, so that Zuno does not stop to ask who is watching.

**tvOS asks once.** The first time a link is sent to an Apple TV it asks
*Open in Zuno?* Answer it with the Apple TV's remote, or with the keys
under *Starting … in Zuno* on the panel. It has been seen to ask once and
not again.

### The webhook — Zuno says what it is doing

Optional: Zuno plays without it. Zuno's *Smart Home* can call an
address when playback starts, pauses, reaches the credits and finishes, and
the panel takes those calls as its third account of what is on — the one
that knows the credits have begun, which profile is watching and that the
picture is Dolby Vision. In Zuno it is part of Zuno Pro.

In Zuno on the Apple TV, under Settings › Zuno Connect › Smart Home:

1. Turn on *Smart Home on This Device*.
2. Paste the address Settings › Plex shows under *Zuno's webhook* into all
   four fields: *When Playback Starts*, *When Paused*, *When Credits Start*
   and *When Playback Finishes*. It is the address the panel is served at
   with `/api/zuno/webhook` on the end —
   `http://192.168.1.20:8099/api/zuno/webhook`.
3. With `ZUNO_WEBHOOK_TOKEN` set, type the same token in as the *Bearer
   Token*.
4. Press **Send Test**. The first time, the Apple TV may ask whether Zuno
   may find devices on your local network: allow it. The call is on the
   *Zuno activity* list under Settings › Plex within a second.

Worth knowing:

- **A token, or the Apple TV's address.** With `ZUNO_WEBHOOK_TOKEN` set, a
  call is let in when it carries that token, wherever it comes from. Make
  it a token of its own (`openssl rand -hex 32`), never `PANEL_TOKEN`: Zuno
  keeps it on the Apple TV, and the panel token opens the whole panel. With
  none set, a call is believed only when it comes from the address of an
  Apple TV the panel has. Settings › Plex says which of the two applies.
- **Where the address cannot be the Apple TV's, set the token.** Behind a
  reverse proxy every call arrives from the proxy. Docker's bridge network
  can put an address of its own in the caller's place. An Apple TV
  configured by hostname rather than by IP address has no address to
  compare. On host networking with nothing in front of the port — what the
  Apple TVs need anyway — the address is the Apple TV's own.
- **The Apple TV has to reach the address.** The call is made by the Apple
  TV, so the address must be one it can open from where it sits on the
  network: the one the panel is served at, not `localhost` or a Docker
  service name.
- **Checking it.** *Send Test*, then Zuno's own *Activity* list on the same
  screen, which gives the reason for a call that failed. `401` or `403` is
  a missing or wrong token — or, with no token set, a call from an address
  that is not an Apple TV's. `405` is a mistyped address: what follows the
  port is not exactly `/api/zuno/webhook`, with no slash after it. `404` is
  the right address on a backend where Zuno is not switched on. No reply
  at all is the wrong host or port, or an address the Apple TV cannot
  reach. A call that reaches the address and is turned away is also
  written on the *Zuno activity* list, with the address it came from,
  at most once a minute; a mistyped address is not.
- **Zuno's *Only When* conditions suppress calls silently.** Active hours,
  films only or episodes only, not on kids profiles: playback outside them
  sends nothing, and nothing on the panel says why.
- **Turn it on only on the Apple TV.** Zuno's Smart Home is set up on each
  device separately, and Zuno on a phone or a tablet sends the same calls.
  One of those names its device `iPhone` or `iPad` and is put to no Apple
  TV, but it is still a call about something no television is playing.
- **Which Apple TV a call is from.** Its address, when that is an Apple
  TV's. Otherwise the name Zuno gives, which is the Apple TV's own —
  *Living Room Apple TV* — against the name the panel has for it, when
  they are the same or one contains the other (*Living Room*). Otherwise
  the only Apple TV there is. A call that fits none is on the activity
  list, belonging to no Apple TV, and *Check* names the device it said it
  was.
- **What Zuno does not say.** It sends nothing for a seek, a skip or
  buffering, and counts a pause only once it has lasted a few seconds
  (*Count a Pause After*, five by default). How far in the picture is
  comes from the Apple TV.
- **A call that does not say which moment it is** — *Send Test* may be
  one — is shown as a test call. To have it counted, put the moment on the
  end of the address in that field: `/api/zuno/webhook/playing`, `/paused`,
  `/credits` or `/finished`.

The panel's side of it can be checked without Zuno, from any machine:

```bash
# 204 = let in, and on the Zuno activity list as a test call.
# 401 = not let in. It names no moment, so it is not taken for something
# playing.
curl -i -X POST http://192.168.1.20:8099/api/zuno/webhook \
  -H "authorization: Bearer $ZUNO_WEBHOOK_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"device":"Living Room Apple TV"}'
```

Neither `PLEX_TOKEN` nor `ZUNO_WEBHOOK_TOKEN` reaches a panel or the log.
A panel never writes a link either: it names a title, a TMDB id, a search
or a screening's code, and the backend writes the link from that.

---

## 2. TLS

**Recommended, and effectively required if you want to avoid a trap.** A page
served over HTTPS cannot open an insecure `ws://` socket, and a page served
over HTTP cannot be upgraded later without re-provisioning the device.
Choosing HTTPS once avoids ever hitting that.

RoomOS uses the same root CA bundle as the device itself, **and accepts custom
CA bundles added through the device's web portal** (`docs/ROOMOS.md` §4). So a
private CA works fine.

### Option A — reverse proxy with a real certificate (simplest)

If you already run Caddy or Traefik with a public DNS name and Let's Encrypt,
use it. Nothing needs to be installed on the Navigator.

```caddyfile
panel.example.com {
    reverse_proxy 127.0.0.1:8099
}
```

Caddy proxies WebSockets automatically. With nginx you must add the upgrade
headers explicitly:

```nginx
server {
    listen 443 ssl http2;
    server_name panel.example.com;

    ssl_certificate     /etc/letsencrypt/live/panel.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/panel.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8099;
        proxy_http_version 1.1;

        # Without these three lines the WebSocket silently fails and the
        # panel sits on "connecting" forever.
        proxy_set_header Upgrade    $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host       $host;

        # The panel holds a long-lived socket; the default 60s read timeout
        # would tear it down every minute.
        proxy_read_timeout 3600s;
    }
}
```

When binding behind a proxy on the same host, set `HOST=127.0.0.1` in `.env`
so the backend is not reachable directly.

### Option B — internal CA

1. Create a root CA and a server certificate for the panel's hostname.
2. Configure your reverse proxy with the server certificate.
3. Install the **root CA** on the Navigator: browse to the device's web portal
   → **Security** → **Certificates** → **Custom CAs** → add your root CA PEM.
4. Reboot the device.

### Option C — plain HTTP

Works, and is fine for a bench test. Not recommended for a wall-mounted panel:
the bearer token then travels in clear text on your LAN, and moving to HTTPS
later means re-provisioning the device.

---

## 3. Provisioning the Room Navigator

### The short way

```bash
scripts/provision-roombar.sh --host 192.168.1.243 \
  --url 'https://panel.example.com/?t=<PANEL_TOKEN>' \
  --panel office
```

This applies everything in this section that can be applied remotely — the web
engine, the nightly storage wipe, the standby delay, and the URL — by POSTing
xConfiguration and xCommand XML to the device's `/putxml` with basic auth. It
prompts for the device password rather than taking it as a flag, so it does
not end up in your shell history.

It is **idempotent**: every step sets a value rather than changing one, so
running it against a working device changes nothing and tells you whether the
device still matches what this repository says it should be. `--dry-run`
prints the XML without sending it; `--insecure` accepts the device's own
self-signed certificate.

This is the artefact that makes a factory reset cheap. A RoomOS device holds
macros, UI Extension panel XML and `HttpClient` configuration *on the device*,
and a reset destroys all of it with nothing to reapply — which is exactly why
this dashboard puts only a URL there. The rest of this section is the same
thing done by hand.

One thing the script cannot do is the next heading: Persistent Web App mode is
chosen during onboarding and there is no configuration path for it.

### Put the Navigator into Persistent Web App mode

PWA mode is chosen **during onboarding**. If the device is already onboarded
in another mode you must factory reset it to change this.

1. Factory reset the Navigator if it is currently paired as a touch controller
   or scheduler.
2. During setup select **Persistent Web App**.
3. Enter the URL, **including the token**:

   ```
   https://panel.example.com/?t=<PANEL_TOKEN>&panel=office
   ```

The app then fills the entire screen, replaces the RoomOS UI, and cannot be
dismissed by users.

**Why the token goes in the URL:** RoomOS deletes web storage daily by default
(`docs/ROOMOS.md` §5). Anything the panel must remember has to be recoverable
from the URL RoomOS reloads. The panel reads `?t=`, caches it in
`localStorage`, and strips it from the visible URL immediately.

### `&panel=` — giving a panel its own settings

Two settings are changed by tapping rather than by editing YAML: which side
the Home screen shows, and how the speaker list is arranged. They are held by
the backend, in `panel-prefs.json` beside `dashboard.yaml`, because web
storage on the device does not survive the night.

`&panel=<id>` is how a panel says which settings are its own. Give each device
a different id — `office`, `kitchen`, `bedroom` — and each keeps its own
arrangement. Ids may contain letters, digits, `-` and `_`, up to 32
characters; anything else is ignored and the panel falls back to the shared
settings.

The same file also holds **where each panel was last left**, so a redeploy or
an overnight reboot brings a panel back to Lights rather than to Home. Three
things are kept: the page, the room that was drilled into on Rooms, and which
macro page Controls was showing.

That is per panel too, which is the main reason to give each one an id: with
no id they share the shared block, and the last panel to be touched decides
where all of them come back to. Turn it off per panel under
Settings → Pages → Remember page.

Two things are deliberately never restored. **Settings**, because a panel that
reboots into its own configuration screen looks broken — and on a finished
panel it is not reachable anyway. And **any open sheet** — a device detail, the
timer popup: those are modal, and a panel that boots with a dialog
over the screen has not restored anything, it has come up broken, with nobody
on a wall to dismiss it.

A room or macro page that no longer exists is not restored either. Rename a
room in `dashboard.yaml` and the panel lands on the room list rather than on
an empty screen; the stored id is left alone, in case the rename was a typo.
Nor is a macro page the panel has since been kept from (below): it comes back
on the first page it does have.

**Which pages of Controls a panel has** is in the same file. Settings → Pages
→ *Controls pages on this panel* has a switch per page, and a panel given a
list has those pages and no others: nothing on the page strip or the dock
leads to the rest, and neither does a remembered place or a notification's
link. With *Controls* the only page under *Visible pages* and one page left
on here, the panel is that one screen — a Navigator that belongs to the Desk
Pro beside it. The README's *A panel for one page of Controls* has the steps.

A **trailing slash is the mistake to watch for**: `?panel=office3/` is not
`office3`, it is the invalid id `office3/`, and the panel quietly falls back to
the shared settings — which looks exactly like a panel that was never given an
id at all. The symptom is that changing a setting on one panel changes it on
all of them. The backend logs a warning naming the rejected value, so:

```bash
docker logs navigator-panel 2>&1 | grep "not a valid panel id"
```

The id is **not** stripped from the address bar the way the token is. It is
not a secret, and leaving it visible is the only way to tell from the URL
which panel a browser is claiming to be. The Settings screen shows it too,
under *This panel* — worth checking before changing something, since the
panels are identical to look at and the difference between `office` and
*Shared (no id)* is whether a tap changes one wall or all of them.

**Leaving it out is a supported choice, not an oversight.** A panel with no id
reads and writes one shared set of settings — exactly how every panel behaved
before ids existed. So you can deploy this and re-provision devices whenever
you get to them, one at a time, and nothing breaks in between.

How a panel's settings are resolved, in order:

| | |
|---|---|
| built-in defaults | Now Playing on the Home screen, no speaker arrangement |
| the `default` block | what an unnamed panel changes; every named panel inherits it |
| that panel's own block | created the first time somebody changes something on it |

The merge is **per setting**, not per block. A panel that has only ever
rearranged its speakers still follows the shared Home-screen choice, so
"set it once everywhere, then adjust the odd one" keeps working.

```jsonc
{
  "default": { "homeSide": "media" },
  "panels": {
    "office":  { "homeSide": "photos" },     // this wall shows photos
    "kitchen": { "players": { /* ... */ } }   // still shows Now Playing
  }
}
```

You never have to write that file — it is machine-owned and rewritten on every
tap. It is documented because it is the one place to look when a panel is
showing something you did not expect. An older flat file, from before ids,
is read as the `default` block and upgrades silently.

### `&setup=1` — setting a panel up from a computer

Nothing has to be tapped at the panel itself. In a browser on a computer,
open the server's address and go to **Settings → Panels**. Every panel is
there: each id with settings stored for it and each one connected now, with
whether it is on, what its device says it is (a Room Navigator, another
RoomOS device, a browser) and its viewport in CSS pixels. **Set up** loads
the page again as:

```
https://panel.example.com/?panel=office&setup=1
```

That is the panel's own address with `&setup=1` beside the id — typing it by
hand works just as well, and with no `panel=` it sets up the shared settings.
The browser is given the panel's settings and draws the panel's pages, under
a strip that names the panel and holds **Save to panel**.

What is changed there is a draft. It is drawn in the browser at once, so the
choice can be looked at, and goes to the backend when Save is pressed —
stored in `panel-prefs.json` under the panel's id and pushed to the panel on
the wall in the same moment. A panel that is off has it the next time it
connects, and a panel that has never been switched on can be set up ahead
(**Add a panel**). The strip only says *saved* once the backend has answered
with the stored settings; anything the backend refused stays in the draft.

`&setup=1` is what separates "this browser is the panel" from "this browser
is setting the panel up", and the difference is not cosmetic:

| | `?panel=office` | `?panel=office&setup=1` |
|---|---|---|
| counted as the panel being connected | yes | no |
| where it goes is recorded as where the panel was left | yes | no |
| a change reaches the panel | as it is tapped | on **Save to panel** |
| Settings | only if *Show Settings* is on | always |
| *Edit layout* | only if *Layout editing* is on | always |
| "Show on TV while browsing" Plex, skipping intros, dimming for a film | yes | never |

So a panel can be finished — *Show Settings* off, *Layout editing* off — and
still be changed from a desk whenever it needs it.

Two things are the device's and cannot be set from elsewhere: the address
it loads (set where the device is configured — **Copy address** in the list
copies it, token included) and the browser's permission to show
notifications. A Room Navigator has only the first.

Anybody with the panel token can do all of this, which is nothing new: the
token already lets a browser open any panel's address and change it.

### Device configuration

From the device web portal, or over SSH with `xConfiguration`:

```
# STRONGLY RECOMMENDED. Stops RoomOS erasing the panel's HTTP cache and
# localStorage every night. Cisco explicitly recommends Off for personal
# devices. Without it the panel still works — it just re-downloads its
# bundle every morning.
xConfiguration RoomCleanup AutoRun ContentType WebData: Off

# Only if you want the app to read device status via JSXAPI.
xConfiguration WebEngine Features Xapi Peripherals AllowedHosts Hosts: "panel.example.com"
xConfiguration Security Xapi WebSocket ApiKey Allowed: True
```

**Do not** enable `WebEngine Features WebGL` — this app does not use it, and
leaving GPU features at their defaults is one less thing to differ between
devices.

### Standby

In PWA/kiosk mode the device never enters half-wake but still goes to standby
after the configured delay. Set that longer than the app's own screensaver
timeout, or the screen will black out before the slideshow ever appears:

```
xConfiguration Standby Delay: 120          # minutes
xConfiguration Standby Control: On
```

With `idle.timeoutSeconds: 180` (3 minutes) in `dashboard.yaml`, the panel
enters its screensaver after 3 minutes. It shows Now Playing while Sonos is
active — or the film, while Plex is playing in the panel's room — and photos
otherwise. The display itself sleeps at 120 minutes.

---

## 3a. Google Nest Hub displays (cast mode)

A Nest Hub runs Fuchsia. It has no browser, no sideloading and no kiosk mode,
so **casting is the only way to put this dashboard on one**. What you get is a
display rather than a control panel — see the honest limits at the end of this
section before you invest in it.

### What cast mode is

A separate, read-only view: a few big panes that rotate on their own, sized to
be read from across a room. Configure it under `cast:` in `dashboard.yaml`:

```yaml
cast:
  panes: [clock, media, photos]   # clock | status | media | photos
  rotateSeconds: 30               # 0 pins the first pane
  followMusic: true               # jump to Now Playing when music starts
  audioKeepAlive: false           # see "If the session still drops"
```

The URL is your normal panel URL plus `cast=1`:

```
http://192.168.1.71:8099/?cast=1&t=YOUR_PANEL_TOKEN
```

Add `&pane=media` to pin one display to a single pane — the kitchen Hub can
show what is playing while the hallway one shows the clock, from the same
config.

### Or cast the real dashboard

`&pane=dashboard` renders the **full interactive dashboard** instead of the
panes, with the same keep-alive:

```
http://192.168.1.71:8099/?cast=1&pane=dashboard
```

Touch works on a Nest Hub (confirmed August 2026), so this is a genuine
control panel — rooms, media, the queue, all of it. It is laid out for the
Navigator's 1280x800 and also fits a 1024x600 Hub without scrolling.

Which to use is a per-display choice. The dashboard where you will actually
touch things; the panes where you only ever glance at it, since they are sized
to be read from across a room.

A `pane: dashboard` display falls into the photo screensaver after
`idle.timeoutSeconds`, the same as the Navigator, and a touch brings the
dashboard back. Turn it off per-house with `cast.screensaver: false` if you
would rather a Hub always be a control panel:

```yaml
cast:
  screensaver: true    # default
```

The reason it is a switch at all: the screensaver is dismissed by touch, and
Google has never promised a Hub will deliver any. On one that stopped, a
display that had gone to photos would stay there — a slideshow rather than a
disaster, but not a control panel.

The rotating panes are unaffected either way. They have their own idea of what
to show, and `photos` is already a slideshow.

### Casting it

**The backend does this itself.** List your displays under `cast:` and it
casts them, notices when a Hub drops back to Google's ambient screen, and
casts it again — forever. There is nothing else to install and no second
container.

```yaml
cast:
  # How a Hub reaches this dashboard. The LAN IP of the machine running the
  # container, not localhost and not a .local name — see below.
  baseUrl: http://192.168.1.71:8099

  displays:
    - host: 192.168.1.42
      name: Kitchen
      pane: dashboard
    - host: 192.168.1.43
      name: Hallway
      pane: clock
    - 192.168.1.44            # bare address: uses the panes rotation

  checkSeconds: 300           # 0 turns the keeper off
```

Restart is not needed — `dashboard.yaml` is watched, and editing the `cast:`
section re-casts every listed display immediately. Editing anything else does
not touch them.

Three things that will otherwise cost you an evening:

- **Use IP addresses, not names.** A Nest Hub is normally found by name over
  mDNS, and mDNS does not cross a Docker bridge network. Addressing devices
  directly is what lets this run in the ordinary container. Get each Hub's IP
  from your router, or from Google Home → device → settings → device
  information, and give it a DHCP reservation.
- **`baseUrl` cannot be guessed.** The backend knows the port it bound and
  nothing else. `localhost` is the container, and a `.local` name is resolved
  by a Nest Hub through Google rather than over your LAN. Write down the LAN
  address of the machine running this.
- **Do not put your panel token in `baseUrl`.** The backend appends it from
  `PANEL_TOKEN` in `.env`, so it stays in one place.

A display already showing the dashboard is left strictly alone, so the check
costs one short connection per display every `checkSeconds` and never causes a
visible reload.

#### Casting by hand

Nothing above stops you casting yourself, which is useful for trying a pane
before committing to it:

```bash
pipx install catt
catt --device "Kitchen display" cast_site \
  "http://192.168.1.71:8099/?cast=1&pane=media&t=YOUR_PANEL_TOKEN"
```

To stop, `catt --device "Kitchen display" stop`, or just say "hey Google, stop"
at the Hub. The keeper will cast it back at the next check.

#### What does not work: Home Assistant's cast service

This looks like it should work and does not:

```yaml
# DOES NOT WORK — answers "App DashCast is not supported"
action: media_player.play_media
data:
  media_content_type: cast
  media_content_id: '{"app_name":"DashCast","app_data":{"url":"…"}}'
```

Home Assistant can only launch receivers that pychromecast ships a controller
for — YouTube, BBC Sounds, Plex and a handful of others. DashCast is not among
them, so the call is rejected before it reaches the device. It is not a
configuration problem and no `app_data` fixes it. That gap is exactly why the
backend speaks the Cast protocol directly (`server/src/cast/`).

### Holding the screen

DashCast navigates away from itself, which destroys the receiver context that
would normally keep the session alive — historically the screen was reclaimed
after ten minutes, and after the Fuchsia update, after about thirty seconds.

Cast mode picks that role back up: it loads Google's Cast receiver SDK and
declares itself a long-lived receiver (`disableIdleTimeout`). This is why
`?cast=1` gets a slightly different Content-Security-Policy — it is the only
page allowed to load a script from `gstatic.com`, and it is the only exception
in the whole app.

**If the session still drops**, set `audioKeepAlive: true`. It plays a silent
loop, which is a stronger signal to the platform — but it takes the device's
audio focus, and on a Nest Hub that is *also* a speaker that
may interrupt playback on that speaker. Try without it first.

### What you will not get

Be clear-eyed about this before wiring up ten displays:

- **Touch works, but is not guaranteed to keep working.** Cast mode asks for
  it with `touchScreenOptimizedApp` and a Nest Hub honours it today (confirmed
  August 2026). Google's own framing is that Cast is for showing things rather
  than interacting with them, and they have never promised otherwise — so if
  it stops, `?pane=` panes are the fallback and need no changes.
- **The Hub still owns its screen.** Timers, alarms, voice answers and ambient
  mode will interrupt and take over. No amount of work on this side prevents
  that.
- **It can break.** None of this is a supported API. It has broken before.

If you want a display you can actually *use*, put a cheap Android tablet on the
wall with Fully Kiosk Browser pointed at the normal panel URL. This app is a
PWA built for exactly that, and no casting is involved.

---

## 3b. iPhone and iPad — the home-screen app and notifications

Any iPhone or iPad can run the panel as a full-screen app with its own icon,
no Safari address bar, and push notifications while it is closed.

### Adding it

1. Serve the panel over **HTTPS** with a certificate the device trusts
   ([§2](#2-tls)). iOS allows service workers — and so notifications — on
   HTTPS only. With an internal CA, install its root on the device *and* turn
   it on under Settings → General → About → Certificate Trust Settings.
2. In **Safari**, open the provisioned URL, token and all:

   ```
   https://panel.example.com/?t=<PANEL_TOKEN>&panel=iphone
   ```

   On an iPhone or iPad the token deliberately stays in the address bar. The
   home-screen app is a separate install with its own storage — it does not
   see the token Safari cached — and it launches the exact address Safari was
   showing when it was added. Strip the token first and the icon opens a
   panel that cannot authenticate.
3. Tap **Share → Add to Home Screen**, and open the panel from the new icon.

Opened from the icon, the token is stripped from the URL as on every other
device, and the panel stays signed in: the home-screen app's storage is not
wiped the way a Navigator's is.

If an icon was added without the token, the panel's connection screen says
so. Delete the icon and add it again from the full URL.

### Notifications

In the home-screen app, open **Settings → Notifications → Turn on
notifications** and allow the prompt. **Send a test** confirms the whole path,
device to Apple and back. Each device chooses its own categories; a device
provisioned with `&panel=` is remembered under that id.

The backend signs pushes with a VAPID key. On first start it creates one in
`push-vapid.json` beside `dashboard.yaml`, and keeps the devices it may send
to in `push-subscriptions.json`. **Back up `push-vapid.json` with the rest of
the config**: a new key silently orphans every subscribed device (each
re-subscribes the next time its app is opened). To supply your own pair
instead, set `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` in `.env`.

The backend only sends to the real push services (Apple, Google, Mozilla,
Microsoft), and it has to be able to reach them — `web.push.apple.com` for
iOS — over outbound HTTPS.

### Sending one

Anything that holds the panel token can send a notification through
`POST /api/notify`. From Home Assistant, a `rest_command`:

```yaml
# configuration.yaml
rest_command:
  panel_notify:
    url: https://panel.example.com/api/notify
    method: post
    headers:
      authorization: !secret panel_bearer   # "Bearer <PANEL_TOKEN>"
    content_type: application/json
    payload: >
      {"title": {{ title | tojson }}, "body": {{ message | default('') | tojson }},
       "tag": {{ tag | default('') | tojson }}}
```

```yaml
# an automation action
- action: rest_command.panel_notify
  data:
    title: Washer finished
    message: The load is ready to come out.
    tag: washer
```

| Field | Meaning |
|---|---|
| `title` | Required. Up to 120 characters. |
| `body` | Optional. Up to 1000 characters. |
| `category` | Which switch in Settings governs it. Defaults to `general`. |
| `tag` | A later notification with the same tag replaces this one instead of stacking. |
| `url` | A path on this server opened when the notification is tapped. Defaults to the device's own panel. |
| `panel` | Only devices subscribed with this panel id. |

The reply is `{"sent": n, "failed": n, "removed": n}` — `removed` counts
devices the push service reported as uninstalled, which are forgotten.

### Meetings and "nobody home"

Two kinds of notification need no Home Assistant automation: the backend
works them out from state it already holds. Both are configured under
`notifications:` in `dashboard.yaml` (the example file documents every key),
and each device turns **Meetings** and **Nobody home** on or off in its own
Settings → Notifications. A device that subscribed before these existed has
them off until it turns them on.

```yaml
notifications:
  quiet: { from: "22:00", until: "07:00" }
  meetings:
    leadMinutes: 5
    to: [spencer-phone]
  away:
    presence: zone.home
    to: [spencer-phone]
    watch: [cover.garage_door, lock.front_door, binary_sensor.back_door]
```

- **`to:`** names panel ids — the `&panel=` a phone was added to the home
  screen with. Leave it out to reach every device with the category on.
- **Meetings** warn `leadMinutes` before each booking on a device tile's
  meeting list. Tapping opens the panel on that tile's Controls page, where
  Join is. iOS shows no buttons on a web app's notification, so the join
  itself stays one tap away on the panel.
- **Nobody home** sends one summary of anything still open or unlocked
  `afterSeconds` after the house empties, then one notification for each
  watched thing that opens or unlocks while it stays empty. A restart while
  everyone is out is not mistaken for them leaving, and an entity dropping to
  `unavailable` and back is not news.
- **Quiet hours** drop rules that are not `urgent:` (meetings, by default);
  `away` is urgent by default and comes through.

### Adding a kind of notification

Notifications are grouped into categories in `shared/protocol.ts`
(`NOTIFICATION_CATEGORIES` and `NOTIFICATION_CATEGORY_INFO`). Adding one there
gives it a switch in every device's Settings; sending it from the backend is
then `push.notify({ title, body, category })` from wherever the event is
noticed (`server/src/index.ts` holds the `push` instance). Devices that were
already subscribed get the new category off until they turn it on.

---

## 4. On-device debugging

This is the only way to get real numbers. A laptop tells you nothing useful
about how this performs on the device.

```
xConfiguration WebEngine RemoteDebugging: On
```

Then open **`http://<device-ip>:9222`** in desktop Chrome.

- **IP address, not hostname. `http`, not `https`.** Neither substitution works.
- A prominent warning bar appears on the device while this is enabled.
- **Turn it off when you are done** — it degrades the user experience.

### Profiling checklist

Run this before declaring any performance work finished.

| Check | How | Pass |
|---|---|---|
| Cold load | Network tab, disable cache, reload | Interactive < 1.5 s |
| Bundle size | Network tab, transferred | JS < 160 KB, CSS < 32 KB gz (CI's budget) |
| Touch latency | Performance tab, record a tap | Visual change within 1 frame |
| Screen transition | Performance tab, record a nav tap | No long tasks > 50 ms |
| Idle CPU | Performance monitor, leave it alone 60 s | ~0% between clock ticks |
| Heap after 1 h | Memory tab, snapshot, wait, snapshot | Flat, no growth |
| Heap after 24 h | Same, next day | Flat. **This is the real test.** |
| Slideshow | Leave 30 min | No visible load, heap flat |

If heap or DOM node count grew between the one-hour and 24-hour snapshots,
something is retaining. Start with the caches — every one of them is supposed
to be bounded (`panel/src/lib/lru.ts`).

---

## 5. Local development

```bash
npm install
cp .env.example .env          # fill in at least HA_URL and HA_TOKEN
cp config/dashboard.example.yaml config/dashboard.yaml
npm run dev
```

- Panel: <http://localhost:5173>
- Backend: <http://127.0.0.1:8099>

Vite proxies `/api`, `/img` and `/ws` to the backend, so **the panel is
same-origin in development exactly as it is in production**. This is
deliberate: it means CORS cannot work in development and then break on the
device, which is the single most common way this class of app fails at
deployment time.

If `PANEL_TOKEN` is set, open <http://localhost:5173/?t=YOUR_TOKEN> once —
the token is cached in `localStorage` from then on.

### Testing against the real constraints

You cannot feel RoomOS's performance envelope on a laptop. Two useful
approximations before you get to the device:

```
Chrome DevTools → Performance → CPU: 6× slowdown
Chrome DevTools → Network   → Fast 3G
```

And check the layout at both viewports the app is designed for:

```
DevTools → Toggle device toolbar → 1280 × 800   (Navigator panel)
                                 → 1920 × 1080  (room display)
```

Neither substitutes for testing on the device. Cisco's own advice, which is
worth taking literally:

> the performance is usually never as good as a developer expects, especially
> if doing initial development on a beefy laptop.

---

## 6. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Blank screen, no spinner | Panel build missing | `npm run build`, or rebuild the image |
| Spinner forever | Should not happen — after two failed attempts the panel diagnoses itself and puts the cause and the fix on screen | If it really does spin, the page itself failed to load: check the container is running |
| "No panel token" on screen | The URL was opened without `?t=` | Open `http://host:8099/?t=YOUR_PANEL_TOKEN` once; the panel caches it |
| "This panel token is not accepted" | `PANEL_TOKEN` was changed on the server | Re-open with the current token |
| "Live connection blocked" | HTTP works, WebSocket does not | A reverse proxy is not forwarding `Upgrade`/`Connection` — see [§2](#2-tls) |
| Home-screen app on iPhone says "No panel token" | It was added after the token had been stripped from the URL | Delete the icon; open the full `?t=` URL in Safari and Add to Home Screen again — see [§3b](#3b-iphone-and-ipad--the-home-screen-app-and-notifications) |
| Settings → Notifications says it needs HTTPS | Served over `http://` | Service workers need HTTPS and a trusted certificate — see [§2](#2-tls) |
| Test notification never arrives | The backend cannot reach the push service, or the key changed | The backend log names the push service's reply. Check outbound HTTPS to `web.push.apple.com` |
| Connection dot amber, never green | Backend cannot reach Home Assistant | `docker compose logs`; check `HA_URL` and `HA_TOKEN` |
| Dot green but no entities | Entities not in `dashboard.yaml` | Only configured entities are sent — that is the allow-list working. Put them in a room: Settings → Rooms, or `rooms:` in the file |
| A room edited in `dashboard.yaml` did not change, or a removed one came back | It was changed in Settings → Rooms, which is kept in `rooms.json` beside `dashboard.yaml` | A room edited in the file afterwards is the file's again. To drop everything done in Settings: Settings → Rooms → **Undo all of it**, or delete `rooms.json` and restart |
| A lock or garage door is not in the list when editing a room | By design: a panel cannot put a way into the house on the dashboard | Name it in `dashboard.yaml`. Once the file names it, Settings can move it between rooms |
| Panel re-downloads everything daily | `RoomCleanup` still on | `xConfiguration RoomCleanup AutoRun ContentType WebData: Off` |
| Home screen side card shows the wrong thing | It is a per-installation setting, not YAML | Settings → Home & idle. Stored in `panel-prefs.json` beside `dashboard.yaml` |
| A panel goes dark, or nearly, while a film is on | Settings → Home & idle → **While the TV is playing** is on for that panel | Touch it: the first touch only lights it. Set it to **As it is** to stop |
| A panel dims for a film in another room | It is following the wrong television | The setting says which one it follows. Choose the panel's own in the Room mode setup, or under Settings → Plex |
| A setting reverts overnight | Should not happen — preferences are stored on the server, not in the browser | If it does, check the appdata volume is writable; the log warns when it cannot persist |
| Speakers missing from the Media screen | Sonos not reachable, or UPnP off | Settings → Status names the reason. See [Sonos](#1b-sonos) |
| Grouping does nothing | The join was refused | Check the log: every zone id is validated against the household the backend actually read |
| No Sonos rooms at all | Several possible causes | Settings → Status names the actual one in the **Sonos says** row. Start there, not here |
| Sonos: "refused the connection" | `SONOS_HOST` is wrong, or the speaker moved | Re-read the address in the Sonos app (Settings → System → About My System) and give it a DHCP reservation |
| Sonos: connected, then empty later | The speaker's DHCP lease changed | Same fix: a reservation. Any speaker's address works, so pick one that is never unplugged |
| Sonos rooms appear but volumes never change | Events are not reaching the backend | Almost always Docker bridge networking — see [Networking](#networking--read-this-if-volumes-look-stale). The Settings screen names the callback address it handed out |
| Sonos: buttons work but the panel lags a few seconds | Reconciliation is covering for lost events | The five-minute reconcile is a safety net, not the mechanism. If it is doing the work, events are not arriving — see the row above |
| A sub or "(R)" speaker in the picker | Should not happen — bonded members are filtered | If one appears, it is a real bug: the filter keys on `Invisible="1"` |
| Config edit does nothing | YAML failed to parse | `docker compose logs` — the last good config is still running, on purpose |
| Photos never load | Several possible causes | The Photos screen now names the actual one — it shows Immich's own error, not a guess. Start there |
| Photos: "API key rejected" | Key wrong, revoked, or too narrow | Needs `asset.read`, plus `album.read` for album sources |
| Photos: "cannot reach …" | `IMMICH_URL` wrong or unroutable from the container | Must be reachable *from inside the container*: not `localhost`, and no trailing `/api` |
| Photos: "No photos returned" | Immich answered, nothing matched | With `imagesOnly: true` a video-only library matches nothing. Archived and hidden assets are excluded by design |
| Photos worked, then stopped after an Immich upgrade | Immich changed a filter field | Logged as a 400 naming the property. The client already falls back for the 1.133 `isArchived`→`visibility` rename |
| Web view crashes / reloads itself | Memory ceiling hit | Remote DevTools → Memory → heap snapshot. See `docs/ROOMOS.md` §2 |
| Layout wrong / cut off | Unexpected viewport | Settings screen shows the measured viewport. Everything is fluid, so report the number |
| Settings → Plex has no *Plays in* choice | `ZUNO_ENABLED` is not on, Plex is not configured, or the panel has no Apple TV | Set it beside `PLEX_URL` and `PLEX_TOKEN`, and give the panel an Apple TV under Settings → Devices — see [Zuno](#zuno--the-same-library-played-in-zuno-on-an-apple-tv) |
| The Zuno page has gone from the navigation | Zuno is part of the Plex page now | Choose Settings → Plex → *Plays in* → *Zuno* on the panels that should play in it. A panel that had the Zuno page and not the Plex page needs Plex switched on under Settings → Pages → *Visible pages* |
| Zuno is playing and the remote has fewer keys than Plex's | It shows only what Zuno says it takes: Zuno does not answer Plex's remote control | Nothing: the keys that are there work. Run *Check* with something playing to see what Zuno takes on that Apple TV |
| Zuno: Play says *Starting … in Zuno* and nothing plays | Not known until it is tried on your Apple TV: tvOS may be asking first, Zuno may be waiting on a profile picker, or it may not take the link | Look at the television, and answer what is on it with the keys under *Starting*. Settings → Plex has Zuno's *Check* and its activity list, which say what was sent and what was seen — see [Zuno](#zuno--the-same-library-played-in-zuno-on-an-apple-tv) |
| Zuno: the television asks *Open in Zuno?* | tvOS asks the first time a link is sent to an Apple TV from outside | Answer it once with the Apple TV's remote; it has not been seen to ask again |
| Zuno: Play plays another title for a moment, then the right one | OK landed on Zuno's front page before the title's page was up; the panel saw the wrong title, stopped it and tried again | Nothing, if it is now and then. Zuno › Settings › Home & Interface › *Instantly Play* off stops a stray OK playing anything — see [How a title is started](#how-a-title-is-started) |
| Zuno: Play opens the title's page and nothing plays for half a minute | OK was not on *Play*, or went before the page was up. The panel waits thirty seconds before it tries again, in case the title is only slow to load | Press OK — on the Apple TV's remote, or under *Starting … in Zuno* on the panel — or wait: the page is opened again and given longer. If it is every time, the activity list's lines for one attempt say where it stops |
| Zuno: a title starts loading, is backed out of, and starts again | It took more than thirty seconds to start, and the panel took that for nothing having started | Usually a disk that was spun down: the second start is the quick one. If it happens often, keep the library's disks from spinning down |
| Zuno: the remote closes saying *Zuno played something else* | The link for that title's page does not open its page on your Zuno — most likely for an episode, which is opened by server and rating key | Play the show instead of the episode: its page is opened by TMDB id. The activity list under Settings → Plex has the link that was sent |
| Zuno's *Send Test* never shows under Settings → Plex | The call did not reach the backend, or was turned away | Zuno's own *Activity* list gives the reply: `401` is the token, or the address the call came from; `405` is the address it was sent to; `404` is Zuno not switched on — see [The webhook](#the-webhook--zuno-says-what-it-is-doing) |
| Unraid: no `dashboard.yaml` appears | appdata folder not writable | See [File permissions](#file-permissions) |
| Unraid: nowhere to paste the template URL | The Template field is a dropdown, not a URL box | Copy the XML to `/boot/config/plugins/dockerMan/templates-user/` first — see [Install](#install) |
| Unraid: template not in the dropdown after copying | Page was already open | Reload the Add Container page |
| Unraid: container won't pull | Image path is case-sensitive | Must be lowercase: `ghcr.io/spencer8742/cisconavigatorwebapp` |
| Unraid: HA unreachable from container | `localhost` points at the container | Use the Unraid host's LAN IP, or a shared Docker network + container name |

### Reading the connection indicator

The dot in the navigation reports the **worst** of the two links, because
"connected" while Home Assistant is unreachable would be a lie the user acts
on:

| Colour | Meaning |
|---|---|
| Green | Panel → backend → Home Assistant, all up |
| Amber (pulsing) | Reconnecting somewhere in that chain |
| Red | Panel cannot reach the backend |

The Settings screen breaks it down link by link.
