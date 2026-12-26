import { useEffect } from 'preact/hooks';
import { Icon } from '~/components/Icon.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { getPanelId, openSetup } from '~/net/auth.ts';
import { discardSetup, saveSetup, watchPanels } from '~/net/socket.ts';
import { panelLabel, panelList, setupChanges, setupSaving } from '~/state/setup.ts';
import { showToast, socketState } from '~/state/ui.ts';
import { showPanels } from '~/screens/Settings.tsx';

/**
 * The strip across the top of a browser that is setting a panel up.
 *
 * It says whose settings these are — the screen below is drawn exactly as
 * that panel draws it, so nothing else on it does — and it holds Save,
 * because nothing chosen below reaches the panel until Save is pressed.
 *
 * Drawn outside the app (see main.tsx), so the panel's screen under it is
 * the panel's screen and not one with a row taken out of it.
 */
export function SetupBar() {
  const id = getPanelId();
  const changes = setupChanges.value;
  const saving = setupSaving.value;
  const connected = socketState.value === 'connected';

  // Once: the socket asks again by itself each time it reconnects.
  useEffect(() => watchPanels(), []);

  // Closing the tab with a draft would lose it without a word.
  useEffect(() => {
    if (changes === 0) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [changes > 0]);

  const entry = panelList.value?.find((panel) => panel.id === id);
  const state: { says: string; tone: 'ok' | 'warn' | 'idle' } = !connected
    ? { says: 'This browser is not connected to the server', tone: 'warn' }
    : id === null
      ? { says: 'What every panel uses until it is given a setting of its own', tone: 'idle' }
      : entry && entry.online > 0
        ? { says: 'On now — it changes as soon as you save', tone: 'ok' }
        : { says: 'Not connected — it will have these when it next starts', tone: 'idle' };

  const leave = (go: () => void) => {
    if (changes > 0) showToast('Save or discard your changes first', 'error');
    else go();
  };

  return (
    <div class="setup-bar" role="region" aria-label="Panel setup">
      <span class="setup-bar-icon">
        <Icon name="settings" size="18px" weight={1.8} />
      </span>
      <span class="setup-bar-who">
        <span class="setup-bar-kicker">Setting up</span>
        <strong class="setup-bar-name">{panelLabel(id)}</strong>
      </span>
      <span class="setup-bar-state" data-tone={state.tone}>
        {state.says}
      </span>

      <span class="setup-bar-gap" />

      <span class="setup-bar-count" aria-live="polite">
        {saving ? 'Saving…' : changes === 0 ? 'Nothing to save' : changes === 1 ? '1 change not saved' : `${changes} changes not saved`}
      </span>
      <Pressable
        class="setup-bar-key"
        onPress={discardSetup}
        disabled={changes === 0 || saving}
        ariaLabel="Discard changes"
      >
        Discard
      </Pressable>
      <Pressable
        class="setup-bar-key is-primary"
        onPress={() => void saveSetup()}
        disabled={changes === 0 || saving}
        ariaLabel={id === null ? 'Save shared settings' : `Save to ${panelLabel(id)}`}
      >
        {id === null ? 'Save' : 'Save to panel'}
      </Pressable>
      <span class="setup-bar-rule" />
      <Pressable class="setup-bar-key" onPress={() => showPanels()} ariaLabel="All panels">
        Panels
      </Pressable>
      <Pressable class="setup-bar-key" onPress={() => leave(() => openSetup(undefined))} ariaLabel="Finish setting up">
        Done
      </Pressable>
    </div>
  );
}
