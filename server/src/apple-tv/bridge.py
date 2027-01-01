#!/usr/bin/env python3
"""Persistent pyatv bridge. NDJSON on stdin/stdout; diagnostics stay on stderr."""

import asyncio
import base64
import json
import logging
import os
import re
import socket
import sys
import time
from copy import deepcopy
from dataclasses import dataclass, field
from hashlib import sha256
from ipaddress import IPv4Address
from pathlib import Path
from typing import Any, Awaitable, Callable

import aiohttp
import pyatv
from pyatv import exceptions
from pyatv.const import FeatureName, FeatureState, PairingRequirement, Protocol, TouchAction
from pyatv.storage.file_storage import FileStorage

try:
    from pyatv.settings import MrpTunnel
except ImportError:  # a pyatv without the setting: the fallback simply does not apply
    MrpTunnel = None  # type: ignore[assignment]

try:
    from pyatv.support import net as pyatv_net
except ImportError:
    pyatv_net = None  # type: ignore[assignment]

# Every pyatv call gets a deadline. Without one a single command the device
# decides not to answer never returns, and because requests used to be handled
# one at a time that hung the whole bridge: every later button press timed out
# in Node with "Apple TV did not respond". tvOS 26 and 27 do exactly this —
# they complete the Companion handshake and then silently drop some commands.
COMMAND_TIMEOUT = 4.0
# Power and app launches are slow by nature: waking a sleeping Apple TV and
# listing installed apps both take seconds on healthy hardware.
POWER_TIMEOUT = 10.0
APP_TIMEOUT = 10.0
# Connecting is slow on hardware that leaves Companion commands unanswered.
# pyatv gives each Companion command five seconds, and a connect sends nine of
# them (_systemInfo, _touchStart, _sessionStart, TVRCSessionStart, _tiStart,
# the _iMC subscribe, then FetchAttentionState and two status subscribes), so a
# set that answers none of the later ones still needs well over the eight
# seconds this used to allow. The poller is the patient one; a button press
# uses the short budget and fails fast rather than hanging on a reconnect.
def seconds(name: str, default: float) -> float:
    """An override for a deadline, for hardware that needs a different one."""
    try:
        value = float(os.environ.get(name, ""))
    except ValueError:
        return default
    return value if value > 0 else default


def whole(name: str, default: int, least: int, most: int) -> int:
    """An override for a whole number that only makes sense within a range."""
    try:
        value = int(os.environ.get(name, ""))
    except ValueError:
        return default
    return value if least <= value <= most else default


# APPLE_TV_CONNECT_TIMEOUT raises this for a set that answers even more slowly
# than the default allows, without rebuilding the image.
CONNECT_TIMEOUT = seconds("APPLE_TV_CONNECT_TIMEOUT", 30.0)
RECONNECT_TIMEOUT = min(seconds("APPLE_TV_RECONNECT_TIMEOUT", 10.0), CONNECT_TIMEOUT)

# "auto" (pyatv decides), "disable" or "force". The MRP tunnel rides on AirPlay
# and carries now playing; when it will not start, pyatv fails the whole
# connect, Companion included, and the remote goes with it.
MRP_TUNNEL = os.environ.get("APPLE_TV_MRP_TUNNEL", "auto").strip().lower()

# Companion drives the buttons on a healthy Apple TV, but it is not the only
# thing that can: MRP carries every direction, playback and volume command too,
# and power with it. Only the screensaver, app shortcuts and the touch
# surface are Companion's alone, and the pad gets by without the last: see
# touch_keys(). So when Companion will not connect, the remote does not
# have to go with it — pyatv fails the whole connect over one bad protocol, and
# dropping that protocol is what keeps the rest.
# "auto" lets the bridge drop it, "disable" never uses it, "force" keeps it
# even when it is what is stopping the connection.
COMPANION = os.environ.get("APPLE_TV_COMPANION", "auto").strip().lower()

# What Companion alone can do, so a button it owns fails saying that rather
# than looking like a dead remote.
COMPANION_ONLY = {"screensaver"}

# What a link handed to the Apple TV may be: a scheme, "://" and the rest, with
# no space or control character anywhere in it. Node builds every link from ids
# it has checked and holds it to this same rule (isLink in index.ts). It is
# checked again here because this is the last place it can be: what passes is
# given to tvOS exactly as it stands.
LINK = re.compile(r"[a-z][a-z0-9+.\-]*://")
LINK_MOST = 1024
# The furthest into something a position may be, in seconds. Two days is past
# the end of anything that plays; beyond it the number is a mistake.
POSITION_MOST = 172800
# The furthest one skip may go, either way.
SKIP_MOST = 3600
# An app's own name for what it is playing is an id, not prose. One longer
# than this is not passed on at all: cut short it would name something else.
CONTENT_ID_MOST = 200

# What the app that is playing can be asked to do, as the panel names it, and
# the pyatv feature that says whether it will. tvOS hands a remote's command to
# whichever app is playing, and only the commands that app registered for
# arrive anywhere; pyatv reports each of those as Available. Published in this
# order every time: a state is compared with the one before it.
ABILITIES = (
    ("play", FeatureName.Play),
    ("pause", FeatureName.Pause),
    ("stop", FeatureName.Stop),
    ("next", FeatureName.Next),
    ("previous", FeatureName.Previous),
    ("seek", FeatureName.SetPosition),
    ("skip_forward", FeatureName.SkipForward),
    ("skip_backward", FeatureName.SkipBackward),
)

# A finger on the pad is sent as it moves, not replayed once it has lifted.
#
# Seconds of silence after which a finger that is still down is lifted for it.
# The panel says when one lifts; a page that was closed mid-swipe, or a socket
# that dropped, never will, and the Apple TV would be left holding the touch.
TOUCH_IDLE = seconds("APPLE_TV_TOUCH_IDLE", 3.0)
# How far behind the clock a finger's first event is stamped, in nanoseconds.
# Its later events are stamped by how long after the first the finger made
# them, and none may be stamped ahead of the clock; this is the room for one
# that reached here quicker than the first did. The network is a few
# milliseconds of that. The panel is sixty: it keeps a slow finger's travel
# back that long before sending it, in case it is the finger lifting, and
# sends a quick one's at once, so a touch that begins slowly has its later
# steps arrive that much sooner after they were made. See touch_send().
TOUCH_SLACK = 120_000_000
# The Apple TV's touch surface is 1000 across and 1000 down, and a finger must
# never be reported at its edge. pyatv's notes on the protocol say what
# happens there: "when reaching the edge of the touch area, a release event
# should be sent with a new press event otherwise the cursor will move in the
# opposite way". A swipe that ran the width of the pad did exactly that: focus
# followed it across and then flew back to where it began. So the pad is not
# laid over the whole surface but over the middle of it, this far in from
# every edge, and nothing sent can reach one. See on_surface().
#
# How near the edge is too near is not written down anywhere. A twentieth of
# the surface costs a tenth of the pad's travel; APPLE_TV_TOUCH_EDGE keeps it
# further in, for an Apple TV that still turns back.
TOUCH_SURFACE = 1000
TOUCH_EDGE = whole("APPLE_TV_TOUCH_EDGE", 50, 1, 400)
# Without Companion there is no touch surface to send to, only the direction
# buttons. This much travel, of the pad's 1000, is one press of one.
TOUCH_STEP = 200

# Who the bridge says it is when it introduces itself over Companion. pyatv's
# defaults claim an iPhone X on iOS 14.7.1 and a device id of FF:70:79:61:74:76
# — an address whose first octet has the multicast bit set, so not a valid
# unicast MAC at all. Both are candidates for a newer tvOS declining to answer
# _systemInfo, which is the first command a Companion connect sends. Override
# whichever turns out to matter; --identities finds out which on real hardware.
CLIENT_FIELDS = ("name", "model", "device_id", "mac", "os_name", "os_build", "os_version")
CLIENT_IDENTITY = {
    field: os.environ[key]
    for field in CLIENT_FIELDS
    if (key := f"APPLE_TV_CLIENT_{field.upper()}") in os.environ
    and os.environ[key].strip()
}


def local_mac(seed: str, first_octet: int = 0x02) -> str:
    """A stable, locally administered unicast MAC for this installation.

    Derived from the seed rather than random so it survives a restart: an
    Apple TV that has paired with one identity should keep recognising it.
    """
    digest = sha256(seed.encode("utf-8")).digest()
    octets = [first_octet] + list(digest[:5])
    return ":".join(f"{octet:02x}" for octet in octets)
METADATA_TIMEOUT = 5.0
ARTWORK_TIMEOUT = 10.0
SCAN_TIMEOUT = 5
# Starting a pairing (a scan, then pyatv's handshake up to the PIN appearing)
# and finishing one each get this long. Without a deadline a set that stops
# answering mid-handshake left the panel on "starting" for good — and the
# panel only offers Cancel once it is showing the PIN box. Node gives a
# pairing request twenty seconds, so this stays well inside that.
PAIR_TIMEOUT = seconds("APPLE_TV_PAIR_TIMEOUT", 15.0)
# A PIN box left open this long is abandoned. The Apple TV has long since
# taken its own code off the screen, and while a pairing is open the device
# is deliberately left disconnected — so an abandoned one would otherwise
# keep the remote dead until somebody noticed.
PIN_WINDOW = seconds("APPLE_TV_PIN_WINDOW", 300.0)
# Looking up the Apple TV's address, for the routing check below.
RESOLVE_TIMEOUT = 5.0
# How long Settings' "Add an Apple TV" listens for answers. Longer than the
# scan before a connect: that one asks a single known address, this one waits
# for every set on the network to say it is there, and one that is asleep
# answers through another device's sleep proxy, a beat behind the rest.
DISCOVER_TIMEOUT = seconds("APPLE_TV_DISCOVER_TIMEOUT", 6.0)

# str() on these is '' — the panel used to show a bare "Apple TV command
# failed" because the bridge passed that empty string up as the reason.
CREDENTIAL_ERRORS: tuple[type[BaseException], ...] = (
    exceptions.AuthenticationError,
    exceptions.InvalidCredentialsError,
    exceptions.NoCredentialsError,
)
DROPPED_ERRORS: tuple[type[BaseException], ...] = (
    exceptions.ConnectionLostError,
    exceptions.ConnectionFailedError,
    exceptions.ProtocolError,
    ConnectionError,
    asyncio.TimeoutError,
    OSError,
)


def emit(value: dict[str, Any]) -> None:
    # One write, not print()'s two: several requests are in flight at once now
    # and a half-written line would be unparseable on the Node side.
    sys.stdout.write(json.dumps(value, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def trace(message: str) -> None:
    """Node pipes stderr into the server log, which is where a person looks."""
    print(message, file=sys.stderr, flush=True)


def text(value: Any) -> str | None:
    return value if isinstance(value, str) and value else None


def whole_number(value: Any) -> int | None:
    # Not isinstance: True is an int to Python, and it is not an episode.
    return value if type(value) is int else None


def is_link(value: Any) -> bool:
    """Whether something is a link that may be handed to the Apple TV. See LINK."""
    return (
        isinstance(value, str)
        and 1 <= len(value) <= LINK_MOST
        and LINK.match(value) is not None
        and not any(ord(char) <= 0x20 or ord(char) == 0x7F for char in value)
    )


class Unconfirmed(RuntimeError):
    """Something was sent to the Apple TV, and whether it happened is not known.

    Not a refusal and not a success. tvOS 26 and 27 leave some Companion
    commands unanswered (see COMMAND_TIMEOUT), and nothing says whether one
    they did not answer is one they did not carry out: silence after a link
    has gone is not the link failing to open. Nor can it be sent again to
    find out. request() answers one of these with `unsure` beside the error,
    and whoever asked decides what to make of that; the sentence sends a
    person to look at the television.
    """


def cause_of(exc: BaseException) -> str | None:
    """The underlying reason, when an exception was raised `from` another.

    pyatv wraps a lot of failures behind one sentence — "Failed to set up
    remote control channel" reads the same whether the device refused the
    credentials, hung up, or answered something unexpected — and keeps the
    real one as __cause__. Dropping it leaves nothing to act on.
    """
    seen: set[int] = set()
    # asyncio.wait_for raises TimeoutError *from* the CancelledError it used to
    # stop the inner task, so descending blindly turns "it timed out" into
    # "something cancelled it" — which reads like a bug on our side and sent
    # this hunt off in the wrong direction once already. Keep the first link
    # that names something, and never let cancellation be the answer.
    first: BaseException | None = None
    current = exc.__cause__
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if not isinstance(current, asyncio.CancelledError):
            if first is None:
                first = current
            message = str(current).strip()
            if message:
                return f"{type(current).__name__}: {message}"
        current = current.__cause__
    return type(first).__name__ if first is not None else None


def with_cause(text: str, exc: BaseException) -> str:
    cause = cause_of(exc)
    return f"{text} ({cause})" if cause else text


def describe(exc: BaseException, device: "Device | None" = None) -> str:
    """Turn an exception into something worth showing a person.

    pyatv raises most of its errors with no message at all, so str(exc) is ''
    for a rejected pairing, a dropped connection and a timeout alike. Anything
    that reaches the panel has to say more than nothing.
    """
    name = device.name if device is not None else "The Apple TV"
    if isinstance(exc, CREDENTIAL_ERRORS):
        return f"{name} rejected the saved pairing. Pair it again in Settings."
    if isinstance(exc, asyncio.TimeoutError):
        return f"{name} did not answer in time."
    if isinstance(exc, (exceptions.ConnectionLostError, ConnectionError)):
        return f"The connection to {name} dropped."
    if isinstance(exc, exceptions.ConnectionFailedError):
        return f"Could not open a connection to {name}."
    if isinstance(exc, exceptions.NotSupportedError):
        return f"{name} does not support that."
    message = str(exc).strip()
    if message:
        # pyatv's own wording ("Command FetchAttentionState failed") is the
        # most useful thing to show, but it never says which set it came from.
        return with_cause(
            message if device is None or name in message else f"{name}: {message}", exc
        )
    # Last resort: the class name still beats an empty string.
    return with_cause(f"{name} failed with {type(exc).__name__}.", exc)


def is_credential_problem(exc: BaseException) -> bool:
    return isinstance(exc, CREDENTIAL_ERRORS)


async def off_subnet(host: str) -> str | None:
    """Say so when nothing here sits on the Apple TV's network.

    AirPlay's remote control channel is not a plain outbound connection. The
    RTSP session names this end by its own address — pyatv sends
    "SETUP rtsp://<our address>/<session>" — and the Apple TV has to be able to
    reach it. From a container on Docker's default bridge that address is
    something like 172.17.0.8, which nothing on the LAN can route to, so the
    Apple TV never answers and the channel times out. No amount of patience
    fixes it; the container has to be on the same network as the TV.
    """
    if pyatv_net is None:
        return None
    try:
        # Through the loop, not socket.gethostbyname: that is a blocking DNS
        # lookup, and a resolver that is slow to answer would stall every
        # device, every button press and the poller along with it.
        loop = asyncio.get_running_loop()
        found = await asyncio.wait_for(
            loop.getaddrinfo(host, None, family=socket.AF_INET, type=socket.SOCK_STREAM),
            RESOLVE_TIMEOUT,
        )
        address = IPv4Address(found[0][4][0])
        if pyatv_net.get_local_address_reaching(address) is not None:
            return None
    except Exception:
        return None
    return (
        f"No network interface here is on the same subnet as {host}, so the Apple TV "
        "cannot open a connection back — which is what AirPlay's remote control "
        "channel needs. A container on Docker's default bridge network always looks "
        "like this. Run it with network_mode: host."
    )


def is_apple_tv(raw_model: str | None, model: str | None) -> bool:
    """Whether what a scan found is an Apple TV, going by what it says it is.

    The hardware's own name for itself (`AppleTV14,1`) when it gives one, and
    otherwise pyatv's (`Apple TV 4K (gen 3)`). Not the operating system:
    a HomePod reports tvOS too.
    """
    if raw_model and raw_model.replace(" ", "").lower().startswith("appletv"):
        return True
    return bool(model and model.replace(" ", "").lower().startswith("appletv"))


def is_tunnel_failure(exc: BaseException) -> bool:
    """Whether AirPlay's remote control channel is what would not start.

    pyatv raises exactly this sentence from _create_mrp_tunnel_data when the
    MRP-over-AirPlay tunnel fails to set up. It is worth singling out because
    the tunnel is optional: without it there is no now playing, but Companion
    still drives every button, which is a great deal better than nothing.
    """
    return "remote control channel" in str(exc).lower()


def is_dropped_connection(exc: BaseException) -> bool:
    """Whether the handle we hold is worth keeping.

    A rejected pairing is included: the session is finished either way, and a
    reconnect is what surfaces the real state of the credentials.
    """
    return isinstance(exc, CREDENTIAL_ERRORS + DROPPED_ERRORS)


def on_surface(place: int) -> int:
    """Where on the Apple TV's touch surface a place on the pad is.

    The pad runs from 0 to 1000 and so does the surface, but the pad's ends
    are TOUCH_EDGE short of the surface's: its middle is the surface's middle,
    and travel on it is that much less travel on the Apple TV.
    """
    span = TOUCH_SURFACE - 2 * TOUCH_EDGE
    inside = TOUCH_EDGE + round(place * span / TOUCH_SURFACE)
    return max(TOUCH_EDGE, min(TOUCH_SURFACE - TOUCH_EDGE, inside))


def touch_api(atv: Any) -> Any:
    """pyatv's Companion connection, when a touch can be stamped through it.

    pyatv stamps a touch event with the moment it sends it, and that is not
    when the finger was there: every event has crossed a browser, a WebSocket
    and a pipe to get here, and two that left a frame apart can arrive
    together. The Apple TV works out how fast the finger was going from those
    stamps, so a flick that arrived in a bunch reads as a fling and one that
    arrived late reads as a finger that stopped. The panel sends its own clock
    with every step, and one level under pyatv's touch interface is the only
    place it can be passed on.

    That level is private to pyatv 0.18, so it is looked for and never
    assumed. Without it the events go through the public call instead, stamped
    as they are sent.
    """
    try:
        api = atv.touch.main_instance.api
    except Exception:
        return None
    if callable(getattr(api, "_send_event", None)) and isinstance(
        getattr(api, "_base_timestamp", None), int
    ):
        return api
    return None


@dataclass
class Device:
    id: str
    name: str
    host: str
    identifier: str | None = None
    atv: Any = None
    pairing: Any = None
    pairing_state: str = "idle"
    pairing_protocol: Any = None
    pairing_target: str | None = None
    paired: bool = False
    remote_paired: bool = False
    media_paired: bool = False
    artwork_id: str | None = None
    error: str | None = None
    # The last config a scan returned. Reconnecting from it skips a five second
    # rescan, which is what keeps a self-healing retry quick enough to be worth
    # doing on the command path. Cleared whenever credentials may have changed.
    config: Any = None
    # The last state dict published for this device, so a poll that changes
    # nothing publishes nothing. See publish().
    last_state: dict[str, Any] | None = None
    # What was playing the last time the device actually answered. A metadata
    # read that times out is not the device saying "nothing is playing", and
    # must not be published as if it were — see publish().
    last_media: dict[str, Any] | None = None
    # Set once AirPlay's remote control channel has refused to start, so the
    # next connect skips it instead of failing over it again.
    tunnel_disabled: bool = False
    # Set once Companion has refused to connect. MRP then drives the buttons.
    companion_disabled: bool = False
    # The aiohttp session behind this connection. We create it instead of
    # letting pyatv create its own — see _open().
    session: Any = None
    # This device's poll round, while one is running. See poll().
    polling: Any = None
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    # The finger on this device's touch surface, while one is down, and the
    # steps of it that have arrived and not yet been sent. See touch().
    finger: "Finger | None" = None
    touches: list["TouchStep"] = field(default_factory=list)
    touching: Any = None
    touch_wake: asyncio.Event = field(default_factory=asyncio.Event)
    # Set when a touch could not be started or was cut off, so the rest of it
    # is not sent as if it were a new one. The next start clears it.
    touch_dead: bool = False
    # The stamp on the last touch event sent, and the Companion connection
    # whose clock it was read from. One finger's events are stamped in order;
    # this is what keeps the next finger's after them. See touch_down().
    touch_stamped: tuple[Any, int] = (None, 0)


@dataclass
class TouchStep:
    """One step of a touch, as the panel sent it."""

    phase: str
    x: int
    y: int
    # Milliseconds since the finger came down, by the panel's clock.
    at: float
    # Answered when a start has been sent or refused; nothing waits on the rest.
    done: "asyncio.Future[None] | None" = None


@dataclass
class Finger:
    """A finger that is down, as far as the Apple TV has been told."""

    x: int
    y: int
    # The connection it came down on. A touch does not outlive it.
    atv: Any = None
    # pyatv's Companion connection, when an event can be stamped through it,
    # and what the Apple TV's touch clock read when this finger's own clock
    # read zero. See touch_api().
    api: Any = None
    origin: int = 0
    stamp: int = 0
    # Companion is not carrying this one: travel is pressed as directions.
    keys: bool = False


class Listener:
    def __init__(self, bridge: "Bridge", device: Device):
        self.bridge = bridge
        self.device = device

    def connection_lost(self, exception: Exception) -> None:
        self.device.atv = None
        self.device.error = describe(exception, self.device)
        trace(f"[{self.device.id}] connection lost: {self.device.error}")
        asyncio.create_task(self.bridge.publish(self.device))

    def connection_closed(self) -> None:
        self.device.atv = None
        asyncio.create_task(self.bridge.publish(self.device))

    def playstatus_update(self, updater: Any, playstatus: Any) -> None:
        asyncio.create_task(self.bridge.publish(self.device, playstatus))

    def playstatus_error(self, updater: Any, exception: Exception) -> None:
        self.device.error = describe(exception, self.device)
        asyncio.create_task(self.bridge.publish(self.device))

    def powerstate_update(self, old_state: Any, new_state: Any) -> None:
        asyncio.create_task(self.bridge.publish(self.device))


class Bridge:
    def __init__(self, storage_file: str):
        self.loop = asyncio.get_running_loop()
        self.storage = FileStorage(storage_file, self.loop)
        self.storage_file = storage_file
        self.devices: dict[str, Device] = {}
        self.poller: asyncio.Task[Any] | None = None
        self.background: set[asyncio.Task[Any]] = set()

    def spawn(self, work: Any) -> "asyncio.Task[Any]":
        """Run something without making the caller wait for it."""
        task = asyncio.ensure_future(work)
        self.background.add(task)
        task.add_done_callback(self.background.discard)
        return task

    async def start(self) -> None:
        Path(self.storage_file).parent.mkdir(parents=True, exist_ok=True)
        await self.storage.load()
        self.poller = asyncio.create_task(self.poll())

    async def configure(self, specs: list[dict[str, Any]]) -> None:
        wanted = {str(s["id"]): s for s in specs if s.get("id") and s.get("host")}
        for device_id in list(self.devices):
            if device_id not in wanted:
                await self.close_device(self.devices.pop(device_id))
        for device_id, spec in wanted.items():
            current = self.devices.get(device_id)
            host = str(spec["host"])
            identifier = text(spec.get("identifier"))
            if current and current.host == host and current.identifier == identifier:
                current.name = str(spec.get("name") or device_id)
                continue
            if current:
                await self.close_device(current)
            self.devices[device_id] = Device(device_id, str(spec.get("name") or device_id), host, identifier)
        # Connect in the background. A set that takes half a minute to answer
        # must not hold up the panel's configure round trip, and each device
        # reports itself with a state message as soon as it is up.
        for device in self.devices.values():
            await self.publish(device)
            self.spawn(self.connect(device))

    async def scan(self, device: Device) -> Any:
        found = await pyatv.scan(
            self.loop,
            timeout=SCAN_TIMEOUT,
            hosts=[device.host],
            identifier=device.identifier,
            storage=self.storage,
        )
        if not found:
            raise RuntimeError(f"No Apple TV answered at {device.host}")
        return found[0]

    async def discover(self, host: str | None) -> list[dict[str, Any]]:
        """Every Apple TV that answers: on this network, or at one address.

        For Settings, which adds an Apple TV by picking one of these. A scan
        of the network finds everything that speaks AirPlay — HomePods,
        speakers, televisions, Macs — so only what says it is an Apple TV is
        returned. Asked about ONE address, whatever answers there is: the
        person named it, and a set too old or too new for pyatv to recognise
        the model of should not be impossible to add.

        No storage is passed. Handing pyatv the credentials file here would
        have it write settings for every device the scan turned up.
        """
        if host:
            # pyatv asks one address directly and takes nothing but an IPv4
            # address there; a name somebody typed is looked up first.
            address = await self.lookup(host)
            found = await pyatv.scan(self.loop, timeout=DISCOVER_TIMEOUT, hosts=[address])
        else:
            found = await pyatv.scan(self.loop, timeout=DISCOVER_TIMEOUT)
        out: dict[str, dict[str, Any]] = {}
        for config in found or []:
            address = str(getattr(config, "address", "") or "")
            if not address or address in out:
                continue
            info = getattr(config, "device_info", None)
            raw_model = text(getattr(info, "raw_model", None))
            model = text(getattr(info, "model_str", None)) or raw_model
            if not host and not is_apple_tv(raw_model, model):
                continue
            out[address] = {
                "address": address,
                "name": text(getattr(config, "name", None)) or "Apple TV",
                "model": model,
            }
        return sorted(out.values(), key=lambda item: (item["name"].lower(), item["address"]))

    async def lookup(self, host: str) -> str:
        """The IPv4 address for what somebody typed: an address, or a name."""
        try:
            return str(IPv4Address(host))
        except ValueError:
            pass
        try:
            # Through the loop, for the reason off_subnet gives.
            found = await asyncio.wait_for(
                self.loop.getaddrinfo(host, None, family=socket.AF_INET, type=socket.SOCK_STREAM),
                RESOLVE_TIMEOUT,
            )
            return str(IPv4Address(found[0][4][0]))
        except Exception as exc:
            raise RuntimeError(
                f"The server could not find an address for {host}. "
                "Use the numbers under Settings > Network on the Apple TV."
            ) from exc

    async def connect(
        self, device: Device, timeout: float = CONNECT_TIMEOUT, degrade: bool = True
    ) -> None:
        """Open a connection, giving the device `timeout` seconds to answer.

        The poller connects patiently and is the one allowed to work down the
        ladder of protocols; a button press passes the short budget and no
        degrading, so it never sits through three rounds. If a connect is
        already running, a second caller leaves it alone rather than queueing
        behind it — a press should say so immediately instead of waiting out
        somebody else's deadline.
        """
        if device.lock.locked():
            return
        # One connect at a time per device: a command that hit a dead session
        # and the poller can both want one at the same moment.
        async with device.lock:
            if device.atv is not None or device.pairing is not None:
                return
            # pyatv fails a connect if any one protocol fails, so a single sick
            # protocol takes the working ones with it. Each round drops the one
            # that just failed and tries again with what is left.
            for attempt in (1, 2, 3):
                try:
                    await asyncio.wait_for(self._open(device), timeout)
                    break
                except Exception as exc:  # network and protocol errors are state, not crashes
                    # The deadline can land after pyatv.connect() returned but
                    # before the listeners were attached, so there may be a real
                    # connection here to let go of rather than leak.
                    orphan, device.atv = device.atv, None
                    if orphan is not None:
                        try:
                            orphan.close()
                        except Exception:
                            pass
                    await self.close_session(device)
                    # The scan result stays until we give up: the next rung of
                    # the ladder only turns a protocol off, so rescanning would
                    # cost five seconds to learn nothing — and can_drop_companion
                    # needs the services it lists to decide at all.
                    if (
                        degrade
                        and MRP_TUNNEL == "auto"
                        and not device.tunnel_disabled
                        and is_tunnel_failure(exc)
                    ):
                        device.tunnel_disabled = True
                        trace(f"[{device.id}] {describe(exc, device)}; retrying without it")
                        continue
                    if (
                        degrade
                        and COMPANION == "auto"
                        and not device.companion_disabled
                        and self.can_drop_companion(device)
                    ):
                        # Whatever went wrong, Companion is the protocol most
                        # likely to be behind it and the one the remote can do
                        # without. MRP still carries the buttons.
                        device.companion_disabled = True
                        trace(f"[{device.id}] {describe(exc, device)}; retrying without Companion")
                        continue
                    device.config = None
                    if is_credential_problem(exc):
                        self.credentials_rejected(device, None)
                    device.error = describe(exc, device)
                    routing = await off_subnet(device.host) if is_tunnel_failure(exc) else None
                    if routing:
                        device.error = f"{device.error} {routing}"
                    trace(f"[{device.id}] connect failed: {device.error}")
                    break
        await self.publish(device)

    async def _open(self, device: Device) -> None:
        config = device.config
        if config is None:
            config = await self.scan(device)
        device.config = config
        await self.apply_tunnel_setting(config, device)
        device.remote_paired, device.media_paired = self.pairing_status(config)
        device.paired = device.remote_paired and device.media_paired
        if device.pairing_state not in ("starting", "pin"):
            device.pairing_target = None if device.paired else ("remote" if not device.remote_paired else "media")
        # pyatv would make its own aiohttp session, and clean it up in a
        # handler guarded by `except Exception`. Our deadline cancels the
        # connect instead, and CancelledError is not an Exception, so that
        # cleanup never runs and the session is orphaned ("Unclosed client
        # session", once per attempt, forever on a set that never answers).
        # Owning it is what makes it ours to close.
        device.session = aiohttp.ClientSession()
        atv = await pyatv.connect(
            config, self.loop, storage=self.storage, session=device.session
        )
        device.atv = atv
        device.config = config
        device.error = None
        listener = Listener(self, device)
        atv.listener = listener
        atv.push_updater.listener = listener
        try:
            atv.power.listener = listener
        except Exception:
            pass
        atv.push_updater.start()
        # Not errors exactly, but the panel should not silently show a dead
        # shortcut or an empty now-playing card as though nothing were playing.
        if device.companion_disabled:
            device.error = (
                f"{device.name} would not answer Companion, so the buttons are going "
                "over AirPlay instead. App shortcuts and the screensaver button are "
                "unavailable until it answers again, and a swipe on the pad presses "
                "the direction buttons."
            )
        elif device.tunnel_disabled:
            routing = await off_subnet(device.host)
            device.error = (
                f"{device.name} would not start its remote control channel. The buttons "
                "work; now playing is unavailable. "
            ) + (routing or "Pair media access again to restore it.")

    def can_drop_companion(self, device: Device) -> bool:
        """Whether anything would be left to drive the buttons without it."""
        config = device.config
        if config is None:
            return False
        if config.get_service(Protocol.Companion) is None:
            return False
        return any(
            config.get_service(protocol) is not None
            for protocol in (Protocol.MRP, Protocol.AirPlay)
        )

    async def apply_tunnel_setting(self, config: Any, device: Device) -> None:
        """Choose whether pyatv sets up the MRP-over-AirPlay tunnel, and who we are.

        get_settings() hands back the live object out of storage, so setting
        these is what pyatv reads on the next connect. They are deliberately not
        saved: a device that starts answering again should get its now playing
        back without anyone having to undo anything.
        """
        if CLIENT_IDENTITY:
            try:
                info = (await self.storage.get_settings(config)).info
                for field, value in CLIENT_IDENTITY.items():
                    setattr(info, field, value)
            except Exception as exc:
                trace(f"[{device.id}] could not set the client identity: {describe(exc, device)}")
        companion = config.get_service(Protocol.Companion)
        if companion is not None:
            # pyatv skips a service whose `enabled` is False, which is how a
            # protocol gets left out of a connect.
            companion.enabled = not (device.companion_disabled or COMPANION == "disable")
        if MrpTunnel is None:
            return
        # Only "auto" leaves the choice to us; asking for the tunnel outright,
        # or for none, is an instruction and the fallback does not override it.
        mode = "disable" if device.tunnel_disabled else MRP_TUNNEL
        if mode not in ("auto", "disable", "force"):
            mode = "auto"
        try:
            settings = await self.storage.get_settings(config)
            settings.protocols.airplay.mrp_tunnel = MrpTunnel(mode)
        except Exception as exc:
            trace(f"[{device.id}] could not set the MRP tunnel mode: {describe(exc, device)}")

    async def close_session(self, device: Device) -> None:
        session, device.session = device.session, None
        if session is not None:
            try:
                await session.close()
            except Exception:
                pass

    async def drop(self, device: Device, atv: Any, exc: BaseException) -> None:
        """Let go of a handle that cannot do anything any more.

        pyatv only calls connection_lost when it notices the socket go away. A
        session the device has stopped answering looks alive from here, so
        without this the bridge holds a dead handle forever: connect() returns
        early because atv is not None, the poller leaves it alone, and every
        press fails until the container is restarted.

        Only the handle the caller actually used is dropped: two presses can
        fail on the same dead session at once, and the second must not throw
        away the connection the first has just rebuilt.
        """
        if atv is None or device.atv is not atv:
            return
        device.atv = None
        if is_credential_problem(exc):
            # Re-scan next time: the credentials on the device have changed.
            device.config = None
        try:
            atv.close()
        except Exception:
            pass
        await self.close_session(device)

    def credentials_rejected(self, device: Device, target: str | None) -> None:
        """Mark a protocol as needing to be paired again.

        A tvOS update can invalidate the stored credentials while leaving them
        on disk, so pairing_status() still reports the device as paired and the
        panel offers no way out. Only an actual rejection tells the truth.
        """
        if target == "remote":
            device.remote_paired = False
        elif target == "media":
            device.media_paired = False
        else:
            device.remote_paired = False
            device.media_paired = False
        device.paired = device.remote_paired and device.media_paired
        device.config = None
        if device.pairing_state not in ("starting", "pin"):
            device.pairing_target = "remote" if not device.remote_paired else "media"

    def unavailable(self, device: Device) -> str:
        """Why a command could not be sent, for someone holding the panel."""
        if device.lock.locked():
            # The poller is mid-connect on its longer budget. Saying so beats
            # making the press wait out a deadline it did not set.
            return f"{device.name} is still connecting. Try again in a moment."
        return device.error or f"{device.name} is not connected."

    async def perform(
        self,
        device: Device,
        target: str,
        action: Callable[[Any], Awaitable[Any]],
        timeout: float = COMMAND_TIMEOUT,
    ) -> Any:
        """Run one pyatv call, and get the connection back if it has gone.

        Every call is bounded, and a failure that means "this session is over"
        buys exactly one reconnect and one retry — enough to ride out the
        session a sleeping or freshly updated Apple TV drops, without turning a
        genuinely broken device into a long wait.
        """
        if device.atv is None:
            await self.connect(device, RECONNECT_TIMEOUT, degrade=False)
        atv = device.atv
        if atv is None:
            raise RuntimeError(self.unavailable(device))
        try:
            return await asyncio.wait_for(action(atv), timeout)
        except Exception as exc:
            if not is_dropped_connection(exc):
                raise
            trace(f"[{device.id}] retrying after: {describe(exc, device)}")
            credentials = is_credential_problem(exc)
            await self.drop(device, atv, exc)
            await self.connect(device, RECONNECT_TIMEOUT, degrade=False)
            retry = device.atv
            if retry is None:
                if credentials:
                    self.credentials_rejected(device, target)
                    await self.publish(device)
                raise RuntimeError(device.error or describe(exc, device))
            try:
                return await asyncio.wait_for(action(retry), timeout)
            except Exception as retry_exc:
                if is_dropped_connection(retry_exc):
                    # Do not keep a handle that has now failed twice: letting
                    # the poller rebuild it in the background means the next
                    # press is not charged for discovering that again.
                    if is_credential_problem(retry_exc):
                        self.credentials_rejected(device, target)
                    await self.drop(device, retry, retry_exc)
                    await self.publish(device)
                raise

    async def close_pairing(self, device: Device) -> None:
        """Let go of a pairing handler, however far it got.

        Bounded, and never raises: this runs on the way out of a pairing that
        has already failed, and a close that hangs or throws must not stop
        the device being put back the way it was.
        """
        pairing, device.pairing = device.pairing, None
        device.pairing_protocol = None
        if pairing is None:
            return
        try:
            await asyncio.wait_for(pairing.close(), COMMAND_TIMEOUT)
        except Exception as exc:
            trace(f"[{device.id}] closing the pairing failed: {describe(exc, device)}")

    async def end_pairing(self, device: Device) -> None:
        """Abandon a pairing and reconnect what it disconnected.

        pair_begin closes the working connection before it starts, and
        connect() leaves a device alone while `pairing` is set. So a pairing
        that failed and kept its handler — a PIN the Apple TV turned down, a
        begin() that threw — used to leave the remote disconnected for good,
        with nothing in the panel to get it back.
        """
        await self.close_pairing(device)
        device.pairing_target = None
        self.spawn(self.connect(device))

    async def close_device(self, device: Device) -> None:
        if device.touching is not None:
            device.touching.cancel()
        device.finger = None
        for step in device.touches:
            if step.done is not None and not step.done.done():
                step.done.set_exception(RuntimeError(f"{device.name} is not connected."))
        device.touches.clear()
        await self.close_pairing(device)
        if device.atv is not None:
            device.atv.close()
            device.atv = None
        await self.close_session(device)

    def abilities(self, device: Device, atv: Any) -> list[str]:
        """What the app that is playing will take a command for. See ABILITIES.

        Reading a feature asks the Apple TV nothing: pyatv answers from what
        the app last registered. Should it raise all the same, nothing has
        been learned, and the list last published stands — the rule publish()
        keeps for a metadata read that failed, and for the same reason.
        """
        try:
            return [
                name
                for name, feature in ABILITIES
                if atv.features.get_feature(feature).state == FeatureState.Available
            ]
        except Exception:
            held = (device.last_state or {}).get("can")
            return list(held) if isinstance(held, list) else []

    async def publish(self, device: Device, playing: Any = None) -> None:
        atv = device.atv
        # Whether this round actually got an answer out of the device, as
        # opposed to asking and being ignored. The difference decides whether
        # "nothing is playing" is something we know or something we guessed.
        answered = playing is not None
        if atv is not None and playing is None:
            try:
                playing = await asyncio.wait_for(atv.metadata.playing(), METADATA_TIMEOUT)
                answered = True
            except Exception:
                playing = None
        power = "unknown"
        app = None
        # Which app that is, by its bundle id — and whether there is any
        # telling. An Apple TV connected without its now-playing channel (see
        # tunnel_disabled) cannot say which app is playing, and pyatv raises
        # NotSupportedError for the question. That is "cannot be told", and it
        # is published as exactly that: `appId` and `can` are both left out of
        # the state. None and an empty list would be the claim that nothing is
        # playing. What it takes goes with it because, without the channel,
        # pyatv's answers come from elsewhere and one of them is wrong: Stop is
        # reported as available whatever is on the screen, AirPlay having a
        # stop of its own that reaches no app.
        current_app = None
        app_id = None
        told = True
        if atv is not None:
            try:
                power = str(atv.power.power_state.name).lower()
            except Exception:
                power = "unknown"
            try:
                current_app = atv.metadata.app
                app = current_app.name if current_app else None
                app_id = text(current_app.identifier) if current_app else None
            except exceptions.NotSupportedError:
                current_app = None
                told = False
            except Exception:
                current_app = app = app_id = None
        artwork_id = None
        if atv is not None and playing is not None:
            try:
                artwork_id = atv.metadata.artwork_id or playing.hash
            except Exception:
                artwork_id = playing.hash
        # Same rule as the media fields below, and for the same reason: a read
        # that timed out has not told us the art went away. Without this guard
        # a timeout computes `artwork_id = None`, which differs from the id we
        # are holding, so an artwork clear goes out -- the cover blanks to the
        # placeholder and comes back three seconds later. It is the same
        # flicker as the title, over a much larger piece of the card.
        if (answered or atv is None) and artwork_id != device.artwork_id:
            device.artwork_id = artwork_id
            artwork = None
            if artwork_id and atv is not None:
                try:
                    artwork = await asyncio.wait_for(
                        atv.metadata.artwork(width=640, height=None), ARTWORK_TIMEOUT
                    )
                except Exception:
                    artwork = None
            emit({
                "t": "artwork",
                "device": device.id,
                "version": artwork_id,
                "mimetype": artwork.mimetype if artwork else None,
                "data": base64.b64encode(artwork.bytes).decode("ascii") if artwork else None,
            })
        # What is playing, or the last thing we know was.
        #
        # A metadata read that times out tells us nothing about the Apple TV.
        # Publishing it as `playing: None` turns every media field null, and
        # the panel dutifully redraws: the title becomes "Nothing playing",
        # the artist line becomes the placeholder sentence, and the progress
        # bar -- which only renders when a duration is known -- disappears and
        # takes its margin with it. The next poll three seconds later brings
        # all of it back. On hardware where Companion is intermittent (which
        # is why the connect ladder exists at all) that is a card that jumps
        # every few seconds while a film is playing perfectly well.
        #
        # So a failed read holds the last answer. Only a device that actually
        # answered, or one that is gone, is allowed to clear it.
        if answered:
            content_id = text(playing.content_identifier) if playing else None
            device.last_media = {
                "playback": str(playing.device_state.name).lower() if playing else "idle",
                "mediaType": str(playing.media_type.name).lower() if playing else "unknown",
                "title": text(playing.title) if playing else None,
                "artist": text(playing.artist) if playing else None,
                "album": text(playing.album) if playing else None,
                "elapsed": playing.position if playing else None,
                "duration": playing.total_time if playing else None,
                "series": text(playing.series_name) if playing else None,
                "season": whole_number(playing.season_number) if playing else None,
                "episode": whole_number(playing.episode_number) if playing else None,
                "contentId": (
                    content_id if content_id and len(content_id) <= CONTENT_ID_MOST else None
                ),
            }
        elif atv is None:
            # Disconnected is knowing. Holding a stale title against a device
            # the panel is already showing as unavailable would be its own
            # kind of lie.
            device.last_media = None

        media = device.last_media or {
            "playback": "idle",
            "mediaType": "unknown",
            "title": None,
            "artist": None,
            "album": None,
            "elapsed": None,
            "duration": None,
            "series": None,
            "season": None,
            "episode": None,
            "contentId": None,
        }

        # What the app that is playing will take a command for. Nothing, when
        # no app is: one that has stopped can leave its commands registered
        # behind it, and a seek offered by an app with nothing on is an offer
        # of nothing. Judged by the playback that is about to be published —
        # held through a failed read like the rest of it — so the two cannot
        # disagree, and the list does not empty and refill around a timeout.
        can: list[str] = []
        if current_app and media["playback"] != "idle":
            can = self.abilities(device, atv)

        state = {
            "id": device.id,
            "name": device.name,
            "reachable": atv is not None,
            "paired": device.paired,
            "pairing": device.pairing_state,
            "pairingTarget": device.pairing_target,
            "power": power if power in ("on", "off") else "unknown",
            **media,
            "app": app,
            "artwork": None,
            "elapsedAt": int(time.time() * 1000),
            "error": text(device.error),
        }
        if told:
            # Absent is "cannot be told"; see where `told` is decided, above.
            state["appId"] = app_id
            state["can"] = can

        # Say nothing when there is nothing to say.
        #
        # This used to emit on every poll, and `elapsedAt` is a fresh
        # timestamp every time, so the state was never equal to the last one.
        # Each emit travels bridge -> Node -> every connected panel, and each
        # panel replaces the whole `appleTvs` array -- so an Apple TV sitting
        # switched off in an empty room re-rendered the Apple TV screen on
        # every panel every three seconds, for ever.
        #
        # The timestamp is excluded from the comparison for exactly that
        # reason: it measures when we looked, not anything about the device.
        # While something is playing the position advances and states differ
        # honestly, so the panel still gets what it needs to re-anchor the
        # progress bar.
        compared = {k: v for k, v in state.items() if k != "elapsedAt"}
        if device.last_state == compared:
            return
        device.last_state = compared

        # `elapsedAt` is already wall-clock milliseconds and Node passes it
        # through untouched — the panel extrapolates the position from it.
        # (The comment that used to sit here said Node converted a monotonic
        # stamp. It does not, and there is no monotonic stamp; noted because
        # it is the line you would read before trusting the value.)
        emit({"t": "state", "state": state})

    async def command(self, device: Device, op: str) -> None:
        if op == "power_on":
            await self.perform(device, "remote", lambda atv: atv.power.turn_on(), POWER_TIMEOUT)
        elif op == "power_off":
            await self.perform(device, "remote", lambda atv: atv.power.turn_off(), POWER_TIMEOUT)
        else:
            allowed = {
                "up", "down", "left", "right", "select", "menu", "home",
                "play_pause", "play", "pause", "stop", "next", "previous",
                "skip_forward", "skip_backward", "volume_up", "volume_down", "screensaver",
            }
            if op not in allowed:
                raise RuntimeError("Unsupported Apple TV command")
            if op in COMPANION_ONLY and device.companion_disabled:
                raise RuntimeError(
                    f"{device.name} is not answering Companion, which is the only thing "
                    f"that can do that. The other buttons still work."
                )
            await self.perform(device, "remote", lambda atv: getattr(atv.remote_control, op)())
        await self.publish(device)

    async def swipe(self, device: Device, message: dict[str, Any]) -> None:
        values = [message.get(key) for key in ("startX", "startY", "endX", "endY")]
        duration = message.get("durationMs")
        if not all(isinstance(value, int) and 0 <= value <= 1000 for value in values):
            raise RuntimeError("Swipe coordinates are invalid")
        if not isinstance(duration, int) or not 100 <= duration <= 2000:
            raise RuntimeError("Swipe duration is invalid")
        if device.companion_disabled:
            raise RuntimeError(
                f"{device.name} is not answering Companion, so swipe is unavailable. "
                "Use the direction buttons."
            )
        # A swipe is allowed to outlast its own duration on the wire.
        await self.perform(
            device,
            "remote",
            lambda atv: atv.touch.swipe(*values, duration),
            timeout=COMMAND_TIMEOUT + duration / 1000,
        )

    def touch(self, device: Device, message: dict[str, Any]) -> "asyncio.Future[None] | None":
        """Take one step of a touch, in the order it arrived.

        Nothing here waits. Requests run as tasks of their own, and all that
        keeps a touch's steps in order is that each one is queued before its
        task first gives way; one task per device then sends them.
        """
        phase, x, y, at = (message.get(key) for key in ("phase", "x", "y", "at"))
        if (
            phase not in ("start", "move", "end")
            or not all(type(value) is int and 0 <= value <= 1000 for value in (x, y))
            or type(at) not in (int, float)
            or not 0 <= at < float("inf")
        ):
            raise RuntimeError("Touch is invalid")
        done = self.loop.create_future() if phase == "start" else None
        step = TouchStep(phase, x, y, float(at), done)
        waiting = device.touches
        if phase == "move" and waiting and waiting[-1].phase == "move":
            # Once a position is waiting, only the newest is worth sending.
            waiting[-1] = step
        else:
            waiting.append(step)
        device.touch_wake.set()
        if device.touching is None or device.touching.done():
            device.touching = self.spawn(self.touch_lane(device))
        return done

    async def touch_lane(self, device: Device) -> None:
        """Send a device's touch steps, oldest first, until its finger is up."""
        while True:
            if not device.touches:
                if device.finger is None:
                    return
                device.touch_wake.clear()
                try:
                    await asyncio.wait_for(device.touch_wake.wait(), TOUCH_IDLE)
                except asyncio.TimeoutError:
                    trace(f"[{device.id}] a touch went quiet without lifting; lifting it")
                    await self.touch_lift(device)
                continue
            step = device.touches.pop(0)
            try:
                await self.touch_step(device, step)
            except asyncio.CancelledError:
                # The device was closed under it. Whoever asked still gets an answer.
                if step.done is not None and not step.done.done():
                    step.done.set_exception(RuntimeError(f"{device.name} is not connected."))
                raise
            except Exception as exc:
                # One failure ends the touch. What is left of it would
                # otherwise arrive as a touch of its own, begun mid-swipe.
                device.finger = None
                device.touch_dead = True
                if step.done is not None and not step.done.done():
                    step.done.set_exception(exc)
                else:
                    trace(f"[{device.id}] touch failed: {describe(exc, device)}")
            else:
                if step.done is not None and not step.done.done():
                    step.done.set_result(None)

    async def touch_step(self, device: Device, step: TouchStep) -> None:
        if step.phase == "start":
            # A finger still down from before lost its ending on the way here.
            await self.touch_lift(device)
            device.touch_dead = False
        elif device.touch_dead:
            return
        finger = device.finger
        if finger is None:
            # A start; or a move from a finger that was lifted for going
            # quiet and is still there, which begins again where it now is.
            if step.phase != "end":
                await self.touch_down(device, step)
            return
        try:
            if finger.keys:
                await self.touch_keys(device, finger, step)
            else:
                mode = TouchAction.Release if step.phase == "end" else TouchAction.Hold
                await self.touch_send(device, finger, step.x, step.y, step.at, mode)
        except Exception:
            if device.atv is None:
                # Lost mid-swipe. Have the connection back for the next one.
                self.spawn(self.connect(device, RECONNECT_TIMEOUT, degrade=False))
            raise
        if step.phase == "end":
            device.finger = None

    async def touch_down(self, device: Device, step: TouchStep) -> None:
        atv = device.atv
        if atv is not None:
            finger = Finger(step.x, step.y, atv)
            if device.companion_disabled:
                finger.keys = True
                device.finger = finger
                return
            finger.api = touch_api(atv)
            if finger.api is not None:
                # What the Apple TV's touch clock read when the finger's read zero.
                started = int(step.at * 1_000_000)
                finger.origin = time.time_ns() - finger.api._base_timestamp - started - TOUCH_SLACK
                # A finger that comes down as the last one lifts would be
                # stamped, slack and all, before that one's lift: a touch that
                # begins before the one in front of it has ended. It is put
                # after it instead, and all of its events with it, so the
                # speed between them is still the finger's own.
                api, stamped = device.touch_stamped
                if api is finger.api:
                    finger.stamp = stamped
                    finger.origin = max(finger.origin, stamped + 1_000_000 - started)
            try:
                await self.touch_send(device, finger, step.x, step.y, step.at, TouchAction.Press)
            except exceptions.NotSupportedError:
                # No touch surface on this connection. The buttons will do.
                finger.keys = True
            except Exception as exc:
                if not is_dropped_connection(exc):
                    raise
                finger = None
            if finger is not None:
                device.finger = finger
                return
        # Reconnecting takes seconds and the finger that asked has moved on by
        # then, so this swipe is not played late: the connection is brought
        # back for the next one, and the panel is told to make it.
        await self.connect(device, RECONNECT_TIMEOUT, degrade=False)
        if device.atv is None:
            raise RuntimeError(self.unavailable(device))
        raise RuntimeError(f"{device.name} had to reconnect. Swipe again.")

    async def touch_send(
        self, device: Device, finger: Finger, x: int, y: int, at: float | None, mode: Any
    ) -> None:
        """Send one touch event, stamped with when the finger was there."""
        atv = device.atv
        if atv is None or atv is not finger.atv:
            # The connection this finger came down on has gone. Its events are
            # not sent on another: to the Apple TV that is a different remote.
            raise RuntimeError(self.unavailable(device))
        # The finger is kept as the pad gave it. Only what is sent is moved in
        # from the edge of the Apple TV's surface.
        cx, cy = on_surface(x), on_surface(y)
        try:
            if finger.api is None:
                await asyncio.wait_for(atv.touch.action(cx, cy, mode), COMMAND_TIMEOUT)
            else:
                now = time.time_ns() - finger.api._base_timestamp
                stamp = now if at is None else finger.origin + int(at * 1_000_000)
                if stamp > now:
                    # The two clocks were matched by an event that took longer
                    # to arrive than this one has, by more than TOUCH_SLACK.
                    # Nothing is stamped ahead of the clock: match them again.
                    finger.origin -= stamp - now
                    stamp = now
                if finger.stamp:
                    # Never the same instant twice: that is infinite speed.
                    stamp = max(stamp, finger.stamp + 1_000_000)
                await asyncio.wait_for(
                    finger.api._send_event(
                        "_hidT",
                        {"_ns": stamp, "_tFg": 1, "_cx": cx, "_tPh": mode.value, "_cy": cy},
                    ),
                    COMMAND_TIMEOUT,
                )
                finger.stamp = stamp
                device.touch_stamped = (finger.api, stamp)
        except Exception as exc:
            if is_dropped_connection(exc):
                await self.drop(device, atv, exc)
                await self.publish(device)
            raise
        finger.x, finger.y = x, y

    async def touch_keys(self, device: Device, finger: Finger, step: TouchStep) -> None:
        """Turn a finger's travel into presses of the direction buttons."""
        while True:
            dx, dy = step.x - finger.x, step.y - finger.y
            if max(abs(dx), abs(dy)) < TOUCH_STEP:
                return
            # Each press starts the count across it afresh, so a swipe that
            # drifts off its line does not turn a corner as it ends.
            if abs(dx) >= abs(dy):
                op = "right" if dx > 0 else "left"
                finger.x += TOUCH_STEP if dx > 0 else -TOUCH_STEP
                finger.y = step.y
            else:
                op = "down" if dy > 0 else "up"
                finger.y += TOUCH_STEP if dy > 0 else -TOUCH_STEP
                finger.x = step.x
            await self.perform(
                device, "remote", lambda atv, op=op: getattr(atv.remote_control, op)()
            )

    async def touch_lift(self, device: Device) -> None:
        """Lift a finger the panel never said had lifted."""
        finger, device.finger = device.finger, None
        if finger is None or finger.keys:
            return
        try:
            await self.touch_send(device, finger, finger.x, finger.y, None, TouchAction.Release)
        except Exception as exc:
            trace(f"[{device.id}] could not lift a touch: {describe(exc, device)}")

    async def touch_request(self, message: dict[str, Any]) -> None:
        """One step of a touch. Only a step that carries an id is answered.

        A failure here is not written on the device the way a failed button
        press is: "swipe again" is not a state the Apple TV is in.
        """
        request_id = message.get("id")
        device = self.devices.get(str(message.get("device")))
        try:
            if device is None:
                raise RuntimeError("Apple TV is not configured")
            done = self.touch(device, message)
            if done is not None:
                await done
        except Exception as exc:
            reason = describe(exc, device)
            trace(f"[{message.get('device')}] touch failed: {reason}")
            if request_id is not None:
                emit({"t": "response", "id": request_id, "ok": False, "error": reason})
            return
        if request_id is not None:
            emit({"t": "response", "id": request_id, "ok": True})

    async def launch_app(self, device: Device, bundle_id: str, name: str) -> None:
        if device.companion_disabled:
            raise RuntimeError(
                f"{device.name} is not answering Companion, so apps cannot be launched. "
                "The remote buttons still work."
            )

        async def run(atv: Any) -> None:
            apps = await atv.apps.app_list()
            if not any(app.identifier == bundle_id for app in apps):
                # Not a connection problem, so perform() will not retry it.
                raise RuntimeError(f"{name or bundle_id} is not installed on this Apple TV")
            await atv.apps.launch_app(bundle_id)

        await self.perform(device, "remote", run, APP_TIMEOUT)
        await self.publish(device)

    async def launch_url(self, device: Device, url: Any, bundle_id: str, name: str) -> None:
        """Open a link in an app, by handing the link to the Apple TV. Once.

        A link is not a button. A press that is sent again because the first
        went unanswered costs nothing; a link sent again starts the film a
        second time, over whatever the first one had begun. And perform()
        does send again: one reconnect and one more go, after anything that
        looks like a dropped session — which is what pyatv makes of a command
        the Apple TV did not answer. So `sent` goes up before the link does,
        and once it is up nothing here sends.

        That leaves three answers, not two. No complaint is the Apple TV
        acknowledging the link. pyatv's "Command failed: …" is the Apple TV
        answering with an error: it had the link and would not open it, which
        is a refusal. Everything else that goes wrong after the link has left
        says nothing about whether it opened — no answer in pyatv's five
        seconds, which is how tvOS 26 and 27 treat some commands; the session
        dropping; the reconnect after that failing — and is reported as
        exactly that. See Unconfirmed.
        """
        if device.companion_disabled:
            raise RuntimeError(
                f"{device.name} is not answering Companion, so links cannot be opened. "
                "The remote buttons still work."
            )
        if not is_link(url):
            raise RuntimeError("That link is invalid")
        unsure = (
            f"{device.name} did not confirm the link. "
            "It may still have opened: look at the television."
        )
        sent = refused = False

        async def run(atv: Any) -> None:
            nonlocal sent, refused
            if sent:
                # perform() is having its second go, on a new connection.
                raise Unconfirmed(unsure)
            apps = await atv.apps.app_list()
            if not any(app.identifier == bundle_id for app in apps):
                # Not a connection problem, so perform() will not retry it.
                raise RuntimeError(f"{name or bundle_id} is not installed on this Apple TV")
            sent = True
            try:
                await atv.apps.launch_app(url)
            except exceptions.ProtocolError as exc:
                if not str(exc).startswith("Command failed:"):
                    raise
                # What tvOS said goes to the log; the panel gets the sentence.
                # A RuntimeError is not a dropped session, so it ends here.
                trace(f"[{device.id}] the link was refused: {exc}")
                refused = True
                raise RuntimeError(f"{device.name} did not accept the link.")

        try:
            await self.perform(device, "remote", run, APP_TIMEOUT)
        except Exception as exc:
            if refused or not sent or isinstance(exc, Unconfirmed):
                raise
            trace(f"[{device.id}] the link was sent and not confirmed: {describe(exc, device)}")
            raise Unconfirmed(unsure)
        await self.publish(device)

    async def set_position(self, device: Device, position: Any) -> None:
        """Go to a second of what is playing.

        Nothing comes back when the app ignores this, which an app that does
        not seek will: only the position it reports afterwards says whether it
        moved. It is a place, not a distance, so perform() sending it again
        after a dropped session lands in the same spot.
        """
        if type(position) not in (int, float) or not 0 <= position <= POSITION_MOST:
            raise RuntimeError("Position is invalid")
        try:
            await self.perform(
                device, "remote", lambda atv: atv.remote_control.set_position(int(round(position)))
            )
        except exceptions.NotSupportedError:
            # Only the now-playing channel carries a seek; Companion has none.
            raise RuntimeError(
                f"{device.name} is connected without its remote control channel, "
                "so it cannot be sent to a position."
            )
        await self.publish(device)

    async def skip(self, device: Device, amount: Any) -> None:
        """Go on by so many seconds of what is playing, or back by that many. Once.

        A distance, not a place, so it has a link's problem: sent again by
        perform() after a session that dropped, a skip that had arrived the
        first time is made twice. It is sent once. When perform() comes back
        for its second go nothing more is sent and the skip is taken as made.
        That is a guess, and the cheaper of the two to have wrong: a skip made
        twice cannot be taken back, and the position the Apple TV reports
        afterwards says whether this one happened.

        Whole seconds: pyatv drops the fraction on one of its two routes. How
        far the app then goes is the app's business, and one with a skip
        length of its own may use that whatever is asked.
        """
        if type(amount) not in (int, float) or not 1 <= abs(amount) <= SKIP_MOST:
            raise RuntimeError("Skip is invalid")
        # Never nought, which pyatv reads as "whatever the app prefers".
        interval = float(round(abs(amount)))
        sent = False

        async def run(atv: Any) -> None:
            nonlocal sent
            if sent:
                return
            sent = True
            if amount > 0:
                await atv.remote_control.skip_forward(interval)
            else:
                await atv.remote_control.skip_backward(interval)

        await self.perform(device, "remote", run)
        await self.publish(device)

    async def app_list(self, device: Device) -> list[dict[str, str]]:
        """The apps installed on an Apple TV: what is there for a link to open in."""
        if device.companion_disabled:
            raise RuntimeError(
                f"{device.name} is not answering Companion, so its apps cannot be listed."
            )
        found = await self.perform(
            device, "remote", lambda atv: atv.apps.app_list(), APP_TIMEOUT
        )
        out: list[dict[str, str]] = []
        for app in found or []:
            identifier = text(app.identifier)
            if identifier:
                # pyatv allows for an app with no name. Its id stands in.
                out.append({"id": identifier, "name": text(app.name) or identifier})
        return sorted(out, key=lambda item: (item["name"].lower(), item["id"]))

    async def pair_begin(self, device: Device) -> None:
        await self.close_device(device)
        device.pairing_state = "starting"
        device.error = None
        device.config = None
        await self.publish(device)
        try:
            await asyncio.wait_for(self._pair_begin(device), PAIR_TIMEOUT)
        except BaseException:
            # Whatever went wrong — no protocol to pair, a handshake the
            # device never answered — the handler goes and the remote comes
            # back. request() reports the failure.
            await self.end_pairing(device)
            raise
        device.pairing_state = "pin"
        await self.publish(device)
        self.spawn(self.pairing_expires(device, device.pairing))

    async def _pair_begin(self, device: Device) -> None:
        config = await self.scan(device)
        remote_ready, media_ready = self.pairing_status(config)
        protocol = None
        target = None
        if not remote_ready and self.can_pair(config, Protocol.Companion):
            protocol, target = Protocol.Companion, "remote"
        elif not media_ready and self.can_pair(config, Protocol.AirPlay):
            protocol, target = Protocol.AirPlay, "media"
        elif not media_ready and self.can_pair(config, Protocol.MRP):
            protocol, target = Protocol.MRP, "media"
        if protocol is None:
            raise RuntimeError("No additional Apple TV pairing protocol is available")
        device.pairing_protocol = protocol
        device.pairing_target = target
        device.pairing = await pyatv.pair(
            config, protocol, self.loop, storage=self.storage, name="Navigator Remote"
        )
        await device.pairing.begin()

    async def pairing_expires(self, device: Device, pairing: Any) -> None:
        """Give up on a PIN nobody entered. See PIN_WINDOW."""
        await asyncio.sleep(PIN_WINDOW)
        if device.pairing is not pairing:
            return
        trace(f"[{device.id}] no PIN entered in {PIN_WINDOW:.0f}s; abandoning the pairing")
        device.pairing_state = "error"
        device.error = f"Pairing with {device.name} timed out before a PIN was entered. Start again."
        await self.end_pairing(device)
        await self.publish(device)

    async def pair_pin(self, device: Device, pin: str) -> None:
        if device.pairing is None:
            raise RuntimeError("Start pairing first")
        # A malformed PIN is a typo, not a failed pairing: the handler is
        # kept, and so is the PIN box (see request()), so it can be retyped.
        if not pin.isdigit() or not 4 <= len(pin) <= 6:
            raise RuntimeError("Enter the PIN shown on the Apple TV")
        pairing = device.pairing
        try:
            pairing.pin(pin)
            await asyncio.wait_for(pairing.finish(), PAIR_TIMEOUT)
            if not pairing.has_paired:
                raise RuntimeError("Apple TV rejected the PIN")
        except BaseException:
            # A rejected PIN cannot be retried on the same handshake; it starts
            # again from begin(), and the remote comes back meanwhile.
            await self.end_pairing(device)
            raise
        if device.pairing_target == "remote":
            device.remote_paired = True
        else:
            device.media_paired = True
        device.paired = device.remote_paired and device.media_paired
        device.pairing_state = "paired"
        await self.close_pairing(device)
        device.pairing_target = None
        await self.storage.save()
        # The cached config still carries the credentials from before pairing.
        device.config = None
        await self.publish(device)
        # Pairing is done once the credentials are stored; connecting with them
        # can take its own time without holding up the PIN's answer.
        self.spawn(self.connect(device))

    async def pair_cancel(self, device: Device) -> None:
        device.pairing_state = "idle"
        await self.end_pairing(device)
        await self.publish(device)

    @staticmethod
    def can_pair(config: Any, protocol: Protocol) -> bool:
        service = config.get_service(protocol)
        return bool(service and not service.credentials and service.pairing in (
            PairingRequirement.Mandatory, PairingRequirement.Optional
        ))

    @staticmethod
    def pairing_status(config: Any) -> tuple[bool, bool]:
        companion = config.get_service(Protocol.Companion)
        remote = bool(companion and (
            companion.credentials or companion.pairing == PairingRequirement.NotNeeded
        ))
        mrp = config.get_service(Protocol.MRP)
        airplay = config.get_service(Protocol.AirPlay)
        media = bool(
            (mrp and (mrp.credentials or mrp.pairing == PairingRequirement.NotNeeded))
            or (airplay and airplay.credentials)
        )
        return remote, media

    async def request(self, message: dict[str, Any]) -> None:
        request_id = message.get("id")
        if message.get("t") == "touch":
            await self.touch_request(message)
            return
        try:
            kind = message.get("t")
            if kind == "discover":
                found = await self.discover(text(message.get("host")))
                emit({"t": "response", "id": request_id, "ok": True, "found": found})
                return
            if kind == "configure":
                await self.configure(message.get("devices") or [])
            else:
                device = self.devices.get(str(message.get("device")))
                if device is None:
                    raise RuntimeError("Apple TV is not configured")
                if kind == "command":
                    await self.command(device, str(message.get("op")))
                elif kind == "swipe":
                    await self.swipe(device, message)
                elif kind == "launch-app":
                    await self.launch_app(
                        device,
                        str(message.get("app") or ""),
                        str(message.get("name") or message.get("app") or "App"),
                    )
                elif kind == "launch-url":
                    await self.launch_url(
                        device,
                        message.get("url"),
                        str(message.get("app") or ""),
                        str(message.get("name") or message.get("app") or "App"),
                    )
                elif kind == "set-position":
                    await self.set_position(device, message.get("position"))
                elif kind == "skip":
                    await self.skip(device, message.get("seconds"))
                elif kind == "apps":
                    apps = await self.app_list(device)
                    emit({"t": "response", "id": request_id, "ok": True, "apps": apps})
                    return
                elif kind == "pair-begin":
                    await self.pair_begin(device)
                elif kind == "pair-pin":
                    await self.pair_pin(device, str(message.get("pin") or ""))
                elif kind == "pair-cancel":
                    await self.pair_cancel(device)
                else:
                    raise RuntimeError("Unknown bridge request")
            emit({"t": "response", "id": request_id, "ok": True})
        except Exception as exc:
            device = self.devices.get(str(message.get("device")))
            reason = describe(exc, device)
            trace(f"[{message.get('device')}] {message.get('t')} failed: {reason}")
            if device is not None:
                device.error = reason
                # A pairing that failed has been ended (see end_pairing). One
                # still open only had a mistyped PIN, and keeps its PIN box.
                if str(message.get("t", "")).startswith("pair") and device.pairing is None:
                    device.pairing_state = "error"
                await self.publish(device)
            reply = {"t": "response", "id": request_id, "ok": False, "error": reason}
            if isinstance(exc, Unconfirmed):
                # Not known to have failed: whoever asked must not take this
                # for a no, and must not ask again to make sure.
                reply["unsure"] = True
            emit(reply)

    async def poll(self) -> None:
        while True:
            await asyncio.sleep(3)
            # Each device on its own clock, never waiting on another. This was
            # one gather() per round, which is concurrent but still waits for
            # the slowest: an Apple TV that does not answer spends a minute
            # and a half working down the connect ladder, and every other set
            # went unpolled — now playing frozen — for all of it. A device
            # whose last round is still running just sits this one out.
            for device in list(self.devices.values()):
                if device.polling is None or device.polling.done():
                    device.polling = self.spawn(self.refresh(device))

    async def refresh(self, device: Device) -> None:
        try:
            if device.atv is None and device.pairing is None:
                await self.connect(device)
            elif device.atv is not None:
                await self.publish(device)
        except Exception as exc:
            trace(f"[{device.id}] refresh failed: {describe(exc, device)}")


# A probe is allowed to be far more patient than the running bridge: the whole
# point is to find out whether a set ever answers, and how long it takes.
PROBE_CONNECT_TIMEOUT = 45.0


async def attempt(
    loop: Any, storage: Any, config: Any, budget: float, only: Any = None
) -> tuple[Any, Any, float, BaseException | None]:
    """Connect once, optionally with only some protocols enabled.

    Returns the connection, its session, how long it took, and what went wrong.
    Disabling the others is how we find out which protocol is the one hanging:
    pyatv.connect() skips a service whose `enabled` is False.
    """
    candidate = deepcopy(config)
    if only is not None:
        for proto in Protocol:
            service = candidate.get_service(proto)
            if service is not None and proto not in only:
                service.enabled = False
    session = aiohttp.ClientSession()
    started = time.monotonic()
    try:
        atv = await asyncio.wait_for(
            pyatv.connect(candidate, loop, storage=storage, session=session), budget
        )
        return atv, session, time.monotonic() - started, None
    except BaseException as exc:  # noqa: BLE001 - a probe reports, it does not raise
        await session.close()
        return None, None, time.monotonic() - started, exc


async def probe(host: str, storage_file: str, identifier: str | None, debug: bool) -> int:
    """Report what an Apple TV actually offers, and what it refuses.

    Nothing here changes what is on screen and nothing appears on the TV: it
    scans, connects, and exercises the read paths that use the same sessions
    the remote does. Companion is what a tvOS update tends to break, and
    app_list() rides on it, so a Companion session that has stopped answering
    shows up here as a named failure rather than as a dead button in the panel.

        python3 apple-tv-bridge.py --probe 192.168.1.50 /config/apple-tv.json
        python3 apple-tv-bridge.py --probe 192.168.1.50 /config/apple-tv.json --debug
    """
    if debug:
        logging.basicConfig(
            level=logging.DEBUG,
            stream=sys.stderr,
            format="%(relativeCreated)6.0fms %(levelname)-7s %(name)s: %(message)s",
        )

    loop = asyncio.get_running_loop()
    storage = FileStorage(storage_file, loop)
    Path(storage_file).parent.mkdir(parents=True, exist_ok=True)
    await storage.load()

    def line(status: str, message: str) -> None:
        # Flushed: run through `docker exec` this is a pipe, and a probe that
        # buffers its output for half a minute looks exactly like one that hung.
        print(f"{status:<6} {message}", flush=True)

    print(f"Probing {host} (credentials from {storage_file})", flush=True)
    print("Nothing will appear on the Apple TV - this only reads.\n", flush=True)

    try:
        found = await pyatv.scan(
            loop, timeout=SCAN_TIMEOUT, hosts=[host], identifier=identifier, storage=storage
        )
    except Exception as exc:
        line("FAIL", f"scan: {describe(exc)}")
        return 1
    if not found:
        line("FAIL", f"Nothing answered at {host}. Check the address and that the Apple TV is awake.")
        return 1

    config = found[0]
    info = getattr(config, "device_info", None)
    line("OK", f"Found {config.name} ({getattr(config, 'identifier', '?')})")
    if info is not None:
        version = getattr(info, "version", None)
        model = getattr(info, "raw_model", None) or getattr(info, "model", None)
        line("INFO", f"{model} running {getattr(info, 'operating_system', '?')} {version or '?'}")

    for protocol in (Protocol.Companion, Protocol.AirPlay, Protocol.MRP, Protocol.RAOP):
        service = config.get_service(protocol)
        if service is None:
            line("INFO", f"{protocol.name}: not advertised")
            continue
        held = "credentials stored" if service.credentials else "NO credentials"
        line("INFO", f"{protocol.name}: {held}, pairing {getattr(service.pairing, 'name', service.pairing)}")

    remote_ready, media_ready = Bridge.pairing_status(config)
    line("OK" if remote_ready else "FAIL", f"remote control (Companion) {'paired' if remote_ready else 'NOT paired'}")
    line("OK" if media_ready else "FAIL", f"media access (AirPlay/MRP) {'paired' if media_ready else 'NOT paired'}")

    routing = await off_subnet(host)
    if routing:
        line("FAIL", "this machine is not on the Apple TV's network")
        for sentence in routing.split(". "):
            if sentence.strip():
                line("", f"  {sentence.strip().rstrip('.')}.")
    else:
        line("OK", "on the same network as the Apple TV")

    line("INFO", f"connecting, up to {PROBE_CONNECT_TIMEOUT:.0f}s...")
    atv, session, elapsed, error = await attempt(loop, storage, config, PROBE_CONNECT_TIMEOUT)
    if error is not None:
        line("FAIL", f"connect: {describe(error)} (gave up after {elapsed:.1f}s)")
        # Narrow it down. Each protocol is tried on its own, so the output says
        # which one is not answering rather than only that something is not.
        print("", flush=True)
        line("INFO", "trying each protocol on its own to find the one at fault:")
        culprits = []
        for name, only in (
            ("Companion (the remote)", {Protocol.Companion}),
            ("AirPlay (now playing)", {Protocol.AirPlay, Protocol.MRP}),
        ):
            if not any(config.get_service(p) for p in only):
                continue
            solo, solo_session, solo_elapsed, solo_error = await attempt(
                loop, storage, config, PROBE_CONNECT_TIMEOUT, only
            )
            if solo_error is None:
                line("OK", f"{name}: connected on its own in {solo_elapsed:.1f}s")
                solo.close()
                if solo_session is not None:
                    await solo_session.close()
            else:
                culprits.append(name)
                line("FAIL", f"{name}: {describe(solo_error)} after {solo_elapsed:.1f}s")
        print("", flush=True)
        if routing:
            # This outranks every other explanation: until it is fixed, nothing
            # below it can be trusted to mean what it usually means.
            print("Fix the networking first. " + routing, flush=True)
            print("", flush=True)
            print("In docker-compose.yml, replace the `ports:` block with:", flush=True)
            print("    network_mode: host", flush=True)
            print("then recreate the container. The panel is then on the host's", flush=True)
            print("own port 8099 rather than a published one.", flush=True)
        elif culprits == ["Companion (the remote)"]:
            # The one degraded state worth describing rather than diagnosing:
            # AirPlay answered, so the bridge has something to fall back to and
            # the remote is not lost. Telling someone to re-pair here would send
            # them undoing a pairing that works.
            print("Companion is not answering, but AirPlay is.", flush=True)
            print("The bridge connects without Companion, and the buttons go over", flush=True)
            print("AirPlay instead: directions, select, menu, home, playback, volume", flush=True)
            print("and power all work. App shortcuts and the screensaver button are", flush=True)
            print("Companion's alone and stay unavailable until it answers again; a swipe", flush=True)
            print("on the pad presses the direction buttons until then.", flush=True)
            print("Nothing here needs re-pairing.", flush=True)
        elif culprits:
            print(f"Not answering: {', '.join(culprits)}.", flush=True)
            print("If the pairing lines above say paired, the Apple TV is holding", flush=True)
            print("credentials it no longer honours: remove this device under Settings >", flush=True)
            print("General > AirPlay and HomeKit > ... and pair again from the panel.", flush=True)
        else:
            print("Each protocol connects alone but not together, which points at the", flush=True)
            print("time the full connect takes rather than at any one of them. Raising", flush=True)
            print("APPLE_TV_CONNECT_TIMEOUT above the slowest figure above should do it.", flush=True)
        print("Re-run with --debug to see the individual commands and which one stalls.", flush=True)
        return 1

    line("OK", f"connected in {elapsed:.1f}s")
    if elapsed > CONNECT_TIMEOUT:
        line(
            "WARN",
            f"that is longer than the bridge allows ({CONNECT_TIMEOUT:.0f}s); "
            f"set APPLE_TV_CONNECT_TIMEOUT={int(elapsed) + 15} on the container.",
        )

    failures = 0
    try:
        # Companion. This is the one a tvOS update usually takes out.
        started = time.monotonic()
        try:
            apps = await asyncio.wait_for(atv.apps.app_list(), APP_TIMEOUT)
            line("OK", f"Companion answered in {time.monotonic() - started:.1f}s: {len(apps)} apps installed")
        except Exception as exc:
            failures += 1
            line("FAIL", f"Companion (app list): {describe(exc)}")

        # MRP or AirPlay, which is what drives the now-playing card.
        started = time.monotonic()
        try:
            playing = await asyncio.wait_for(atv.metadata.playing(), METADATA_TIMEOUT)
            line("OK", f"media session answered in {time.monotonic() - started:.1f}s: {playing.device_state.name}")
        except Exception as exc:
            failures += 1
            line("FAIL", f"media session (now playing): {describe(exc)}")

        try:
            line("OK", f"power state: {atv.power.power_state.name}")
        except Exception as exc:
            line("WARN", f"power state unavailable: {describe(exc)}")
    finally:
        atv.close()
        if session is not None:
            await session.close()

    print("", flush=True)
    if failures:
        print("Some sessions did not answer. If the pairing lines above say paired but a", flush=True)
        print("session still fails, the Apple TV is holding credentials it no longer honours:", flush=True)
        print("remove this device under Settings > General > AirPlay and HomeKit > ... and", flush=True)
        print("pair it again from the panel.", flush=True)
    else:
        print("Everything answered. The Apple TV is reachable and paired.", flush=True)
    return 1 if failures else 0


PAIRABLE = {
    "companion": (Protocol.Companion, "the remote buttons"),
    "airplay": (Protocol.AirPlay, "now playing and media access"),
    "raop": (Protocol.RAOP, "audio streaming"),
    "mrp": (Protocol.MRP, "now playing (older tvOS)"),
}


async def ask(prompt: str) -> str:
    """Read a line without blocking the loop. Needs `docker exec -it`."""
    return (await asyncio.to_thread(input, prompt)).strip()


async def pair_cli(
    host: str, storage_file: str, identifier: str | None, choice: str | None, debug: bool
) -> int:
    """Pair a protocol from a terminal, PIN and all.

    The panel can do this too, but only for a protocol it believes is unpaired
    — and credentials that the Apple TV has quietly stopped honouring still
    look paired from here, so the panel offers no way to replace them. This
    does: it clears the stored credentials for the protocol first, which is
    what makes the device show a PIN again.

        docker exec -it navigator-panel /opt/pyatv/bin/python \\
          /app/dist/apple-tv-bridge.py --pair 192.168.1.50 /config/apple-tv.json airplay
    """
    if debug:
        logging.basicConfig(level=logging.DEBUG, stream=sys.stderr)

    loop = asyncio.get_running_loop()
    storage = FileStorage(storage_file, loop)
    Path(storage_file).parent.mkdir(parents=True, exist_ok=True)
    await storage.load()

    def say(message: str = "") -> None:
        print(message, flush=True)

    say(f"Pairing with {host} (credentials in {storage_file})\n")
    found = await pyatv.scan(
        loop, timeout=SCAN_TIMEOUT, hosts=[host], identifier=identifier, storage=storage
    )
    if not found:
        say(f"Nothing answered at {host}.")
        return 1
    config = found[0]
    say(f"Found {config.name} ({getattr(config, 'identifier', '?')})\n")

    available = [
        (key, protocol, purpose)
        for key, (protocol, purpose) in PAIRABLE.items()
        if config.get_service(protocol) is not None
    ]
    if choice is None:
        say("Which one?")
        for index, (key, protocol, purpose) in enumerate(available, 1):
            service = config.get_service(protocol)
            held = "credentials stored" if service.credentials else "not paired"
            say(f"  {index}. {key:<10} {purpose} ({held})")
        answer = await ask("\nNumber or name: ")
        if answer.isdigit() and 1 <= int(answer) <= len(available):
            choice = available[int(answer) - 1][0]
        else:
            choice = answer.lower()

    if choice not in PAIRABLE:
        say(f"'{choice}' is not one of: {', '.join(PAIRABLE)}")
        return 1
    protocol, purpose = PAIRABLE[choice]
    service = config.get_service(protocol)
    if service is None:
        say(f"This Apple TV does not advertise {protocol.name}.")
        return 1

    # The credentials have to go before the device will show a PIN again: with
    # them in place pyatv verifies instead of pairing, which is the state this
    # whole exercise is trying to get out of.
    if service.credentials:
        say(f"{protocol.name} already has stored credentials for {purpose}.")
        if (await ask("Replace them and pair again? [y/N] ")).lower() not in ("y", "yes"):
            return 1
        settings = await storage.get_settings(config)
        setattr(getattr(settings.protocols, choice), "credentials", None)
        service.credentials = None
        await storage.save()
        say("Cleared. The Apple TV will treat this as a new pairing.\n")

    pairing = await pyatv.pair(
        config, protocol, loop, storage=storage, name="Navigator Remote"
    )
    try:
        await pairing.begin()
        if pairing.device_provides_pin:
            say("A four digit code should now be on the TV.")
            say("If nothing appears, check you are looking at the right Apple TV,")
            say("and that it is awake and not on a screensaver.")
            pin = await ask("\nCode shown on the TV: ")
            pairing.pin(pin)
        else:
            say('This protocol wants a PIN from us: enter 1234 on the Apple TV.')
            pairing.pin(1234)
            await ask("Press Enter once the Apple TV has accepted it: ")
        await pairing.finish()
        if not pairing.has_paired:
            say("\nThe Apple TV did not accept that. Nothing was saved.")
            return 1
        await storage.save()
        say(f"\nPaired. {protocol.name} credentials for {purpose} are stored.")
        say("Run --probe to confirm, then restart the container so the bridge picks them up.")
        return 0
    except Exception as exc:
        say(f"\nPairing failed: {describe(exc)}")
        return 1
    finally:
        await pairing.close()


def candidate_identities(seed: str) -> list[tuple[str, dict[str, str]]]:
    """Client identities to try, cheapest hypothesis first.

    Each one changes what _systemInfo carries. pyatv's defaults are included as
    the baseline: if they answer, the identity is not the problem and the
    result says so instead of sending anyone off changing settings.
    """
    return [
        ("pyatv defaults (baseline)", {}),
        ("valid unicast device id", {"device_id": local_mac(seed), "mac": local_mac(seed)}),
        (
            "current iPhone, old ids",
            {"model": "iPhone17,1", "os_version": "26.0", "os_build": "23A341"},
        ),
        (
            "current iPhone, valid unicast ids",
            {
                "model": "iPhone17,1",
                "os_version": "26.0",
                "os_build": "23A341",
                "device_id": local_mac(seed),
                "mac": local_mac(seed),
                "name": "Navigator Panel",
            },
        ),
        (
            "current iPad, valid unicast ids",
            {
                "model": "iPad14,3",
                "os_version": "26.0",
                "os_build": "23A341",
                "device_id": local_mac(seed, 0x06),
                "mac": local_mac(seed, 0x06),
                "name": "Navigator Panel",
            },
        ),
    ]


async def identities(host: str, storage_file: str, identifier: str | None, debug: bool) -> int:
    """Find out which client identity this Apple TV will answer.

    A Companion connect opens with _systemInfo, which says who we are. When a
    device stops answering it after a tvOS update — the buttons stop working and
    nothing says why — the question is whether it dislikes what we claim to be.
    This tries each candidate against the real device, Companion only, and
    reports which ones got a reply. Nothing is written; set the winner with the
    APPLE_TV_CLIENT_* variables.

        docker exec navigator-panel /opt/pyatv/bin/python \\
          /app/dist/apple-tv-bridge.py --identities 192.168.1.50 /config/apple-tv.json
    """
    if debug:
        logging.basicConfig(level=logging.DEBUG, stream=sys.stderr)

    loop = asyncio.get_running_loop()
    storage = FileStorage(storage_file, loop)
    Path(storage_file).parent.mkdir(parents=True, exist_ok=True)
    await storage.load()

    def say(message: str = "") -> None:
        print(message, flush=True)

    say(f"Trying client identities against {host}")
    say("Companion only, nothing written, nothing shown on the TV.\n")

    found = await pyatv.scan(
        loop, timeout=SCAN_TIMEOUT, hosts=[host], identifier=identifier, storage=storage
    )
    if not found:
        say(f"Nothing answered at {host}.")
        return 1
    config = found[0]
    if config.get_service(Protocol.Companion) is None:
        say("This Apple TV does not advertise Companion, so there is nothing to try.")
        return 1

    settings = await storage.get_settings(config)
    original = {field: getattr(settings.info, field) for field in CLIENT_FIELDS}
    winners: list[str] = []
    try:
        for label, overrides in candidate_identities(str(config.identifier or host)):
            for field, value in original.items():
                setattr(settings.info, field, value)
            for field, value in overrides.items():
                setattr(settings.info, field, value)
            atv, session, elapsed, error = await attempt(
                loop, storage, config, PROBE_CONNECT_TIMEOUT, {Protocol.Companion}
            )
            if error is None:
                winners.append(label)
                say(f"OK    {label}: answered in {elapsed:.1f}s")
                atv.close()
                if session is not None:
                    await session.close()
            else:
                say(f"FAIL  {label}: {describe(error)} after {elapsed:.1f}s")
            if overrides:
                say(f"      {overrides}")
    finally:
        for field, value in original.items():
            setattr(settings.info, field, value)

    say()
    if not winners:
        say("None of them answered, so the identity is not what this Apple TV is")
        say("objecting to. Check --probe first: if it reports a routing problem,")
        say("fix that before reading anything here.")
        return 1
    if winners[0].startswith("pyatv defaults"):
        say("The defaults answered, so the identity is not the problem here.")
        return 0
    say(f"Answered: {', '.join(winners)}.")
    say("Set the matching APPLE_TV_CLIENT_* variables on the container, for example:")
    for label, overrides in candidate_identities(str(config.identifier or host)):
        if label == winners[0]:
            for field, value in overrides.items():
                say(f"  APPLE_TV_CLIENT_{field.upper()}={value}")
            break
    say("then restart it and run --probe again.")
    return 0


async def main() -> None:
    args = [a for a in sys.argv[1:] if a != "--debug"]
    debug = "--debug" in sys.argv
    if len(args) > 1 and args[0] == "--identities":
        sys.exit(await identities(
            args[1],
            args[2] if len(args) > 2 else "/config/apple-tv.json",
            args[3] if len(args) > 3 else None,
            debug,
        ))
    if len(args) > 1 and args[0] == "--pair":
        sys.exit(await pair_cli(
            args[1],
            args[2] if len(args) > 2 else "/config/apple-tv.json",
            args[4] if len(args) > 4 else None,
            args[3] if len(args) > 3 else None,
            debug,
        ))
    if len(args) > 1 and args[0] == "--probe":
        sys.exit(await probe(
            args[1],
            args[2] if len(args) > 2 else "/config/apple-tv.json",
            args[3] if len(args) > 3 else None,
            debug,
        ))
    storage_file = args[0] if args else "/config/apple-tv.json"
    bridge = Bridge(storage_file)
    await bridge.start()
    # Requests run concurrently. Handling them one at a time meant a command
    # the Apple TV never answered blocked every press behind it, so a single
    # wedged call made the whole remote look dead.
    running: set[asyncio.Task[Any]] = set()
    try:
        while True:
            line = await asyncio.to_thread(sys.stdin.readline)
            if not line:
                break
            try:
                message = json.loads(line)
            except json.JSONDecodeError:
                emit({"t": "response", "id": None, "ok": False, "error": "Invalid JSON"})
                continue
            task = asyncio.create_task(bridge.request(message))
            running.add(task)
            task.add_done_callback(running.discard)
    finally:
        for task in list(running) + list(bridge.background):
            task.cancel()
        if bridge.poller:
            bridge.poller.cancel()
        await asyncio.gather(*(bridge.close_device(d) for d in bridge.devices.values()))


if __name__ == "__main__":
    asyncio.run(main())
