import { useState } from 'preact/hooks';
import { Pressable } from '~/components/Pressable.tsx';
import { SettingsSection as Section } from '~/components/SettingsSection.tsx';
import { Pairing } from '~/components/AppleTvRemote.tsx';
import { appleTvSetup, setPref } from '~/net/socket.ts';
import { config } from '~/config/index.ts';
import { appleTvsById } from '~/state/controls.ts';
import { prefs, showToast } from '~/state/ui.ts';
import type { AppleTvConfig } from '@shared/config.ts';
import { APPLE_TV_NAME_MAX, type AppleTvFound, type AppleTvState } from '@shared/protocol.ts';

/**
 * Settings › Devices: the house's Apple TVs, and the way to add one.
 *
 * Adding an Apple TV used to be three lines in dashboard.yaml, written at a
 * computer, with an address looked up on the Apple TV itself. Here the
 * server looks — the Apple TVs on its network announce themselves — and
 * adding one is choosing it and giving it the name of its room. Its PIN box
 * is drawn right under it, so one visit takes it from found to working.
 *
 * It is about the house, not this panel: an Apple TV added here is every
 * panel's, like one written in the file. Which of them a panel SHOWS is the
 * group below this one.
 *
 * One from dashboard.yaml is listed, and paired, here too, but it is the
 * file's: it has no Rename and no Remove.
 */
export function AppleTvSettings() {
  const listed = config.value.controls.appleTvs;
  const states = appleTvsById.value;

  return (
    <Section
      title="Apple TVs"
      help={
        <p>
          <strong>Find Apple TVs</strong> has the server look for Apple TVs on its network. Give
          the one you want the name of its room and press <strong>Add</strong>, then{' '}
          <strong>Pair</strong> it and type the PIN it shows. It is then on every panel: a tab on
          the Apple TV page, and somewhere Plex can play. Nothing is found unless the server is on
          the same network as the Apple TV (in Docker, on host networking); if yours is not
          listed, enter its address instead. An Apple TV written in <code>dashboard.yaml</code>{' '}
          is renamed or removed there.
        </p>
      }
    >
      {listed.length > 0 ? (
        <div class="panel-list" role="list">
          {listed.map((tv) => (
            <AppleTvRow key={tv.id} tv={tv} state={states.get(tv.id)} />
          ))}
        </div>
      ) : (
        <p class="settings-note is-first">No Apple TV yet.</p>
      )}
      <Finder />
    </Section>
  );
}

/** One Apple TV: what it is called, whether it answers, and — for one added here — its keys. */
function AppleTvRow({ tv, state }: { tv: AppleTvConfig; state: AppleTvState | undefined }) {
  const [mode, setMode] = useState<'idle' | 'rename' | 'remove'>('idle');
  const [name, setName] = useState(tv.name);
  const [busy, setBusy] = useState(false);
  const [pin, setPin] = useState('');
  const added = tv.added === true;

  const run = (request: Parameters<typeof appleTvSetup>[0], done: string): void => {
    setBusy(true);
    appleTvSetup(request)
      .then(() => {
        setMode('idle');
        showToast(done);
      })
      .catch((err: unknown) => showToast(err instanceof Error ? err.message : 'That did not work', 'error'))
      .finally(() => setBusy(false));
  };

  const trimmed = name.trim();
  const pairing =
    state !== undefined &&
    (!state.paired || state.pairing === 'pin' || state.pairing === 'starting' || state.pairing === 'error');

  return (
    <div class="atv-setting" role="listitem">
      <div class="panel-row">
        <span class="panel-row-dot" data-on={state?.reachable ? '' : undefined} />
        <span class="panel-row-text">
          <span class="panel-row-name truncate">{tv.name}</span>
          <span class="panel-row-sub truncate">{describe(tv, state)}</span>
        </span>
        {added && mode === 'idle' ? (
          <span class="atv-setting-keys">
            <Pressable
              class="panel-row-key is-quiet"
              onPress={() => {
                setName(tv.name);
                setMode('rename');
              }}
              ariaLabel={`Rename ${tv.name}`}
            >
              Rename
            </Pressable>
            <Pressable class="panel-row-key is-quiet" onPress={() => setMode('remove')} ariaLabel={`Remove ${tv.name}`}>
              Remove
            </Pressable>
          </span>
        ) : null}
        {added && mode === 'remove' ? (
          <span class="atv-setting-keys">
            <Pressable
              class="panel-row-key is-danger"
              disabled={busy}
              onPress={() => run({ op: 'remove', device: tv.id }, `${tv.name} removed`)}
              ariaLabel={`Yes, remove ${tv.name}`}
            >
              Remove it
            </Pressable>
            <Pressable class="panel-row-key is-quiet" onPress={() => setMode('idle')} ariaLabel="Keep it">
              Keep
            </Pressable>
          </span>
        ) : null}
      </div>

      {added && mode === 'rename' ? (
        <form
          class="panel-new atv-setting-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (trimmed && !busy) run({ op: 'rename', device: tv.id, name: trimmed }, `Renamed ${trimmed}`);
          }}
        >
          <NameField value={name} onInput={setName} label={`New name for ${tv.name}`} />
          <Pressable
            class="browse-go"
            disabled={!trimmed || busy || trimmed === tv.name}
            onPress={() => run({ op: 'rename', device: tv.id, name: trimmed }, `Renamed ${trimmed}`)}
            ariaLabel="Save the name"
          >
            Save
          </Pressable>
          <Pressable class="panel-row-key is-quiet" onPress={() => setMode('idle')} ariaLabel="Cancel renaming">
            Cancel
          </Pressable>
        </form>
      ) : null}

      {/* The same box the Apple TV's own page shows, so an Apple TV added a
          moment ago is paired without leaving Settings. */}
      {pairing && state ? <Pairing tv={state} pin={pin} setPin={setPin} /> : null}
    </div>
  );
}

/** What is known of an Apple TV, in a line. */
function describe(tv: AppleTvConfig, state: AppleTvState | undefined): string {
  const status =
    state === undefined
      ? 'Starting'
      : state.pairing === 'pin'
        ? 'Waiting for the PIN'
        : !state.paired
          ? state.reachable
            ? 'Found, not paired yet'
            : 'Not paired yet'
          : state.reachable
            ? 'Connected'
            : 'Not answering';
  return `${status} · ${tv.host}${tv.added ? '' : ' · from dashboard.yaml'}`;
}

/** The search, what it found, and the address box for one it did not. */
function Finder() {
  const [found, setFound] = useState<AppleTvFound[] | null>(null);
  const [searching, setSearching] = useState<'network' | 'address' | null>(null);
  /** What went wrong, and which of the two searches it belongs beside. */
  const [error, setError] = useState<{ text: string; at: 'network' | 'address' } | null>(null);
  const [host, setHost] = useState('');
  /** Whether the last search was of one address, which words the empty result. */
  const [asked, setAsked] = useState<string | null>(null);

  const search = (address?: string): void => {
    setSearching(address ? 'address' : 'network');
    setError(null);
    appleTvSetup(address ? { op: 'find', host: address } : { op: 'find' })
      .then((result) => {
        if (result.op !== 'find') return;
        setFound(result.found);
        setAsked(address ?? null);
      })
      // What an earlier search found stays: a mistyped address is no reason
      // to take the list away from somebody halfway down it.
      .catch((err: unknown) =>
        setError({
          text: err instanceof Error ? err.message : 'The search did not work',
          at: address ? 'address' : 'network',
        }),
      )
      .finally(() => setSearching(null));
  };

  // What is in the config now, not what the search said then: one added a
  // moment ago leaves the list of things to add.
  const hosts = new Map(config.value.controls.appleTvs.map((tv) => [tv.host, tv.name]));
  const fresh = (found ?? []).filter((tv) => !hosts.has(tv.address));
  const known = (found ?? []).filter((tv) => hosts.has(tv.address));
  const address = host.trim();

  return (
    <div class="atv-find">
      <div class="settings-actions">
        <Pressable
          class="settings-action is-urgent"
          disabled={searching !== null}
          onPress={() => search()}
          ariaLabel="Find Apple TVs on the network"
        >
          {searching === 'network' ? 'Looking on the network…' : found ? 'Look again' : 'Find Apple TVs'}
        </Pressable>
      </div>

      {error?.at === 'network' ? <p class="settings-note is-problem">{error.text}</p> : null}

      {found !== null && searching !== 'network' ? (
        <>
          {fresh.length > 0 ? (
            <p class="settings-note">
              {asked ? `Found at ${asked}.` : 'Found on the network.'} Give it the name of its room, then add it.
            </p>
          ) : null}
          {fresh.length > 0 ? (
            <div class="panel-list" role="list" aria-label="Apple TVs found">
              {fresh.map((tv) => (
                <FoundRow key={tv.address} tv={tv} />
              ))}
            </div>
          ) : (
            <p class="settings-note">
              {known.length > 0
                ? `Nothing new: ${known.map((tv) => hosts.get(tv.address)).join(', ')} ${known.length === 1 ? 'is' : 'are'} already here.`
                : asked
                  ? `No Apple TV answered at ${asked}. Check the address on the Apple TV, under Settings › Network.`
                  : 'No Apple TV answered. They are only found from the same network as the server; enter the address of yours below.'}
            </p>
          )}
          {fresh.length > 0 && known.length > 0 ? (
            <p class="settings-note">
              Already here: {known.map((tv) => hosts.get(tv.address)).join(', ')}.
            </p>
          ) : null}
        </>
      ) : null}

      <p class="settings-note">Not listed? Enter its address, from Settings › Network on the Apple TV.</p>
      <form
        class="panel-new atv-find-address"
        onSubmit={(event) => {
          event.preventDefault();
          if (address && searching === null) search(address);
        }}
      >
        <input
          class="browse-input"
          type="text"
          // No numeric keypad: in half the world's locales its only
          // separator is a comma, and a name has to be typeable too.
          value={host}
          placeholder="192.168.1.80"
          aria-label="Address of an Apple TV that was not found"
          autocomplete="off"
          autocorrect="off"
          autocapitalize="off"
          spellcheck={false}
          maxLength={253}
          onInput={(event) => setHost((event.target as HTMLInputElement).value)}
        />
        <Pressable
          class="browse-go"
          disabled={!address || searching !== null}
          onPress={() => search(address)}
          ariaLabel="Look for an Apple TV at this address"
        >
          {searching === 'address' ? 'Looking…' : 'Look at this address'}
        </Pressable>
      </form>
      {error?.at === 'address' ? <p class="settings-note is-problem">{error.text}</p> : null}
    </div>
  );
}

/** One Apple TV the search found: name it, add it. */
function FoundRow({ tv }: { tv: AppleTvFound }) {
  const [name, setName] = useState(tv.name);
  const [busy, setBusy] = useState(false);
  const trimmed = name.trim();

  const add = (): void => {
    if (!trimmed || busy) return;
    setBusy(true);
    appleTvSetup({ op: 'add', address: tv.address, name: trimmed })
      .then((result) => {
        showToast(`${trimmed} added. Pair it to finish.`);
        // A panel that was given a chosen few would not show the one it
        // just added, which reads as the add having failed.
        const chosen = prefs.value.shownDevices;
        if (result.op === 'add' && chosen !== null && !chosen.includes(result.device)) {
          setPref('shownDevices', [...chosen, result.device]);
        }
      })
      .catch((err: unknown) => {
        showToast(err instanceof Error ? err.message : 'It could not be added', 'error');
        setBusy(false);
      });
  };

  return (
    <div class="atv-setting" role="listitem">
      <div class="panel-row atv-found">
        <span class="panel-row-text">
          <span class="panel-row-name truncate">{tv.name}</span>
          <span class="panel-row-sub truncate">{[tv.model, tv.address].filter(Boolean).join(' · ')}</span>
        </span>
        <form
          class="panel-new atv-found-form"
          onSubmit={(event) => {
            event.preventDefault();
            add();
          }}
        >
          <NameField value={name} onInput={setName} label={`Name for the Apple TV at ${tv.address}`} />
          <Pressable class="browse-go" disabled={!trimmed || busy} onPress={add} ariaLabel={`Add ${trimmed || 'this Apple TV'}`}>
            {busy ? 'Adding…' : 'Add'}
          </Pressable>
        </form>
      </div>
    </div>
  );
}

function NameField({ value, onInput, label }: { value: string; onInput: (value: string) => void; label: string }) {
  return (
    <input
      class="browse-input"
      type="text"
      value={value}
      placeholder="Living Room"
      aria-label={label}
      autocomplete="off"
      autocapitalize="words"
      spellcheck={false}
      maxLength={APPLE_TV_NAME_MAX}
      onInput={(event) => onInput((event.target as HTMLInputElement).value)}
    />
  );
}
