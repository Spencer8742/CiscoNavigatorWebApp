import { Icon } from '~/components/Icon.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import type { PlexCheckRow } from '@shared/protocol.ts';

/**
 * Two pieces Settings › Plex is built from, and Zuno's part of it
 * (PlexSettings.tsx, ZunoSettings.tsx): one cell of a choice, and the rows
 * a check came back with.
 */

/** One of several things to choose between: its name, and what choosing it has come to. */
export function SettingsChoice({ label, state, active, onPress, what = 'Plex room' }: {
  label: string;
  state: string;
  active: boolean;
  onPress: () => void;
  /** What is being chosen, for the key's spoken name. */
  what?: string;
}) {
  return (
    <Pressable
      class={active ? 'settings-page is-active' : 'settings-page'}
      onPress={onPress}
      ariaPressed={active}
      ariaLabel={`${what}: ${label}`}
    >
      <span class="truncate">{label}</span>
      <span class="settings-page-state">{state}</span>
    </Pressable>
  );
}

/** What a check said of one thing — the server, one player — a row for each question asked of it. */
export function CheckGroup({ name, rows }: { name: string; rows: PlexCheckRow[] }) {
  return (
    <div class="plex-check-group">
      <h3 class="plex-check-name">{name}</h3>
      <div class="rows">
        {rows.map((row) => (
          <div key={row.label} class="plex-check-row" data-ok={row.ok === null ? 'info' : row.ok ? 'yes' : 'no'}>
            <span class="plex-check-mark">
              <Icon name={row.ok === null ? 'minus' : row.ok ? 'check' : 'alert'} size="1.1rem" weight={2.2} />
            </span>
            <span class="plex-check-text">
              <span class="plex-check-label">{row.label}</span>
              <span class="plex-check-detail">{row.detail}</span>
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
