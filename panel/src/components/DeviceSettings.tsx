import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import { Pressable } from '~/components/Pressable.tsx';
import { SettingsSection as Section } from '~/components/SettingsSection.tsx';
import { Pairing } from '~/components/AppleTvRemote.tsx';
import { deviceSetup, setPref } from '~/net/socket.ts';
import { config } from '~/config/index.ts';
import { appleTvsById, displaysById, keyLightsById, tvsById } from '~/state/controls.ts';
import { prefs, showToast } from '~/state/ui.ts';
import { DEVICE_NAME_MAX, type AddableDeviceKind, type DeviceFound } from '@shared/protocol.ts';

/**
 * Settings › Devices: the house's devices, and the way to add one.
 *
 * Adding a device used to be a few lines in dashboard.yaml, written at a
 * computer, with an address looked up on the device itself. Here the server
 * looks — most of them announce themselves on its network — and adding one
 * is choosing it and giving it a name. What it needs next (an Apple TV's
 * PIN, a television's "allow?") is asked for right under it, so one visit
 * takes it from found to working.
 *
 * It is about the house, not this panel: a device added here is every
 * panel's, like one written in the file.
 *
 * One from dashboard.yaml is listed here too, but it is the file's: it has
 * no Rename and no Remove.
 */

interface Kind {
  kind: AddableDeviceKind;
  /** Its list in `controls`. */
  list: 'appleTvs' | 'keylights' | 'tvs' | 'displays';
  title: string;
  /** "Apple TV", as in "No Apple TV answered". */
  one: string;
  /** The key that opens the search: "Add an Apple TV". */
  add: string;
  /** Whether the server can look for these, or only at an address. */
  network: boolean;
  /** A name to suggest in an empty name box. */
  room: string;
  /** Where its address is read, and what it needs to answer at it: whole sentences. */
  where: string;
  /** Said once it is added: what happens next. */
  next: string;
  help: ComponentChildren;
}

const FILE = (
  <>
    One written in <code>dashboard.yaml</code> is renamed or removed there.
  </>
);
const NETWORK =
  'Nothing is found unless the server is on the same network (in Docker, on host networking); enter the address instead.';
const KEYS = (
  <>
    Its keys are put on a page with <strong>Edit layout</strong>, in Chrome on a computer.
  </>
);

const KINDS: Kind[] = [
  {
    kind: 'appleTv',
    list: 'appleTvs',
    title: 'Apple TVs',
    one: 'Apple TV',
    add: 'Add an Apple TV',
    network: true,
    room: 'Living Room',
    where: 'Look under Settings › Network on the Apple TV.',
    next: 'Pair it to finish.',
    help: (
      <p>
        <strong>Add an Apple TV</strong> has the server look for Apple TVs on its network. Give the
        one you want the name of its room and press <strong>Add</strong>, then <strong>Pair</strong>{' '}
        it and type the PIN it shows. It is then on every panel: a tab on the Apple TV page, and
        somewhere Plex can play. {NETWORK} {FILE}
      </p>
    ),
  },
  {
    kind: 'tv',
    list: 'tvs',
    title: 'LG TVs',
    one: 'LG TV',
    add: 'Add an LG TV',
    network: true,
    room: 'Bedroom TV',
    where: 'The TV has to be on. Look in its network settings.',
    next: 'Accept the question on the TV with its remote.',
    help: (
      <p>
        <strong>Add an LG TV</strong> has the server look for LG webOS televisions that are on.
        Once one is added it asks, on its own screen, whether to allow the panel: accept with its
        remote (<strong>Pair</strong> asks again). Switching a TV on needs its MAC address, which
        the server reads when it finds the TV; where it could not, the row has a box to type it
        into. {KEYS} {NETWORK} {FILE}
      </p>
    ),
  },
  {
    kind: 'display',
    list: 'displays',
    title: 'Displays',
    one: 'Samsung display',
    add: 'Add a Samsung display',
    network: false,
    room: 'Wall Display',
    where: 'Network control (MDC) has to be on. Look in its network settings.',
    next: 'Put its keys on a page with Edit layout.',
    help: (
      <p>
        A Samsung display that takes network control (MDC) is added by its address; they do not
        announce themselves. One that asks for a PIN (Secure MDC) needs it in the server's{' '}
        <code>.env</code> as <code>MDC_PIN_</code> and the id on its row in capitals; the shared{' '}
        <code>MDC_PIN</code> is only ever sent to displays written in <code>dashboard.yaml</code>.{' '}
        {KEYS} Any other kind of display is set up in the file. {FILE}
      </p>
    ),
  },
  {
    kind: 'keylight',
    list: 'keylights',
    title: 'Key Lights',
    one: 'Key Light',
    add: 'Add a Key Light',
    network: true,
    room: 'Desk',
    where: 'Look in the Elgato Control Center app, or in your router.',
    next: 'It now follows every key that controls all the lights.',
    help: (
      <p>
        <strong>Add a Key Light</strong> has the server look for Elgato Key Lights on its network.
        A light added here follows every key and card that controls all the lights at once; a key
        of its own is put on a page with <strong>Edit layout</strong>, in Chrome on a computer.{' '}
        {NETWORK} {FILE}
      </p>
    ),
  },
];

/** What every kind's list entry has in common. */
interface Listed {
  id: string;
  name: string;
  host: string;
  added?: true;
  /** A television's; without it the set cannot be switched on. */
  mac?: string;
}

/** Every kind of device Settings can add, one group each. */
export function DeviceSettings() {
  return (
    <>
      {KINDS.map((spec) => (
        <DeviceGroup key={spec.kind} spec={spec} />
      ))}
    </>
  );
}

function DeviceGroup({ spec }: { spec: Kind }) {
  const listed: Listed[] = config.value.controls[spec.list];
  return (
    <Section title={spec.title} help={spec.help}>
      {listed.length > 0 ? (
        <div class="panel-list" role="list">
          {listed.map((device) => (
            <DeviceRow key={device.id} spec={spec} device={device} />
          ))}
        </div>
      ) : null}
      <Finder spec={spec} first={listed.length === 0} />
    </Section>
  );
}

/** Whether a device answers, and what is known of it, in a few words. */
function statusOf(kind: AddableDeviceKind, id: string): { on: boolean; text: string } {
  if (kind === 'appleTv') {
    const tv = appleTvsById.value.get(id);
    if (!tv) return { on: false, text: 'Starting' };
    const text =
      tv.pairing === 'pin'
        ? 'Waiting for the PIN'
        : !tv.paired
          ? tv.reachable
            ? 'Found, not paired yet'
            : 'Not paired yet'
          : tv.reachable
            ? 'Connected'
            : 'Not answering';
    return { on: tv.reachable, text };
  }
  if (kind === 'tv') {
    const tv = tvsById.value.get(id);
    if (!tv) return { on: false, text: 'Starting' };
    return {
      on: tv.power === true,
      text: !tv.paired ? 'Not paired yet' : tv.power ? 'On' : tv.power === false ? 'Off' : 'Not heard from yet',
    };
  }
  const state = kind === 'keylight' ? keyLightsById.value.get(id) : displaysById.value.get(id);
  if (!state) return { on: false, text: 'Starting' };
  if (!state.reachable) return { on: false, text: 'Not answering' };
  const lit = 'on' in state ? state.on : state.power;
  return { on: true, text: lit ? 'On' : lit === false ? (kind === 'keylight' ? 'Off' : 'Standby') : 'Connected' };
}

/** One device: what it is called, whether it answers, and — for one added here — its keys. */
function DeviceRow({ spec, device }: { spec: Kind; device: Listed }) {
  const { kind } = spec;
  const [mode, setMode] = useState<'idle' | 'rename' | 'remove'>('idle');
  const [name, setName] = useState(device.name);
  const [busy, setBusy] = useState(false);
  const [pin, setPin] = useState('');
  const added = device.added === true;

  const run = (request: Parameters<typeof deviceSetup>[0], done: string): void => {
    setBusy(true);
    deviceSetup(request)
      .then(() => {
        setMode('idle');
        showToast(done);
      })
      .catch((err: unknown) => showToast(err instanceof Error ? err.message : 'That did not work', 'error'))
      .finally(() => setBusy(false));
  };

  const trimmed = name.trim();
  const status = statusOf(kind, device.id);
  const appleTv = kind === 'appleTv' ? appleTvsById.value.get(device.id) : undefined;
  const pairing =
    appleTv !== undefined &&
    (!appleTv.paired || appleTv.pairing === 'pin' || appleTv.pairing === 'starting' || appleTv.pairing === 'error');
  const unpaired = kind === 'tv' && tvsById.value.get(device.id)?.paired === false;
  // What a key or a line in the file calls it, said only where the file does
  // not already say it.
  const detail = [status.text, device.host, added ? `id ${device.id}` : 'from dashboard.yaml'].filter(Boolean);

  return (
    <div class="atv-setting panel-list" role="listitem">
      <div class="panel-row">
        <span class="panel-row-dot" data-on={status.on ? '' : undefined} />
        <span class="panel-row-text">
          <span class="panel-row-name truncate">{device.name}</span>
          <span class="panel-row-sub truncate">{detail.join(' · ')}</span>
        </span>
        {mode === 'idle' && (added || unpaired) ? (
          <span class="atv-setting-keys">
            {unpaired ? (
              <Pressable
                class="panel-row-key is-quiet"
                disabled={busy}
                onPress={() => pairTv(device.id, device.name, setBusy)}
                ariaLabel={`Pair ${device.name}`}
              >
                Pair
              </Pressable>
            ) : null}
            {added ? (
              <>
                <Pressable
                  class="panel-row-key is-quiet"
                  onPress={() => {
                    setName(device.name);
                    setMode('rename');
                  }}
                  ariaLabel={`Rename ${device.name}`}
                >
                  Rename
                </Pressable>
                <Pressable
                  class="panel-row-key is-quiet"
                  onPress={() => setMode('remove')}
                  ariaLabel={`Remove ${device.name}`}
                >
                  Remove
                </Pressable>
              </>
            ) : null}
          </span>
        ) : null}
        {added && mode === 'remove' ? (
          <span class="atv-setting-keys">
            <Pressable
              class="panel-row-key is-danger"
              disabled={busy}
              onPress={() => run({ op: 'remove', kind, device: device.id }, `${device.name} removed`)}
              ariaLabel={`Yes, remove ${device.name}`}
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
          class="panel-new"
          onSubmit={(event) => {
            event.preventDefault();
            if (trimmed && !busy) run({ op: 'rename', kind, device: device.id, name: trimmed }, `Renamed ${trimmed}`);
          }}
        >
          <NameField value={name} onInput={setName} label={`New name for ${device.name}`} placeholder={spec.room} />
          <Pressable
            class="browse-go"
            disabled={!trimmed || busy || trimmed === device.name}
            onPress={() => run({ op: 'rename', kind, device: device.id, name: trimmed }, `Renamed ${trimmed}`)}
            ariaLabel="Save the name"
          >
            Save
          </Pressable>
          <Pressable class="panel-row-key is-quiet" onPress={() => setMode('idle')} ariaLabel="Cancel renaming">
            Cancel
          </Pressable>
        </form>
      ) : null}

      {kind === 'tv' && added && !device.mac ? <MacBox id={device.id} name={device.name} /> : null}

      {/* The same box the Apple TV's own page shows, so an Apple TV added a
          moment ago is paired without leaving Settings. */}
      {pairing && appleTv ? <Pairing tv={appleTv} pin={pin} setPin={setPin} /> : null}
    </div>
  );
}

/**
 * A television the server could not read the MAC address of: it can be
 * switched off, but only a packet sent to that address switches it on.
 */
function MacBox({ id, name }: { id: string; name: string }) {
  const [mac, setMac] = useState('');
  const [busy, setBusy] = useState(false);
  const typed = mac.trim();
  const save = (): void => {
    if (!typed || busy) return;
    setBusy(true);
    deviceSetup({ op: 'mac', kind: 'tv', device: id, mac: typed })
      .then(() => showToast(`${name} can now be switched on`))
      .catch((err: unknown) => showToast(err instanceof Error ? err.message : 'That did not work', 'error'))
      .finally(() => setBusy(false));
  };
  return (
    <>
      <p class="settings-note">
        It can be switched off but not on yet: the server could not read its MAC address. Enter it, from the TV's
        network settings.
      </p>
      <form
        class="panel-new"
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <input
          class="browse-input"
          type="text"
          value={mac}
          placeholder="a0:b1:c2:d3:e4:f5"
          aria-label={`MAC address of ${name}`}
          autocomplete="off"
          autocorrect="off"
          autocapitalize="off"
          spellcheck={false}
          maxLength={17}
          onInput={(event) => setMac((event.target as HTMLInputElement).value)}
        />
        <Pressable class="browse-go" disabled={!typed || busy} onPress={save} ariaLabel={`Save the MAC address of ${name}`}>
          Save
        </Pressable>
      </form>
    </>
  );
}

/**
 * Have a television put its "allow this?" on screen, and say what to do
 * about it. `told`: the person has just been told to accept it (it was added
 * a moment ago), so only a failure is worth a second message.
 */
function pairTv(id: string, name: string, setBusy?: (busy: boolean) => void, told = false): void {
  setBusy?.(true);
  deviceSetup({ op: 'pair', kind: 'tv', device: id })
    .then((result) => {
      if (result.op !== 'pair' || (told && result.waiting)) return;
      showToast(result.waiting ? `Accept the question on ${name} with its remote` : `${name} is paired`);
    })
    .catch((err: unknown) => showToast(err instanceof Error ? err.message : 'It could not be paired', 'error'))
    .finally(() => setBusy?.(false));
}

/** The key that starts a search, what the search found, and the address box. */
function Finder({ spec, first }: { spec: Kind; first: boolean }) {
  const { kind, one } = spec;
  const [open, setOpen] = useState(false);
  const [found, setFound] = useState<DeviceFound[] | null>(null);
  const [searching, setSearching] = useState<'network' | 'address' | null>(null);
  /** What went wrong, and which of the two searches it belongs beside. */
  const [error, setError] = useState<{ text: string; at: 'network' | 'address' } | null>(null);
  const [host, setHost] = useState('');
  /** Whether the last search was of one address, which words the empty result. */
  const [asked, setAsked] = useState<string | null>(null);

  const search = (address?: string): void => {
    setOpen(true);
    setSearching(address ? 'address' : 'network');
    setError(null);
    deviceSetup(address ? { op: 'find', kind, host: address } : { op: 'find', kind })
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
  const listed: Listed[] = config.value.controls[spec.list];
  const hosts = new Map(listed.map((device) => [device.host.replace(/:\d+$/, ''), device.name]));
  const fresh = (found ?? []).filter((device) => !hosts.has(device.address));
  const known = (found ?? []).filter((device) => hosts.has(device.address));
  const here = known.map((device) => hosts.get(device.address)).join(', ');
  const address = host.trim();

  /** Nothing left to add: fold away, so the new row is what is looked at. */
  const added = (): void => {
    if (fresh.length > 1) return;
    setOpen(false);
    setFound(null);
    setHost('');
  };

  if (!open) {
    return (
      <div class="settings-actions">
        <Pressable
          class={first ? 'settings-action is-urgent' : 'settings-action'}
          onPress={() => (spec.network ? search() : setOpen(true))}
          ariaLabel={spec.network ? `${spec.add}: look on the network` : spec.add}
        >
          {spec.add}
        </Pressable>
      </div>
    );
  }

  return (
    <div class="atv-find panel-list">
      {spec.network ? (
        <div class="settings-actions">
          <Pressable
            class="settings-action is-urgent"
            disabled={searching !== null}
            onPress={() => search()}
            ariaLabel={`Look for ${spec.title} on the network again`}
          >
            {searching === 'network' ? 'Looking on the network…' : 'Look again'}
          </Pressable>
        </div>
      ) : null}

      {error?.at === 'network' ? <p class="apple-tv-error">{error.text}</p> : null}

      {found !== null && searching !== 'network' ? (
        <>
          {fresh.length > 0 ? (
            <>
              <p class="settings-note">
                {asked ? `Found at ${asked}.` : 'Found on the network.'} Give it a name, then add it.
              </p>
              <div class="panel-list" role="list" aria-label={`${spec.title} found`}>
                {fresh.map((device) => (
                  <FoundRow key={device.address} spec={spec} device={device} onAdded={added} />
                ))}
              </div>
            </>
          ) : (
            <p class="settings-note">
              {known.length > 0
                ? `Nothing new: ${here} ${known.length === 1 ? 'is' : 'are'} already here.`
                : asked
                  ? `No ${one} answered at ${asked}. ${spec.where}`
                  : `No ${one} answered. They are only found from the same network as the server; enter the address of yours below.`}
            </p>
          )}
          {fresh.length > 0 && known.length > 0 ? <p class="settings-note">Already here: {here}.</p> : null}
        </>
      ) : null}

      <p class="settings-note">
        {spec.network ? 'Not listed? Enter its address. ' : 'Enter its address. '}
        {spec.where}
      </p>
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
          aria-label={`Address of the ${one}`}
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
          ariaLabel={`Look for the ${one} at this address`}
        >
          {searching === 'address' ? 'Looking…' : 'Look at this address'}
        </Pressable>
      </form>
      {error?.at === 'address' ? <p class="apple-tv-error">{error.text}</p> : null}
    </div>
  );
}

/** One device the search found: name it, add it. */
function FoundRow({ spec, device, onAdded }: { spec: Kind; device: DeviceFound; onAdded: () => void }) {
  const { kind } = spec;
  const [name, setName] = useState(device.name);
  const [busy, setBusy] = useState(false);
  const trimmed = name.trim();

  const add = (): void => {
    if (!trimmed || busy) return;
    setBusy(true);
    deviceSetup({ op: 'add', kind, address: device.address, name: trimmed })
      .then((result) => {
        if (result.op !== 'add') return;
        showToast(`${trimmed} added. ${spec.next}`);
        // A panel that was given a chosen few would not show the Apple TV it
        // just added, which reads as the add having failed.
        const chosen = prefs.value.shownDevices;
        if (kind === 'appleTv' && chosen !== null && !chosen.includes(result.device)) {
          setPref('shownDevices', [...chosen, result.device]);
        }
        // The person adding a television is in front of it: the one moment
        // its "allow this?" is wanted on screen.
        if (kind === 'tv') pairTv(result.device, trimmed, undefined, true);
        onAdded();
      })
      .catch((err: unknown) => {
        showToast(err instanceof Error ? err.message : 'It could not be added', 'error');
        setBusy(false);
      });
  };

  return (
    <div class="atv-setting panel-list" role="listitem">
      <div class="panel-row">
        <span class="panel-row-text">
          <span class="panel-row-name truncate">{device.name}</span>
          <span class="panel-row-sub truncate">{[device.model, device.address].filter(Boolean).join(' · ')}</span>
        </span>
        <form
          class="panel-new atv-found-form"
          onSubmit={(event) => {
            event.preventDefault();
            add();
          }}
        >
          <NameField
            value={name}
            onInput={setName}
            label={`Name for the ${spec.one} at ${device.address}`}
            placeholder={spec.room}
          />
          <Pressable
            class="browse-go"
            disabled={!trimmed || busy}
            onPress={add}
            ariaLabel={`Add ${trimmed || `this ${spec.one}`}`}
          >
            {busy ? 'Adding…' : 'Add'}
          </Pressable>
        </form>
      </div>
    </div>
  );
}

function NameField({
  value,
  onInput,
  label,
  placeholder,
}: {
  value: string;
  onInput: (value: string) => void;
  label: string;
  placeholder: string;
}) {
  return (
    <input
      class="browse-input"
      type="text"
      value={value}
      placeholder={placeholder}
      aria-label={label}
      autocomplete="off"
      autocapitalize="words"
      spellcheck={false}
      maxLength={DEVICE_NAME_MAX}
      onInput={(event) => onInput((event.target as HTMLInputElement).value)}
    />
  );
}
