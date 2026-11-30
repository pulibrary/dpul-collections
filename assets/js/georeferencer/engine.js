// CPU side of the in-browser georeferencer: the sheet's ink / distance / mask maps, OSM sampling for the corridor score, label geometry and the
// label least-squares snap. Transform convention (shared with the server's Geometry): T = [s, th, tx, ty],
// world (m) = s * R(th) * [u, -v] + t  for canvas pixel (u, v); {a, b} = s * {cos th, sin th}.

export const fwd = ([s, th, tx, ty], u, v) => {
  const c = Math.cos(th), n = Math.sin(th);
  return [s * (c * u + n * v) + tx, s * (n * u - c * v) + ty];
};
export const inv = ([s, th, tx, ty], x, y) => {
  const c = Math.cos(th), n = Math.sin(th), dx = (x - tx) / s, dy = (y - ty) / s;
  return [c * dx + n * dy, n * dx - c * dy];
};
export const toAB = ([s, th, tx, ty]) => ({ a: s * Math.cos(th), b: s * Math.sin(th), tx, ty });
export const fromAB = ({ a, b, tx, ty }) => [Math.hypot(a, b), Math.atan2(b, a), tx, ty];

export const nextFrame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
const nextTick = () => new Promise((r) => setTimeout(r, 0)); // also in workers

// ---- sheet maps -------------------------------------------------------------------------

const reflect = (i, n) => (i < 0 ? -i : i >= n ? 2 * n - 2 - i : i); // BORDER_REFLECT_101

// box mean (cv2.blur, ksize k, reflect-101 border), separable sliding sums
function boxBlur(src, W, H, k) {
  const r = k >> 1, tmp = new Float32Array(W * H), out = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    const o = y * W;
    let s = 0;
    for (let i = -r; i <= r; i++) s += src[o + reflect(i, W)];
    for (let x = 0; x < W; x++) {
      tmp[o + x] = s;
      s += src[o + reflect(x + r + 1, W)] - src[o + reflect(x - r, W)];
    }
  }
  for (let x = 0; x < W; x++) {
    let s = 0;
    for (let i = -r; i <= r; i++) s += tmp[reflect(i, H) * W + x];
    for (let y = 0; y < H; y++) {
      out[y * W + x] = s / (k * k);
      s += tmp[reflect(y + r + 1, H) * W + x] - tmp[reflect(y - r, H) * W + x];
    }
  }
  return out;
}

// separable binary dilate (max) / erode (min) with a k x k square; outside = no-op
function morph(src, W, H, k, isMax) {
  const r = k >> 1, tmp = new Uint8Array(W * H), out = new Uint8Array(W * H);
  const pick = isMax ? (a, b) => a | b : (a, b) => a & b;
  for (let y = 0; y < H; y++) {
    const o = y * W;
    for (let x = 0; x < W; x++) {
      let v = isMax ? 0 : 1;
      for (let i = Math.max(0, x - r); i <= Math.min(W - 1, x + r); i++) v = pick(v, src[o + i]);
      tmp[o + x] = v;
    }
  }
  for (let x = 0; x < W; x++)
    for (let y = 0; y < H; y++) {
      let v = isMax ? 0 : 1;
      for (let i = Math.max(0, y - r); i <= Math.min(H - 1, y + r); i++) v = pick(v, tmp[i * W + x]);
      out[y * W + x] = v;
    }
  return out;
}

// exact Euclidean distance (px) to the nearest ink pixel (Felzenszwalb & Huttenlocher)
function edt(ink, W, H) {
  const INF = 1e20, g = new Float32Array(W * H);
  const n = Math.max(W, H), f = new Float64Array(n), d = new Float64Array(n), z = new Float64Array(n + 1);
  const v = new Int32Array(n);
  const pass = (len) => {
    let k = 0; v[0] = 0; z[0] = -INF; z[1] = INF;
    const cross = (q, p) => (f[q] + q * q - (f[p] + p * p)) / (2 * q - 2 * p);
    for (let q = 1; q < len; q++) {
      let s = cross(q, v[k]);
      while (s <= z[k]) { k--; s = cross(q, v[k]); }
      k++; v[k] = q; z[k] = s; z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < len; q++) {
      while (z[k + 1] < q) k++;
      d[q] = (q - v[k]) ** 2 + f[v[k]];
    }
  };
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) f[y] = ink[y * W + x] ? 0 : INF;
    pass(H);
    for (let y = 0; y < H; y++) g[y * W + x] = d[y];
  }
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) f[x] = g[y * W + x];
    pass(W);
    for (let x = 0; x < W; x++) g[y * W + x] = Math.sqrt(d[x]);
  }
  return g;
}

/** the sheet's ink maps, once per canvas. img: {w, h, d: RGBA} of the "3000," image;
 *  width: the canvas width it was cut from -> {W, H, f, ink (dilated), dt} */
export async function prepareInk(img, width, onStep = () => {}) {
  const W = img.w, H = img.h, f = W / width, px = img.d;
  onStep("ink"); await nextTick();
  const V = new Float32Array(W * H), S = new Uint8Array(W * H), water = new Uint8Array(W * H);
  for (let i = 0, j = 0; i < W * H; i++, j += 4) {
    const r = px[j], g = px[j + 1], b = px[j + 2], mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    V[i] = mx; S[i] = mx === 0 ? 0 : Math.round((255 * (mx - mn)) / mx);
    // printed water: blue-green by hue, at least faintly coloured, not dark (on photographed tan
    // paper the water is hue ~150 at saturation ~0.1, no more saturated than the paper)
    if (S[i] >= 13 && mx >= 80 && mx !== mn) {
      const h = mx === r ? ((g - b) / (mx - mn) + 6) % 6 : mx === g ? (b - r) / (mx - mn) + 2 : (r - g) / (mx - mn) + 4;
      if (h * 60 >= 110 && h * 60 <= 230) water[i] = 1;
    }
  }
  const bl = boxBlur(V, W, H, 31), ink = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) ink[i] = V[i] < Math.round(bl[i]) - 25 || V[i] < 110 || S[i] > 70 ? 1 : 0;
  dropSpecks(ink, W, H, W / 3000);
  onStep("corridors"); await nextTick();
  // water widened ~6 px (a waterway's centre line inside its drawn channel, or at its edge)
  return { W, H, f, ink: morph(ink, W, H, 5, true), dt: edt(ink, W, H), water: morph(water, W, H, 13, true) };
}

// Clears small ink marks: the dashed water-pipe lines Sanborn maps draw down the middle of
// streets, hydrant dots and the strokes of lettering. A dashed pipe line splits a street into
// two narrow halves, so the corridor test failed true fits on it (and refinement pushed them
// off centre). Block outlines and buildings are large marks and stay. k: image width / 3000.
function dropSpecks(ink, W, H, k) {
  const maxSide = 60 * k, minArea = 300 * k * k, seen = new Uint8Array(W * H);
  const stack = new Int32Array(W * H), comp = new Int32Array(W * H);
  for (let s0 = 0; s0 < W * H; s0++) {
    if (!ink[s0] || seen[s0]) continue;
    let sp = 0, n = 0, x0 = W, x1 = 0, y0 = H, y1 = 0;
    seen[s0] = 1; stack[sp++] = s0;
    while (sp) {
      const i = stack[--sp], x = i % W, y = (i - x) / W;
      comp[n++] = i;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= H) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, j = yy * W + xx;
          if (xx >= 0 && xx < W && ink[j] && !seen[j]) { seen[j] = 1; stack[sp++] = j; }
        }
      }
    }
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    // small, and either tiny or thin strokes (a solid small building stays)
    if (Math.max(bw, bh) < maxSide && (n < minArea || n < 0.45 * bw * bh)) for (let m = 0; m < n; m++) ink[comp[m]] = 0;
  }
}

/** a part of the sheet: the ink maps plus the part's eroded mask, centre and radius */
export function partSheet(inkMaps, maskPoly) {
  const { W, H, f } = inkMaps;
  const cv = new OffscreenCanvas(W, H), ctx = cv.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#fff"; ctx.beginPath();
  maskPoly.forEach(([x, y], k) => (k ? ctx.lineTo(x * f, y * f) : ctx.moveTo(x * f, y * f)));
  ctx.closePath(); ctx.fill();
  const a = ctx.getImageData(0, 0, W, H).data, m0 = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) m0[i] = a[4 * i + 3] > 127 ? 1 : 0;
  const mask = morph(m0, W, H, 15, false);
  const cx = maskPoly.reduce((s, p) => s + p[0], 0) / maskPoly.length;
  const cy = maskPoly.reduce((s, p) => s + p[1], 0) / maskPoly.length;
  const radius = Math.max(...maskPoly.map(([x, y]) => Math.hypot(x - cx, y - cy)));
  return { ...inkMaps, mask, maskPoly, centre: [cx, cy], radius };
}

/** both at once (the interactive editor) */
export async function prepareSheet(img, width, maskPoly, onStep = () => {}) {
  return partSheet(await prepareInk(img, width, onStep), maskPoly);
}

// ---- OSM ----------------------------------------------------------------------------------

/** drawn streets every 3 m with unit normals; railways every 3 m with nx = 9 */
export function samplePoints(lines) {
  const out = [];
  for (const L of lines) {
    const kind = L[0];
    for (let i = 1; i + 3 < L.length; i += 2) {
      const ax = L[i], ay = L[i + 1], bx = L[i + 2], by = L[i + 3], dx = bx - ax, dy = by - ay;
      const len = Math.hypot(dx, dy);
      if (kind === 1 && len < 1e-6) continue;
      const n = Math.floor(len / 3) + 1;
      const nx = kind === 1 ? -dy / len : 9, ny = kind === 1 ? dx / len : 9;
      for (let k = 0; k < n; k++) out.push(ax + (dx * k) / n, ay + (dy * k) / n, nx, ny);
    }
  }
  return new Float32Array(out);
}

/** labels whose key has a modern feature: [{u, v, key, segs: Float32Array(ax, ay, bx, by...)}] */
export function targetedLabels(labels, targets) {
  return labels
    .filter((l) => targets[l.key] && targets[l.key].length >= 4)
    .map((l) => ({ name: l.name, key: l.key, u: l.px[0], v: l.px[1], h: l.height || 0, segs: targets[l.key] }));
}

export function nearestSeg(segs, x, y) { return nearestOn(segs, x, y); }

function nearestOn(segs, x, y) {
  let best = 1e18, fx = 0, fy = 0, ex = 1, ey = 0;
  for (let i = 0; i + 3 < segs.length; i += 4) {
    const ax = segs[i], ay = segs[i + 1], dx = segs[i + 2] - ax, dy = segs[i + 3] - ay;
    const L2 = Math.max(dx * dx + dy * dy, 1e-9);
    const u = Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / L2));
    const px = ax + u * dx, py = ay + u * dy, d = (x - px) ** 2 + (y - py) ** 2;
    if (d < best) { best = d; fx = px; fy = py; const l = Math.sqrt(L2); ex = dx / l; ey = dy / l; }
  }
  return { d: Math.sqrt(best), fx, fy, ex, ey };
}

export const LABEL_TOL = 8; // m: a label "on its street"

export function labelStatus(T, labs) {
  return labs.map((l) => {
    const [x, y] = fwd(T, l.u, l.v);
    return { ...l, x, y, d: nearestOn(l.segs, x, y).d };
  });
}

/** labels-only least squares: each label within `radius` m of its
 *  street is pulled onto its nearest segment; weak prior keeps the scale near s0. `turnWeight`
 *  (m of residual per degree) keeps the turn near th0: a name only pins the sheet across its own
 *  street, so a few names close together hardly fix the turn, and pulling them onto modern
 *  centrelines a few metres off the printed ones turned good placements. Against
 *  oldinsurancemaps.net's human fits of 151 Louisiana parts, snapping from the computer's fit
 *  turned it a median 1.75 deg (90th percentile 10) with no prior; at 5 m per degree it kept the
 *  turn and cut the median error from 4.8 to 4.0 m. */
export function snap(T, labs, { radius = 25, iters = 8, s0 = T[0], priorWeight = 40, th0 = T[1], turnWeight = 0 } = {}) {
  let [s, th, tx, ty] = T;
  const turnW = (turnWeight * 180) / Math.PI;
  for (let it = 0; it < iters; it++) {
    const rows = [];
    for (const l of labs) {
      const [x, y] = fwd([s, th, tx, ty], l.u, l.v);
      const n = nearestOn(l.segs, x, y);
      if (n.d > radius) continue;
      const nx = -n.ey, ny = n.ex, wx = x - tx, wy = y - ty;
      rows.push([nx * wx + ny * wy, nx * -wy + ny * wx, nx, ny, -(nx * (x - n.fx) + ny * (y - n.fy))]);
    }
    if (rows.length < 2) return null;
    // prior: log scale toward s0 (priorWeight m of residual per unit of log scale)
    rows.push([priorWeight, 0, 0, 0, -priorWeight * Math.log(s / s0)]);
    if (turnW) rows.push([0, turnW, 0, 0, -turnW * (th - th0)]);
    if (rows.length < 5) rows.push([0, 0, 0, 0, 0]);
    const A = Array.from({ length: 4 }, () => new Float64Array(5));
    for (const r of rows) for (let i = 0; i < 4; i++) { for (let j = 0; j < 4; j++) A[i][j] += r[i] * r[j]; A[i][4] += r[i] * r[4]; }
    for (let i = 0; i < 4; i++) A[i][i] += 1e-6;
    const dx = solve4(A);
    if (!dx) return null;
    s *= Math.exp(dx[0]); th += dx[1]; tx += dx[2]; ty += dx[3];
    if (Math.abs(dx[2]) < 0.02 && Math.abs(dx[3]) < 0.02) break;
  }
  return [s, th, tx, ty];
}

function solve4(A) {
  for (let c = 0; c < 4; c++) {
    let p = c;
    for (let r = c + 1; r < 4; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    if (Math.abs(A[p][c]) < 1e-12) return null;
    [A[c], A[p]] = [A[p], A[c]];
    for (let r = 0; r < 4; r++) if (r !== c) {
      const k = A[r][c] / A[c][c];
      for (let j = c; j < 5; j++) A[r][j] -= k * A[c][j];
    }
  }
  return A.map((row, i) => row[4] / row[i]);
}

/** points every `step` m along a key's segments */
export function sampleKey(segs, step) {
  const out = [];
  for (let i = 0; i + 3 < segs.length; i += 4) {
    const ax = segs[i], ay = segs[i + 1], dx = segs[i + 2] - ax, dy = segs[i + 3] - ay;
    const n = Math.floor(Math.hypot(dx, dy) / step) + 1;
    for (let k = 0; k < n; k++) out.push(ax + (dx * k) / n, ay + (dy * k) / n);
  }
  return out;
}

export function pointInPoly(x, y, poly) {
  let ins = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [x1, y1] = poly[i], [x2, y2] = poly[j];
    if (y1 > y !== y2 > y && x < ((x2 - x1) * (y - y1)) / (y2 - y1) + x1) ins = !ins;
  }
  return ins;
}

// ---- the street grid ----------------------------------------------------------------------------
// Which way the printed lines run against which way the modern streets run, both mod 90 deg (a
// grid looks the same turned a right angle). A right fit turns the one onto the other; names alone
// can't tell (a cross of labels turns about its centre with every label staying on its street).
// Checked on hand-labelled fits (both grids clear, peak >= 3): the wrong ones are a median 26 deg off,
// the right ones 1.3; the gate (> 5 deg off and under 0.3 of the best agreement) failed 28 of 35
// wrong fits and 5 of 92 good ones (irregular towns), and most right fits turned 10-20 deg. (At > 8
// deg a Salem 1895 sheet 7.7 deg off, agreement 0.04, was accepted: a sharp grid is far off at 8.)
const GRID_PEAK = 3, GRID_DELTA = 5, GRID_FIT = 0.3;

function smooth90(h) {
  const o = new Float64Array(90), k = [1, 4, 6, 4, 1];
  for (let b = 0; b < 90; b++) for (let j = -2; j <= 2; j++) o[b] += k[j + 2] * h[(b + j + 90) % 90];
  return o;
}

/** printed line directions in the part, from the distance map near the ink (its gradient runs across
 *  the nearest line), 1-degree bins mod 90 */
function printedDirections(sheet) {
  if (sheet.printedDirs) return sheet.printedDirs;
  const { W, H, dt, mask } = sheet, h = new Float64Array(90);
  for (let y = 1; y < H - 1; y++)
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      if (!mask[i] || dt[i] < 1 || dt[i] > 6) continue;
      const gx = dt[i + 1] - dt[i - 1], gy = dt[i + W] - dt[i - W];
      if (gx * gx + gy * gy < 1) continue;
      h[Math.floor((((Math.atan2(gy, gx) * 180) / Math.PI) % 90 + 90) % 90) % 90] += 1;
    }
  return (sheet.printedDirs = smooth90(h));
}

/** modern street directions (samplePoints' normals) inside a ground polygon */
function modernDirections(pts, foot) {
  const h = new Float64Array(90);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of foot) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  for (let i = 0; i < pts.length; i += 4) {
    if (pts[i + 2] === 9) continue; // railway
    const px = pts[i], py = pts[i + 1];
    if (px < x0 || px > x1 || py < y0 || py > y1 || !pointInPoly(px, py, foot)) continue;
    h[Math.floor((((Math.atan2(pts[i + 3], pts[i + 2]) * 180) / Math.PI) % 90 + 90) % 90) % 90] += 1;
  }
  return smooth90(h);
}

/** the grid check for placement T: {delta (deg from the best-agreeing rotation, -45..45), peak (how
 *  grid-like: best agreement over the mean), fit (agreement at T over the best), bad} */
export function gridCheck(sheet, pts, T) {
  const P = printedDirections(sheet), M = modernDirections(pts, sheet.maskPoly.map(([u, v]) => fwd(T, u, v)));
  const nP = Math.hypot(...P), nM = Math.hypot(...M);
  if (!nP || !nM) return { delta: 0, peak: 0, fit: 1, bad: false };
  // a fit's world direction is its rotation less the image direction (fwd flips v)
  const s = new Float64Array(90);
  for (let t = 0; t < 90; t++) {
    let a = 0;
    for (let b = 0; b < 90; b++) a += P[b] * M[(((t - b) % 90) + 90) % 90];
    s[t] = a / (nP * nM);
  }
  let best = 0;
  for (let t = 1; t < 90; t++) if (s[t] > s[best]) best = t;
  const mean = s.reduce((a, b) => a + b, 0) / 90, th = ((((T[1] * 180) / Math.PI) % 90) + 90) % 90;
  const delta = ((((th - best + 45) % 90) + 90) % 90) - 45;
  const peak = s[best] / (mean || 1), fit = s[Math.round(th) % 90] / (s[best] || 1);
  return { delta: +delta.toFixed(1), peak: +peak.toFixed(2), fit: +fit.toFixed(3), bad: peak >= GRID_PEAK && Math.abs(delta) > GRID_DELTA && fit < GRID_FIT };
}

/** The rotations (radians) that turn the printed grid onto the modern streets these labels name
 *  (segsList: their segments), strongest first: the agreement's peaks within 85% of the best,
 *  each with its three right-angle turns. Known before any placement: the search's fallback. */
export function gridRotations(sheet, segsList) {
  const P = printedDirections(sheet), h = new Float64Array(90);
  for (const segs of segsList)
    for (let i = 0; i + 3 < segs.length; i += 4) {
      const dx = segs[i + 2] - segs[i], dy = segs[i + 3] - segs[i + 1], L = Math.hypot(dx, dy);
      if (L) h[Math.floor((((Math.atan2(dy, dx) * 180) / Math.PI) % 90 + 90) % 90) % 90] += L;
    }
  const M = smooth90(h), nP = Math.hypot(...P), nM = Math.hypot(...M);
  if (!nP || !nM) return [];
  const s = new Float64Array(90);
  for (let t = 0; t < 90; t++) {
    let a = 0;
    for (let b = 0; b < 90; b++) a += P[b] * M[(((t - b) % 90) + 90) % 90];
    s[t] = a / (nP * nM);
  }
  const best = Math.max(...s), peaks = [];
  for (let t = 0; t < 90; t++)
    if (s[t] >= 0.85 * best && s[t] >= s[(t + 89) % 90] && s[t] >= s[(t + 1) % 90]) peaks.push(t);
  peaks.sort((a, b) => s[b] - s[a]);
  return peaks.slice(0, 2).flatMap((t) => [0, 90, 180, 270].map((q) => ((t + q) * Math.PI) / 180));
}

// ---- water --------------------------------------------------------------------------------------
// Modern waterways against the printed water: a position check (creeks rarely move; streets on a
// grid line up a block off as well as anywhere). Turned a few degrees, a long creek still mostly
// lands on its channel, so this says little about rotation (the grid check does).

/** points every 3 m along the town's waterways (the payload's groups of kind "water") */
export function waterPoints(groups) {
  const out = [];
  for (const g of Object.values(groups))
    if (g.kind === "water")
      for (let i = 0; i + 3 < g.segs.length; i += 4) {
        const ax = g.segs[i], ay = g.segs[i + 1], bx = g.segs[i + 2], by = g.segs[i + 3];
        const n = Math.max(1, Math.floor(Math.hypot(bx - ax, by - ay) / 3));
        for (let k = 0; k <= n; k++) out.push(ax + ((bx - ax) * k) / n, ay + ((by - ay) * k) / n);
      }
  return new Float32Array(out);
}

const WATER_MIN_POINTS = 40;
const WATER_SHIFTS = [[30, 0], [0, 30], [-30, 0], [0, -30], [60, 60], [-60, 60], [100, 0], [0, -100]];

/** the share of waterway points inside the part landing on printed water at T, less the median
 *  share at 30-100 m shifts; null when the part holds too few waterway points to say */
export function waterContrast(sheet, wpts, T) {
  if (!wpts || !wpts.length || !sheet.water) return null;
  const share = (T) => {
    const [s, th, tx, ty] = T, c = Math.cos(th), n = Math.sin(th), { W, H, f, mask, water } = sheet;
    let tot = 0, hit = 0;
    for (let i = 0; i < wpts.length; i += 2) {
      const X = (wpts[i] - tx) / s, Y = (wpts[i + 1] - ty) / s;
      const u = Math.round((c * X + n * Y) * f), v = Math.round((n * X - c * Y) * f);
      if (u < 0 || v < 0 || u >= W || v >= H || !mask[v * W + u]) continue;
      tot++;
      if (water[v * W + u]) hit++;
    }
    return { tot, frac: tot ? hit / tot : 0 };
  };
  const at = share(T);
  if (at.tot < WATER_MIN_POINTS) return null;
  const shifted = WATER_SHIFTS.map(([dx, dy]) => share([T[0], T[1], T[2] + dx, T[3] + dy]).frac).sort((a, b) => a - b);
  return +(at.frac - (shifted[3] + shifted[4]) / 2).toFixed(3);
}
