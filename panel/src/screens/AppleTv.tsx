import { useEffect } from 'preact/hooks';
import { AppleTvRemote, appleTvStatus } from '~/components/AppleTvRemote.tsx';
import { Empty } from '~/components/Empty.tsx';
import { Icon } from '~/components/Icon.tsx';
import { IinaRemote, iinaStatus } from '~/components/IinaRemote.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { appleTvCommand } from '~/net/socket.ts';
import { appleTvs, iinaPlayers, selectedAppleTv } from '~/state/controls.ts';
import { activeDevice, markActivity, panelDevices, playbackDevices } from '~/state/ui.ts';
import { Arrange, tagFlow } from '~/layout/Arrange.tsx';

/**
 * The playback devices: each Apple TV, and IINA on each Mac marked
 * `iina: true` — the other place Plex plays.
 *
 * One page, one item in the navigation, showing one device at a time. Which
 * devices are on it is the panel's own list (Settings › Playback devices),
 * so a panel given one room has that room's remote and nothing to choose,
 * and a panel given several has a row of tabs across the top.
 *
 * The device's name, what it is doing and its power key are the head of the
 * screen — the one place a screen says what it is — and the card under it is
 * all controls.
 */
export function AppleTv() {
  const screens = panelDevices.value;
  const device = activeDevice.value;
  const tv = device?.kind === 'apple-tv' ? appleTvs.value.find((item) => item.id === device.key) ?? null : null;
  const mac =
    device?.kind === 'mac' ? iinaPlayers.value.find((item) => `iina:${item.id}` === device.key) ?? null : null;

  // Arriving here with nothing chosen, or with a device this panel no longer
  // has, is arriving at the first one: say so, so that Plex's "the one last
  // looked at" and the remembered place agree with what is shown.
  const key = device?.key ?? null;
  useEffect(() => {
    if (key && key !== selectedAppleTv.value) selectedAppleTv.value = key;
  }, [key]);

  const status = tv ? appleTvStatus(tv) : mac ? iinaStatus(mac) : null;

  const switcher =
    screens.length > 1 ? (
      <div class="apple-tv-switcher" role="tablist" aria-label="Playback devices">
        {screens.map((entry) => (
          <Pressable
            key={entry.key}
            class={entry.key === key ? 'apple-tv-switch is-active' : 'apple-tv-switch'}
            onPress={() => { selectedAppleTv.value = entry.key; markActivity(); }}
            ariaLabel={entry.name}
            ariaPressed={entry.key === key}
          >
            <span class="status-dot" data-state={entry.live ? 'connected' : 'disconnected'} />
            <span class="truncate">{entry.name}</span>
          </Pressable>
        ))}
      </div>
    ) : null;

  const remote = (
    <div class="screen-body device-body scroll">
      {tv ? <AppleTvRemote tv={tv} /> : mac ? <IinaRemote player={mac} /> : playbackDevices.value.length ? (
        <Empty icon="tv" title="No device on this panel">
          Turn one on under <strong>Settings › Playback devices</strong>.
        </Empty>
      ) : (
        <Empty icon="tv" title="No Apple TVs configured">
          Add devices under <code>controls.appleTvs</code> in <code>dashboard.yaml</code>, or a Mac
          under <code>controls.ssh</code> with <code>iina: true</code>.
        </Empty>
      )}
    </div>
  );

  return (
    <div class="screen screen-enter">
      <div class="screen-head device-head">
        <h1 class="screen-title truncate">{device?.name ?? 'Apple TV'}</h1>
        {status ? (
          <span class="screen-sub device-status truncate" data-live={status.live ? '' : undefined}>
            {status.text}
          </span>
        ) : null}
        {tv ? (
          <Pressable
            class="device-power"
            tone={tv.power === 'on' ? 'accent' : undefined}
            onPress={() => {
              appleTvCommand(tv.id, tv.power === 'on' ? 'power_off' : 'power_on');
              markActivity();
            }}
            ariaLabel={tv.power === 'on' ? `Turn off ${tv.name}` : `Turn on ${tv.name}`}
            ariaPressed={tv.power === 'on'}
          >
            <Icon name="power" size="1.35rem" />
          </Pressable>
        ) : null}
      </div>
      <Arrange
        layoutKey="apple-tv"
        label="Playback device"
        elements={[
          ...(switcher ? [{ id: 'apple-tv.switcher', label: 'Device switcher', render: () => switcher }] : []),
          { id: 'apple-tv.remote', label: 'Remote', fill: true, render: () => remote },
        ]}
        beforeMeasure={(container) =>
          tagFlow(container, { 'apple-tv.switcher': '.apple-tv-switcher', 'apple-tv.remote': '.screen-body' })
        }
        flow={
          <>
            {switcher}
            {remote}
          </>
        }
      />
    </div>
  );
}
