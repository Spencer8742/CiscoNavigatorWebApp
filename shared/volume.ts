/**
 * One volume for several speakers.
 *
 * A group has no volume of its own: each speaker has one, and "the group's
 * volume" is a way of moving them together. Two things have to hold for that
 * to be any use, and they are why this is written out rather than done as
 * "add the same amount to each":
 *
 *  - **The balance survives.** A speaker somebody turned down on purpose stays
 *    quieter than the rest, all the way up and all the way down.
 *  - **Both ends are reachable.** The bottom of the slider is silence in every
 *    room and the top is every room at full, which adding a fixed amount
 *    cannot do without first flattening the balance against one end.
 *
 * So: going down, each speaker keeps the same proportion of what it had;
 * going up, each closes the same share of the headroom it has left.
 *
 * Shared, because the panel and the backend must agree. The panel moves every
 * slider in the group while a finger is still on the group's, and a backend
 * doing different arithmetic would have them all step sideways a moment later.
 */

/** A group's level: the mean of its speakers, rounded as a slider shows it. */
export function groupLevel(levels: readonly number[]): number {
  if (levels.length === 0) return 0;
  return Math.round(mean(levels));
}

/**
 * Each speaker's level once the group as a whole is moved to `target`.
 *
 * `levels` is where the speakers were when the move BEGAN. A drag passes the
 * same starting levels for every step, so dragging to zero and back up
 * returns every speaker to where it was: the balance is never recomputed from
 * numbers this function rounded.
 */
export function scaleVolumes(levels: readonly number[], target: number): number[] {
  if (levels.length === 0) return [];

  const from = mean(levels);
  const to = clamp(target);

  if (to > from) {
    // Louder. `from` is below 100 here, so the headroom is never zero.
    const share = (to - from) / (100 - from);
    return levels.map((level) => clamp(Math.round(level + (100 - level) * share)));
  }
  if (to < from) {
    // Quieter. `from` is above zero here.
    const share = to / from;
    return levels.map((level) => clamp(Math.round(level * share)));
  }
  return levels.map((level) => clamp(Math.round(level)));
}

function mean(levels: readonly number[]): number {
  let sum = 0;
  for (const level of levels) sum += level;
  return sum / levels.length;
}

function clamp(level: number): number {
  if (!Number.isFinite(level)) return 0;
  return Math.max(0, Math.min(100, level));
}
