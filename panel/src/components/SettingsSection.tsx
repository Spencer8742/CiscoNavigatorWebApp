import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { Icon } from '~/components/Icon.tsx';
import { Pressable } from '~/components/Pressable.tsx';

/**
 * One group of settings: a heading, the controls, and what they mean.
 *
 * What they mean is behind the key at the end of the heading rather than
 * under the controls. Every group used to carry its paragraph in the open,
 * and the paragraphs were most of the screen: twenty of them made Settings
 * ten screens long, read once by the person who set the panel up and scrolled
 * past by everybody since. A switch says what it is; the paragraph is for the
 * day somebody wonders what it does, and that is one press away.
 *
 * `children` that must always be read — the way back into a hidden Settings,
 * say — go in as ordinary content, not as `help`.
 */
export function SettingsSection({
  title,
  help,
  children,
}: {
  title: string;
  /** The explanation, shown when its key is pressed. No key without one. */
  help?: ComponentChildren;
  children?: ComponentChildren;
}) {
  const [open, setOpen] = useState(false);
  // The last group of a part opens its explanation under the fold, where a
  // key that seemed to do nothing would be pressed again and close it.
  const note = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) note.current?.scrollIntoView({ block: 'nearest' });
  }, [open]);
  return (
    <section class="settings-section">
      <div class="settings-head">
        <h2 class="section-title">{title}</h2>
        {help ? (
          <Pressable
            class={open ? 'settings-help is-open' : 'settings-help'}
            onPress={() => setOpen(!open)}
            ariaPressed={open}
            ariaLabel={`About ${title}`}
          >
            <Icon name="info" size="1.25rem" weight={1.8} />
          </Pressable>
        ) : null}
      </div>
      {children}
      {help && open ? <div ref={note} class="settings-note is-help">{help}</div> : null}
    </section>
  );
}
