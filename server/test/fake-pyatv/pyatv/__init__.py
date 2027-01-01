"""A fake Apple TV that can be told to misbehave the way a real one does.

The bridge is the code under test: these tests import nothing from it, they
run `server/src/apple-tv/bridge.py` as a real subprocess with this package
ahead of the real pyatv on PYTHONPATH. Behaviour is read fresh from the JSON
file named by FAKE_ATV_CONTROL on every call, so a test can leave a device
healthy, wedge it mid-session the way a tvOS upgrade does, and watch what
the bridge makes of it.
"""

import asyncio
import json
import os
import time
from typing import Any

import aiohttp

from pyatv import exceptions
from pyatv.const import (
    DeviceState,
    FeatureName,
    FeatureState,
    MediaType,
    PairingRequirement,
    PowerState,
    Protocol,
    TouchAction,
)

__all__ = ["scan", "connect", "pair", "exceptions"]


def control() -> dict:
    """Read the scenario. Fresh every call so tests can change it mid-run."""
    path = os.environ.get("FAKE_ATV_CONTROL")
    if not path or not os.path.exists(path):
        return {}
    try:
        with open(path, encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, ValueError):
        return {}


def note(event: str, **fields: Any) -> None:
    """Append to the call log so tests can assert on what the bridge did."""
    path = os.environ.get("FAKE_ATV_LOG")
    if not path:
        return
    with open(path, "a", encoding="utf-8") as handle:
        handle.write(json.dumps({"event": event, **fields}) + "\n")


async def misbehave(mode: str, what: str, atv: "AppleTV | None" = None) -> None:
    """Fail the way the control file asks."""
    if atv is not None and atv.dead:
        # A handle whose session died stays dead however the scenario changes.
        raise ConnectionResetError()
    if mode in ("ok", "", None):
        return
    if mode == "hang":
        await asyncio.sleep(3600)
    if mode == "auth":
        raise exceptions.AuthenticationError()
    if mode == "invalid-credentials":
        raise exceptions.InvalidCredentialsError()
    if mode == "reset":
        if atv is not None:
            atv.dead = True
        raise ConnectionResetError()
    if mode == "timeout":
        raise asyncio.TimeoutError()
    if mode == "protocol":
        raise exceptions.ProtocolError()
    if mode == "no-handler":
        raise exceptions.ProtocolError(f"Command {what} failed")
    if mode == "refused":
        # The device answering with an error of its own, which pyatv words
        # differently from no answer at all: the bridge tells them apart.
        raise exceptions.ProtocolError("Command failed: No request handler")
    raise RuntimeError(mode)


class Service:
    def __init__(self, protocol, credentials=None, pairing=PairingRequirement.Mandatory):
        self.protocol = protocol
        self.credentials = credentials
        self.pairing = pairing
        # Real pyatv's BaseService has this, and connect() skips a service
        # whose enabled is False — which is how a protocol is left out.
        self.enabled = True


class DeviceInfo:
    """What a scan says a device is. `raw_model` is the hardware's own name."""

    def __init__(self, raw_model, model_str):
        self.raw_model = raw_model
        self.model_str = model_str or raw_model


class Config:
    def __init__(self, host, identifier, services, name="Fake Apple TV", raw_model="AppleTV14,1", model_str="Apple TV 4K (gen 3)"):
        self.address = host
        self.identifier = identifier
        self.name = name
        self.device_info = DeviceInfo(raw_model, model_str)
        self._services = {service.protocol: service for service in services}

    def get_service(self, protocol):
        return self._services.get(protocol)


class Artwork:
    def __init__(self):
        self.bytes = b"\x89PNG\r\n\x1a\n" + b"0" * 64
        self.mimetype = "image/png"


class Playing:
    def __init__(self, state):
        self.device_state = DeviceState[state.get("deviceState", "Playing")]
        self.media_type = MediaType[state.get("mediaType", "Video")]
        self.title = state.get("title", "Test Title")
        self.artist = state.get("artist")
        self.album = state.get("album")
        self.position = state.get("position", 10)
        self.total_time = state.get("duration", 100)
        self.hash = state.get("hash", "hash-1")
        # What an app that says which episode this is fills in. Most do not.
        self.series_name = state.get("series")
        self.season_number = state.get("season")
        self.episode_number = state.get("episode")
        self.content_identifier = state.get("contentId")


class Metadata:
    def __init__(self, atv):
        self.atv = atv

    @property
    def app(self):
        # Which app is playing is known only over the now-playing channel;
        # a connection made without it cannot say, and pyatv says so.
        if not self.atv.tunnel:
            raise exceptions.NotSupportedError()
        settings = control()
        name = settings.get("app", "Fake App")
        if name is None:
            # "app": null is nothing playing, which pyatv reports as no app.
            return None
        identifier = settings.get("appId", "com.fake.app")
        return type("App", (), {"name": name, "identifier": identifier})()

    @property
    def artwork_id(self):
        return control().get("artworkId", "art-1")

    async def artwork(self, width=None, height=None):
        return Artwork()

    async def playing(self):
        await misbehave(control().get("playing", "ok"), "playing", self.atv)
        return Playing(control().get("state", {}))


class RemoteControl:
    def __init__(self, atv):
        self.atv = atv

    def __getattr__(self, op):
        async def press():
            note("command", op=op)
            await misbehave(control().get("command", "ok"), op, self.atv)
            self.atv.pressed.append(op)

        return press

    async def set_position(self, pos):
        # Only the now-playing channel carries a seek: Companion has none.
        if not self.atv.tunnel:
            raise exceptions.NotSupportedError()
        note("command", op="set_position", position=pos)
        await misbehave(control().get("command", "ok"), "set_position", self.atv)
        self.atv.pressed.append("set_position")

    async def skip_forward(self, time_interval=0.0):
        await self._skip("skip_forward", time_interval)

    async def skip_backward(self, time_interval=0.0):
        await self._skip("skip_backward", time_interval)

    async def _skip(self, op, time_interval):
        # Nought is the plain button, which is what every press used to be.
        note("command", op=op, **({"interval": time_interval} if time_interval else {}))
        await misbehave(control().get("command", "ok"), op, self.atv)
        self.atv.pressed.append(op)


class Power:
    def __init__(self, atv):
        self.atv = atv
        self.listener = None

    @property
    def power_state(self):
        return PowerState[control().get("power", "On")]

    async def turn_on(self):
        note("command", op="power_on")
        await misbehave(control().get("command", "ok"), "power_on", self.atv)
        self.atv.pressed.append("power_on")

    async def turn_off(self):
        note("command", op="power_off")
        await misbehave(control().get("command", "ok"), "power_off", self.atv)
        self.atv.pressed.append("power_off")


class CompanionApi:
    """The one level under the touch interface that pyatv 0.18 keeps private.

    The bridge reaches for it to stamp a touch with the finger's own clock,
    which the public call has no argument for. It has the two names the bridge
    looks for and nothing else.
    """

    def __init__(self, atv):
        self.atv = atv
        # When touch was set up on this connection; a stamp is nanoseconds
        # since. Recent, as it is on a real one — and so that the stamps stay
        # small enough for the tests, which read them as JSON, to read exactly.
        self._base_timestamp = time.time_ns() - 5_000_000_000

    async def _send_event(self, identifier, content):
        note(
            "touch",
            via="stamped",
            identifier=identifier,
            x=content["_cx"],
            y=content["_cy"],
            phase=TouchAction(content["_tPh"]).name,
            ns=content["_ns"],
            fingers=content["_tFg"],
        )
        await misbehave(control().get("touch", "ok"), "touch", self.atv)


class CompanionTouch:
    def __init__(self, atv):
        self.api = CompanionApi(atv)


class Touch:
    def __init__(self, atv):
        self.atv = atv
        self._companion = CompanionTouch(atv)

    @property
    def main_instance(self):
        # "touchClock": false is a pyatv whose insides have moved on: the
        # bridge must then get by on the public call below.
        if control().get("touchClock", True) is False:
            raise exceptions.NotSupportedError()
        return self._companion

    async def swipe(self, start_x, start_y, end_x, end_y, duration):
        note("swipe", args=[start_x, start_y, end_x, end_y, duration])
        await misbehave(control().get("command", "ok"), "swipe", self.atv)
        self.atv.pressed.append("swipe")

    async def action(self, x, y, mode):
        if control().get("touch") == "unsupported":
            raise exceptions.NotSupportedError()
        note("touch", via="public", x=x, y=y, phase=mode.name)
        await misbehave(control().get("touch", "ok"), "touch", self.atv)


class Apps:
    def __init__(self, atv):
        self.atv = atv

    async def app_list(self):
        await misbehave(control().get("appList", "ok"), "app_list", self.atv)
        # Each is a bundle id, or {"id", "name"} for an app whose name is
        # something else — or null: pyatv allows for an app with no name.
        return [
            type("App", (), {"identifier": app["id"], "name": app.get("name")})()
            if isinstance(app, dict)
            else type("App", (), {"identifier": app, "name": app})()
            for app in control().get("apps", ["com.fake.app"])
        ]

    async def launch_app(self, identifier):
        note("launch", app=identifier)
        # "launch" is this call's own behaviour, for a link that goes wrong on
        # a device whose buttons are fine. "refused" is the Apple TV saying
        # no; "no-handler" and "hang" are it saying nothing.
        mode = control().get("launch", control().get("command", "ok"))
        await misbehave(mode, "_launchApp", self.atv)
        self.atv.pressed.append(f"launch:{identifier}")


class Features:
    """Which commands the app that is playing has registered for.

    "features" lists the ones that are available, by pyatv's names for them
    (["Pause", "SetPosition"]); the default is none. "broken" is a read that
    fails, which pyatv's never should and the bridge allows for anyway.
    """

    def __init__(self, atv):
        self.atv = atv

    def get_feature(self, name):
        if not isinstance(name, FeatureName):
            raise TypeError(f"{name!r} is not a FeatureName")
        available = control().get("features", [])
        if available == "broken":
            raise RuntimeError("features")
        state = FeatureState.Available if name.name in available else FeatureState.Unavailable
        if not self.atv.tunnel:
            # Faithful to pyatv with no now-playing channel. Companion still
            # answers for play, pause and the skips, as above; nothing
            # answers for a seek; and Stop is AirPlay's, which says it can
            # stop whatever is playing.
            if name is FeatureName.Stop:
                state = FeatureState.Available
            elif name is FeatureName.SetPosition:
                state = FeatureState.Unsupported
        return type("FeatureInfo", (), {"state": state})()


class PushUpdater:
    def __init__(self):
        self.listener = None
        self.started = False

    def start(self):
        self.started = True

    def stop(self):
        self.started = False


class AppleTV:
    def __init__(self, tunnel=True):
        # Whether AirPlay's remote control channel came up with the rest. It
        # is what carries now playing, and the only thing that carries a seek.
        self.tunnel = tunnel
        self.listener = None
        self.push_updater = PushUpdater()
        self.metadata = Metadata(self)
        self.remote_control = RemoteControl(self)
        self.power = Power(self)
        self.touch = Touch(self)
        self.apps = Apps(self)
        self.features = Features(self)
        self.pressed: list[str] = []
        self.closed = False
        self.dead = False

    def close(self):
        self.closed = True
        note("close")


class Pairing:
    def __init__(self, protocol):
        self.protocol = protocol
        self.has_paired = False
        self._pin = None

    @property
    def device_provides_pin(self):
        # True for the protocols that put a code on the TV, which is all of
        # them here unless a scenario says otherwise.
        return control().get("devicePin", True)

    async def begin(self):
        note("pair-begin", protocol=self.protocol.name)
        # "hang" is a set that shows no PIN and never says why.
        await misbehave(control().get("pairBegin", "ok"), "pair-begin")

    def pin(self, value):
        self._pin = value

    async def finish(self):
        self.has_paired = self._pin == control().get("pin", "1234")

    async def close(self):
        note("pair-close")


async def scan(loop, timeout=5, hosts=None, identifier=None, storage=None):
    note("scan", hosts=hosts, storage=storage is not None)
    settings = control()
    await misbehave(settings.get("scan", "ok"), "scan")
    if settings.get("scanEmpty"):
        return []
    credentials = settings.get("credentials", {"companion": True, "airplay": True})
    services = [
        Service(
            Protocol.Companion,
            "companion-creds" if credentials.get("companion") else None,
        ),
        Service(
            Protocol.AirPlay,
            "airplay-creds" if credentials.get("airplay") else None,
        ),
    ]
    # `network`: what is on the LAN, for a scan that names no host — Apple
    # TVs and the other things that answer AirPlay. Each is
    # {address, name, rawModel?, model?}. A scan of one address finds the
    # entry at that address, and with `onlyNetwork` nothing anywhere else.
    network = settings.get("network")
    if network is not None:
        listed = [
            Config(
                item["address"],
                item.get("identifier", "AA:BB:CC:DD:EE:FF"),
                services,
                name=item.get("name", "Fake Apple TV"),
                raw_model=item.get("rawModel", "AppleTV14,1"),
                model_str=item.get("model", "Apple TV 4K (gen 3)"),
            )
            for item in network
        ]
        if not hosts:
            return listed
        at = [config for config in listed if config.address == hosts[0]]
        if at or settings.get("onlyNetwork"):
            return at
    return [
        Config(
            hosts[0] if hosts else "10.0.0.1",
            identifier or "AA:BB:CC:DD:EE:FF",
            services,
        )
    ]


async def connect(config, loop, storage=None, protocol=None, session=None):
    settings = await storage.get_settings(config) if storage is not None else None
    tunnel = getattr(settings.protocols.airplay, "mrp_tunnel", None) if settings else None
    device_id = getattr(settings.info, "device_id", None) if settings else None
    model = getattr(settings.info, "model", None) if settings else None
    note(
        "connect",
        host=config.address,
        tunnel=getattr(tunnel, "value", None),
        deviceId=device_id,
        model=model,
    )
    # A device that only answers a client whose device id is a valid unicast
    # address, which is what the identity hunt is looking for.
    if control().get("needsUnicastId") and str(device_id or "").lower().startswith("ff:"):
        raise exceptions.ProtocolError("Command _systemInfo failed") from asyncio.TimeoutError()
    companion = config.get_service(Protocol.Companion)
    enabled = companion is not None and companion.enabled
    note("connect-protocols", companion=enabled)
    # A device that has stopped answering Companion entirely, the way tvOS 27.2
    # does, while everything else is healthy.
    if control().get("companion") == "dead" and enabled:
        raise exceptions.ProtocolError("Command _systemInfo failed") from asyncio.TimeoutError()
    if control().get("tunnel") == "fail" and getattr(tunnel, "value", None) != "disable":
        # What pyatv raises when the MRP-over-AirPlay tunnel will not start.
        raise exceptions.ProtocolError(
            "Failed to set up remote control channel"
        ) from exceptions.HttpError()
    # Faithful to pyatv: when it is not handed a session it makes its own, and
    # it reclaims that one in a handler guarded by `except Exception`. A
    # caller's deadline cancels with CancelledError, which is not an Exception,
    # so that handler never runs and the session is orphaned.
    owned = session is None
    session = session or aiohttp.ClientSession()
    # `hosts` gives one address its own behaviour, so a test can have one
    # Apple TV that never answers beside one that is healthy.
    mode = control().get("hosts", {}).get(config.address, {}).get(
        "connect", control().get("connect", "ok")
    )
    try:
        await misbehave(mode, "connect")
    except Exception:
        if owned:
            await session.close()
        raise
    return AppleTV(tunnel=getattr(tunnel, "value", None) != "disable")


async def pair(config, protocol, loop, storage=None, **kwargs):
    await misbehave(control().get("pair", "ok"), "pair")
    return Pairing(protocol)
