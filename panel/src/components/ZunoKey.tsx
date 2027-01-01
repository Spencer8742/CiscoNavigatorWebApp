import { Icon } from '~/components/Icon.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { zunoBusy } from '~/components/zunoPage.ts';

/**
 * A key of the Zuno page that sends something to the television.
 *
 * It says it is waiting while its own request is out, and cannot be pressed
 * while any other key's is (`zunoBusy`): a link may wait on an Apple TV
 * that has to be woken first, and a key that seems to have done nothing is
 * a key that gets pressed again.
 */
export function ZunoKey({ id, icon, label, note, primary = false, disabled = false, onPress }: {
  /** Its name in `zunoBusy` (`zunoKeyName`): what `zunoAsk` is called with when it is pressed. */
  id: string;
  icon: string;
  label: string;
  /** The second line: where it goes, or what it needs first. */
  note?: string;
  primary?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const busy = zunoBusy.value;
  return (
    <Pressable
      class={primary ? 'play-option is-primary' : 'play-option'}
      onPress={onPress}
      disabled={disabled || (busy !== null && busy !== id)}
      ariaLabel={label}
    >
      {busy === id ? <span class="spinner plex-spinner" /> : <Icon name={icon} size="1.3rem" />}
      <span class="plex-target">
        <span class="truncate">{label}</span>
        {busy === id ? <small class="truncate">Sending…</small> : note ? <small class="truncate">{note}</small> : null}
      </span>
    </Pressable>
  );
}
