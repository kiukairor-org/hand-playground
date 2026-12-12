// layout.js — where the starting panes go, for wide screens and for a phone held upright.
// Pure logic (also used by the Node test).

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export const isPortrait = (W, H) => H > W * 1.1;

export function defaultPanes(W, H) {
  if (isPortrait(W, H)) {
    const wt = W * 0.62, wg = W * 0.56, ws = W * 0.5;
    return [
      { key: 'tracking', kind: 'tracking', title: 'Tracking', x: W * 0.19, y: H * 0.12, w: wt, h: wt * 0.62 },
      { key: 'guide', kind: 'guide', title: 'Gestures', x: W * 0.05, y: H * 0.35, w: wg, h: wg * 0.68 },
      { key: 'scratch', kind: 'scratch', title: 'Throw me away', x: W * 0.08, y: H * 0.60, w: ws, h: ws * 0.6 },
    ];
  }
  const wg = clamp(W * 0.26, 240, 380), wt = clamp(W * 0.24, 220, 340), ws = clamp(W * 0.2, 180, 280);
  return [
    { key: 'guide', kind: 'guide', title: 'Gestures', x: W * 0.06, y: H * 0.16, w: wg, h: wg * 0.68 },
    { key: 'tracking', kind: 'tracking', title: 'Tracking', x: (W - wt) / 2 + W * 0.02, y: H * 0.12, w: wt, h: wt * 0.62 },
    { key: 'scratch', kind: 'scratch', title: 'Throw me away', x: W * 0.70, y: H * 0.18, w: ws, h: ws * 0.6 },
  ];
}

/** how far the simulation drags the "guide" pane, as fractions of the viewport (keeps it clear of the others) */
export const simDrag = (W, H) => (isPortrait(W, H) ? [0.28, 0.03] : [0.04, 0.20]);

/** a pane spawned with N / the + button: sized for the screen, cascading so several do not stack exactly */
export function newPane(W, H, n) {
  const w = isPortrait(W, H) ? W * 0.5 : clamp(W * 0.2, 180, 300);
  const h = w * 0.62;
  const k = (n % 6) * 26;
  return {
    kind: 'note', title: 'Pane ' + String(n).padStart(2, '0'),
    x: clamp((W - w) / 2 - 60 + k, 8, W - w - 8), y: clamp(H * 0.42 - h / 2 - 50 + k, 8, H - h - 8), w, h,
  };
}
