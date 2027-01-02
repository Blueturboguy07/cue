// The size of cue's panel, and the window around it. main.js gives the numbers of the screen; nothing here
// touches a window, so the rules are tested alone (test/panel-size.test.js).
//
// Two sizes: the WISH is what the person dragged ({ w, h }, null = the normal size: 624 px wide, as high as the
// answer needs). It is saved and never changed by a small screen. The FIT is the wish on the screen of now.
// Meeting and screen mode each have a normal size and a saved size of their own.
// The numbers below match styles.css.
const SIDE_W = 300;     // the click-through strip on each side of the main column (--side-w)
const COLUMN_PAD = 38;  // from the panel to the edge of the main column
const PANEL_TOP = 66;   // from the window's top to the panel: the bar and the gaps around it
const WINDOW_H = 600;   // the settings and the first steps need this height, also over a small panel
const BELOW = 52;       // the short notice under the panel
const EDGE = 8;         // the panel stays this far from the edge of the screen
const IN_VIEW = 100;    // of a panel that the person pushed half outside, a drag at its edge leaves this much on the screen

const NORMAL_W = 624;
const SCREEN_NORMAL_W = 440; // screen mode: only the question box and the answer
const MODES = ['meeting', 'screen'];
const MIN_W = 360;
const MIN_H = 360;

const EDGES = ['w', 'e', 's', 'sw', 'se'];

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), Math.max(lo, hi)); // lo wins when there is no room
const saved = (v, min) => (Number.isFinite(v) ? Math.max(min, Math.round(v)) : null);

const SAVED_AS = { meeting: ['panelW', 'panelH'], screen: ['screenPanelW', 'screenPanelH'] };

/** The mode's wish in a settings file. Anything that is not a number is the normal size. */
function readWish(settings, mode = 'meeting') {
  const [w, h] = SAVED_AS[mode];
  return { w: saved(settings[w], MIN_W), h: saved(settings[h], MIN_H) };
}

/** The wish as the settings of its mode. */
function wishSettings(wish, mode = 'meeting') {
  const [w, h] = SAVED_AS[mode];
  return { [w]: wish.w, [h]: wish.h };
}

/** The wish on a screen with this work area. h stays null while the panel is as high as its answer. */
function fit(wish, area, mode = 'meeting') {
  return {
    w: clamp(wish.w === null ? (mode === 'screen' ? SCREEN_NORMAL_W : NORMAL_W) : wish.w, MIN_W, area.width - 2 * EDGE),
    h: wish.h === null ? null : clamp(wish.h, MIN_H, area.height - PANEL_TOP - EDGE),
  };
}

const columnWidth = (size) => size.w + 2 * COLUMN_PAD;

/** The window for a panel. x is the main column's x (what settings.windowX holds), y the window's. */
function windowBounds({ x, y }, size, area) {
  const around = size.h === null ? 0 : PANEL_TOP + size.h + BELOW;
  return {
    x: Math.round(x - SIDE_W),
    y: Math.round(y),
    width: columnWidth(size) + 2 * SIDE_W,
    height: Math.min(area.height, Math.max(WINDOW_H, around)),
  };
}

/** The panel's own rectangle on the screen, to ask which display it is on. */
function panelRect({ x, y }, size) {
  return { x: Math.round(x + COLUMN_PAD), y: Math.round(y + PANEL_TOP), width: size.w, height: size.h === null ? MIN_H : size.h };
}

/**
 * Where the main column goes. `parked`: the person may have pushed the panel over the left or right edge of this
 * same screen, so 100 px are enough; on any other screen the whole panel is in view.
 */
function place(at, size, area, { parked = false } = {}) {
  const width = columnWidth(size);
  if (!at) return { x: Math.round(area.x + (area.width - width) / 2), y: area.y + 6 };
  const tall = size.h === null ? Math.min(WINDOW_H, area.height) : PANEL_TOP + size.h + EDGE;
  const pad = COLUMN_PAD - EDGE;
  return {
    x: Math.round(parked
      ? clamp(at.x, area.x - width + 100, area.x + area.width - 100)
      : clamp(at.x, area.x - pad, area.x + area.width - width + pad)),
    y: Math.round(clamp(at.y, area.y, area.y + area.height - tall)),
  };
}

/**
 * One step of a drag at an edge or a corner. `from` is the press: { x, y, w, h } with the main column's x and y and
 * the panel's size as it was drawn. The opposite edge stays where it is. Gives { x, y, w, h }; w or h is null when
 * this drag does not change it.
 */
function resize(edge, from, dx, dy, area) {
  const left = from.x + COLUMN_PAD;
  const right = left + from.w;
  const out = { x: from.x, y: from.y, w: null, h: null };
  if (edge.includes('e')) {
    const least = Math.max(MIN_W, Math.min(from.w, area.x + IN_VIEW - left));
    out.w = Math.round(clamp(from.w + dx, least, area.x + area.width - EDGE - left));
  } else if (edge.includes('w')) {
    const least = Math.max(MIN_W, Math.min(from.w, right - (area.x + area.width - IN_VIEW)));
    out.w = Math.round(clamp(from.w - dx, least, Math.min(right - area.x - EDGE, area.width - 2 * EDGE)));
    out.x = Math.round(right - out.w - COLUMN_PAD);
  }
  if (edge.includes('s')) {
    out.h = Math.round(clamp(from.h + dy, MIN_H, area.y + area.height - EDGE - PANEL_TOP - from.y));
  }
  return out;
}

/** Names one screen at one resolution and scale, so that a saved place is used as it is only there. */
const screenKey = ({ bounds: b }) => [b.x, b.y, b.width, b.height].join(',');

module.exports = { SIDE_W, COLUMN_PAD, PANEL_TOP, EDGE, NORMAL_W, SCREEN_NORMAL_W, MODES, MIN_W, MIN_H, EDGES, readWish, wishSettings, fit, windowBounds, panelRect, place, resize, screenKey };
