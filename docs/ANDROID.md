# Echo Panel: the Android wrapper

`android/echo-panel` is a small native Android app that shows the panel full
screen on an Echo Show running LineageOS. It is the launcher and the HOME
screen, so the tablet starts on the panel and stays there.

It is a WebView and very little else:

- **The panel's own files come from the APK.** The HTML shell and its hashed
  `/a/` assets are served from the app, at the configured HTTPS origin. API
  requests, authentication, photos and the WebSocket still go to the server.
  Updating the APK therefore updates its client, even when the server is an
  older compatible one.
- **The screen stays on**, and the system bars are hidden.
- **Only the panel's server is loaded.** A link to anywhere else is not
  followed.
- **One call from the page to the app**: `window.CiscoNavigatorAndroid.playTimerAlert()`,
  which sounds a timer through the tablet's speaker.

## No microphone

The app used to listen. A foreground microphone service ran an openWakeWord
model, and the page was handed recordings to send to Home Assistant Assist.
The panel has no voice assistant any more, on any device, so from version 3.0
the app:

- asks for no microphone permission and declares no microphone service;
- runs nothing in the background and does not start at boot on its own (it
  does not need to: it is the HOME screen);
- refuses any capture a page asks the WebView for;
- ships no ONNX Runtime and no wake word models.

Installing 3.0 over an older version takes the microphone permission away
with it. The old `wake_model_name`, `wake_model_path` and `wake_threshold`
settings are ignored.

## Runtime default

```text
panel_url=https://assistant.ts.blasters.app/?panel=echo-show
```

Stored in Android shared preferences under `echo-panel`.

## Configure with ADB

The address can be changed without rebuilding the APK:

```bash
adb shell am start -n com.spencer.echopanel/.MainActivity \
  --es panel_url 'https://assistant.ts.blasters.app/?panel=echo-show'
```

A `panel_url` on a **different server** (scheme, host or port) than the current one is not
applied straight away: the Echo Show asks on screen, and the new address is used only once
somebody taps to accept it. The app is the launcher, so any app on the device can send it this
intent, and the panel's server is the one page handed the app's bridge, so it must not be
changeable without someone at the device agreeing. A new `panel_url` on the same server (for
example a different `?panel=` id) applies immediately. Only `https://` is accepted.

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

Hardware volume buttons control media volume, including the timer's chime.
Use `adb logcat -s MainActivity` for the app's own log.
