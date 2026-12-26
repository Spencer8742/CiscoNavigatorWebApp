import { useEffect, useState } from 'preact/hooks';
import { PANEL_ID_PATTERN, type PanelSummary } from '@shared/protocol.ts';
import { Pressable } from '~/components/Pressable.tsx';
import { SettingsSection as Section } from '~/components/SettingsSection.tsx';
import { getPanelId, getToken, isSetup, openSetup, panelUrl } from '~/net/auth.ts';
import { watchPanels } from '~/net/socket.ts';
import { panelLabel, panelList, setupChanges } from '~/state/setup.ts';
import { health, showToast, socketState } from '~/state/ui.ts';

/**
 * Settings › Panels: every panel there is, and the way in to set one up
 * from this browser. See "Setting a panel up from somewhere else" in
 * shared/protocol.ts.
 *
 * Offered in a browser and never on a RoomOS device: choosing a panel here
 * loads this page again as that panel's setup, and a Navigator sent there
 * would stop being the panel it is until it was next restarted.
 */
export function PanelSettings() {
  const connected = socketState.value === 'connected';
  // Once: the socket asks again by itself each time it reconnects.
  useEffect(() => watchPanels(), []);

  const current = isSetup() ? getPanelId() : undefined;
  const listed = panelList.value;
  const shared = listed?.find((panel) => panel.id === null);
  let named = (listed ?? []).filter((panel) => panel.id !== null);
  // A panel being set up before it has ever connected or been saved is not
  // in the backend's list yet, and is still the one this browser is on.
  if (listed && typeof current === 'string' && !named.some((panel) => panel.id === current)) {
    named = [...named, { id: current, online: 0, stored: false, about: null }].sort((a, b) =>
      (a.id ?? '').localeCompare(b.id ?? ''),
    );
  }

  const open = (id: string | null) => {
    if (setupChanges.peek() > 0) showToast('Save or discard your changes first', 'error');
    else openSetup(id);
  };

  return (
    <>
      <Section
        title="Panels"
        help={
          <>
            <p>
              Set a panel up from here instead of at the panel. Choose one, change what you like,
              and press <strong>Save to panel</strong>: the server keeps the settings and the panel
              takes them at once, or the next time it starts.
            </p>
            <p>
              A panel is told apart by the name at the end of its address —{' '}
              <code>?panel=living-room</code>. Panels with no name all use the shared settings, so
              give each one a name to set it up on its own.
            </p>
          </>
        }
      >
        {listed === null ? (
          <p class="settings-note">{connected ? 'Asking the server…' : 'Not connected to the server.'}</p>
        ) : (
          <div class="panel-list" role="list">
            {named.map((panel) => (
              <PanelRow key={panel.id} panel={panel} current={current === panel.id} onOpen={open} />
            ))}
            {shared ? <PanelRow panel={shared} current={current === null} onOpen={open} /> : null}
          </div>
        )}
      </Section>

      <NewPanel taken={named.map((panel) => panel.id ?? '')} onOpen={open} />
    </>
  );
}

function PanelRow({
  panel,
  current,
  onOpen,
}: {
  panel: PanelSummary;
  current: boolean;
  onOpen: (id: string | null) => void;
}) {
  const name = panelLabel(panel.id);
  return (
    <div class={current ? 'panel-row is-current' : 'panel-row'} role="listitem">
      <span class="panel-row-dot" data-on={panel.online > 0 ? '' : undefined} />
      <span class="panel-row-text">
        <span class="panel-row-name truncate">{name}</span>
        <span class="panel-row-sub truncate">{describe(panel)}</span>
      </span>
      {panel.id !== null ? <CopyAddress id={panel.id} name={name} /> : null}
      <Pressable
        class={current ? 'panel-row-key is-current' : 'panel-row-key'}
        onPress={() => onOpen(panel.id)}
        disabled={current}
        ariaLabel={current ? `Setting up ${name}` : `Set up ${name}`}
      >
        {current ? 'Setting up' : 'Set up'}
      </Pressable>
    </div>
  );
}

/** What is known of a panel, in a line. */
function describe(panel: PanelSummary): string {
  if (panel.id === null) {
    const unnamed =
      panel.online === 0
        ? ''
        : panel.online === 1
          ? ' · 1 panel without a name is connected'
          : ` · ${panel.online} panels without a name are connected`;
    return `What a panel uses until it has a setting of its own${unnamed}`;
  }
  if (panel.online === 0) {
    return panel.stored ? 'Not connected' : 'New — nothing saved for it yet';
  }
  const about = panel.about;
  const parts = [panel.online === 1 ? 'On now' : `On now in ${panel.online} places`];
  if (about) {
    parts.push(about.device === 'navigator' ? 'Room Navigator' : about.device === 'roomos' ? (about.model ?? 'RoomOS device') : 'Browser');
    if (about.width > 0 && about.height > 0) parts.push(`${about.width} × ${about.height}`);
    const backend = health.value?.version;
    if (about.version && backend && about.version !== backend) parts.push('needs a reload for the new version');
  }
  return parts.join(' · ');
}

/**
 * Copy the address that makes a device this panel.
 *
 * Copied rather than shown: it carries the access token, which has no
 * business sitting on a screen, and nobody types an address this long.
 */
function CopyAddress({ id, name }: { id: string; name: string }) {
  return (
    <Pressable
      class="panel-row-key is-quiet"
      onPress={() => {
        void copyText(panelUrl(window.location.href, getToken(), id)).then((done) => {
          showToast(done ? `Address for ${name} copied` : 'This browser would not copy it', done ? 'info' : 'error');
        });
      }}
      ariaLabel={`Copy the address for ${name}`}
    >
      Copy address
    </Pressable>
  );
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* refused: try the older way below */
  }
  // A server reached over plain http on the home network has no Clipboard
  // API at all, and that is where most of these are.
  try {
    const field = document.createElement('textarea');
    field.value = text;
    field.setAttribute('readonly', '');
    field.style.position = 'fixed';
    field.style.opacity = '0';
    document.body.appendChild(field);
    field.select();
    const done = document.execCommand('copy');
    field.remove();
    return done;
  } catch {
    return false;
  }
}

/** A panel that does not exist yet: named here, set up, and given its address afterwards. */
function NewPanel({ taken, onOpen }: { taken: string[]; onOpen: (id: string | null) => void }) {
  const [text, setText] = useState('');
  // What somebody types is a name; what a panel has is an id. "Living Room"
  // is taken as `living-room` rather than refused.
  const id = text.trim().toLowerCase().replace(/[\s_]+/g, '-');
  const valid = PANEL_ID_PATTERN.test(id);
  const exists = taken.includes(id);
  const submit = () => {
    if (valid) onOpen(id);
  };

  return (
    <Section
      title="Add a panel"
      help={
        <p>
          Name it, set it up, then press <strong>Copy address</strong> beside it in the list and
          put that address into the device — for a Room Navigator, as its web app address in
          Control Hub or the device's own web page. Letters, numbers and dashes, up to 32.
        </p>
      }
    >
      <form
        class="panel-new"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <input
          class="browse-input"
          type="text"
          value={text}
          placeholder="living-room"
          aria-label="Name for the new panel"
          autocomplete="off"
          autocorrect="off"
          autocapitalize="off"
          spellcheck={false}
          maxLength={32}
          onInput={(event) => setText((event.target as HTMLInputElement).value)}
        />
        <Pressable class="browse-go" onPress={submit} disabled={!valid} ariaLabel="Set up the new panel">
          {exists ? 'Set up' : 'Add and set up'}
        </Pressable>
      </form>
      {text.trim() && !valid ? (
        <p class="settings-note">Use letters, numbers and dashes only, starting with a letter or number.</p>
      ) : null}
    </Section>
  );
}
