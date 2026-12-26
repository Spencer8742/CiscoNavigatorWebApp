import { useRef, useState } from 'preact/hooks';
import { Icon } from '~/components/Icon.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { Slider } from '~/components/Slider.tsx';
import type { SpeakerInfo } from '~/state/selectors.ts';
import * as act from '~/state/actions.ts';
import { groupLevel } from '@shared/volume.ts';

/**
 * One volume for a group of speakers, and each speaker's own beside it.
 *
 * A group has no volume of its own. The slider for "everyone" shows the mean
 * of the speakers and, when moved, moves each of them so the balance between
 * them survives (see shared/volume.ts). The Media screen, the group sheet and
 * the speaker settings all draw that slider, so the arithmetic lives here
 * once and they cannot disagree about what a group's volume is.
 */

/** The speakers a volume control for `player` should move: its group, or itself. */
export function volumeMembers(player: SpeakerInfo, all: readonly SpeakerInfo[]): SpeakerInfo[] {
  if (player.members.length < 2) return [player];
  const members: SpeakerInfo[] = [];
  for (const id of player.members) {
    const speaker = all.find((s) => s.id === id);
    // A speaker that has not reported a volume has no slider to draw.
    if (speaker && speaker.volume !== null) members.push(speaker);
  }
  return members.length > 0 ? members : [player];
}

export interface GroupVolumeState {
  /** The group as a whole, 0–100. */
  level: number;
  /** True when every speaker in it is muted. */
  muted: boolean;
  /**
   * Each speaker's level WHILE the group slider is being dragged, by id.
   *
   * The speakers report their volume back as it changes, a beat behind the
   * finger, so sliders drawn from those reports would shiver during a drag.
   * These are the levels just asked for, which is where they are going.
   */
  live: Record<string, number> | null;
  onChange: (level: number, final: boolean) => void;
  toggleMute: () => void;
}

export function useGroupVolume(members: readonly SpeakerInfo[]): GroupVolumeState {
  /** Where every speaker stood when this drag began. Null between drags. */
  const from = useRef<{ id: string; volume: number }[] | null>(null);
  const [live, setLive] = useState<Record<string, number> | null>(null);

  const muted = members.length > 0 && members.every((s) => s.muted);

  return {
    level: groupLevel(members.map((s) => s.volume ?? 0)),
    muted,
    live,

    onChange(level, final) {
      const start = (from.current ??= members.map((s) => ({ id: s.id, volume: s.volume ?? 0 })));
      const targets = act.setGroupLevels(start, level, final);

      if (final) {
        from.current = null;
        setLive(null);
        return;
      }
      const next: Record<string, number> = {};
      start.forEach((member, i) => (next[member.id] = targets[i] ?? level));
      setLive(next);
    },

    toggleMute() {
      act.setGroupMuted(
        members.map((s) => s.id),
        !muted,
      );
    },
  };
}

/**
 * The mute key sits level with the TRACK, not with the name above it: the
 * slider carries its label on top, so centring would lift the key off the bar
 * it belongs to.
 */
export const ROW = { alignItems: 'flex-end' };

/** One speaker's own volume and mute, inside a group. */
export function MemberVolume({ speaker, level }: { speaker: SpeakerInfo; level?: number }) {
  const shown = speaker.muted ? 0 : (level ?? speaker.volume ?? 0);

  return (
    <div class="tone-row" style={ROW}>
      <Pressable
        class="queue-more p-sm"
        onPress={() => act.setMuted(speaker.id, !speaker.muted)}
        ariaPressed={speaker.muted}
        ariaLabel={speaker.muted ? `Unmute ${speaker.name}` : `Mute ${speaker.name}`}
      >
        <Icon name={speaker.muted ? 'mute' : 'volume'} size="1.3rem" />
      </Pressable>
      <Slider
        value={shown}
        ariaLabel={`${speaker.name} volume`}
        icon={<span class="truncate">{speaker.name}</span>}
        readout={`${shown}%`}
        onChange={(v, final) => act.setVolume(speaker.id, v, final)}
      />
    </div>
  );
}
