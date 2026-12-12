// Run:  node --test test/
// Gesture logic with synthetic hand points — no browser, no camera.
import test from 'node:test';
import assert from 'node:assert/strict';
import { HandTracker, PaneEngine, DEFAULTS, pinchRatio } from '../web/gestures.js';
import { createSim, synthHand } from '../web/sim.js';
import { defaultPanes, simDrag } from '../web/layout.js';

const noJitter = () => 0.5;   // deterministic "random"

function seeded(seed = 1) {   // small deterministic PRNG for jitter
  let s = seed;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

test('synthetic hand: open is far above the release threshold, pinched far below grab', () => {
  const open = pinchRatio(synthHand(500, 400, 60, 0, false, 0, noJitter));
  const shut = pinchRatio(synthHand(500, 400, 60, 1, false, 0, noJitter));
  assert.ok(open > DEFAULTS.pinchGrab + DEFAULTS.releaseGap + 0.3, `open ratio ${open}`);
  assert.ok(shut < DEFAULTS.pinchGrab - 0.15, `pinched ratio ${shut}`);
});

test('pinch hysteresis: a ratio between the two thresholds keeps the current state', () => {
  const s = { ...DEFAULTS, smoothing: 0 };
  const tr = new HandTracker(s);
  let t = 0;
  const feed = (pinch, n = 12) => { let last; for (let i = 0; i < n; i++) last = tr.update([{ points: synthHand(500, 400, 60, pinch, false, 0, noJitter), label: 'Right' }], (t += 16)); return last[0]; };
  // find a pinch amount whose ratio sits between grab and release
  let mid = null;
  for (let p = 0; p <= 1; p += 0.01) { const r = pinchRatio(synthHand(0, 0, 60, p, false, 0, noJitter)); if (r > s.pinchGrab + 0.03 && r < s.pinchGrab + s.releaseGap - 0.03) { mid = p; break; } }
  assert.ok(mid !== null, 'found an in-between pinch amount');
  assert.equal(feed(0).pinching, false, 'open hand is not pinching');
  assert.equal(feed(mid).pinching, false, 'in-between from open: still not pinching');
  assert.equal(feed(1).pinching, true, 'closed: pinching');
  assert.equal(feed(mid).pinching, true, 'in-between from closed: still pinching');
  assert.equal(feed(0).pinching, false, 'open again: released');
});

test('smoothing reduces jitter on a still hand', () => {
  const spread = (smoothing) => {
    const tr = new HandTracker({ ...DEFAULTS, smoothing });
    const rnd = seeded(7);
    const xs = [];
    for (let i = 0; i < 240; i++) { const h = tr.update([{ points: synthHand(500, 400, 60, 0, false, 4, rnd), label: 'Right' }], i * 16.7)[0]; if (i > 60) xs.push(h.pts[8].x); }
    const m = xs.reduce((a, b) => a + b) / xs.length;
    return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length);
  };
  const raw = spread(0), smooth = spread(50);
  assert.ok(smooth < raw * 0.5, `std raw ${raw.toFixed(2)} px vs smoothed ${smooth.toFixed(2)} px`);
});

test('hand identity survives a short dropout and two hands swapping order', () => {
  const tr = new HandTracker({ ...DEFAULTS, smoothing: 0 });
  const A = (x) => ({ points: synthHand(x, 400, 60, 0, false, 0, noJitter), label: 'Right' });
  const B = (x) => ({ points: synthHand(x, 400, 60, 0, true, 0, noJitter), label: 'Left' });
  let t = 0;
  let tracks = tr.update([A(300), B(900)], (t += 16));
  const [idA, idB] = tracks.map((x) => x.id);
  tracks = tr.update([B(905), A(305)], (t += 16));           // detector returns them in the other order
  assert.equal(tracks.find((x) => x.id === idA).label, 'Right');
  assert.equal(tracks.find((x) => x.id === idB).label, 'Left');
  tracks = tr.update([B(910)], (t += 16));                   // A missing for a few frames
  tracks = tr.update([B(910)], (t += 16));
  assert.ok(tracks.some((x) => x.id === idA), 'A kept during a short dropout');
  tracks = tr.update([A(310), B(915)], (t += 16));
  assert.deepEqual(tracks.map((x) => x.id).sort(), [idA, idB].sort(), 'same ids after the dropout');
  tracks = tr.update([B(915)], (t += 400));                  // A gone for good
  assert.ok(!tracks.some((x) => x.id === idA), 'A dropped after the grace period');
});

test('engine: drag, two-pointer resize, trash delete, and no delete when the hand just vanishes', () => {
  const e = new PaneEngine(1280, 720);
  const p = e.addPane({ key: 'a', x: 100, y: 100, w: 300, h: 200 });
  e.update([{ id: 'h1', x: 200, y: 200, pinching: false }]);
  assert.equal(p.hover, true, 'open hand over the pane hovers it');
  e.update([{ id: 'h1', x: 200, y: 200, pinching: true }]);
  e.update([{ id: 'h1', x: 260, y: 230, pinching: true }]);
  assert.deepEqual([p.x, p.y], [160, 130], 'pane follows the pinch');
  // second hand pinches the same pane -> resize
  e.update([{ id: 'h1', x: 260, y: 230, pinching: true }, { id: 'h2', x: 400, y: 230, pinching: true }]);
  e.update([{ id: 'h1', x: 190, y: 230, pinching: true }, { id: 'h2', x: 470, y: 230, pinching: true }]);
  assert.ok(Math.abs(p.w - 600) < 1e-6 && Math.abs(p.h - 400) < 1e-6, `stretched x2 -> ${p.w}x${p.h}`);
  // one hand lets go -> back to a drag, no jump
  const before = [p.x, p.y];
  e.update([{ id: 'h1', x: 190, y: 230, pinching: true }, { id: 'h2', x: 470, y: 230, pinching: false }]);
  assert.deepEqual([p.x, p.y], before, 'no jump when going back to one hand');
  // a pinch that starts outside a pane grabs nothing even if it moves over one
  const q = e.addPane({ key: 'b', x: 900, y: 60, w: 200, h: 120 });
  e.update([{ id: 'h1', x: 190, y: 230, pinching: true }, { id: 'h3', x: 860, y: 400, pinching: true }]);
  e.update([{ id: 'h1', x: 190, y: 230, pinching: true }, { id: 'h3', x: 1000, y: 100, pinching: true }]);
  assert.equal(q.holders.length, 0, 'pinch started outside: no grab');
  // hand vanishes over the trash: release, never delete
  e.update([{ id: 'h1', x: e.trash.x, y: e.trash.y, pinching: true }]);
  assert.equal(e.trashArmed, true, 'trash arms while a pane is held over it');
  e.update([]);
  assert.ok(e.panes.includes(p), 'vanished hand does not delete');
  // deliberate drop on the trash deletes
  e.update([{ id: 'h4', x: p.x + 20, y: p.y + 20, pinching: false }]);
  e.update([{ id: 'h4', x: p.x + 20, y: p.y + 20, pinching: true }]);
  e.update([{ id: 'h4', x: e.trash.x, y: e.trash.y, pinching: true }]);
  e.update([{ id: 'h4', x: e.trash.x, y: e.trash.y, pinching: false }]);
  assert.ok(!e.panes.includes(p), 'dropped on the trash: deleted');
  assert.ok(e.drainEvents().some((ev) => ev.type === 'delete'), 'delete event emitted');
});

test('engine: rotation (bounds change) keeps every pane and the trash on screen', () => {
  const e = new PaneEngine(1280, 720);
  defaultPanes(1280, 720).forEach((p) => e.addPane(p));
  e.setBounds(390, 844);
  for (const p of e.panes) {
    assert.ok(p.x >= 0 && p.x + p.w <= 390 + 1e-6 && p.y >= 0 && p.y + p.h <= 844 + 1e-6, `pane ${p.key} inside: ${JSON.stringify([p.x, p.y, p.w, p.h])}`);
  }
  assert.ok(e.trash.x + e.trash.r < 390 && e.trash.y + e.trash.r < 844, 'trash inside');
});

// the full scripted loop, through tracker + engine, at several screen sizes
for (const [W, H, name] of [[1440, 900, 'laptop'], [1920, 1080, 'desktop'], [390, 844, 'phone portrait'], [844, 390, 'phone landscape']]) {
  test(`simulation end to end — ${name} ${W}x${H}: drag moves, stretch resizes, trash deletes`, () => {
    const settings = { ...DEFAULTS };
    const tracker = new HandTracker(settings);
    const engine = new PaneEngine(W, H);
    defaultPanes(W, H).forEach((p) => engine.addPane(p));
    for (const p of engine.panes) assert.ok(p.x >= 0 && p.y >= 0 && p.x + p.w <= W && p.y + p.h <= H, `default pane ${p.key} on screen`);
    let loops = 0;
    const sim = createSim(engine, () => { loops++; }, { random: seeded(3), drag: simDrag });
    const guide0 = { ...engine.byKey('guide') }, track0 = { ...engine.byKey('tracking') };
    const seen = {};
    let maxW = 0;
    for (let t = 0; t < (sim.total + 0.5) * 1000 && !loops; t += 1000 / 60) {
      tracker.update(sim.detections(t), t);
      engine.update(tracker.pointers());
      const tp = engine.byKey('tracking');
      if (tp) maxW = Math.max(maxW, tp.w);
      for (const m of Object.keys(sim.marks)) if (!seen[m]) {
        seen[m] = true;
        if (m === 'dragged') {
          const g = engine.byKey('guide');
          assert.ok(Math.hypot(g.x - guide0.x, g.y - guide0.y) > Math.min(W, H) * 0.1, `guide moved (${g.x - guide0.x}, ${g.y - guide0.y})`);
          assert.ok(Math.abs(g.w - guide0.w) < 1e-6, 'drag does not resize');
        }
        if (m === 'stretched') {
          const tp2 = engine.byKey('tracking');
          assert.ok(tp2.w > track0.w * 1.2, `tracking pane stretched ${track0.w.toFixed(0)} -> ${tp2.w.toFixed(0)}`);
          assert.ok(Math.abs(tp2.w / tp2.h - track0.w / track0.h) < 1e-6, 'aspect kept');
        }
        if (m === 'trashed') {
          // the release needs one more frame above the release threshold
        }
      }
    }
    assert.deepEqual(Object.keys(seen).sort(), ['dragged', 'stretched', 'trashed']);
    assert.equal(engine.byKey('scratch'), null, 'scratch pane deleted via the trash');
    assert.ok(engine.byKey('guide') && engine.byKey('tracking'), 'the other panes survive');
    assert.equal(loops, 1, 'script reached its end');
  });
}
