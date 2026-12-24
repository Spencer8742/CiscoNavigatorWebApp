import { Fragment } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Pressable } from '~/components/Pressable.tsx';
import { claimed, hardwareDecoding, how, smoothness, soundOutput, soundTrack, verdict } from '~/media/playback-report.ts';
import {
  FORMATS,
  playbackDevice,
  playbackSupport,
  runPlaybackTest,
  type FormatReport,
  type PlaybackDevice,
  type PlaybackProgress,
} from '~/media/playback-test.ts';
import { markActivity } from '~/state/ui.ts';

/**
 * Settings → Video playback: can this panel show a film, and can it be heard?
 *
 * The reasoning, and what the test can and cannot tell, is in
 * `~/media/playback-test.ts`. This is the readout: a row per format that the
 * engine answers at once and the test then overwrites with what happened
 * each way it was played, and a row under it for how the format fared at a
 * film's bit rate.
 *
 * The `<video>` is always mounted and hidden rather than rendered on demand.
 * `play()` has to be issued inside the press for a browser with an autoplay
 * rule to allow sound, and an element that does not exist until the next
 * render cannot be played from this one. With no source it holds no decoder
 * and costs nothing.
 */
export function PlaybackTest() {
  const video = useRef<HTMLVideoElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  const run = useRef<AbortController | null>(null);
  /** Whether the screen still follows the picture, or the reader has moved it. */
  const follow = useRef(false);
  const [now, setNow] = useState<PlaybackProgress | null>(null);
  const [reports, setReports] = useState<readonly FormatReport[] | null>(null);
  const [device, setDevice] = useState<PlaybackDevice | null>(null);
  const support = useMemo(playbackSupport, []);
  const running = now !== null;

  useEffect(() => {
    let gone = false;
    void playbackDevice().then((next) => {
      if (!gone) setDevice(next);
    });
    return () => {
      gone = true;
      // Leaving Settings mid-clip stops it and frees the decoder.
      run.current?.abort();
    };
  }, []);

  // The picture opens above the button that was pressed, and every format
  // that finishes adds rows above both, which would push them off the foot of
  // the screen. So each step brings the button back into view and then the
  // picture, which on a screen too short for the two is the one to see whole.
  // Before the frame is painted, so the picture is never shown out of place,
  // and jumped to, not scrolled: nothing to animate.
  useLayoutEffect(() => {
    if (!now || !follow.current) return;
    actions.current?.scrollIntoView({ block: 'nearest' });
    video.current?.scrollIntoView({ block: 'nearest' });
  }, [now]);

  // A reader who moves the list during a run has taken charge of it: to read
  // the rows above, say. It is not pulled back from under their finger.
  useEffect(() => {
    if (!running) return;
    const list = actions.current?.closest('.scroll') ?? document;
    const release = (): void => {
      follow.current = false;
    };
    list.addEventListener('pointerdown', release);
    list.addEventListener('wheel', release, { passive: true });
    return () => {
      list.removeEventListener('pointerdown', release);
      list.removeEventListener('wheel', release);
    };
  }, [running]);

  const start = (): void => {
    const el = video.current;
    if (!el || run.current) return;
    markActivity();
    const controller = new AbortController();
    run.current = controller;
    follow.current = true;
    setReports(null);
    const progress = (next: PlaybackProgress): void => {
      if (controller.signal.aborted) return;
      // A minute of clips is longer than some walls wait before their
      // screensaver, and someone is standing here watching.
      markActivity();
      setNow(next);
      setReports(next.done);
    };
    void runPlaybackTest(el, controller.signal, support, progress).then((done) => {
      if (controller.signal.aborted) return;
      run.current = null;
      setNow(null);
      setReports(done);
    });
  };

  const heard = reports ? soundTrack(reports) : null;
  const output = device ? soundOutput(device) : null;
  const hardware = device ? hardwareDecoding(device, support.formats) : null;

  return (
    <>
      <div class="section-head">
        <h2 class="section-title">Video playback</h2>
      </div>
      <div class="rows">
        {FORMATS.map((format) => {
          const report = reports?.find((r) => r.format.id === format.id);
          const current = now?.format.id === format.id ? now : null;
          const claim = claimed(support.formats[format.id]);
          const result = report ? verdict(report) : null;
          const film = report?.film ? smoothness(report.film) : null;
          return (
            <Fragment key={format.id}>
              {result ? (
                <Row k={format.label} v={result.text} tone={result.tone} />
              ) : current ? (
                <Row k={format.label} v={`playing ${how(current)}…`} />
              ) : (
                <Row k={format.label} v={claim.text} tone={claim.tone} />
              )}
              {result?.notes.map((note) => (
                <div key={note} class="rows-row settings-ua">
                  {note}
                </div>
              ))}
              {film ? <Row k={`${format.name} at film rate`} v={film.text} tone={film.tone} /> : null}
              {report?.film && !report.film.completed && report.film.detail ? (
                <div class="rows-row settings-ua">{report.film.detail}</div>
              ) : null}
            </Fragment>
          );
        })}
        {heard ? <Row k="Sound track" v={heard.text} tone={heard.tone} /> : null}
        {output ? <Row k="Sound output" v={output.text} tone={output.tone} /> : null}
        {hardware !== null ? <Row k="Hardware decoding" v={hardware} /> : null}
        <Row k="HLS without a library" v={support.hls ? 'yes' : 'no'} />
      </div>
      <video ref={video} class="playback-video" hidden={!running} playsInline preload="none" />
      <div ref={actions} class="settings-actions">
        <Pressable
          class="settings-action"
          onPress={start}
          disabled={running}
          ariaLabel="Play the video test clips, with sound"
        >
          {now ? `Playing ${now.format.name} ${how(now)}…` : reports ? 'Play them again' : 'Play test clips'}
        </Pressable>
      </div>
      <p class="settings-note">
        Plays five seconds of 720p video with a steady tone in each format, as a stream
        and as a file, about a minute in all. H.264 with AAC is what Plex sends; the
        others are what a film would be converted to for a panel that cannot play that.{' '}
        <strong>A white line crossing the colour bars</strong> means the picture decodes, and
        the rocking pattern, which is silent, is the same format at a film’s bit rate, where
        dropped frames show a panel that cannot keep up. <strong>Hearing the tone</strong> means the panel
        can be listened to, and only you can tell: sound that is decoded and never reaches
        a speaker counts the same here as sound that does. A Room Navigator allows web pages
        no sound until its <code>WebEngine Features Peripherals AudioOutput</code> setting
        is On.
      </p>
    </>
  );
}

function Row({ k, v, tone }: { k: string; v: string; tone?: string }) {
  return (
    <div class="rows-row">
      <span class="rows-key">{k}</span>
      <span class="rows-val" data-tone={tone}>
        {v}
      </span>
    </div>
  );
}
