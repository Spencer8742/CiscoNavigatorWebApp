import { signal } from '@preact/signals';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { hasIcon, Icon } from '~/components/Icon.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { SettingsSection as Section } from '~/components/SettingsSection.tsx';
import { config, rooms, roomsById } from '~/config/index.ts';
import { describe } from '~/domains/registry.ts';
import { roomEdit } from '~/net/socket.ts';
import { entity } from '~/state/entities.ts';
import {
  CHOICE_KINDS,
  ROOM_ICONS,
  areaFor,
  areasOf,
  changed,
  draftOf,
  editOf,
  iconFor,
  moved,
  offer,
  problemWith,
  startFrom,
  withEntity,
  withEntityName,
  withoutEntity,
  type RoomEditDraft,
} from '~/state/room-edit.ts';
import { nameWords, partsLine, partsOf } from '~/state/room-plan.ts';
import { prefs, showToast } from '~/state/ui.ts';
import type { EntityRef } from '@shared/config.ts';
import { ROOM_LIMITS, type RoomEntityChoice } from '@shared/protocol.ts';

/**
 * Settings › Rooms: the house's rooms, and the way to add, change and remove
 * them.
 *
 * A room used to be a block of dashboard.yaml: an id, a name, an icon and a
 * list of entity ids looked up in Home Assistant and typed out. Here it is a
 * name, an icon chosen from a row of them, and things picked from a list the
 * server reads out of Home Assistant — with the ones that are plainly this
 * room's (same name, same area) at the top of it.
 *
 * Every room can be changed, the file's own included. The file is never
 * written to: what is changed here is kept beside it, and a room edited in
 * the file afterwards is the file's again (server/src/config/rooms.ts).
 *
 * It is about the house, not this panel: a room saved here is on every
 * panel at once, like one written in the file. So unlike the rest of
 * Settings it does not wait for "Save to panel" when a panel is being set
 * up from elsewhere.
 *
 * The one thing that cannot be added here is a way in: a lock, a garage
 * door, a gate. Those are on the dashboard when dashboard.yaml says so, and
 * the list simply does not offer them.
 */

/** Which room's editor is open — `room: null` for a new one — or null while it is closed. */
export const roomEditing = signal<{ room: string | null } | null>(null);

export function openRoomEditor(room: string | null): void {
  roomEditing.value = { room };
}

function failed(err: unknown): void {
  showToast(err instanceof Error ? err.message : 'That did not work', 'error');
}

/* ── The part of Settings ─────────────────────────────────────────────── */

export function RoomsSettings() {
  const list = rooms.value;
  const edited = config.value.roomsEdited === true;
  const [busy, setBusy] = useState(false);
  const [resetting, setResetting] = useState(false);

  const run = (request: Parameters<typeof roomEdit>[0], done?: string): void => {
    setBusy(true);
    roomEdit(request)
      .then(() => {
        if (done) showToast(done);
      })
      .catch(failed)
      .finally(() => setBusy(false));
  };

  return (
    <Section
      title="Rooms"
      help={
        <>
          <p>
            A room is a name, an icon and the things in it. <strong>Add a room</strong> or press{' '}
            <strong>Edit</strong> on one, choose its things from what Home Assistant has, and save: it
            is then on every panel, on the Rooms page and as a room a panel can be given in Room mode.
          </p>
          <p>
            <code>dashboard.yaml</code> is not written to. What is changed here is kept beside it, and
            a room you later edit in the file is the file's again. Locks, garage doors and gates are
            the one thing added only in the file.
          </p>
        </>
      }
    >
      {list.length > 0 ? (
        <div class="panel-list" role="list">
          {list.map((room, index) => (
            <div key={room.id} class="panel-row room-edit-row" role="listitem">
              <span class="room-edit-row-icon">
                <Icon name={hasIcon(room.icon) ? room.icon : 'rooms'} size="1.35rem" weight={1.7} />
              </span>
              <span class="panel-row-text">
                <span class="panel-row-name truncate">{room.name}</span>
                <span class="panel-row-sub truncate">{partsLine(partsOf(room))}</span>
              </span>
              <span class="atv-setting-keys">
                <Pressable
                  class="panel-row-key is-quiet room-edit-move"
                  disabled={busy || index === 0}
                  onPress={() => run({ op: 'order', rooms: moved(list, index, -1).map((r) => r.id) })}
                  ariaLabel={`Move ${room.name} up`}
                >
                  <Icon name="chevronUp" size="1.1rem" weight={2.2} />
                </Pressable>
                <Pressable
                  class="panel-row-key is-quiet room-edit-move"
                  disabled={busy || index === list.length - 1}
                  onPress={() => run({ op: 'order', rooms: moved(list, index, 1).map((r) => r.id) })}
                  ariaLabel={`Move ${room.name} down`}
                >
                  <Icon name="chevronDown" size="1.1rem" weight={2.2} />
                </Pressable>
                <Pressable class="panel-row-key" onPress={() => openRoomEditor(room.id)} ariaLabel={`Edit ${room.name}`}>
                  Edit
                </Pressable>
              </span>
            </div>
          ))}
        </div>
      ) : (
        <p class="settings-note">There are no rooms yet. Add the first one here.</p>
      )}

      <div class="settings-actions">
        <Pressable
          class={list.length === 0 ? 'settings-action is-urgent' : 'settings-action'}
          disabled={list.length >= ROOM_LIMITS.rooms}
          onPress={() => openRoomEditor(null)}
          ariaLabel="Add a room"
        >
          Add a room
        </Pressable>
      </div>

      {edited ? (
        <div class="settings-note room-edit-reset">
          <span>
            These are not exactly the rooms in <code>dashboard.yaml</code>: some were added, changed,
            moved or removed here.
          </span>
          {resetting ? (
            <span class="atv-setting-keys">
              <Pressable
                class="panel-row-key is-danger"
                disabled={busy}
                onPress={() => {
                  setResetting(false);
                  run({ op: 'reset' }, 'The rooms are as dashboard.yaml has them');
                }}
                ariaLabel="Yes, put the rooms back as dashboard.yaml has them"
              >
                Put them back
              </Pressable>
              <Pressable class="panel-row-key is-quiet" onPress={() => setResetting(false)} ariaLabel="Keep the rooms as they are">
                Keep
              </Pressable>
            </span>
          ) : (
            <Pressable
              class="panel-row-key is-quiet"
              onPress={() => setResetting(true)}
              ariaLabel="Put the rooms back as dashboard.yaml has them"
            >
              Undo all of it
            </Pressable>
          )}
        </div>
      ) : null}
    </Section>
  );
}

/* ── The editor ───────────────────────────────────────────────────────── */

/**
 * One room, in place of the whole Settings screen while it is open: the room
 * on the left and what could go in it on the right, so that adding a dozen
 * things is a dozen presses with the room filling up beside them.
 *
 * Nothing is sent until Save. The room is a draft held here; Cancel, or
 * leaving Settings, leaves the house exactly as it was.
 */
export function RoomEditor() {
  const id = roomEditing.value?.room ?? null;
  const room = id === null ? null : (roomsById.value.get(id) ?? null);

  const [draft, setDraft] = useState<RoomEditDraft>(() => draftOf(room));
  /** What Home Assistant has, once the server has said; null until then. */
  const [choices, setChoices] = useState<RoomEntityChoice[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<string | null>(null);
  const [area, setArea] = useState<string | null>(null);
  /** A new room's icon follows its name until one is chosen by hand. */
  const [iconChosen, setIconChosen] = useState(room !== null);
  const [busy, setBusy] = useState(false);
  /** What the keys at the bottom are asking, when it is not simply Save. */
  const [asking, setAsking] = useState<'discard' | 'remove' | null>(null);

  const close = (): void => {
    roomEditing.value = null;
  };

  // Leaving Settings part-way through is Cancel, as it is for the room-mode
  // setup: a draft left behind would reopen days later, half remembered.
  useEffect(() => close, []);

  const load = (): void => {
    setLoadError(null);
    roomEdit({ op: 'entities' })
      .then((result) => {
        if (result.op === 'entities') setChoices(result.entities);
      })
      .catch((err: unknown) => setLoadError(err instanceof Error ? err.message : 'The list could not be read'));
  };
  useEffect(load, []);

  // Removed from another panel while this one had it open. Not while this
  // one is the panel removing it: that has its own word to say, below.
  const gone = id !== null && room === null;
  useEffect(() => {
    if (!gone || busy) return;
    showToast('That room has been removed');
    close();
  }, [gone, busy]);

  const byId = useMemo(() => new Map((choices ?? []).map((choice) => [choice.entity, choice])), [choices]);
  const offered = useMemo(
    () => offer(choices ?? [], draft, { query, kind, area }),
    [choices, draft, query, kind, area],
  );
  const areas = useMemo(() => areasOf(choices ?? []), [choices]);
  const ownArea = useMemo(() => areaFor(draft.name, choices ?? []), [choices, draft.name]);

  if (gone) return null;

  const dirty = changed(room, draft);
  // A new room with nothing in it yet is nothing to lose.
  const unsaved = room !== null ? dirty : draft.name.trim() !== '' || draft.entities.length > 0;
  const problem = problemWith(draft);
  const full = draft.entities.length >= ROOM_LIMITS.entities;
  const title = room ? room.name : draft.name.trim() || 'New room';

  const setName = (name: string): void =>
    setDraft((current) => ({ ...current, name, icon: iconChosen ? current.icon : iconFor(name) }));

  const save = (): void => {
    if (problem !== null || busy) return;
    setBusy(true);
    const edit = editOf(draft);
    roomEdit({ op: 'save', room: id, edit })
      .then(() => {
        showToast(id === null ? `${edit.name} added. It is on every panel.` : `${edit.name} saved`);
        close();
      })
      .catch((err: unknown) => {
        failed(err);
        setBusy(false);
      });
  };

  const remove = (): void => {
    if (id === null || busy) return;
    setBusy(true);
    roomEdit({ op: 'remove', room: id })
      .then(() => {
        showToast(`${room?.name ?? 'The room'} removed`);
        close();
      })
      .catch((err: unknown) => {
        failed(err);
        setBusy(false);
      });
  };

  // Areas that are not rooms yet: the ones worth starting a room from.
  const taken = new Set(rooms.value.map((existing) => nameWords(existing.name).join(' ')));
  const starts =
    id === null && draft.entities.length === 0
      ? areas.filter((entry) => !taken.has(nameWords(entry.area).join(' ')) && startFrom(entry.area, choices ?? []).length > 0)
      : [];

  const choiceRow = (choice: RoomEntityChoice) => (
    <Pressable
      key={choice.entity}
      as="div"
      class="panel-row room-edit-choice"
      disabled={full}
      ariaLabel={`Add ${choice.name}`}
      onPress={() => setDraft((current) => withEntity(current, choice.entity))}
    >
      <span class="room-edit-row-icon">
        <Icon name={describe(null, choice.entity).icon} size="1.25rem" weight={1.7} />
      </span>
      <span class="panel-row-text">
        <span class="panel-row-name truncate">{choice.name}</span>
        <span class="panel-row-sub truncate">{[choice.area, choice.entity].filter(Boolean).join(' · ')}</span>
      </span>
      <span class="room-edit-add">
        <Icon name="plus" size="1.1rem" weight={2.4} />
      </span>
    </Pressable>
  );

  const icons = [
    ...(hasIcon(draft.icon) && !ROOM_ICONS.some((name) => name === draft.icon) ? [draft.icon] : []),
    ...ROOM_ICONS,
  ];

  return (
    <div class="screen screen-enter room-setup room-edit">
      <header class="room-setup-head">
        <Pressable
          class="room-setup-close"
          onPress={() => (unsaved ? setAsking('discard') : close())}
          ariaLabel="Cancel"
        >
          <Icon name="close" size="1.2rem" weight={2.2} />
          <span>Cancel</span>
        </Pressable>
        <h1 class="room-edit-title truncate">{title}</h1>
        {room !== null ? (
          <Pressable class="room-setup-close room-edit-remove" onPress={() => setAsking('remove')} ariaLabel={`Remove ${room.name}`}>
            Remove room
          </Pressable>
        ) : null}
      </header>

      <div class="room-edit-body">
        {/* ── The room ── */}
        <section class="room-edit-col scroll" aria-label="The room">
          <form
            class="room-edit-field"
            onSubmit={(event) => {
              event.preventDefault();
              (event.currentTarget.querySelector('input') as HTMLInputElement | null)?.blur();
            }}
          >
            <label class="room-edit-label" for="room-edit-name">Name</label>
            <input
              id="room-edit-name"
              class="browse-input"
              type="text"
              value={draft.name}
              placeholder="Name this room"
              autocomplete="off"
              autocapitalize="words"
              spellcheck={false}
              maxLength={ROOM_LIMITS.nameMax}
              onInput={(event) => setName((event.target as HTMLInputElement).value)}
            />
          </form>

          <div class="room-edit-field">
            <span class="room-edit-label">Icon</span>
            <div class="room-edit-icons" role="group" aria-label="Icon">
              {icons.map((name) => (
                <Pressable
                  key={name}
                  class={draft.icon === name ? 'room-edit-icon is-selected' : 'room-edit-icon'}
                  ariaPressed={draft.icon === name}
                  ariaLabel={`${name} icon`}
                  onPress={() => {
                    setIconChosen(true);
                    setDraft((current) => ({ ...current, icon: name }));
                  }}
                >
                  <Icon name={name} size="1.5rem" weight={1.7} />
                </Pressable>
              ))}
            </div>
          </div>

          {starts.length > 0 ? (
            <div class="room-edit-field">
              <span class="room-edit-label">Or start from a Home Assistant area</span>
              <div class="room-edit-chips">
                {starts.map((entry) => (
                  <Pressable
                    key={entry.area}
                    class="browse-filter"
                    ariaLabel={`Start from the ${entry.area} area`}
                    onPress={() => {
                      const name = draft.name.trim() ? draft.name : entry.area;
                      setDraft({
                        name,
                        icon: iconChosen ? draft.icon : iconFor(name),
                        entities: startFrom(entry.area, choices ?? []),
                      });
                    }}
                  >
                    {entry.area}
                  </Pressable>
                ))}
              </div>
            </div>
          ) : null}

          <h2 class="room-edit-heading">
            In this room
            <span class="room-edit-count tnum">{draft.entities.length}</span>
          </h2>
          {draft.entities.length === 0 ? (
            <p class="settings-note">Nothing yet. Press things in the list to put them here.</p>
          ) : (
            <div class="panel-list" role="list">
              {draft.entities.map((ref, index) => (
                <ThingRow
                  key={ref.entity}
                  thing={ref}
                  known={byId.get(ref.entity)}
                  first={index === 0}
                  last={index === draft.entities.length - 1}
                  onMove={(by) => setDraft((current) => ({ ...current, entities: moved(current.entities, index, by) }))}
                  onName={(name) => setDraft((current) => withEntityName(current, ref.entity, name))}
                  onRemove={() => setDraft((current) => withoutEntity(current, ref.entity))}
                />
              ))}
            </div>
          )}
        </section>

        {/* ── What could go in it ── */}
        <section class="room-edit-col scroll" aria-label="Add to this room">
          <h2 class="room-edit-heading">Add to this room</h2>
          <form
            class="room-edit-field"
            onSubmit={(event) => {
              event.preventDefault();
              (event.currentTarget.querySelector('input') as HTMLInputElement | null)?.blur();
            }}
          >
            <input
              class="browse-input"
              type="text"
              value={query}
              placeholder="Search by name"
              aria-label="Search what Home Assistant has"
              autocomplete="off"
              autocorrect="off"
              autocapitalize="off"
              spellcheck={false}
              maxLength={60}
              onInput={(event) => setQuery((event.target as HTMLInputElement).value)}
            />
          </form>
          <div class="room-edit-chips" role="group" aria-label="Kind of thing">
            <Pressable
              class={kind === null && area === null ? 'browse-filter is-active' : 'browse-filter'}
              ariaPressed={kind === null && area === null}
              onPress={() => {
                setKind(null);
                setArea(null);
              }}
            >
              Everything
            </Pressable>
            {ownArea !== null ? (
              <Pressable
                class={area === ownArea ? 'browse-filter is-active' : 'browse-filter'}
                ariaPressed={area === ownArea}
                ariaLabel={`Only the ${ownArea} area`}
                onPress={() => setArea(area === ownArea ? null : ownArea)}
              >
                In {ownArea}
              </Pressable>
            ) : null}
            {CHOICE_KINDS.map((entry) => (
              <Pressable
                key={entry.id}
                class={kind === entry.id ? 'browse-filter is-active' : 'browse-filter'}
                ariaPressed={kind === entry.id}
                onPress={() => setKind(kind === entry.id ? null : entry.id)}
              >
                {entry.label}
              </Pressable>
            ))}
          </div>

          {loadError !== null ? (
            <div class="settings-note room-edit-reset">
              <span>{loadError}</span>
              <Pressable class="panel-row-key is-quiet" onPress={load} ariaLabel="Read the list again">
                Try again
              </Pressable>
            </div>
          ) : choices === null ? (
            <p class="settings-note">Asking Home Assistant what there is…</p>
          ) : choices.length === 0 ? (
            <p class="settings-note">
              Home Assistant has not said what it has. Check that it is connected, under Settings ›
              Status, and open this again.
            </p>
          ) : offered.total === 0 ? (
            <p class="settings-note">
              {query.trim() || kind !== null || area !== null
                ? 'Nothing matches. Locks, garage doors and gates are not listed: those are added in dashboard.yaml.'
                : 'Everything Home Assistant has is already in this room.'}
            </p>
          ) : (
            <>
              <div class="panel-list" role="list">
                {offered.likely > 0 ? <h3 class="room-edit-sub">Looks like this room's</h3> : null}
                {offered.list.slice(0, offered.likely).map(choiceRow)}
                {offered.likely > 0 && offered.list.length > offered.likely ? (
                  <h3 class="room-edit-sub">Everything else</h3>
                ) : null}
                {offered.list.slice(offered.likely).map(choiceRow)}
              </div>
              {offered.total > offered.list.length ? (
                <p class="settings-note">
                  The first {offered.list.length} of {offered.total}. Search, or choose a kind, to see fewer.
                </p>
              ) : null}
              {full ? (
                <p class="settings-note">
                  A room holds up to {ROOM_LIMITS.entities} things here. Take one out to add another.
                </p>
              ) : null}
            </>
          )}
        </section>
      </div>

      <footer class="room-setup-foot">
        {asking === 'remove' && room !== null ? (
          <>
            <span class="room-setup-note room-edit-ask">
              Remove {room.name}? Its things stay in Home Assistant.
              {prefs.value.roomMode === room.id ? ' This panel is in room mode for it, and goes back to its pages.' : ''}
            </span>
            <Pressable class="room-setup-back" onPress={() => setAsking(null)} ariaLabel="Keep the room">
              Keep
            </Pressable>
            <Pressable class="room-setup-next room-edit-danger" disabled={busy} onPress={remove} ariaLabel={`Yes, remove ${room.name}`}>
              Remove it
            </Pressable>
          </>
        ) : asking === 'discard' ? (
          <>
            <span class="room-setup-note room-edit-ask">Leave without saving what you changed?</span>
            <Pressable class="room-setup-back" onPress={() => setAsking(null)} ariaLabel="Keep editing">
              Keep editing
            </Pressable>
            <Pressable class="room-setup-next room-edit-danger" onPress={close} ariaLabel="Leave without saving">
              Leave
            </Pressable>
          </>
        ) : (
          <>
            <span class="room-setup-note">
              {problem ?? (dirty ? 'Nothing changes until you save. Then it is on every panel.' : 'Nothing has been changed.')}
            </span>
            <Pressable
              class="room-setup-next"
              disabled={problem !== null || !dirty || busy}
              onPress={save}
              ariaLabel={id === null ? 'Add the room' : 'Save the room'}
            >
              <Icon name="check" size="1.2rem" weight={2.4} />
              <span>{busy ? 'Saving…' : id === null ? 'Add room' : 'Save'}</span>
            </Pressable>
          </>
        )}
      </footer>
    </div>
  );
}

/**
 * One thing in the room: what it is called here, and the keys that move it,
 * rename it and take it out.
 *
 * `known` is what the server's list says of it. A thing that is not on the
 * dashboard yet has no state on this panel to read a name from, so the list
 * is where its name comes from until the room is saved.
 */
function ThingRow({ thing, known, first, last, onMove, onName, onRemove }: {
  thing: EntityRef;
  known: RoomEntityChoice | undefined;
  first: boolean;
  last: boolean;
  onMove: (by: -1 | 1) => void;
  onName: (name: string) => void;
  onRemove: () => void;
}) {
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState(thing.name ?? '');
  const state = entity(thing.entity).value;
  const described = describe(state, thing.entity);
  const own = known?.name ?? described.name;
  const shown = thing.name ?? own;

  const keep = (): void => {
    onName(name);
    setNaming(false);
  };

  return (
    <div class="atv-setting panel-list" role="listitem">
      <div class="panel-row room-edit-thing">
        <span class="room-edit-row-icon">
          <Icon name={described.icon} size="1.25rem" weight={1.7} />
        </span>
        <span class="panel-row-text">
          <span class="panel-row-name truncate">{shown}</span>
          <span class="panel-row-sub truncate">
            {[thing.name && thing.name !== own ? own : null, thing.entity].filter(Boolean).join(' · ')}
          </span>
        </span>
        <span class="atv-setting-keys">
          <Pressable class="panel-row-key is-quiet room-edit-move" disabled={first} onPress={() => onMove(-1)} ariaLabel={`Move ${shown} up`}>
            <Icon name="chevronUp" size="1.1rem" weight={2.2} />
          </Pressable>
          <Pressable class="panel-row-key is-quiet room-edit-move" disabled={last} onPress={() => onMove(1)} ariaLabel={`Move ${shown} down`}>
            <Icon name="chevronDown" size="1.1rem" weight={2.2} />
          </Pressable>
          <Pressable
            class="panel-row-key is-quiet"
            onPress={() => {
              setName(thing.name ?? '');
              setNaming(!naming);
            }}
            ariaPressed={naming}
            ariaLabel={`Rename ${shown}`}
          >
            Rename
          </Pressable>
          <Pressable class="panel-row-key is-quiet room-edit-move" onPress={onRemove} ariaLabel={`Take ${shown} out of the room`}>
            <Icon name="close" size="1.1rem" weight={2.2} />
          </Pressable>
        </span>
      </div>
      {naming ? (
        <form
          class="panel-new"
          onSubmit={(event) => {
            event.preventDefault();
            keep();
          }}
        >
          <input
            class="browse-input"
            type="text"
            value={name}
            placeholder={own}
            aria-label={`What to call ${own} in this room`}
            autocomplete="off"
            autocapitalize="words"
            spellcheck={false}
            maxLength={ROOM_LIMITS.nameMax}
            onInput={(event) => setName((event.target as HTMLInputElement).value)}
          />
          <Pressable class="browse-go" onPress={keep} ariaLabel="Use this name">
            {name.trim() ? 'Use' : 'Use its own name'}
          </Pressable>
        </form>
      ) : null}
    </div>
  );
}
