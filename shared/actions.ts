import {
  APPLE_TV_KEY_OPS,
  allReferencedEntities,
  type AppleTvKeyOp,
  type ControlAction,
  type ControlButton,
  type ControlTone,
  type DashboardConfig,
} from './config.ts';

/**
 * Everything a key added in the layout editor can do.
 *
 * A key on a Controls page is written in dashboard.yaml, and the panel can
 * only ever press it by id — see `ControlAction` for why that rule exists.
 * Adding a key from the panel keeps the rule. What the panel stores is the id
 * of an entry in this catalog, and the catalog is DERIVED from the config by
 * this one function, the same way on both ends: the backend rebuilds it at
 * press time and runs only what it finds. A panel cannot name a request here
 * any more than it can name one in a `control` message.
 *
 * What it derives, and what it deliberately does not:
 *
 * - The fixed operations of every device the config already lists — a
 *   television's power and each of its listed inputs, a display's power,
 *   mute and inputs, a Cisco device's presentation, wake and volume, a key
 *   light's power, an Apple TV's remote keys. "Switch the LG to the laptop"
 *   is one of these: a dedicated key, where the config only had one that
 *   steps through the inputs.
 * - A Home Assistant scene, script, light or switch that the dashboard
 *   already references — exactly the entities a tile can already reach, by
 *   the same service, through the same ServiceGuard.
 * - Every key already written on a page, so one can be put on another page
 *   (or lifted out of a device tile) without retyping its steps.
 *
 * Never an SSH command, an xCommand of the panel's choosing, a webhook or a
 * service call that is not written down: those exist only as keys somebody
 * wrote in the YAML, and can be reused only as those keys.
 */

/** What every derived action's id starts with. A configured key's id is used as-is. */
export const DERIVED_ACTION_PREFIX = '@';

/**
 * The id of one of a television's derived actions — `on`, `off`, `toggle`,
 * `next`, `input:HDMI_2` — for a control that presses it without a key of
 * its own: a `tv:` card's power key.
 */
export function tvActionId(tv: string, op: string): string {
  return `${DERIVED_ACTION_PREFIX}tv:${tv}:${op}`;
}

export interface ActionOption {
  /**
   * What a key carrying this action presses: `@tv:office_lg:input:HDMI_2`
   * for a derived action, or the id of a key written in dashboard.yaml.
   */
  id: string;
  /** In the picker, under its group's heading. */
  label: string;
  /** A quieter second line in the picker. */
  detail?: string;
  /** What the key is called when it is added. Somebody can rename it. */
  name: string;
  icon: string;
  /** A written key's colour, kept when it is copied to another page. */
  tone?: ControlTone;
  /** The steps it runs. Only the backend's copy is ever run. */
  actions: ControlAction[];
  /**
   * Set when what is added is a CARD rather than a key: a television's power
   * card, the same card `{ tv: office_lg }` draws from the YAML. A card is
   * not pressed — its power button presses the television's own `on` and
   * `off` — so it runs no steps, and the backend will not press its id.
   */
  card?: ActionCard;
}

/** What a card option draws. */
export interface ActionCard {
  type: 'tv';
  tv: string;
}

export interface ActionGroup {
  /** Stable, for rendering keys. */
  id: string;
  name: string;
  options: ActionOption[];
}

export interface CatalogOptions {
  /**
   * A display name for an entity, when the config does not give one — the
   * panel passes Home Assistant's friendly_name. The backend has no use for
   * names and passes nothing.
   */
  entityName?: (entity: string) => string | undefined;
}

/** Every action that can be put on a key, grouped the way the picker shows them. */
export function actionCatalog(cfg: DashboardConfig, opts: CatalogOptions = {}): ActionGroup[] {
  return [...derivedGroups(cfg, opts), ...configuredGroups(cfg)];
}

/**
 * The derived action with this id, or null.
 *
 * Only `@` ids: a configured key is found by the code that already finds
 * configured keys. Rebuilt from the config on every call, which is cheap for
 * a config a person wrote and means a device removed from the YAML stops
 * answering at once rather than at the next restart.
 */
export function findDerivedAction(cfg: DashboardConfig, id: string): ActionOption | null {
  if (!id.startsWith(DERIVED_ACTION_PREFIX)) return null;
  for (const group of derivedGroups(cfg, {})) {
    const found = group.options.find((o) => o.id === id);
    // A card has nothing to press: its own power button presses `on`/`off`.
    if (found) return found.card ? null : found;
  }
  return null;
}

/**
 * A key that runs this action, for drawing it — the same shape a key written
 * in the YAML has, so it gets the same face, the same live second line
 * (a `next` key shows the current input) and the same long press.
 */
export function buttonOf(option: ActionOption, name: string, icon: string): ControlButton {
  return {
    type: 'button',
    id: option.id,
    name,
    icon,
    tone: option.tone ?? 'default',
    wide: false,
    actions: option.actions,
  };
}

/* ── Derived from the devices ───────────────────────────────────────────── */

function derivedGroups(cfg: DashboardConfig, opts: CatalogOptions): ActionGroup[] {
  const groups: ActionGroup[] = [];
  const c = cfg.controls;
  const push = (group: ActionGroup) => {
    if (group.options.length > 0) groups.push(group);
  };

  for (const tv of c.tvs) {
    const id = (rest: string) => tvActionId(tv.id, rest);
    type Op = Extract<ControlAction, { kind: 'tv' }>['op'];
    const act = (op: Op, input?: string): ControlAction[] => [
      { kind: 'tv', tv: tv.id, op, ...(input !== undefined ? { input } : {}) },
    ];
    push({
      id: `tv:${tv.id}`,
      name: tv.name,
      options: [
        ...tv.inputs.map((input) => ({
          id: id(`input:${input.source}`),
          label: input.name ?? input.source,
          detail: input.name ? `Switch to ${input.source}` : 'Switch to this input',
          name: input.name ?? input.source,
          icon: 'input',
          actions: act('input', input.source),
        })),
        ...(tv.inputs.length > 0
          ? [
              {
                id: id('next'),
                label: 'Next input',
                detail: 'Steps through the inputs, showing the current one',
                name: `${tv.name} Input`,
                icon: 'input',
                actions: act('next'),
              },
            ]
          : []),
        // The card first: a power button lit while the set IS on, like a
        // display's card, where the keys below only say they were pressed.
        {
          id: id('card'),
          label: 'Power card',
          detail: "Lit while the TV is on, with its input, like a display's card",
          name: tv.name,
          icon: 'power',
          actions: [],
          card: { type: 'tv', tv: tv.id },
        },
        { id: id('toggle'), label: 'Power', detail: 'On or off', name: `${tv.name} Power`, icon: 'power', actions: act('toggle') },
        { id: id('on'), label: 'Turn on', name: `${tv.name} On`, icon: 'power', actions: act('on') },
        { id: id('off'), label: 'Turn off', name: `${tv.name} Off`, icon: 'power', actions: act('off') },
      ],
    });
  }

  for (const d of c.displays) {
    // Switched off in Settings: the backend holds no connection to it, so a
    // key for it would only ever fail.
    if (d.enabled === false) continue;
    const id = (rest: string) => `${DERIVED_ACTION_PREFIX}display:${d.id}:${rest}`;
    type Op = Extract<ControlAction, { kind: 'display' }>['op'];
    const act = (op: Op, input?: string): ControlAction[] => [
      { kind: 'display', display: d.id, op, ...(input !== undefined ? { input } : {}) },
    ];
    push({
      id: `display:${d.id}`,
      name: d.name,
      options: [
        ...d.inputs.map((input) => ({
          id: id(`input:${input.source}`),
          label: input.name ?? input.source,
          detail: input.name ? `Switch to ${input.source}` : 'Switch to this input',
          name: input.name ?? input.source,
          icon: 'input',
          actions: act('input', input.source),
        })),
        ...(d.inputs.length > 0
          ? [{ id: id('next'), label: 'Next input', name: `${d.name} Input`, icon: 'input', actions: act('next') }]
          : []),
        { id: id('toggle'), label: 'Power', detail: 'On or off', name: `${d.name} Power`, icon: 'power', actions: act('toggle') },
        { id: id('on'), label: 'Turn on', name: `${d.name} On`, icon: 'power', actions: act('on') },
        { id: id('off'), label: 'Turn off', name: `${d.name} Off`, icon: 'power', actions: act('off') },
        // `mute: false` is a monitor that ignores it: no key that does nothing.
        ...(d.mute !== false
          ? [
              { id: id('mute'), label: 'Mute', name: `${d.name} Mute`, icon: 'mute', actions: act('mute') },
              { id: id('unmute'), label: 'Unmute', name: `${d.name} Unmute`, icon: 'volume', actions: act('unmute') },
            ]
          : []),
      ],
    });
  }

  for (const dev of c.roomos) {
    if (dev.enabled === false) continue;
    const id = (rest: string) => `${DERIVED_ACTION_PREFIX}roomos:${dev.id}:${rest}`;
    const xcommand = (command: string[], params: Record<string, unknown> = {}): ControlAction[] => [
      { kind: 'xcommand', device: dev.id, command, params },
    ];
    push({
      id: `roomos:${dev.id}`,
      name: dev.name,
      options: [
        // Only connectors the config names: "which connector is the laptop"
        // is the config's to say, and an unlisted one may be a camera.
        ...dev.inputs.map((input) => ({
          id: id(`input:${input.connector}`),
          label: input.name ?? `Connector ${input.connector}`,
          detail: `Present connector ${input.connector}`,
          name: input.name ?? `Input ${input.connector}`,
          icon: 'share',
          actions: [{ kind: 'roomos', device: dev.id, op: 'input', connector: input.connector }] as ControlAction[],
        })),
        {
          id: id('next'),
          label: 'Next input',
          detail: 'Steps through the inputs, showing what is presented',
          name: 'Presentation',
          icon: 'share',
          actions: [{ kind: 'roomos', device: dev.id, op: 'next' }],
        },
        {
          id: id('stop'),
          label: 'Stop presenting',
          name: 'Stop Share',
          icon: 'close',
          actions: [{ kind: 'roomos', device: dev.id, op: 'stop' }],
        },
        { id: id('wake'), label: 'Wake', name: `Wake ${dev.name}`, icon: 'sun', actions: xcommand(['Standby', 'Deactivate']) },
        { id: id('standby'), label: 'Standby', name: `${dev.name} Standby`, icon: 'moon', actions: xcommand(['Standby', 'Activate']) },
        {
          id: id('volume_up'),
          label: 'Volume up',
          name: 'Vol +',
          icon: 'volumeUp',
          actions: xcommand(['Audio', 'Volume', 'Increase'], { Steps: 5 }),
        },
        {
          id: id('volume_down'),
          label: 'Volume down',
          name: 'Vol −',
          icon: 'volumeDown',
          actions: xcommand(['Audio', 'Volume', 'Decrease'], { Steps: 5 }),
        },
      ],
    });
  }

  for (const atv of c.appleTvs) {
    push({
      id: `appletv:${atv.id}`,
      name: atv.name,
      options: APPLE_TV_KEY_OPS.map((op) => {
        const look = APPLE_TV_LOOK[op];
        return {
          id: `${DERIVED_ACTION_PREFIX}appletv:${atv.id}:${op}`,
          label: look.label,
          // Power is the one key where WHICH Apple TV matters at a glance.
          name: look.short ? `${atv.name} ${look.short}` : look.label,
          icon: look.icon,
          actions: [{ kind: 'appletv', device: atv.id, op }] as ControlAction[],
        };
      }),
    });
  }

  if (c.keylights.length > 0) {
    // `all` first when there is more than one: the pair either side of a desk
    // is usually one control, and the backend decides its direction once.
    const targets = [
      ...(c.keylights.length > 1 ? [{ id: 'all', name: 'All Key Lights' }] : []),
      ...c.keylights.map((l) => ({ id: l.id, name: l.name })),
    ];
    push({
      id: 'keylights',
      name: 'Key lights',
      options: targets.flatMap((t) => {
        const id = (op: string) => `${DERIVED_ACTION_PREFIX}keylight:${t.id}:${op}`;
        const act = (op: 'toggle' | 'on' | 'off'): ControlAction[] => [{ kind: 'keylight', light: t.id, op }];
        return [
          { id: id('toggle'), label: t.name, detail: 'On or off', name: t.name, icon: 'bulb', actions: act('toggle') },
          { id: id('on'), label: `${t.name} on`, name: `${t.name} On`, icon: 'bulb', actions: act('on') },
          { id: id('off'), label: `${t.name} off`, name: `${t.name} Off`, icon: 'bulbOff', actions: act('off') },
        ];
      }),
    });
  }

  groups.push(...entityGroups(cfg, opts));
  return groups;
}

const APPLE_TV_LOOK: Record<AppleTvKeyOp, { label: string; icon: string; short?: string }> = {
  power_on: { label: 'Turn on', icon: 'power', short: 'On' },
  power_off: { label: 'Turn off', icon: 'power', short: 'Off' },
  play_pause: { label: 'Play/Pause', icon: 'play' },
  play: { label: 'Play', icon: 'play' },
  pause: { label: 'Pause', icon: 'pause' },
  stop: { label: 'Stop', icon: 'stop' },
  next: { label: 'Next', icon: 'next' },
  previous: { label: 'Previous', icon: 'prev' },
  volume_up: { label: 'Volume up', icon: 'volumeUp' },
  volume_down: { label: 'Volume down', icon: 'volumeDown' },
  home: { label: 'Home', icon: 'home' },
  menu: { label: 'Back', icon: 'chevronLeft' },
  screensaver: { label: 'Screensaver', icon: 'moon' },
};

/**
 * The service a key calls for an entity of each domain, and how it looks.
 *
 * Every service here is on the ServiceGuard's allow-list for its domain; the
 * guard checks again at press time regardless. Domains with no single obvious
 * verb — a lock, a cover, a climate — are left out: a key that unlocks a door
 * is a decision for the YAML, not a tap in an editor.
 */
const ENTITY_KEYS: Record<string, { service: string; icon: string; group: 'scenes' | 'scripts' | 'toggles' }> = {
  scene: { service: 'turn_on', icon: 'scene', group: 'scenes' },
  script: { service: 'turn_on', icon: 'script', group: 'scripts' },
  automation: { service: 'trigger', icon: 'bolt', group: 'scripts' },
  button: { service: 'press', icon: 'bolt', group: 'scripts' },
  input_button: { service: 'press', icon: 'bolt', group: 'scripts' },
  light: { service: 'toggle', icon: 'bulb', group: 'toggles' },
  switch: { service: 'toggle', icon: 'power', group: 'toggles' },
  fan: { service: 'toggle', icon: 'fan', group: 'toggles' },
  input_boolean: { service: 'toggle', icon: 'power', group: 'toggles' },
};

const ENTITY_GROUPS = [
  { id: 'ha:scenes', key: 'scenes', name: 'Scenes' },
  { id: 'ha:scripts', key: 'scripts', name: 'Scripts & automations' },
  { id: 'ha:toggles', key: 'toggles', name: 'Lights & switches' },
] as const;

function entityGroups(cfg: DashboardConfig, opts: CatalogOptions): ActionGroup[] {
  // Names the config gives, which beat Home Assistant's for the same reason
  // they do on a tile.
  const named = new Map<string, string>();
  const note = (entity: string, name?: string) => {
    if (name && !named.has(entity)) named.set(entity, name);
  };
  for (const room of cfg.rooms) room.entities.forEach((e) => note(e.entity, e.name));
  cfg.home.favorites.forEach((e) => note(e.entity, e.name));
  cfg.home.scenes.forEach((e) => note(e.entity, e.name));

  const buckets = new Map<string, ActionOption[]>();
  // The allow-list itself, so this can never offer an entity the guard would
  // refuse — and sorted, so the picker does not reorder on every config push.
  for (const entity of [...allReferencedEntities(cfg)].sort()) {
    const domain = entity.slice(0, entity.indexOf('.'));
    const key = ENTITY_KEYS[domain];
    if (!key) continue;
    const name = named.get(entity) ?? opts.entityName?.(entity) ?? prettyObjectId(entity);
    const list = buckets.get(key.group) ?? [];
    list.push({
      id: `${DERIVED_ACTION_PREFIX}ha:${entity}`,
      label: name,
      detail: key.service === 'toggle' ? `Toggle · ${entity}` : entity,
      name,
      icon: key.icon,
      actions: [{ kind: 'entity', entity, service: key.service }],
    });
    buckets.set(key.group, list);
  }

  return ENTITY_GROUPS.flatMap((g) => {
    const options = buckets.get(g.key);
    return options?.length ? [{ id: g.id, name: g.name, options }] : [];
  });
}

/** `light.desk_lamp` → `Desk lamp`, for an entity nobody has named. */
function prettyObjectId(entity: string): string {
  const object = entity.slice(entity.indexOf('.') + 1).replace(/_/g, ' ').trim();
  return object ? object.charAt(0).toUpperCase() + object.slice(1) : entity;
}

/* ── Keys already written in the YAML ───────────────────────────────────── */

function configuredGroups(cfg: DashboardConfig): ActionGroup[] {
  return cfg.controls.pages.flatMap((page) => {
    const keys: ControlButton[] = [];
    for (const item of page.items) {
      if (item.type === 'button') keys.push(item);
      // A device tile's own keys, which otherwise only exist inside the tile.
      else if (item.type === 'device') keys.push(...item.keys);
    }
    if (keys.length === 0) return [];
    return [
      {
        id: `page:${page.id}`,
        name: `Keys on ${page.name}`,
        options: keys.map((key) => ({
          id: key.id,
          label: key.name,
          detail: describeSteps(key.actions),
          name: key.name,
          icon: key.icon,
          tone: key.tone,
          actions: key.actions,
        })),
      },
    ];
  });
}

/** One line on what a written key does, so two keys with one name can be told apart. */
function describeSteps(actions: readonly ControlAction[]): string {
  if (actions.length === 0) return 'Does nothing';
  if (actions.length > 1) return `${actions.length} steps`;
  const a = actions[0]!;
  switch (a.kind) {
    case 'webhook':
      return 'Home Assistant webhook';
    case 'entity':
      return a.entity;
    case 'ssh':
      return `Command on ${a.host}`;
    case 'xcommand':
      return a.command.join(' ');
    case 'keylight':
      return `Key light ${a.op}`;
    case 'tv':
      return a.op === 'input' ? `TV to ${a.input ?? ''}` : `TV ${a.op}`;
    case 'display':
      return a.op === 'input' ? `Display to ${a.input ?? ''}` : `Display ${a.op}`;
    case 'roomos':
      return a.op === 'input' ? `Present connector ${a.connector ?? ''}` : `Presentation ${a.op}`;
    case 'appletv':
      return `Apple TV ${a.op.replace(/_/g, ' ')}`;
  }
}
