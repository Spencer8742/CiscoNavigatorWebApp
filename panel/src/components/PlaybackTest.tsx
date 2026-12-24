import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Pressable } from '~/components/Pressable.tsx';
import { playbackSupport, runPlaybackTest, type PlaybackReport } from '~/media/playback-test.ts';
import { markActivity } from '~/state/ui.ts';

/**
 * Settings → Video playback: can this panel show a film, and can it be heard?
 *
 * The reasoning, and what the test can and cannot tell, is in
 * `~/media/playback-test.ts`. This is the readout: three rows the engine
 * answers at once, and three more after the clip has played.
 *
 * The `<video>` is always mounted and hidden rather than rendered on demand.
 * `play()` has to be issued inside the press for a browser with an autoplay
 * rule to allow sound, and an element that does not exist until the next
 * render cannot be played from this one. With no source it holds no decoder
 * and costs nothing.
 */
export function PlaybackTest() {
  const video = useRef<HTMLVideoElement>(null);
  const run = useRef<AbortController | null>(null);
  const [running, setRunning] = useState(false);
  const [report, setReport] = useState<PlaybackReport | null>(null);
  const support = useMemo(playbackSupport, []);

  // Leaving Settings mid-clip stops it and frees the decoder.
  useEffect(() => () => run.current?.abort(), []);

  // The picture opens above the button that was pressed, which at the foot of
  // the screen is partly off it. Jumped to, not scrolled: nothing to animate.
  useEffect(() => {
    if (running) video.current?.scrollIntoView({ block: 'nearest' });
  }, [running]);

  const start = (): void => {
    const el = video.current;
    if (!el || run.current) return;
    markActivity();
    const controller = new AbortController();
    run.current = controller;
    setRunning(true);
    setReport(null);
    void runPlaybackTest(el, controller.signal, support).then((next) => {
      if (controller.signal.aborted) return;
      run.current = null;
      setRunning(false);
      setReport(next);
    });
  };

  const result = report?.result ?? null;

  return (
    <>
      <div class="section-head">
        <h2 class="section-title">Video playback</h2>
      </div>
      <div class="rows">
        <Row k="H.264 with AAC" v={support.file ? 'supported' : 'not supported'} tone={support.file ? 'ok' : 'danger'} />
        <Row k="As a stream" v={support.stream ? 'supported' : 'not supported'} tone={support.stream ? 'ok' : 'warn'} />
        <Row k="HLS without a library" v={support.hls ? 'yes' : 'no'} />
        {report && result ? (
          <>
            <Row k="Test clip" v={outcome(report)} tone={outcomeTone(report)} />
            {result.completed ? (
              <>
                <Row k="Picture" v={picture(report)} tone={pictureTone(report)} />
                <Row k="Sound track" v={sound(report)} tone={result.audioBytes === 0 ? 'danger' : undefined} />
              </>
            ) : null}
            {result.detail ? <div class="rows-row settings-ua">{result.detail}</div> : null}
            {report.streamProblem ? (
              <div class="rows-row settings-ua">As a stream: {report.streamProblem}</div>
            ) : null}
          </>
        ) : null}
      </div>
      <video ref={video} class="playback-video" hidden={!running} playsInline preload="none" />
      <div class="settings-actions">
        <Pressable
          class="settings-action"
          onPress={start}
          disabled={running}
          ariaLabel="Play the video test clip, with sound"
        >
          {running ? 'Playing…' : report ? 'Play it again' : 'Play test clip'}
        </Pressable>
      </div>
      <p class="settings-note">
        Plays five seconds of 720p H.264 video with a steady tone — what Plex would send
        this panel — and reports what the engine did with it.{' '}
        <strong>A white line crossing the colour bars</strong> means the picture decodes;{' '}
        <strong>hearing the tone</strong> means the panel can be listened to. Only you can
        tell the second: a device that gives web pages no speaker decodes the sound and
        plays it to nobody, and looks the same from here.
      </p>
    </>
  );
}

function outcome({ result, streamProblem }: PlaybackReport): string {
  if (!result.completed) return result.problem ?? 'failed';
  if (result.path === 'stream') return 'played as a stream';
  return streamProblem ? 'played as a file only' : 'played as a file';
}

function outcomeTone({ result, streamProblem }: PlaybackReport): string {
  if (!result.completed) return result.fault === 'stopped' ? 'warn' : 'danger';
  return streamProblem ? 'warn' : 'ok';
}

function picture({ result }: PlaybackReport): string {
  if (result.width === 0 || result.height === 0) return 'none';
  const size = `${result.width} × ${result.height}`;
  if (result.frames === null) return size;
  return `${size} · ${result.frames} frames · ${result.dropped ?? 0} dropped`;
}

/** No picture at all is a failure; a tenth of the frames lost is worth a look. */
function pictureTone({ result }: PlaybackReport): string | undefined {
  if (result.width === 0 || result.frames === 0) return 'danger';
  if (result.frames !== null && (result.dropped ?? 0) > result.frames / 10) return 'warn';
  return 'ok';
}

function sound({ result }: PlaybackReport): string {
  if (result.audioBytes === 0) return 'not decoded';
  return result.audioBytes === null ? 'played — did you hear it?' : 'decoded — did you hear it?';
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
