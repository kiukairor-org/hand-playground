// gestures.js — pure gesture logic, no DOM. Runs in the browser and in Node (see test/).
//
//   HandTracker : raw 21-point detections  -> smoothed, identified hands with a pinch state
//   PaneEngine  : pointers (hands / mouse) -> pane drag, two-hand resize, drop-on-trash delete
//
// All coordinates are screen pixels.

export const DEFAULTS = Object.freeze({
  pinchGrab: 0.30,   // pinch starts when thumb-index distance / hand size drops below this
  releaseGap: 0.15,  // ...and ends when it rises above pinchGrab + releaseGap (hysteresis)
  smoothing: 50,     // 0 = raw points, 100 = heavy smoothing
});

export const HAND_CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20], [0, 17],
];

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ---------------------------------------------------------------- smoothing

// One Euro filter: strong smoothing when the hand is still (kills jitter),
// little smoothing when it moves fast (keeps lag low).
const lpAlpha = (cutoffHz, dt) => 1 / (1 + 1 / (2 * Math.PI * cutoffHz * dt));

class OneEuro {
  constructor() { this.x = null; this.dx = 0; this.t = 0; }
  filter(x, t, minCutoff, beta) {
    if (this.x === null) { this.x = x; this.t = t; return x; }
    const dt = Math.max(1e-3, t - this.t);
    this.t = t;
    const rawDx = (x - this.x) / dt;
    this.dx += lpAlpha(1, dt) * (rawDx - this.dx);
    this.x += lpAlpha(minCutoff + beta * Math.abs(this.dx), dt) * (x - this.x);
    return this.x;
  }
}

// slider 0..100 -> filter parameters (null = no smoothing at all)
export function smoothingParams(level) {
  if (level <= 0) return null;
  return { minCutoff: 12 * Math.pow(0.04, level / 100), beta: 0.005 };
}

// ---------------------------------------------------------------- hands

const PALM = [0, 5, 9, 13, 17];

function palmCentre(pts) {
  let x = 0, y = 0;
  for (const i of PALM) { x += pts[i].x; y += pts[i].y; }
  return { x: x / PALM.length, y: y / PALM.length };
}

// Hand size that survives a tilted hand: the larger of palm length and (scaled) palm width.
export function handSize(pts) {
  return Math.max(dist(pts[0], pts[9]), dist(pts[5], pts[17]) * 1.25, 1e-6);
}

export function pinchRatio(pts) {
  return dist(pts[4], pts[8]) / handSize(pts);
}

export class HandTracker {
  /** @param settings live object {pinchGrab, releaseGap, smoothing} — read on every update */
  constructor(settings) {
    this.settings = settings;
    this.tracks = [];
    this.nextId = 1;
    this.lostMs = 180;   // a hand that vanishes keeps its state this long (camera dropouts)
  }

  /**
   * @param detections [{points:[{x,y} x21], label}]
   * @param tMs timestamp in ms
   * @returns live tracks
   */
  update(detections, tMs) {
    const s = this.settings;
    const sp = smoothingParams(s.smoothing);
    const t = tMs / 1000;

    // match detections to existing tracks: nearest palm first
    const pairs = [];
    detections.forEach((d, di) => {
      d._palm = palmCentre(d.points);
      d._size = handSize(d.points);
      this.tracks.forEach((tr, ti) => {
        const dd = dist(d._palm, tr.rawPalm);
        if (dd < Math.max(tr.size * 4, 220)) pairs.push({ di, ti, dd });
      });
    });
    pairs.sort((a, b) => a.dd - b.dd);
    const dUsed = new Set(), tUsed = new Set();
    for (const p of pairs) {
      if (dUsed.has(p.di) || tUsed.has(p.ti)) continue;
      dUsed.add(p.di); tUsed.add(p.ti);
      this._feed(this.tracks[p.ti], detections[p.di], t, tMs, sp);
    }
    detections.forEach((d, di) => {
      if (dUsed.has(di)) return;
      const tr = {
        id: this.nextId++, label: d.label || '', pts: null,
        filters: Array.from({ length: 42 }, () => new OneEuro()),
        rawPalm: d._palm, size: d._size, ratio: 1, pinching: false,
        pinch: { x: 0, y: 0 }, lastSeen: tMs, stale: false, fresh: true,
      };
      this._feed(tr, d, t, tMs, sp);
      this.tracks.push(tr);
    });
    this.expire(tMs);
    return this.tracks;
  }

  /** drop hands not seen for lostMs; call every frame, even without a new detection */
  expire(tMs) {
    for (const tr of this.tracks) tr.stale = tMs - tr.lastSeen > 1;
    this.tracks = this.tracks.filter((tr) => tMs - tr.lastSeen <= this.lostMs);
    return this.tracks;
  }

  _feed(tr, d, t, tMs, sp) {
    const s = this.settings;
    tr.lastSeen = tMs;
    tr.stale = false;
    if (d.label) tr.label = d.label;
    tr.rawPalm = d._palm;
    tr.size = d._size;
    tr.pts = d.points.map((p, i) => sp
      ? { x: tr.filters[2 * i].filter(p.x, t, sp.minCutoff, sp.beta),
          y: tr.filters[2 * i + 1].filter(p.y, t, sp.minCutoff, sp.beta) }
      : { x: p.x, y: p.y });

    // pinch: measured on the raw points (no lag), steadied by a short average + hysteresis
    const raw = pinchRatio(d.points);
    tr.ratio = tr.fresh ? raw : tr.ratio + 0.6 * (raw - tr.ratio);
    tr.fresh = false;
    const grab = s.pinchGrab, release = s.pinchGrab + s.releaseGap;
    if (!tr.pinching && tr.ratio < grab) tr.pinching = true;
    else if (tr.pinching && tr.ratio > release) tr.pinching = false;

    tr.pinch = { x: (tr.pts[4].x + tr.pts[8].x) / 2, y: (tr.pts[4].y + tr.pts[8].y) / 2 };
  }

  pointers() {
    return this.tracks.map((tr) => ({ id: 'hand' + tr.id, x: tr.pinch.x, y: tr.pinch.y, pinching: tr.pinching }));
  }
}

// ---------------------------------------------------------------- panes

const HIT_MARGIN = 14;     // px of forgiveness around a pane

export class PaneEngine {
  constructor(width, height) {
    this.panes = [];        // back-to-front is decided by pane.z
    this.events = [];       // {type:'grab'|'release'|'resize'|'delete', pane} — drained by the UI
    this.prev = new Map();  // pointer id -> was pinching last frame
    this.nextId = 1;
    this.zTop = 1;
    this.trashArmed = false;
    this.W = 0; this.H = 0;
    this.setBounds(width, height);
  }

  /** viewport size; on a change (window resize, phone rotation) panes follow proportionally */
  setBounds(w, h) {
    const W0 = this.W, H0 = this.H;
    this.W = w; this.H = h;
    this.minW = Math.min(170, w * 0.36);                  // smallest pane width
    const r = clamp(Math.min(w, h) * 0.09, 38, 64);       // trash scales down on a phone
    this.trash = { x: w - r - 26, y: h - r - 26, r };
    if (!W0 || !H0 || (W0 === w && H0 === h)) return;
    for (const p of this.panes) {
      const cx = (p.x + p.w / 2) * (w / W0), cy = (p.y + p.h / 2) * (h / H0);
      const s = Math.min(1, (w * 0.92) / p.w, (h * 0.92) / p.h);
      p.w *= s; p.h *= s;
      p.x = clamp(cx - p.w / 2, 8, Math.max(8, w - p.w - 8));
      p.y = clamp(cy - p.h / 2, 8, Math.max(8, h - p.h - 8));
      p.grab = null; p.holders = [];                       // a rotation drops whatever was held
    }
  }

  addPane(p) {
    const pane = {
      id: this.nextId++, key: p.key || null, title: p.title || '', kind: p.kind || 'note',
      x: p.x, y: p.y, w: p.w, h: p.h, z: this.zTop++,
      holders: [], grab: null, hover: false, overTrash: false,
    };
    this.panes.push(pane);
    return pane;
  }

  clear() { this.panes = []; }   // pointer history is kept: a pinch held through a reset grabs nothing
  byKey(key) { return this.panes.find((p) => p.key === key) || null; }

  _hit(x, y) {
    let best = null;
    for (const p of this.panes) {
      if (x >= p.x - HIT_MARGIN && x <= p.x + p.w + HIT_MARGIN &&
          y >= p.y - HIT_MARGIN && y <= p.y + p.h + HIT_MARGIN &&
          (!best || p.z > best.z)) best = p;
    }
    return best;
  }

  _inTrash(pt) { return dist(pt, this.trash) <= this.trash.r * 1.25; }

  _anchorDrag(pane, pt) { pane.grab = { mode: 'drag', ox: pt.x - pane.x, oy: pt.y - pane.y }; }

  _anchorResize(pane, a, b) {
    const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    pane.grab = {
      mode: 'resize', d0: Math.max(dist(a, b), 20), w0: pane.w, h0: pane.h,
      cx: pane.x + pane.w / 2 - mx, cy: pane.y + pane.h / 2 - my,
    };
  }

  /** @param pointers [{id, x, y, pinching}] — hands and/or the mouse */
  update(pointers) {
    const byId = new Map(pointers.map((p) => [p.id, p]));

    // 1. releases
    for (const pane of [...this.panes]) {
      if (!pane.holders.length) continue;
      const before = pane.holders.length;
      const kept = [], let_go = [];
      for (const id of pane.holders) {
        const pt = byId.get(id);
        if (pt && pt.pinching) kept.push(id); else let_go.push(pt || null);
      }
      if (kept.length === before) continue;
      pane.holders = kept;
      if (kept.length === 1) {
        this._anchorDrag(pane, byId.get(kept[0]));
      } else if (kept.length === 0) {
        pane.grab = null;
        // deliberate drop on the trash: one hand was carrying it and opened over the trash.
        // A hand that simply vanished (let_go[0] === null) never deletes.
        const pt = let_go[0];
        if (before === 1 && pt && this._inTrash(pt)) {
          this.panes = this.panes.filter((p) => p !== pane);
          this.events.push({ type: 'delete', pane });
        } else {
          this.events.push({ type: 'release', pane });
        }
      }
    }

    // 2. new pinches grab what is under them
    const holding = new Set(this.panes.flatMap((p) => p.holders));
    for (const pt of pointers) {
      if (!pt.pinching || this.prev.get(pt.id) || holding.has(pt.id)) continue;
      const pane = this._hit(pt.x, pt.y);
      if (!pane || pane.holders.length >= 2) continue;
      pane.holders.push(pt.id);
      pane.z = this.zTop++;
      if (pane.holders.length === 1) {
        this._anchorDrag(pane, pt);
        this.events.push({ type: 'grab', pane });
      } else {
        this._anchorResize(pane, byId.get(pane.holders[0]), pt);
        this.events.push({ type: 'resize', pane });
      }
    }

    // 3. move / resize
    this.trashArmed = false;
    for (const pane of this.panes) {
      pane.overTrash = false;
      const g = pane.grab;
      if (g && g.mode === 'drag' && pane.holders.length === 1) {
        const pt = byId.get(pane.holders[0]);
        pane.x = pt.x - g.ox;
        pane.y = pt.y - g.oy;
        pane.overTrash = this._inTrash(pt);
        if (pane.overTrash) this.trashArmed = true;
      } else if (g && g.mode === 'resize' && pane.holders.length === 2) {
        const a = byId.get(pane.holders[0]), b = byId.get(pane.holders[1]);
        const maxS = Math.min((this.W * 0.92) / g.w0, (this.H * 0.92) / g.h0);
        const minS = Math.min(1, this.minW / g.w0);
        const s = clamp(dist(a, b) / g.d0, minS, Math.max(maxS, minS));
        pane.w = g.w0 * s;
        pane.h = g.h0 * s;
        pane.x = (a.x + b.x) / 2 + g.cx * s - pane.w / 2;
        pane.y = (a.y + b.y) / 2 + g.cy * s - pane.h / 2;
      }
      // never lose a pane off-screen: keep at least 60 px of it reachable
      pane.x = clamp(pane.x, 60 - pane.w, this.W - 60);
      pane.y = clamp(pane.y, 60 - pane.h, this.H - 60);
      pane.hover = !pane.holders.length &&
        pointers.some((pt) => !pt.pinching && this._hit(pt.x, pt.y) === pane);
    }

    this.prev = new Map(pointers.map((p) => [p.id, p.pinching]));
  }

  drainEvents() { const e = this.events; this.events = []; return e; }
}
