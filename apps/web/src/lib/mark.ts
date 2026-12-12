// Proofyr mark geometry on a 64 grid: the P is drawn as one track, the route an agent runs. It starts
// at an open pad at the foot of the stem, climbs, turns the bowl on 45-degree corners like a circuit
// trace, and ends on a green pad where the bowl meets the stem: the finish, where tests pass.

/** The track, stroked at MARK_STROKE with round joins and butt ends (both ends sit under a pad). */
export const MARK_TRACE = 'M19.7 48.3V12.3L24.3 7.7H38L47.1 16.9V26L38 35.1H27.7';
export const MARK_STROKE = 7.4;
/** The start pad: an open ring at the foot of the stem. */
export const MARK_START = { cx: 19.7, cy: 53.4, r: 5.1, width: 2.9 };
/** The finish pad: a solid green dot where the track closes on the stem. */
export const MARK_END = { cx: 26.6, cy: 35.1, r: 5.4 };
export const MARK_INK = '#6fcde8';
export const MARK_PASS = '#34dd9f';
