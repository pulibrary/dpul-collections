// Find where a map part sits, from its OCR'd street names alone, on the contributor's GPU:
// every pair of far-apart labels on two different streets, placed on every pair of points of
// those streets (5 m apart), gives a placement; the GPU counts how many of all the labels then
// land on their own streets. The best few are snapped (labels least squares) and ranked by
// label hits, then by the street-corridor score.
import { fwd, snap, labelStatus, sampleKey, gridCheck, gridRotations, waterContrast, nearestSeg, LABEL_TOL } from "./engine";

/** corridor contrast at which the printed streets count as lined up (the pipeline's ok check) */
export const CONTRAST_OK = 0.15;

const STEP = 5; // m between street samples
const BUDGET = 120e6; // candidate placements per search

export function scaleRange(input) {
  const ft = input.canvas.printed_scale_ft;
  // the scale gate: 355..427 dpi at the printed scale
  if (ft) return { smin: (ft * 0.3048) / 427, smax: (ft * 0.3048) / 355, usual: [(ft * 0.3048) / 395] };
  const s = input.scales.slice().sort((a, b) => a - b);
  if (!s.length) return { smin: 0.03, smax: 0.1 };
  const med = s[Math.floor(s.length / 2)];
  const usual = s.filter((x) => x < 2.5 * med); // key maps aside
  return { smin: 0.88 * usual[0], smax: 1.12 * usual[usual.length - 1], usual };
}

// one label per street name per neighbourhood (tiled OCR reads the same label twice)
export function distinctLabels(labs) {
  const out = [];
  for (const l of labs.slice().sort((a, b) => b.h - a.h))
    if (!out.some((o) => o.key === l.key && Math.hypot(o.u - l.u, o.v - l.v) < 300)) out.push(l);
  return out;
}

// labs: distinctLabels(targetedLabels(...)), the same list the GPU was given
export async function findPlacement(gpu, sheet, labs, range, onStep = () => {}, opts = {}) {
  const t0 = performance.now();
  if (new Set(labs.map((l) => l.key)).size < 2) return { error: "fewer than two street names to go on" };

  const sampByKey = new Map(), samp = [], labSamp = [];
  for (const l of labs) {
    if (!sampByKey.has(l.key)) {
      const s = sampleKey(l.segs, STEP);
      sampByKey.set(l.key, { start: samp.length / 2, count: s.length / 2 });
      samp.push(...s);
    }
    labSamp.push(sampByKey.get(l.key));
  }

  // pairs: different streets, long baselines first, at most 2 per street pair, within budget
  const diam = 2 * sheet.radius, cand = [];
  for (let i = 0; i < labs.length; i++)
    for (let j = i + 1; j < labs.length; j++) {
      const d = Math.hypot(labs[i].u - labs[j].u, labs[i].v - labs[j].v);
      if (labs[i].key !== labs[j].key && d >= 0.15 * diam) cand.push([i, j, d]);
    }
  cand.sort((a, b) => b[2] - a[2]);
  const perKeys = new Map(), pairs = [];
  let n = 0;
  for (const [i, j] of cand) {
    const k = [labs[i].key, labs[j].key].sort().join("|");
    if ((perKeys.get(k) || 0) >= 2) continue;
    const c = labSamp[i].count * labSamp[j].count;
    if (n + c > BUDGET) continue;
    perKeys.set(k, (perKeys.get(k) || 0) + 1); pairs.push([i, j]); n += c;
    if (pairs.length >= 400) break;
  }
  if (!pairs.length) return { error: "no usable pair of street names" };

  onStep(`trying ${(n / 1e6).toFixed(1)} million placements on your GPU`);
  const t1 = performance.now();
  const { best, layout, nCand } = await gpu.pairSearch(pairs, samp, labSamp, { ...range, tol: 12 });
  const msGpu = performance.now() - t1;

  const decode = (g) => {
    let lo = 0, hi = pairs.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (layout[4 * m + 2] <= g) lo = m; else hi = m - 1; }
    const i = layout[4 * lo], j = layout[4 * lo + 1], r = g - layout[4 * lo + 2], nB = layout[4 * lo + 3];
    const a = labSamp[i].start + Math.floor(r / nB), b = labSamp[j].start + (r % nB);
    const Li = labs[i], Lj = labs[j];
    const dcx = Lj.u - Li.u, dcy = -(Lj.v - Li.v), dwx = samp[2 * b] - samp[2 * a], dwy = samp[2 * b + 1] - samp[2 * a + 1];
    const s = Math.hypot(dwx, dwy) / Math.hypot(dcx, dcy), th = Math.atan2(dwy, dwx) - Math.atan2(dcy, dcx);
    const [x0, y0] = fwd([s, th, 0, 0], Li.u, Li.v);
    return [s, th, samp[2 * a] - x0, samp[2 * a + 1] - y0];
  };

  const top = [];
  best.forEach((e, w) => { if (e >> 8 >= 2) top.push({ hits: e >> 8, g: w * 256 + (e & 255) }); });
  top.sort((a, b) => b.hits - a.hits);

  onStep("snapping the best placements to their streets");
  const [cu, cv] = sheet.centre, all = labs;
  const hitsOf = (T) => labelStatus(T, all).filter((l) => l.d <= LABEL_TOL).length;
  // the scale prior: the atlas's usual scale nearest the candidate's (sheets share a scale class)
  const prior = (s) => (range.usual && range.usual.length ? range.usual.reduce((a, b) => (Math.abs(Math.log(b / s)) < Math.abs(Math.log(a / s)) ? b : a)) : s);
  const snapped = [];
  // With few names, tens of thousands of workgroups tie on names (parallel-street ladders): take
  // every one within a name of the best, one per 20 m / 3 deg / 2 % cell, and snap them all.
  const gpuMax = top.length ? top[0].hits : 0, cells = new Set(), distinct = [];
  for (const c of top) {
    if (c.hits < gpuMax - 1 || distinct.length >= 8000) break;
    const T0 = decode(c.g), w = fwd(T0, cu, cv);
    const cell = `${Math.round(w[0] / 20)},${Math.round(w[1] / 20)},${Math.round((T0[1] * 180) / Math.PI / 3)},${Math.round(Math.log(T0[0]) / 0.02)}`;
    if (cells.has(cell)) continue;
    cells.add(cell); distinct.push(T0);
  }
  // placements from junction seeds (rough fits from named crossings) join the search's
  let nSeed = 0;
  for (const T0 of opts.seedTs || []) {
    if (nSeed >= 6000) break;
    const w = fwd(T0, cu, cv);
    const cell = `${Math.round(w[0] / 20)},${Math.round(w[1] / 20)},${Math.round((T0[1] * 180) / Math.PI / 3)},${Math.round(Math.log(T0[0]) / 0.02)}`;
    if (cells.has(cell)) continue;
    cells.add(cell); distinct.push(T0); nSeed++;
  }
  for (const T0 of distinct) {
    // labels-only fit: matching radius tightened in steps, (almost) no scale prior
    let T = T0;
    for (const radius of [20, 12, 8]) T = snap(T, all, { radius, s0: T0[0], priorWeight: 5, th0: T0[1], turnWeight: opts.snapTurn || 0 }) || T;
    // with few names on few directions the fit can slide along the streets: never lose a name
    if (hitsOf(T) < hitsOf(T0)) T = T0;
    const ok = T[0] >= range.smin * 0.95 && T[0] <= range.smax * 1.05;
    if (ok) snapped.push({ T, hits: hitsOf(T), w: fwd(T, cu, cv) });
  }
  snapped.sort((a, b) => b.hits - a.hits);
  if (!snapped.length) return { error: "no placement put two street names on their streets", nCand, msGpu };
  // distinct placements (15 m apart) among those with the most names on their streets
  const maxHits = snapped[0].hits, pool = [];
  for (const c of snapped) {
    if (c.hits < maxHits - 2 || pool.length >= 4000) break;
    if (!pool.some((k) => Math.hypot(k.w[0] - c.w[0], k.w[1] - c.w[1]) < 15)) pool.push(c);
  }
  // rank by names on their streets, ties by the corridor contrast (a true fit is a peak of street-in-corridor fraction against nearby wrong placements)
  // contrast: a placement where the printed streets line up beats a ladder of parallel street
  // names that happen to land on parallel streets
  const whits = (T) => labelStatus(T, all).filter((l) => l.d <= LABEL_TOL).reduce((a, l) => a + (l.building || !l.h || l.h >= 90 ? 1 : l.h >= 80 ? 0.75 : 0.5), 0);
  const cs = await contrastBatch(gpu, sheet, pool.map((c) => c.T));
  pool.forEach((c, i) => { c.contrast = cs[i]; c.whits = whits(c.T); });
  // names on their streets, plus the corridor peak: 0.33 of contrast is worth one name (a
  // ladder of parallel names has none; a near miss of the right placement is refined below)
  const rank = (c) => c.hits + 3 * c.contrast;
  const byRank = (a, b) => rank(b) - rank(a);
  // the pick: a placement whose streets line up beats any that don't, however many names those
  // have (one more name landing on a parallel street outranked a true fit 580 m away)
  // the grid check (engine.gridCheck) when the town's street points are given (opts.pts)
  const gridOf = (T) => (opts.pts ? gridCheck(sheet, opts.pts, T) : null);
  // the pick: a placement that can be accepted beats any that can't, however many names those have.
  // Accepted: the pipeline's gates (opts.gate: enough names, names on crossing streets, scale), the
  // printed streets lining up, and the grid. (One more name on a parallel street outranked a true fit
  // 580 m away; four names all on parallel streets outranked four that cross, Salem sheet 3.)
  const passes = (c) => !opts.gate || opts.gate(c);
  const lines = (c) => c.contrast >= CONTRAST_OK && !c.grid?.bad && passes(c);
  // water (engine.waterContrast): between two placements that both pass, a decisive difference in
  // how the modern waterways land on the printed water decides. Checked against moving right fits a
  // block: Salem 1895 46 right to 0 wrong at this margin, New Jersey 15 to 2 (waterways that moved),
  // so only between placements that pass everything else, and only when decisive.
  const waterSays = (a, b) =>
    lines(a) && lines(b) && a.water != null && b.water != null && Math.abs(a.water - b.water) > WATER_DECISIVE ? b.water - a.water : 0;
  const byPickDry = (a, b) => lines(b) - lines(a) || byRank(a, b);
  // a placement beside a neighbour that lines up, though on fewer names than the gates want, is
  // the best suggestion for a person to confirm when nothing can be accepted
  const crosses = (T) => {
    const dirs = labelStatus(T, all).filter((l) => l.d <= LABEL_TOL).map((l) => { const n = nearestSeg(l.segs, l.x, l.y); return Math.atan2(n.ey, n.ex); });
    const between = (x, y) => { const d = Math.abs(x - y) % Math.PI; return (Math.min(d, Math.PI - d) * 180) / Math.PI; };
    return dirs.some((x) => dirs.some((y) => between(x, y) > 30));
  };
  const suggests = (c) => !!c.neighbour && c.hits >= 2 && crosses(c.T) && c.contrast >= CONTRAST_OK && !!c.grid && !c.grid.bad && c.grid.fit >= NEIGHBOUR_GRID_FIT;
  const byPick = (a, b) => lines(b) - lines(a) || suggests(b) - suggests(a) || waterSays(a, b) || byRank(a, b);
  pool.sort(byRank);
  // refine the top three, plus the best two that could be accepted already
  const tops = [...pool.slice(0, 3), ...pool.slice(3).filter((c) => c.contrast >= CONTRAST_OK && passes(c)).slice(0, 2)];
  // a top placement turned off the grid (names in a cross turn freely about their centre) is also
  // tried turned onto it, about the names it has on their streets
  for (const c of pool.slice(0, 3)) {
    const g = gridOf(c.T);
    if (!g?.bad) continue;
    const on = labelStatus(c.T, all).filter((l) => l.d <= LABEL_TOL);
    const pu = on.length ? on.reduce((a, l) => a + l.u, 0) / on.length : cu, pv = on.length ? on.reduce((a, l) => a + l.v, 0) / on.length : cv;
    const th = c.T[1] - (g.delta * Math.PI) / 180, p = fwd(c.T, pu, pv), [x0, y0] = fwd([c.T[0], th, 0, 0], pu, pv);
    const T = [c.T[0], th, p[0] - x0, p[1] - y0];
    tops.push({ ...c, T, w: fwd(T, cu, cv), good: -Infinity, bad: 0, turned: true });
  }
  onStep("fitting the printed street corridors");
  const refined = [];
  const refine = async (c) => {
    const r = await corridorRefine(gpu, sheet, c, all);
    r.hits = hitsOf(r.T);
    r.whits = whits(r.T);
    r.contrast = await contrast(gpu, sheet, r.T);
    r.grid = gridOf(r.T);
    r.water = opts.water ? waterContrast(sheet, opts.water, r.T) : null;
    refined.push(r);
  };
  for (const c of tops) await refine(c);
  // the slide search: names that all lie on parallel streets pin a placement across those streets
  // but not along them, and a regular grid lines up a block off as well as anywhere. When nothing
  // can be accepted, slide the best placements along their streets (+-300 m) to where names on
  // crossing streets land too (Salem sheet 3: four names on parallel streets; 145 m along, four that cross).
  if (!refined.some(lines)) {
    const slid = [];
    // from the best placements on the grid (sliding can't fix a turn)
    for (const c of refined.filter((r) => !r.grid?.bad).sort(byRank).slice(0, 3)) {
      const on = labelStatus(c.T, all).filter((l) => l.d <= LABEL_TOL);
      // a ladder pinned by three names or more (two names on parallel streets slid until a third
      // landed made a wrong fit that just passed)
      if (on.length < 3) continue;
      // the streets' direction, averaged as doubled angles (a street has no way round)
      let sx = 0, sy = 0;
      for (const l of on) {
        const n = nearestSeg(l.segs, l.x, l.y), a = 2 * Math.atan2(n.ey, n.ex);
        sx += Math.cos(a); sy += Math.sin(a);
      }
      if (Math.hypot(sx, sy) < 0.9 * on.length) continue; // they cross already
      const dir = Math.atan2(sy, sx) / 2, ex = Math.cos(dir), ey = Math.sin(dir), found = [];
      for (let d = -300; d <= 300; d += 5) {
        if (Math.abs(d) < 30) continue;
        const T = [c.T[0], c.T[1], c.T[2] + d * ex, c.T[3] + d * ey], cand = { T, hits: hitsOf(T) };
        // never for fewer names than the ladder had
        if (cand.hits >= on.length && passes(cand)) found.push({ ...cand, d });
      }
      found.sort((a, b) => b.hits - a.hits);
      const mine = [];
      for (const f of found) {
        if (mine.length >= 4) break;
        if (mine.some((m) => Math.abs(m.d - f.d) < 30)) continue;
        mine.push(f);
        slid.push({ ...c, T: f.T, w: fwd(f.T, cu, cv), hits: f.hits, good: -Infinity, bad: 0, slid: true });
      }
    }
    if (slid.length) onStep("sliding along the streets");
    for (const c of slid) await refine(c);
  }
  // the grid vote: still nothing acceptable, so the labels' look-alike placements (the same names
  // lined up elsewhere in town) crowded out the true one. The printed grid fixes the rotation up to
  // right angles (engine.gridRotations), leaving scale and position: each label votes for the
  // positions that put it on its street, and the positions most streets agree on are tried
  // (Salem 1895 sheet 11: found at -17 deg, Court, State, Front and Commercial on their streets).
  // Never for fewer names than a placement that lines up already has (contrast and grid, failing only
  // a gate): Belleville sheet 47 lined up on Union, DeWitt, Prospect and Hornblower (all parallel,
  // so no crossing names) and the vote put it 570 m away on three names that cross.
  if (!refined.some(lines)) {
    const floor = Math.max(0, ...refined.filter((r) => r.contrast >= CONTRAST_OK && !r.grid?.bad).map((r) => r.hits));
    const voted = gridVote(sheet, all, range, cu, cv, hitsOf, (c) => c.hits >= floor && passes(c));
    if (voted.length) onStep("voting at the grid's angle");
    for (const c of voted) await refine(c);
  }
  // the neighbour vote (the atlas-level round): still nothing acceptable, and the job brings the
  // atlas's sheets placed beyond doubt (Collab.Neighbours). A sheet shares their rotation and
  // scale, so only where it lies is open: beside one of them, where its names land.
  if (!refined.some(lines) && opts.neighbours?.anchors?.length) {
    const near = neighbourVote(sheet, all, cu, cv, hitsOf, opts.neighbours);
    if (near.length) onStep("trying beside the neighbouring sheets");
    for (const c of near) await refine(c);
  }
  // (for attribution: the plain ranking's choice, before the pick's preference)
  const byRankWin = refined.slice().sort(byRank)[0], dryWin = refined.slice().sort(byPickDry)[0];
  refined.sort(byPick);
  const pick = refined[0];
  // the atlas's scale (the atlas-level round brings its sheets' scales, opts.scales): the pick
  // refitted at it, kept only when it loses no name and lines up as well
  let win = pick;
  if (opts.scales?.length) {
    const a = await atlasScaleFit(gpu, sheet, pick, all, opts.scales, { hitsOf, gridOf });
    if (a && a.accepted && lines(a) >= lines(pick))
      win = { ...a, whits: whits(a.T), water: opts.water ? waterContrast(sheet, opts.water, a.T) : null };
  }
  const rival = snapped.find((c) => Math.hypot(win.w[0] - c.w[0], win.w[1] - c.w[1]) > 60);
  return {
    T: win.T,
    hits: win.hits,
    rivalHits: rival ? rival.hits : 0,
    contrast: win.contrast,
    grid: win.grid,
    // how the winner was found: turned onto the grid; preferred over the plain ranking's choice
    turned: !!win.turned,
    slid: !!win.slid,
    voted: !!win.voted,
    // found beside a neighbouring sheet (and which), and a suggestion only when it isn't acceptable
    neighbour: suggests(win) || (!!win.neighbour && lines(win)),
    neighbourOf: win.neighbour ? win.neighbourOf : undefined,
    preferred: pick !== byRankWin,
    water: win.water,
    // water changed the pick (for checking every such case)
    waterPicked: pick !== dryWin,
    // refitted at the atlas's scale: {from, to, cluster} (m per pixel)
    atlasScale: win !== pick ? win.atlasScale : undefined,
    corridor: [win.good, win.bad],
    labels: all.length,
    nCand,
    pairs: pairs.length,
    msGpu: Math.round(msGpu),
    ms: Math.round(performance.now() - t0),

  };
}

const WATER_DECISIVE = 0.15;
const VOTE_BIN = 6; // m
export function gridVote(sheet, labs, range, cu, cv, hitsOf, passes) {
  const keys = [...new Set(labs.map((l) => l.key))].slice(0, 30);
  const bit = new Map(keys.map((k, i) => [k, 1 << i]));
  const samp = new Map(keys.map((k) => [k, sampleKey(labs.find((l) => l.key === k).segs, 4)]));
  // a map's grid can sit a few degrees off today's (Salem 1895 sheet 11: 3): either side too
  const thetas = gridRotations(sheet, keys.map((k) => labs.find((l) => l.key === k).segs))
    .flatMap((t) => [0, -2, 2, -4, 4].map((d) => t + (d * Math.PI) / 180));
  // the atlas's usual scales and a little either side, else every 3 % across the range
  let scales = (range.usual || []).flatMap((u) => [0.97, 1, 1.03].map((f) => u * f));
  scales = scales.filter((x) => x >= range.smin * 0.95 && x <= range.smax * 1.05);
  if (!scales.length) for (let x = range.smin; x <= range.smax; x *= 1.03) scales.push(x);
  const popcount = (m) => { let n = 0; while (m) { m &= m - 1; n++; } return n; };
  const found = [];
  for (const th of thetas)
    for (const s of scales) {
      const votes = new Map();
      for (const l of labs) {
        const b = bit.get(l.key);
        if (!b) continue;
        const [x0, y0] = fwd([s, th, 0, 0], l.u, l.v), P = samp.get(l.key);
        for (let i = 0; i < P.length; i += 2) {
          const k = Math.round((P[i] - x0) / VOTE_BIN) * 100003 + Math.round((P[i + 1] - y0) / VOTE_BIN);
          votes.set(k, (votes.get(k) || 0) | b);
        }
      }
      let top = 0;
      for (const m of votes.values()) top = Math.max(top, popcount(m));
      if (top < 3) continue;
      for (const [k, m] of votes) {
        if (popcount(m) < top - 1) continue;
        const by = ((k % 100003) + 100003 + 50001) % 100003 - 50001, bx = Math.round((k - by) / 100003);
        const T = [s, th, bx * VOTE_BIN, by * VOTE_BIN], cand = { T, hits: hitsOf(T) };
        if (passes(cand)) found.push(cand);
      }
    }
  found.sort((a, b) => b.hits - a.hits);
  const out = [];
  for (const c of found) {
    const w = fwd(c.T, cu, cv);
    // distinct by place and by angle (labels in a cross fit about as well turned about their
    // centre: the corridors and the grid tell those apart, after refining)
    const turn = (a, b) => Math.abs(((((a - b) * 180) / Math.PI + 540) % 360) - 180);
    if (out.some((o) => Math.hypot(o.w[0] - w[0], o.w[1] - w[1]) < 30 && turn(o.T[1], c.T[1]) < 3)) continue;
    out.push({ ...c, w, good: -Infinity, bad: 0, voted: true });
    if (out.length >= 8) break;
  }
  return out;
}

// Dense search around a placement (+-40 m, +-3 deg, +-1 % scale), keeping every street name that
// was on its street; best = most modern street length inside printed street corridors (good - bad).
export async function corridorRefine(gpu, sheet, c, labs, { move = 40, mstep = 2, deg = 3, dstep = 0.5, pct = 1 } = {}) {
  const [s0, th0] = c.T, [cu, cv] = sheet.centre, w = fwd(c.T, cu, cv);
  const Ts = [];
  for (let p = -pct; p <= pct + 1e-9; p += pct || 1)
    for (let d = -deg; d <= deg + 1e-9; d += dstep) {
      const s = s0 * (1 + p / 100), th = th0 + (d * Math.PI) / 180, [x0, y0] = fwd([s, th, 0, 0], cu, cv);
      for (let dx = -move; dx <= move + 1e-9; dx += mstep)
        for (let dy = -move; dy <= move + 1e-9; dy += mstep) Ts.push([s, th, w[0] - x0 + dx, w[1] - y0 + dy]);
    }
  const region = { x: w[0], y: w[1], r: sheet.radius * s0 * (1 + pct / 100) + 20 + move + 10 };
  const [sc, hits] = await Promise.all([gpu.corridor(Ts, region), gpu.labelHits(Ts)]);
  const need = (await gpu.labelHits([c.T]))[0];
  let k0 = -1;
  for (let k = 0; k < Ts.length; k++)
    if (hits[k] >= need && (k0 < 0 || sc[k][0] - sc[k][1] > sc[k0][0] - sc[k0][1])) k0 = k;
  if (k0 < 0 || sc[k0][0] - sc[k0][1] <= c.good - c.bad) return c;
  const T = Ts[k0];
  return { ...c, T, good: sc[k0][0], bad: sc[k0][1], w: fwd(T, cu, cv), refined: true };
}

// PERTURB: 8 directions, 20..120 m, every other one also turned 10 deg
const PERTURB = Array.from({ length: 8 }, (_, k) => [20 + (100 * k) / 7, (k * Math.PI) / 4, (-1) ** k * ((10 * Math.PI) / 180) * (k % 2)]);

// contrast counts streets only: "any ink within 3 m" passes rails on most busy sheets, which lifted wrong fits
export async function contrast(gpu, sheet, T) {
  const [cu, cv] = sheet.centre, w = fwd(T, cu, cv), Ts = [T];
  for (const [d, ang, dth] of PERTURB) {
    const th = T[1] + dth, [x0, y0] = fwd([T[0], th, 0, 0], cu, cv);
    Ts.push([T[0], th, w[0] - x0 + d * Math.cos(ang), w[1] - y0 + d * Math.sin(ang)]);
  }
  const sc = await gpu.corridor(Ts, { x: w[0], y: w[1], r: sheet.radius * T[0] + 20 + 130 }, 0);
  const frac = sc.map(([g, b]) => g / Math.max(g + b, 1));
  const rest = frac.slice(1).sort((a, b) => a - b);
  return frac[0] - (rest[3] + rest[4]) / 2;
}

/** contrast for many placements in one GPU dispatch (one region covering them all) */
async function contrastBatch(gpu, sheet, Ts) {
  if (!Ts.length) return [];
  const [cu, cv] = sheet.centre, all = [], ws = [];
  for (const T of Ts) {
    const w = fwd(T, cu, cv);
    ws.push(w);
    all.push(T);
    for (const [d, ang, dth] of PERTURB) {
      const th = T[1] + dth, [x0, y0] = fwd([T[0], th, 0, 0], cu, cv);
      all.push([T[0], th, w[0] - x0 + d * Math.cos(ang), w[1] - y0 + d * Math.sin(ang)]);
    }
  }
  const mx = ws.reduce((a, w) => a + w[0], 0) / ws.length, my = ws.reduce((a, w) => a + w[1], 0) / ws.length;
  const smax = Math.max(...Ts.map((T) => T[0]));
  const r = Math.max(...ws.map((w) => Math.hypot(w[0] - mx, w[1] - my))) + sheet.radius * smax + 20 + 130;
  const sc = await gpu.corridor(all, { x: mx, y: my, r }, 0);
  const out = [];
  for (let i = 0; i < Ts.length; i++) {
    const frac = sc.slice(9 * i, 9 * i + 9).map(([g, b]) => g / Math.max(g + b, 1));
    const rest = frac.slice(1).sort((a, b) => a - b);
    out.push(frac[0] - (rest[3] + rest[4]) / 2);
  }
  return out;
}

// The neighbour vote. Each anchor (a sheet placed beyond doubt: Collab.Neighbours) lends its
// rotation, give or take a paper turn of 90 degrees and 3 degrees either way, and its scale (+-3 %).
// The names vote for positions as in gridVote; a position counts only beside that anchor (its
// footprint within 40 m, overlapping it by at most 0.3) and off the other placed sheets (overlap
// <= 0.35: Sanborn sheets draw some blank blocks beyond their own). Never a half turn from the
// anchor: on Salem 1895 that was the one wrong suggestion it made, against the compass.
// On Salem 1895 (offline) the candidates include the right placements of canvases 3, 5, 12 and 24.
const NEIGHBOUR_GRID_FIT = 0.3, NEIGHBOUR_APART = 80, ABUT_M = 40, OVER_ANCHOR = 0.3, OVER_PLACED = 0.35;
export function neighbourVote(sheet, labs, cu, cv, hitsOf, { anchors, placed = [] }) {
  const keys = [...new Set(labs.map((l) => l.key))].slice(0, 30);
  if (keys.length < 2) return [];
  const bit = new Map(keys.map((k, i) => [k, 1 << i]));
  const samp = new Map(keys.map((k) => [k, sampleKey(labs.find((l) => l.key === k).segs, 4)]));
  const popcount = (m) => { let n = 0; while (m) { m &= m - 1; n++; } return n; };
  const poly = sheet.maskPoly, diag = 2 * sheet.radius;
  const found = [];
  for (const A of anchors) {
    const [ax, ay] = centroid(A.foot);
    for (const turn of [0, 1, 3])
      for (let dr = -3; dr <= 3; dr++)
        for (const sf of [0.97, 1, 1.03]) {
          const th = A.rot + (turn * Math.PI) / 2 + (dr * Math.PI) / 180, s = A.scale * sf;
          const votes = new Map();
          for (const l of labs) {
            const b = bit.get(l.key);
            if (!b) continue;
            const [x0, y0] = fwd([s, th, 0, 0], l.u, l.v), P = samp.get(l.key);
            for (let i = 0; i < P.length; i += 2) {
              const k = Math.round((P[i] - x0) / VOTE_BIN) * 100003 + Math.round((P[i + 1] - y0) / VOTE_BIN);
              votes.set(k, (votes.get(k) || 0) | b);
            }
          }
          for (const [k, m] of votes) {
            if (popcount(m) < 2) continue;
            const by = ((k % 100003) + 100003 + 50001) % 100003 - 50001, bx = Math.round((k - by) / 100003);
            const T = [s, th, bx * VOTE_BIN, by * VOTE_BIN], w = fwd(T, cu, cv);
            // beside the anchor at all (its centre within a sheet and a bit of this one's)
            if (Math.hypot(w[0] - ax, w[1] - ay) > 1.2 * s * diag) continue;
            const hits = hitsOf(T);
            if (hits < 2) continue;
            const F = poly.map(([u, v]) => fwd(T, u, v));
            if (overlapShare(F, A.foot) > OVER_ANCHOR || (overlapShare(F, A.foot) === 0 && polyGap(F, A.foot) > ABUT_M)) continue;
            let over = 0;
            for (const o of placed) if ((over = Math.max(over, overlapShare(F, o.foot))) > OVER_PLACED) break;
            if (over > OVER_PLACED) continue;
            found.push({ T, hits, w, over, neighbourOf: A.canvas });
          }
        }
  }
  // most names first, then the least on top of the placed sheets
  found.sort((a, b) => b.hits - a.hits || a.over - b.over);
  const out = [];
  const turnDeg = (a, b) => Math.abs(((((a - b) * 180) / Math.PI + 540) % 360) - 180);
  for (const c of found) {
    // (positions a ladder along one street apart are one: the corridor refinement moves +-40 m)
    if (out.some((o) => Math.hypot(o.w[0] - c.w[0], o.w[1] - c.w[1]) < NEIGHBOUR_APART && turnDeg(o.T[1], c.T[1]) < 4)) continue;
    out.push({ ...c, good: -Infinity, bad: 0, neighbour: true });
    if (out.length >= 8) break;
  }
  return out;
}

const centroid = (P) => [P.reduce((a, p) => a + p[0], 0) / P.length, P.reduce((a, p) => a + p[1], 0) / P.length];
function inPoly(x, y, P) {
  let c = false;
  for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
    const [xi, yi] = P[i], [xj, yj] = P[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}
const area = (P) => { let a = 0; for (let i = 0, j = P.length - 1; i < P.length; j = i++) a += P[j][0] * P[i][1] - P[i][0] * P[j][1]; return Math.abs(a / 2); };
// how much of the smaller of two footprints lies in the other (sampled on a 16 x 16 grid)
export function overlapShare(P, Q, n = 16) {
  const [a, b] = area(P) <= area(Q) ? [P, Q] : [Q, P];
  const xs = a.map((p) => p[0]), ys = a.map((p) => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  // footprints whose boxes don't meet don't overlap
  const bx = b.map((p) => p[0]), byy = b.map((p) => p[1]);
  if (x1 < Math.min(...bx) || x0 > Math.max(...bx) || y1 < Math.min(...byy) || y0 > Math.max(...byy)) return 0;
  let tot = 0, hit = 0;
  for (let i = 0; i < n; i++)
    for (let j = 0; j < n; j++) {
      const x = x0 + ((i + 0.5) * (x1 - x0)) / n, y = y0 + ((j + 0.5) * (y1 - y0)) / n;
      if (!inPoly(x, y, a)) continue;
      tot++;
      if (inPoly(x, y, b)) hit++;
    }
  return tot ? hit / tot : 0;
}
// the gap between two footprints, 0 where they meet
export function polyGap(P, Q) {
  if (P.some(([x, y]) => inPoly(x, y, Q)) || Q.some(([x, y]) => inPoly(x, y, P))) return 0;
  const seg = (px, py, [ax, ay], [bx, by]) => {
    const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy || 1, t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L));
    return Math.hypot(px - ax - t * dx, py - ay - t * dy);
  };
  let m = Infinity;
  for (const [A, B] of [[P, Q], [Q, P]])
    for (const [x, y] of A) for (let i = 0; i < B.length; i++) m = Math.min(m, seg(x, y, B[i], B[(i + 1) % B.length]));
  return m;
}

// ---- the atlas's scale ------------------------------------------------------------------------
// An atlas's sheets share a printed scale and a scan, so their fits share a scale. A part's own
// scale comes from where two names landed, refined +-1 %, and can be several percent off: New
// Orleans 1896 sheet 103 was 5 % large by its printed scale bar, 14 m at its corners. The sheets
// placed beyond doubt (Collab.Neighbours anchors) give the atlas's scale; an atlas can print more
// than one (key maps and insets at twice the sheet scale), so their scales are clustered.

export const SCALE_CLUSTER = 0.08; // a cluster: within 8 % of its median (log ratio); farther, another printed scale
const SCALE_MIN = 3; // anchors to a cluster
// a part within 2 % of its cluster is left as it is: on 117 placed parts (New Orleans 1896, Salem,
// Belleville, Atlantic City) refits of parts that far off centred the printed streets better on
// held-out streets in 24 halves to 10 (median 0.7 m) and moved scales toward the printed bars;
// nearer than 2 % they did no better than chance
const SCALE_SAME = 0.02;
const SCALE_TRY = 0.5; // % either side of the cluster's scale the refit searches
const CONTRAST_SLACK = 0.03, CORRIDOR_SLACK = 0.02;
const median = (xs) => { const s = xs.slice().sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

/** anchors [{scale}] -> [{s (median m/px), spread (robust sd, fraction), n}], biggest first */
export function scaleClusters(anchors) {
  let rest = (anchors || []).map((a) => a.scale).filter((s) => s > 0);
  const out = [];
  while (rest.length >= SCALE_MIN) {
    const m = median(rest), near = (s) => Math.abs(Math.log(s / m)) <= SCALE_CLUSTER, mine = rest.filter(near);
    if (mine.length < SCALE_MIN) break;
    const s = median(mine);
    out.push({ s, spread: 1.4826 * median(mine.map((x) => Math.abs(x / s - 1))), n: mine.length });
    rest = rest.filter((x) => !near(x));
  }
  return out;
}

/** Placement c ({T, hits, contrast}) refitted at the nearest cluster's scale (the corridor search,
 *  +-0.5 % of it). null when no cluster is near (another printed scale) or c is at it already;
 *  else the refit with `accepted`: no name lost, the printed streets line up as well (contrast,
 *  corridor metres) and the grid holds. */
export async function atlasScaleFit(gpu, sheet, c, labs, clusters, { hitsOf, gridOf = () => null }) {
  if (!clusters?.length) return null;
  const s0 = c.T[0];
  const k = clusters.reduce((a, b) => (Math.abs(Math.log(b.s / s0)) < Math.abs(Math.log(a.s / s0)) ? b : a));
  const off = Math.abs(Math.log(s0 / k.s));
  if (off > SCALE_CLUSTER || off <= SCALE_SAME) return null;
  // the cluster's scale about the part's centre, then the corridor search around it
  const [cu, cv] = sheet.centre, w = fwd(c.T, cu, cv), [x0, y0] = fwd([k.s, c.T[1], 0, 0], cu, cv);
  const r = await corridorRefine(gpu, sheet, { ...c, T: [k.s, c.T[1], w[0] - x0, w[1] - y0], good: -Infinity, bad: 0 }, labs, { pct: SCALE_TRY });
  const region = { x: w[0], y: w[1], r: sheet.radius * Math.max(s0, k.s) * 1.01 + 70 };
  const [[g0, b0], [g1, b1]] = await gpu.corridor([c.T, r.T], region);
  const hits = hitsOf(r.T), con = await contrast(gpu, sheet, r.T), grid = gridOf(r.T);
  const accepted = hits >= c.hits && con >= c.contrast - CONTRAST_SLACK && g1 - b1 >= g0 - b0 - CORRIDOR_SLACK * g0 && !grid?.bad;
  return { ...c, T: r.T, w: fwd(r.T, cu, cv), good: r.good, bad: r.bad, hits, contrast: con, grid, accepted, atlasScale: { from: s0, to: r.T[0], cluster: k.s } };
}
