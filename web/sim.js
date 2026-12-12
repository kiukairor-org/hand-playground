// sim.js — scripted hands for ?sim=1. Produces the same 21-point detections the camera
// pipeline produces, so the whole gesture path (tracking, smoothing, pinch, panes) is exercised
// without a webcam. Pure logic: also used by the Node test.
//
// The loop: drag pane "guide", stretch pane "tracking" with both hands, throw pane "scratch"
// in the trash, then start again.

// Hand template in units of palm length (wrist -> middle knuckle = 1). x right, y down.
const OPEN = [
  [0, 0],
  [-0.30, -0.15], [-0.55, -0.40], [-0.72, -0.65], [-0.85, -0.88],
  [-0.28, -0.95], [-0.34, -1.35], [-0.37, -1.62], [-0.39, -1.85],
  [0, -1.00], [0, -1.45], [0, -1.75], [0, -2.00],
  [0.24, -0.93], [0.28, -1.33], [0.30, -1.60], [0.31, -1.82],
  [0.45, -0.78], [0.55, -1.08], [0.60, -1.28], [0.63, -1.45],
];
// thumb and index curled together
const PINCHED = OPEN.map((p) => p.slice());
PINCHED[2] = [-0.52, -0.45]; PINCHED[3] = [-0.60, -0.80]; PINCHED[4] = [-0.50, -1.10];
PINCHED[6] = [-0.40, -1.33]; PINCHED[7] = [-0.52, -1.40]; PINCHED[8] = [-0.48, -1.14];

const lerp = (a, b, t) => a + (b - a) * t;
const ease = (t) => t * t * (3 - 2 * t);

/** 21 points for a hand whose pinch point (thumb/index midpoint) sits at (x, y). */
export function synthHand(x, y, size, pinch, mirror, jitter = 0, rnd = Math.random) {
  const pts = OPEN.map((o, i) => [lerp(o[0], PINCHED[i][0], pinch), lerp(o[1], PINCHED[i][1], pinch)]);
  const px = (pts[4][0] + pts[8][0]) / 2, py = (pts[4][1] + pts[8][1]) / 2;
  const m = mirror ? -1 : 1;
  return pts.map(([hx, hy]) => ({
    x: x + (hx - px) * m * size + (rnd() - 0.5) * 2 * jitter,
    y: y + (hy - py) * size + (rnd() - 0.5) * 2 * jitter,
  }));
}

const centre = (p) => ({ x: p.x + p.w / 2, y: p.y + p.h / 2 });

/**
 * @param engine PaneEngine (read for pane positions, bounds and trash)
 * @param onLoop called when the script restarts — the app resets the panes there
 * @param opts {drag, jitter, random} — drag comes from layout.js (simDrag) so the path suits the screen shape
 */
export function createSim(engine, onLoop = () => {}, opts = {}) {
  const jitter = opts.jitter ?? 1.2;
  const drag = opts.drag ?? (() => [0.04, 0.20]);   // (W, H) -> how far to drag "guide", in viewport fractions
  const rnd = opts.random ?? Math.random;
  const rest = (side) => () => ({ x: engine.W * (side === 'R' ? 0.74 : 0.26), y: engine.H * 0.86 });
  const pane = (key, fx = 0.5, fy = 0.5) => (cur) => {
    const p = engine.byKey(key);
    return p ? { x: p.x + p.w * fx, y: p.y + p.h * fy } : cur;
  };
  const by = (fx, fy) => (cur) => ({ x: cur.x + engine.W * fx, y: cur.y + engine.H * fy });
  const trash = () => () => ({ x: engine.trash.x, y: engine.trash.y });

  // each step: duration (s) and, per hand, where to go and/or the pinch amount to reach
  const steps = [
    { d: 1.0, R: { to: rest('R') }, L: { to: rest('L') } },
    { d: 1.2, R: { to: pane('guide') } },
    { d: 0.4, R: { pinch: 1 } },
    { d: 1.8, R: { to: (cur) => by(...drag(engine.W, engine.H))(cur) }, mark: 'dragged' },
    { d: 0.4, R: { pinch: 0 } },
    { d: 1.3, R: { to: pane('tracking', 0.68, 0.5) }, L: { to: pane('tracking', 0.32, 0.5) } },
    { d: 0.4, R: { pinch: 1 }, L: { pinch: 1 } },
    { d: 1.6, R: { to: by(0.035, -0.01) }, L: { to: by(-0.035, 0.01) }, mark: 'stretched' },
    { d: 0.7 },
    { d: 1.2, R: { to: by(-0.02, 0.005) }, L: { to: by(0.02, -0.005) } },
    { d: 0.4, R: { pinch: 0 }, L: { pinch: 0 } },
    { d: 1.3, R: { to: pane('scratch') }, L: { to: rest('L') } },
    { d: 0.4, R: { pinch: 1 } },
    { d: 1.8, R: { to: trash() } },
    { d: 0.5 },
    { d: 0.4, R: { pinch: 0 }, mark: 'trashed' },
    { d: 1.4, R: { to: rest('R') } },
  ];
  const total = steps.reduce((a, s) => a + s.d, 0);

  const hands = {
    R: { pos: rest('R')(), pinch: 0, from: null, to: null, p0: 0, p1: 0 },
    L: { pos: rest('L')(), pinch: 0, from: null, to: null, p0: 0, p1: 0 },
  };
  let t0 = null, idx = -1, stepStart = 0;
  const marks = {};

  function enter(i) {
    idx = i;
    const st = steps[i];
    for (const k of ['R', 'L']) {
      const h = hands[k], spec = st[k] || {};
      h.from = { ...h.pos };
      h.to = spec.to ? spec.to(h.pos) : { ...h.pos };
      h.p0 = h.pinch;
      h.p1 = spec.pinch ?? h.pinch;
    }
  }

  return {
    total,
    marks,   // name -> true once that step has completed (used by the tests)
    /** @returns [{points, label}] for time tMs (monotonic) */
    detections(tMs) {
      if (t0 === null) { t0 = tMs; stepStart = 0; enter(0); }
      let t = (tMs - t0) / 1000;
      while (t - stepStart >= steps[idx].d) {
        // land exactly on the step's end state before moving on
        for (const k of ['R', 'L']) { hands[k].pos = { ...hands[k].to }; hands[k].pinch = hands[k].p1; }
        if (steps[idx].mark) marks[steps[idx].mark] = true;
        stepStart += steps[idx].d;
        if (idx + 1 >= steps.length) {
          onLoop();
          t0 = tMs; t = 0; stepStart = 0;
          for (const m of Object.keys(marks)) delete marks[m];
          enter(0);
        } else enter(idx + 1);
      }
      const u = ease(Math.min(1, (t - stepStart) / steps[idx].d));
      const size = Math.min(80, Math.max(30, Math.min(engine.W, engine.H) * 0.085));
      const out = [];
      for (const k of ['R', 'L']) {
        const h = hands[k];
        h.pos = { x: lerp(h.from.x, h.to.x, u), y: lerp(h.from.y, h.to.y, u) };
        h.pinch = lerp(h.p0, h.p1, u);
        out.push({ label: k === 'R' ? 'Right' : 'Left', points: synthHand(h.pos.x, h.pos.y, size, h.pinch, k === 'L', jitter, rnd) });
      }
      return out;
    },
  };
}
