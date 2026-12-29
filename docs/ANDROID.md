# Echo Panel Android Wrapper

`android/echo-panel` is a native Android wrapper for the Echo Show LineageOS build. It is the
device's home screen, and it is one thing: the panel in a full-screen WebView that stays on.

It has no microphone, no background service and no wake word. Voice was removed from the panel
altogether, and the wrapper's wake-word service, its ONNX models and its microphone permission
went with it. Installing this version over an older one stops the listening: nothing in the app
can open the microphone any more.

## What the wrapper adds to a browser

- **It is the launcher.** The app registers as `HOME`, so the device boots straight into the
  panel and the Home button comes back to it.
- **It carries the matching panel client.** Only the HTML shell and its hashed `/a/` assets are
  served from the APK, at the configured HTTPS origin. API requests, authentication, photos and
  WebSockets still use the configured server. Updating the APK therefore updates its client even
  when the server is running an older compatible version.
- **It chimes when a timer ends.** The panel calls `CiscoNavigatorAndroid.playTimerAlert()`
  every two seconds while a timer is ringing, and the wrapper plays a short chime on the media
  stream. A web page's own beep is cut off on the Echo because its amplifier takes a moment to
  wake; the chime has a lead-in for it. Hardware volume buttons control it.
- **Back closes a popup.** The Back gesture presses the Close key of whatever popup is open.

Timers themselves belong to the panel, not to the wrapper: they are set from Home's Timer key
on every panel and are described in the README's Timers section. The app must be running to
sound at the deadline; this is not an Android system alarm that runs while the app or device
is off.

## Runtime Defaults

The APK defaults to:

```text
panel_url=https://assistant.ts.blasters.app/?panel=echo-show
```

It is stored in Android shared preferences under `echo-panel`. An address saved by an older
version may still end in `&nativeWake=1`; the panel ignores it.

## Configure With ADB

The address can be changed without rebuilding the APK:

```bash
adb shell am start -n com.spencer.echopanel/.MainActivity \
  --es panel_url 'https://assistant.ts.blasters.app/?panel=echo-show'
```

A `panel_url` on a **different server** (scheme, host or port) than the current one is not
applied straight away: the Echo Show asks on screen, and the new address is used only once
somebody taps to accept it. The app is the launcher, so any app on the device can send it this
intent, and the panel's server is the one page handed the native bridge and shown full screen
as the device's home — it must not be changeable without someone at the device agreeing. A new
`panel_url` on the same server (for example a different `?panel=` id) applies immediately.
Only `https://` is accepted.

## Build

GitHub Actions builds this module on PRs. To build locally, install a JDK and Android SDK, then run:

```bash
npm ci
npm run build --workspace panel
gradle -p android/echo-panel assembleDebug
```

The debug APK lands at:

```text
android/echo-panel/app/build/outputs/apk/debug/app-debug.apk
```

## Install

```bash
adb install -r android/echo-panel/app/build/outputs/apk/debug/app-debug.apk
adb shell monkey -p com.spencer.echopanel 1
```

The app asks for no permissions. Upgrading from a version that listened for a wake word removes
its foreground service and its notification; the microphone permission granted to the old
version is dropped with the manifest entry.

## Verification

Use `adb logcat -s MainActivity` for chime and address-change messages.
