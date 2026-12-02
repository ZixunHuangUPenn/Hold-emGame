// What is it worth to see a flop? Heads-up postflop solver used to price the leaves of
// the preflop tree.
//
// Three streets are played out with CFR+ on sampled boards. Every combo is kept apart for
// card removal, reach and showdown; only the STRATEGY is shared between similar hands
// (buckets by equity and how volatile that equity is). Result: for each starting hand its
// postflop EV against the opponent's actual preflop range, including the bets.
"use strict";
const C = require("./core.js");
const N = 1081, FB = 80, TB = 80, RB = 50;        // live combos on a board; buckets per street

// ---------------------------------------------------------------- board library
// One record per board: combos sorted by river strength, strength group ids, buckets.
function allocLibrary(n) {
  const S = k => new SharedArrayBuffer(k);
  return {n, combo: S(n * N * 2), group: S(n * N * 2), fb: S(n * N), tb: S(n * N), rb: S(n * N), cards: S(n * 5)};
}
const views = lib => ({n: lib.n, combo: new Int16Array(lib.combo), group: new Int16Array(lib.group), fb: new Uint8Array(lib.fb),
  tb: new Uint8Array(lib.tb), rb: new Uint8Array(lib.rb), cards: new Uint8Array(lib.cards)});

const _st = new Int32Array(1326), _keys = new Float64Array(1326);
// percentile (0..1) of each combo among all live combos on a full board, ties count half
function percentiles(board, out) {
  C.strengths(board, _st);
  let m = 0;
  for (let k = 0; k < 1326; k++) if (_st[k] >= 0) _keys[m++] = _st[k] * 2048 + k;
  const a = _keys.subarray(0, m).sort();
  out.fill(-1);
  for (let i = 0; i < m;) {
    const s = Math.floor(a[i] / 2048);
    let j = i;
    while (j < m && Math.floor(a[j] / 2048) === s) j++;
    const p = (i + j) / 2 / m;
    for (; i < j; i++) out[a[i] % 2048] = p;
  }
}
function volatilityBucket(mean, sd) {             // 20 equity x 4 volatility levels
  const e = Math.min(19, Math.floor(mean * 20));
  const top = Math.sqrt(Math.max(1e-6, mean * (1 - mean))), v = sd / top;   // 0 = static, 1 = pure draw
  return e * 4 + (v < 0.28 ? 0 : v < 0.42 ? 1 : v < 0.56 ? 2 : 3);
}
function buildLibrary(lib, from, to, seed) {
  const L = views(lib), p = new Float64Array(1326), s1 = new Float64Array(1326), s2 = new Float64Array(1326), cnt = new Float64Array(1326);
  for (let b = from; b < to; b++) {
    const R = C.rng(seed + b * 7919), deck = Array.from({length: 52}, (_, i) => i);
    const draw = (i) => { const j = i + Math.floor(R() * (52 - i)); const t = deck[i]; deck[i] = deck[j]; deck[j] = t; };
    for (let i = 0; i < 5; i++) draw(i);
    const board = deck.slice(0, 5), at = b * N;
    L.cards.set(board, b * 5);
    C.strengths(board, _st);
    let m = 0;
    for (let k = 0; k < 1326; k++) if (_st[k] >= 0) _keys[m++] = _st[k] * 2048 + k;
    const sorted = Float64Array.from(_keys.subarray(0, m)).sort();
    percentiles(board, p);
    for (let i = 0, g = -1, last = -1; i < m; i++) {
      const s = Math.floor(sorted[i] / 2048), k = sorted[i] % 2048;
      if (s !== last) { g++; last = s; }
      L.combo[at + i] = k; L.group[at + i] = g;
      L.rb[at + i] = Math.min(RB - 1, Math.floor(p[k] * RB));
    }
    const street = (base, runs, full, out) => {
      s1.fill(0); s2.fill(0); cnt.fill(0);
      const rest = [];
      for (let c = 0; c < 52; c++) if (!base.includes(c)) rest.push(c);
      for (let r = 0; r < runs; r++) {
        let bd;
        if (full) bd = [...base, rest[r]];
        else { const x = Math.floor(R() * rest.length); let y = Math.floor(R() * (rest.length - 1)); if (y >= x) y++; bd = [...base, rest[x], rest[y]]; }
        percentiles(bd, p);
        for (let k = 0; k < 1326; k++) if (p[k] >= 0) { s1[k] += p[k]; s2[k] += p[k] * p[k]; cnt[k]++; }
      }
      for (let i = 0; i < m; i++) {
        const k = L.combo[at + i], mean = s1[k] / cnt[k], v = Math.max(0, s2[k] / cnt[k] - mean * mean);
        out[at + i] = volatilityBucket(mean, Math.sqrt(v));
      }
    };
    street(board.slice(0, 4), 48, true, L.tb);
    street(board.slice(0, 3), 70, false, L.fb);
  }
}

// ---------------------------------------------------------------- betting tree
// Player 0 = out of position. Node: {p, kids, street} | {fold: loser} | {show: true}; inv = chips put in postflop.
const NB = [FB, TB, RB];
function buildTree(pot, stack) {
  const sizes = [0.5, 0.7, 0.8], nodes = [];
  const make = (street, p, inv, raises, checked) => {
    const n = {p, street, kids: [], id: nodes.length};
    nodes.push(n);
    const me = inv[p], opp = inv[1 - p], need = opp - me, left = stack - me, P = pot + me + opp;
    const next = (a) => {                                        // street over
      if (a[0] >= stack - 1e-9 || street === 2) return {show: true, inv: a};
      return make(street + 1, 0, a, 0, false);
    };
    const bet = (to) => { const a = inv.slice(); a[p] = to; return make(street, 1 - p, a, raises + 1, false); };
    if (need > 1e-9) {
      n.kids.push({fold: p, inv: inv.slice()});
      const a = inv.slice(); a[p] = opp; n.kids.push(next(a));
      if (left > need + 1e-9 && raises < 3) {
        const to = opp + 0.75 * (P + need);
        if (raises >= 2 || to - me > 0.6 * left) n.kids.push(bet(stack)); else n.kids.push(bet(to));
      }
    } else {
      n.kids.push(p === 1 || checked ? next(inv) : make(street, 1, inv, 0, true));
      const to = me + sizes[street] * P;
      if (to - me > 0.6 * left) n.kids.push(bet(stack));
      else { n.kids.push(bet(to)); if (left < 1.6 * P) n.kids.push(bet(stack)); }
    }
    n.reg = new Float64Array(n.kids.length * NB[street]);
    n.sum = new Float64Array(n.kids.length * NB[street]);
    n.sig = new Float64Array(n.kids.length * NB[street]);
    n.reach = new Float64Array(NB[street]);
    return n;
  };
  const rootNode = make(0, 0, [0, 0], 0, false);
  return {root: rootNode, nodes};
}

// ---------------------------------------------------------------- post-stratification
// How a hand meets the flop (set or not, cards paired, cards of its suit) drives most of the
// sampling noise. Those probabilities are known exactly, so the averages are taken inside each
// class of flop and then weighted by the exact numbers.
const STRATA = 9;
function stratum(c1, c2, f0, f1, f2) {
  const a = c1 >> 2, b = c2 >> 2, x = f0 >> 2, y = f1 >> 2, z = f2 >> 2;
  let hit = (x === a) + (y === a) + (z === a);
  if (a === b) return hit ? 1 : 0;
  hit = Math.min(2, hit + (x === b) + (y === b) + (z === b));
  if ((c1 & 3) !== (c2 & 3)) return hit;
  const s = c1 & 3;
  return hit * 3 + Math.min(2, ((f0 & 3) === s) + ((f1 & 3) === s) + ((f2 & 3) === s));
}
let _pr = null;
function strataProb() {
  if (_pr) return _pr;
  _pr = new Float64Array(169 * STRATA);
  const seen = new Set();
  for (let k = 0; k < 1326; k++) {
    const c = C.CLS[k]; if (seen.has(c)) continue; seen.add(c);
    const a = C.C1[k], b = C.C2[k];
    for (let x = 0; x < 52; x++) if (x !== a && x !== b) for (let y = 0; y < x; y++) if (y !== a && y !== b) for (let z = 0; z < y; z++) if (z !== a && z !== b)
      _pr[c * STRATA + stratum(a, b, x, y, z)] += 1 / 19600;
  }
  return _pr;
}

// ---------------------------------------------------------------- solve
// oop, ip: 169 preflop frequencies. Returns EV and raw equity per class for both players.
function solve(lib, {oop, ip, pot, stack, train = 6000, evals = 4000, offset = 0}) {
  const L = lib.combo instanceof SharedArrayBuffer ? views(lib) : lib;
  const tree = buildTree(pot, stack), {root: top, nodes} = tree;
  const R = [oop, ip];
  const depthBuf = [], buf = d => depthBuf[d] || (depthBuf[d] = Array.from({length: 5}, () => new Float64Array(N)));
  const w = [new Float64Array(N), new Float64Array(N)], own = new Float64Array(N);
  const a1 = new Uint8Array(N), a2 = new Uint8Array(N), card = new Float64Array(52), gl = new Float64Array(52);
  let grp, bk, hero = 0, weight = 1, average = false;

  const foldValue = (opp, amt, out) => {
    card.fill(0);
    let tot = 0;
    for (let i = 0; i < N; i++) { const x = opp[i]; if (x) { tot += x; card[a1[i]] += x; card[a2[i]] += x; } }
    for (let i = 0; i < N; i++) out[i] = amt * (tot - card[a1[i]] - card[a2[i]] + opp[i]);
  };
  // out = sum over opp hands of reach * (win ? up : lose ? down : mid); hands are sorted by strength
  const showValue = (opp, up, down, out) => {
    const mid = (up + down) / 2, half = (up - down) / 2;
    card.fill(0); gl.fill(0);
    let tot = 0;
    for (let i = 0; i < N; i++) { const x = opp[i]; if (x) { tot += x; card[a1[i]] += x; card[a2[i]] += x; } }
    let less = 0;
    for (let i = 0; i < N;) {
      let j = i, same = 0;
      const g = grp[i];
      while (j < N && grp[j] === g) { out[j] = less - gl[a1[j]] - gl[a2[j]]; j++; }      // beaten hands
      for (let k = i; k < j; k++) { const x = opp[k]; if (x) { same += x; gl[a1[k]] += x; gl[a2[k]] += x; } }
      less += same;
      for (let k = i; k < j; k++) {
        const all = tot - card[a1[k]] - card[a2[k]] + opp[k];
        const leq = less - gl[a1[k]] - gl[a2[k]] + opp[k];        // beaten or tied
        // wins - losses = beaten - (all - leq)
        out[k] = mid * all + half * (out[k] - (all - leq));
      }
      i = j;
    }
  };
  const strategy = n => {
    const B = NB[n.street], A = n.kids.length, {reg, sig, sum} = n, src = average ? sum : reg;
    for (let b = 0; b < B; b++) {
      let t = 0;
      for (let a = 0; a < A; a++) t += src[a * B + b] > 0 ? src[a * B + b] : 0;
      for (let a = 0; a < A; a++) sig[a * B + b] = t > 0 ? (src[a * B + b] > 0 ? src[a * B + b] / t : 0) : 1 / A;
    }
  };
  const walk = (n, opp, out, d) => {
    if (n.fold !== undefined) {
      foldValue(opp, n.fold === hero ? -n.inv[hero] : pot + n.inv[1 - hero], out);
      return;
    }
    if (n.show) { showValue(opp, pot + n.inv[1 - hero], -n.inv[hero], out); return; }
    const B = NB[n.street], A = n.kids.length, buck = bk[n.street], sig = n.sig, T = buf(d);
    strategy(n);
    out.fill(0);
    if (n.p === hero) {
      for (let a = 0; a < A; a++) {
        const v = T[a], o = a * B;
        walk(n.kids[a], opp, v, d + 1);
        for (let i = 0; i < N; i++) out[i] += sig[o + buck[i]] * v[i];
      }
      if (!average) {
        const reg = n.reg;
        for (let a = 0; a < A; a++) { const v = T[a], o = a * B; for (let i = 0; i < N; i++) reg[o + buck[i]] += own[i] * (v[i] - out[i]); }
        for (let k = 0; k < reg.length; k++) if (reg[k] < 0) reg[k] = 0;
      }
    } else {
      if (!average) {
        const rc = n.reach.fill(0), sum = n.sum;
        for (let i = 0; i < N; i++) rc[buck[i]] += opp[i];
        for (let a = 0; a < A; a++) for (let b = 0; b < B; b++) sum[a * B + b] += weight * rc[b] * sig[a * B + b];
      }
      const r = T[3], v = T[4];
      for (let a = 0; a < A; a++) {
        const o = a * B;
        for (let i = 0; i < N; i++) r[i] = opp[i] * sig[o + buck[i]];
        walk(n.kids[a], r, v, d + 1);
        for (let i = 0; i < N; i++) out[i] += v[i];
      }
    }
  };
  const load = b => {
    const at = b * N, combo = L.combo.subarray(at, at + N);
    grp = L.group.subarray(at, at + N);
    bk = [L.fb.subarray(at, at + N), L.tb.subarray(at, at + N), L.rb.subarray(at, at + N)];
    for (let i = 0; i < N; i++) {
      const k = combo[i], c = C.CLS[k];
      a1[i] = C.C1[k]; a2[i] = C.C2[k]; w[0][i] = R[0][c]; w[1][i] = R[1][c];
    }
    return combo;
  };
  const rootOut = new Float64Array(N);
  for (let t = 0; t < train; t++) {
    load((offset + t) % L.n);
    weight = (t + 1) / train;
    for (hero = 0; hero < 2; hero++) {
      for (let i = 0; i < N; i++) own[i] = w[hero][i] + 0.004;      // a trickle of off-range hands keeps buckets trained
      walk(top, w[1 - hero], rootOut, 0);
    }
  }
  average = true;
  const Z = 169 * STRATA, pr = strataProb(), two = () => [new Float64Array(Z), new Float64Array(Z)];
  const ev = two(), eq = two(), mass = two(), cnt = new Float64Array(Z), sd = new Float64Array(N), ms = new Float64Array(N);
  for (let t = 0; t < evals; t++) {
    const b = (offset + train + t) % L.n, combo = load(b), f0 = L.cards[b * 5], f1 = L.cards[b * 5 + 1], f2 = L.cards[b * 5 + 2];
    for (hero = 0; hero < 2; hero++) {
      const opp = w[1 - hero];
      walk(top, opp, rootOut, 0); showValue(opp, 1, 0, sd); foldValue(opp, 1, ms);
      for (let i = 0; i < N; i++) {
        const z = C.CLS[combo[i]] * STRATA + stratum(a1[i], a2[i], f0, f1, f2);
        ev[hero][z] += rootOut[i]; eq[hero][z] += sd[i]; mass[hero][z] += ms[i]; if (!hero) cnt[z]++;
      }
    }
  }
  const fold = h => {
    const E = new Float64Array(169), Q = new Float64Array(169);
    for (let c = 0; c < 169; c++) {
      let m = 0;
      for (let z = c * STRATA; z < (c + 1) * STRATA; z++) if (cnt[z]) { const k = pr[z] / cnt[z]; E[c] += k * ev[h][z]; Q[c] += k * eq[h][z]; m += k * mass[h][z]; }
      E[c] /= m; Q[c] /= m;
    }
    return [E, Q];
  };
  const [e0, q0] = fold(0), [e1, q1] = fold(1);
  return {ev: [e0, e1], eq: [q0, q1], nodes: nodes.length};
}

module.exports = {allocLibrary, buildLibrary, solve, views, N};
