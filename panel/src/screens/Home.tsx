import { timeOpts, ui, homeConfig } from '~/config/index.ts';
import { now } from '~/state/clock.ts';
import { formatDate, formatMeridiem, formatTime } from '~/lib/format.ts';
import { Empty } from '~/components/Empty.tsx';
import { Icon } from '~/components/Icon.tsx';
import { EntityTile } from '~/components/EntityTile.tsx';
import { favorites, houseAlerts, sceneButtons, statusItems, weather } from '~/state/selectors.ts';
import { openEntity, markActivity, prefs, narrow } from '~/state/ui.ts';
import { Pressable } from '~/components/Pressable.tsx';
import { activate } from '~/state/actions.ts';
import { HomeSide } from '~/components/HomeSide.tsx';
import { TimerKey } from '~/components/TimerKey.tsx';
import { Arrange, layoutIdOf, tagFlow, type LayoutElement } from '~/layout/Arrange.tsx';

/**
 * Home — the panel's resting face.
 *
 * Read from across a room, so the hierarchy is deliberate: the clock is the
 * only large element, alerts interrupt it when something needs attention, and
 * everything else is quiet until touched.
 *
 * Interactive controls arrive in the next phase. Tiles here already show live
 * state and open a detail sheet on tap.
 */
export function Home() {
  const t = timeOpts.value;
  const d = now.value;
  const cfg = homeConfig.value;

  const alerts = houseAlerts.value;
  const status = statusItems.value;
  const favs = favorites.value;
  const scenes = sceneButtons.value;
  const wx = weather.value;
  // A phone keeps the one-column flow: there is no room beside a clock for a
  // column of keys.
  const ambient = prefs.value.look === 'ambient' && !narrow.value;

  const configured =
    cfg.favorites.length > 0 ||
    cfg.scenes.length > 0 ||
    cfg.status.length > 0 ||
    cfg.alerts.length > 0;

  const timeEl = prefs.value.homeTime ? (
    <div class="home-time tnum" data-layout-id="home.time">
      {formatTime(d, t)}
      {ui.value.clock === '12h' ? <span class="home-meridiem">{formatMeridiem(d, t)}</span> : null}
    </div>
  ) : null;

  const dateEl = prefs.value.homeDate ? (
    <div class="home-date" data-layout-id="home.date">
      {formatDate(d, t)}
    </div>
  ) : null;

  const weatherEl =
    prefs.value.homeWeather && wx && !wx.unavailable ? (
      <div class="home-weather" data-layout-id="home.weather">
        <Icon name={wx.icon} size="2rem" weight={1.5} />
        <div class="home-weather-temp tnum">{wx.value}</div>
      </div>
    ) : null;

  /*
   * The way to set a timer by hand, and the countdown once one is running.
   * It keeps the weather company at the edge of the hero: the clock stays
   * the only large thing on the screen, and the timer is one press from it.
   */
  const timerEl = prefs.value.homeTimer ? <TimerKey /> : null;

  /* What sits beside the clock. Not drawn at all when there is nothing to
     put in it, so the hero has no empty box at its end. */
  const asideEl =
    weatherEl || timerEl ? (
      <div class="home-hero-aside">
        {weatherEl}
        {timerEl}
      </div>
    ) : null;

  /* Alerts come first and only exist when something is wrong, so the
     screen is calm by default and impossible to ignore when it isn't. */
  const alertsEl =
    alerts.length > 0 ? (
      <div class="alerts" data-layout-id="home.alerts">
        {alerts.map((alert) => (
          <div class="alert" key={alert.entity}>
            <Icon name="alert" size="1.125rem" />
            <span class="truncate">{alert.label}</span>
          </div>
        ))}
      </div>
    ) : null;

  const statusEl =
    status.length > 0 ? (
      <div class="status-strip" data-layout-id="home.status">
        {status.map((item) => (
          <div class="status-item" key={item.id} data-unavailable={item.unavailable ? '' : undefined}>
            <div class="status-label truncate">{item.label}</div>
            <div class="status-value tnum truncate" data-tone={item.tone}>
              {item.value}
            </div>
          </div>
        ))}
      </div>
    ) : null;

  const favoritesTitle = (
    <div class="section-head" data-layout-id="home.favorites.title">
      <h2 class="section-title">Favorites</h2>
    </div>
  );

  const favoritesEl =
    favs.length > 0 ? (
      <>
        {favoritesTitle}
        <div class={favs.length <= 4 ? 'tile-grid tile-grid-roomy' : 'tile-grid'}>
          {favs.map((item) => (
            <EntityTile key={item.id} item={item} size="lg" />
          ))}
        </div>
      </>
    ) : null;

  const sceneChip = (item: (typeof scenes)[number]) => (
    <Pressable
      key={item.id}
      class="scene-chip"
      onPress={() => activate(item.id)}
      onLongPress={() => {
        openEntity.value = item.id;
        markActivity();
      }}
      ariaLabel={item.name}
      disabled={item.unavailable}
    >
      <Icon name={item.icon} size="1.25rem" weight={1.7} />
      <span class="truncate">{item.name}</span>
    </Pressable>
  );

  const scenesTitle = (
    <div class="section-head" data-layout-id="home.scenes.title">
      <h2 class="section-title">Scenes</h2>
    </div>
  );

  const scenesEl =
    scenes.length > 0 ? (
      <>
        {scenesTitle}
        <div class="scene-row">{scenes.map(sceneChip)}</div>
      </>
    ) : null;

  /*
   * The same pieces, as elements the layout editor can place. Only what
   * this panel would show at all is offered: a clock switched off in
   * Settings is not a box on the page.
   */
  const elements: LayoutElement[] = [
    ...(prefs.value.homeTime ? [{ id: 'home.time', label: 'Clock', render: () => timeEl }] : []),
    ...(prefs.value.homeDate ? [{ id: 'home.date', label: 'Date', render: () => dateEl }] : []),
    ...(prefs.value.homeWeather ? [{ id: 'home.weather', label: 'Weather', render: () => weatherEl }] : []),
    ...(prefs.value.homeTimer ? [{ id: TIMER_ID, label: 'Timer', render: () => timerEl }] : []),
    ...(cfg.alerts.length > 0 ? [{ id: 'home.alerts', label: 'Alerts', render: () => alertsEl }] : []),
    ...(cfg.status.length > 0 ? [{ id: 'home.status', label: 'Status', render: () => statusEl }] : []),
    /*
     * Each favourite and each scene is its own element, with the two
     * headings as elements of their own beside them: a favourite is a
     * button, and a button is the thing somebody wants to put somewhere.
     */
    ...(favs.length > 0
      ? [{ id: 'home.favorites.title', label: 'Favorites heading', render: () => favoritesTitle }]
      : []),
    ...favs.map((item) => ({
      id: favoriteId(item.id),
      label: item.name,
      fill: true,
      render: () => <EntityTile item={item} size="lg" />,
    })),
    ...(scenes.length > 0
      ? [{ id: 'home.scenes.title', label: 'Scenes heading', render: () => scenesTitle }]
      : []),
    ...scenes.map((item) => ({
      id: sceneId(item.id),
      label: item.name,
      fill: true,
      render: () => sceneChip(item),
    })),
    { id: 'home.side', label: 'Side card', render: () => <HomeSide />, fill: true },
  ];

  return (
    <div class="screen screen-enter">
      <Arrange
        layoutKey="home"
        label="Home"
        elements={elements}
        beforeMeasure={(container) =>
          // The timer key is a component's own root, which cannot carry
          // the id in JSX: see `tagFlow`.
          tagFlow(container, { [TIMER_ID]: '.home-timer' }, {
            '.home-col .tile-grid': favs.map((item) => favoriteId(item.id)),
            '.home-col .scene-row': scenes.map((item) => sceneId(item.id)),
          })
        }
        flow={ambient ? (
          /*
           * The Ambient arrangement: the clock low on the left, where it
           * reads against the dark of the hills, and everything there is to
           * press in one column on the right. The upper left is left to the
           * picture on purpose.
           *
           * The same elements as the flow below, under the same classes and
           * layout ids, so the layout editor measures either one.
           */
          <div class="amb-stage">
            <div class="amb-lead">
              {!configured ? (
                <Empty icon="settings" title="No dashboard configured yet">
                  Copy <code>config/dashboard.example.yaml</code> to{' '}
                  <code>config/dashboard.yaml</code> and list the entities you want here.
                </Empty>
              ) : null}
              {alertsEl}
              <div class="home-hero">
                <div class="home-hero-main">
                  {timeEl}
                  {dateEl}
                </div>
                {asideEl}
              </div>
              {statusEl}
            </div>
            <div class="amb-side home-col scroll">
              <HomeSide />
              {favoritesEl}
              {scenesEl}
            </div>
          </div>
        ) : (
          <>
            <div class="home-hero">
              <div class="home-hero-main">
                {timeEl}
                {dateEl}
              </div>
              {asideEl}
            </div>

            <div class="screen-body home-body scroll">
              {!configured ? (
                <Empty icon="settings" title="No dashboard configured yet">
                  Copy <code>config/dashboard.example.yaml</code> to{' '}
                  <code>config/dashboard.yaml</code> and list the entities you want here.
                  The file is watched, so saving it updates this screen without a reload.
                </Empty>
              ) : null}

              {alertsEl}
              {statusEl}

              {/* Two columns on a wide panel: controls on the left, a glanceable
                  card on the right. A Navigator is 16:9 with only a handful of
                  favourites on it, so a single stacked column left most of the
                  screen empty. Falls back to one column when narrow. */}
              <div class="home-split">
                <div class="home-col">
                  {favoritesEl}
                  {scenesEl}
                </div>

                <HomeSide />
              </div>
            </div>
          </>
        )}
      />
    </div>
  );
}

/** The timer key's layout id. */
const TIMER_ID = 'home.timer';

/** Layout ids for one favourite and one scene. Distinct prefixes, because an
    entity can be listed as both. */
function favoriteId(entity: string): string {
  return layoutIdOf(`home.fav.${entity}`);
}

function sceneId(entity: string): string {
  return layoutIdOf(`home.scene.${entity}`);
}
