// Multiway preflop solver: discounted CFR over the full action tree, one 169-vector per
// decision, no sampling noise.
//
// Because folded seats put nothing in (blinds aside), the game splits into one independent
// subgame per first-in seat: "everyone before me folded, I open". A 6-handed table is the
// 8-handed one after two folds, so one solution per stack depth covers 3 to 8 players.
// Heads-up is solved separately (the small blind is the button there).
//
// Leaves:  fold         exact
//          all-in 2-way exact class-vs-class equity with card removal
//          all-in 3-way product approximation of the pairwise equities
//          flop 2-way   equity + postflop corrections from flopev.js (see leaf model below)
//          flop 3-way   pairwise equities and realization ratios, scaled to the pot
"use strict";
const C = require("./core.js");
const H = 169, POS = ["UTG", "UTG1", "LJ", "HJ", "CO", "BTN", "SB", "BB"];
const CB = Float64Array.from(C.COMBOS);

// ---------------------------------------------------------------- card removal
// live combos (as a share of 1225) of a range, seen from each hand class
const _card = new Float64Array(13);
function massOf(r, out) {
  _card.fill(0);
  let tot = 0;
  for (let i = 0; i < H; i++) {
    const x = r[i]; if (!x) continue;
    tot += x * CB[i];
    const a = C.HR[i], b = C.LR[i];
    if (a === b) _card[a] += 3 * x;                 // combos that use one specific card of rank a
    else { const k = CB[i] / 4 * x; _card[a] += k; _card[b] += k; }
  }
  for (let i = 0; i < H; i++) out[i] = Math.max(0, tot - _card[C.HR[i]] - _card[C.LR[i]] + r[i]) / 1225;
  return out;
}
let WE = null;                                        // WE[i][j] = live combos of j * equity of i / 1225
function setEquity(eq) {
  WE = new Float32Array(H * H);
  const one = new Float64Array(H), m = new Float64Array(H);
  for (let j = 0; j < H; j++) {
    one.fill(0); one[j] = 1; massOf(one, m);
    for (let i = 0; i < H; i++) WE[i * H + j] = m[i] * eq[i][j] / 1000;
  }
}
function equityMass(r, out) {
  const nz = [], v = [];
  for (let j = 0; j < H; j++) if (r[j] > 1e-4) { nz.push(j); v.push(r[j]); }
  const n = nz.length, J = Int32Array.from(nz), V = Float64Array.from(v);
  for (let i = 0, o = 0; i < H; i++, o += H) { let s = 0; for (let k = 0; k < n; k++) s += WE[o + J[k]] * V[k]; out[i] = s; }
  return out;
}

// ---------------------------------------------------------------- betting rules
function sizing(S, hu) {
  const r1 = x => Math.round(x * 10) / 10;
  const open = S >= 60 ? 2.5 : S >= 30 ? 2.2 : 2;
  return {
    open: seat => hu ? (S >= 40 ? 2.5 : 2) : seat === 6 ? (S >= 60 ? 3 : S >= 25 ? 2.5 : 2.2) : open,
    iso: limp => r1(S >= 40 ? 3.5 : 3),
    three: (cur, ip, callers) => r1(cur * (S >= 60 ? (ip ? 3 : 4) : S >= 30 ? (ip ? 2.8 : 3.4) : (ip ? 2.5 : 2.9)) + callers * cur),
    four: (cur, ip) => r1(cur * (ip ? 2.2 : 2.5)),
    jamOpen: S <= 25, jam3: S <= 60, jam4: S <= 150,
  };
}

// ---------------------------------------------------------------- tree for one first-in seat
// postflop order: SB, BB, UTG .. BTN (heads-up: BB first, the SB is the button)
function buildGame(first, S, hu) {
  const Z = sizing(S, hu), nodes = [], leaves = [];
  const post = s => hu ? (s === 6 ? 1 : 0) : (s + 2) % 8;
  // st: put[] chips in, live[] seats still in, acted[] chips were put in by choice, cur, raises, aggr, opener callers
  const go = (st, seat) => {
    const me = st.put[seat], cur = st.cur, kids = [], acts = [];
    const n = {seat, kids, acts, id: nodes.length, put: st.put.slice(), live: st.live, raises: st.raises, cur};
    nodes.push(n);
    const add = (code, to, kid) => { acts.push({code, to}); kids.push(kid); };
    const inPot = st.live.filter(s => s !== seat && st.put[s] === cur && (st.vol[s] || (s === 7 && cur === 1))).length;
    const ip = st.aggr >= 0 && post(seat) > post(st.aggr);
    const clone = () => ({put: st.put.slice(), live: st.live.slice(), vol: st.vol.slice(), todo: st.todo.slice(1), cur, raises: st.raises, aggr: st.aggr, callers: st.callers, sq: st.sq});
    const after = t => {
      // Seats that have not put chips in yet don't enter once the pot is squeezed or 4-bet
      // (cold 5-bets and cold 4-bets over a squeeze are too rare to carry in the tree).
      const out = [];
      while (t.todo.length && t.live.length > 1) {
        const s = t.todo[0];
        if (t.vol[s] || !(t.raises >= 3 || (t.raises === 2 && t.sq))) break;
        out.push(s); t.todo.shift(); t.live = t.live.filter(x => x !== s);
      }
      if (out.length) return {auto: out, put: t.put, live: [...t.live, ...out], kid: settle(t)};
      return settle(t);
    };
    const settle = t => {
      if (t.live.length === 1) return leaf("fold", t);
      if (!t.todo.length) return leaf(t.cur >= S - 1e-9 ? "allin" : "flop", t);
      return go(t, t.todo[0]);
    };
    // fold
    if (cur > me) {
      const t = clone(); t.live = t.live.filter(s => s !== seat);
      // the first seat folding starts the next seat's game, which is solved on its own
      add("F", me, seat === first && st.raises === 0 && seat < 6 ? leaf("next", t) : after(t));
    }
    // check / call
    const jammed = cur >= S - 1e-9;
    let canCall = true;
    if (cur > me) {
      if (st.raises === 0) canCall = seat === 6;                                   // only the small blind limps
      else if (inPot >= 3) canCall = false;                                         // at most three players
      else if (st.raises === 1) canCall = true;
      else if (!st.vol[seat] && !jammed && (st.raises >= 3 || inPot >= 2)) canCall = false;
    }
    if (canCall) { const t = clone(); t.put[seat] = cur; t.vol[seat] = 1; if (cur > me && st.raises) t.callers++; add(cur > me ? "C" : "X", cur, after(t)); }
    // raise
    const raiseTo = (to, code) => {
      const t = clone();
      t.put[seat] = to; t.vol[seat] = 1; t.cur = to; t.sq = t.raises === 1 && t.callers > 0 || (t.sq && t.raises > 1); t.raises++; t.aggr = seat; t.callers = 0;
      const order = [0, 1, 2, 3, 4, 5, 6, 7], at = order.indexOf(seat);
      t.todo = [...order.slice(at + 1), ...order.slice(0, at)].filter(s => t.live.includes(s));
      add(code, to, after(t));
    };
    if (!jammed) {
      let to = 0, jam = false;
      if (st.raises === 0) { to = cur === 1 && me === 1 ? Z.iso() : Z.open(seat); jam = Z.jamOpen; }
      else if (st.raises === 1) { to = Z.three(cur, ip, st.callers); jam = Z.jam3; }
      else if (st.raises === 2) { to = Z.four(cur, ip); jam = Z.jam4; }
      else jam = true;
      const big = st.raises === 0 ? 0.45 : 0.4;
      if (to && to <= big * S) raiseTo(to, "R"); else jam = true;
      if (jam) raiseTo(S, "A");
    }
    return n;
  };
  const leaf = (type, t) => {
    const L = {leaf: type, live: t.live, put: t.put, pot: t.put.reduce((a, b) => a + b, 0), raises: t.raises, aggr: t.aggr, id: leaves.length};
    if (type === "flop" && t.live.length === 2) {
      const [a, b] = t.live; L.ip = post(a) > post(b) ? a : b; L.oop = L.ip === a ? b : a;
      L.key = `${t.raises}:${L.ip}:${L.oop}:${t.aggr}`; L.stack = S - t.cur;
    } else if (type === "flop") L.order = t.live.slice().sort((x, y) => post(x) - post(y));
    leaves.push(L);
    return L;
  };
  const put = [0, 0, 0, 0, 0, 0, 0.5, 1], seats = [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s >= first);
  const top = go({put, live: seats, vol: new Array(8).fill(0), todo: seats, cur: 1, raises: 0, aggr: -1, callers: 0, sq: false}, first);
  // Seats that already folded can't come back, but the blinds' money stays in the pot (put[] keeps it).
  return {root: top, nodes, leaves, first, S, hu: !!hu, seats, post};
}

// ---------------------------------------------------------------- leaf model
// For a heads-up flop with pot P the in-position player's payoff for hand i against j is
//   P * (eq(i,j) + A[i] - B[j] + c)
// A, B: how much each hand over-realizes its equity (share of the pot), c keeps it zero-sum.
// On the ranges flopev solved it reproduces every hand's postflop EV exactly.
function defaultModel(key) {
  const A = new Float64Array(H), B = new Float64Array(H);
  for (let i = 0; i < H; i++) {
    const suited = CB[i] === 4, pair = CB[i] === 6, gap = C.HR[i] - C.LR[i];
    const f = (suited ? 0.05 : pair ? 0.03 : -0.04) + (gap < 4 && !pair ? 0.02 : -0.01);
    A[i] = f + 0.06; B[i] = f - 0.06;
  }
  return {A, B, c: 0, guess: true};
}

class Solver {
  constructor(game, models) {
    this.g = game; this.models = models || {};
    const {nodes, leaves} = game;
    for (const n of nodes) {
      const A = n.kids.length;
      n.reg = new Float32Array(A * H); n.sum = new Float32Array(A * H);
    }
    this.pool = [];                                                  // scratch vectors, one set per recursion depth
    const full = {r: new Float64Array(H).fill(1), m: new Float64Array(H), e: new Float64Array(H), hasE: false};
    massOf(full.r, full.m);
    this.full = full;
    this.tmp = new Float64Array(H);
    this.t = 0;
  }
  buf(d) {
    const v = () => new Float64Array(H), list = k => Array.from({length: k}, v);
    return this.pool[d] || (this.pool[d] = {val: list(8), kv: list(4), sig: new Float64Array(4 * H), dead: v(), rg: {r: v(), m: v(), e: v(), hasE: false}});
  }
  E(rg) { if (!rg.hasE) { equityMass(rg.r, rg.e); rg.hasE = true; } return rg.e; }
  // fallback chain: exact key, same seats with any aggressor, then the generic guess
  model(L) {
    if (L.model) return L.model;
    const M = this.models;
    let m = M[L.key];
    if (!m) {
      let best = 1e9;
      for (const k in M) {
        const [r, i, o, a] = k.split(":").map(Number);
        const d = 40 * Math.abs(r - L.raises) + Math.abs(i - L.ip) + (o === L.oop ? 0 : (o >= 6) === (L.oop >= 6) ? 1 + Math.abs(o - L.oop) : 12) + ((a === i) === (L.aggr === L.ip) ? 0 : 8);
        if (d < best) { best = d; m = M[k]; }
      }
    }
    return L.model = m || defaultModel();
  }
  evalLeaf(L, R, dead, val) {
    const {live, put, pot} = L;
    if (L.leaf === "next") { for (const s of live) val[s].fill(0); return; }
    if (L.leaf === "fold") { const s = live[0], v = val[s], x = pot - put[s]; for (let i = 0; i < H; i++) v[i] = x * dead[i]; return; }
    if (live.length === 2) {
      for (let k = 0; k < 2; k++) {
        const s = live[k], o = live[1 - k], v = val[s], m = R[o].m, e = this.E(R[o]), c0 = put[s];
        if (L.leaf === "allin") { for (let i = 0; i < H; i++) v[i] = dead[i] * (pot * e[i] - c0 * m[i]); continue; }
        const M = this.model(L), isIp = s === L.ip, mine = isIp ? M.A : M.B, his = isIp ? M.B : M.A, c = isIp ? M.c : -M.c, r = R[o].r, t = this.tmp;
        const rb = this._rb || (this._rb = new Float64Array(H));
        // massOf clips at 0, so shift the (signed) correction to be positive
        for (let i = 0; i < H; i++) rb[i] = r[i] * (his[i] + 4);
        massOf(rb, t);
        for (let i = 0; i < H; i++) v[i] = dead[i] * (pot * (e[i] + (mine[i] + c) * m[i] - (t[i] - 4 * m[i])) - c0 * m[i]);
      }
      return;
    }
    // three-way: share of the pot from the two pairwise equities
    let tot = 0, seen = 1;
    for (const s of live) {
      const [a, b] = live.filter(x => x !== s), v = val[s], ma = R[a].m, mb = R[b].m, ea = this.E(R[a]), eb = this.E(R[b]), r = R[s].r;
      let f = null;
      if (L.leaf === "flop") f = this.realize(L, s, a, b);
      let sv = 0, sw = 0;
      for (let i = 0; i < H; i++) {
        const w = ma[i] * mb[i];
        let x = w > 1e-12 ? Math.pow((ea[i] / ma[i]) * (eb[i] / mb[i]), 0.7925) : 0;
        if (f) x *= f[i];
        v[i] = x * w;
        const q = r[i] * CB[i]; sv += q * x * w; sw += q * w;
      }
      tot += sw > 1e-15 ? sv / sw : 1 / 3; seen *= sw;
    }
    // The three shares should add up to one pot. The factor that makes them do so is averaged over the
    // whole run: following every iteration's ranges would make the payoffs jump and CFR cycle.
    if (this.training) {
      const w = Math.cbrt(Math.max(0, seen)) + 1e-9, q = this.w;
      L.kt = (L.kt || 0) * q + w * tot; L.kw = (L.kw || 0) * q + w;
    }
    const k = L.kt > 0 ? Math.min(2.5, L.kw / L.kt) : 1;
    for (const s of live) {
      const [a, b] = live.filter(x => x !== s), v = val[s], ma = R[a].m, mb = R[b].m, c0 = put[s];
      for (let i = 0; i < H; i++) v[i] = dead[i] * (pot * k * v[i] - c0 * ma[i] * mb[i]);
    }
  }
  // realization ratio in a 3-way flop: geometric mean of the two heads-up ones
  realize(L, s, a, b) {
    const c = L.real || (L.real = {});
    if (c[s]) return c[s];
    const out = new Float64Array(H).fill(1);
    for (const o of [a, b]) {
      const post = this.g.post, ip = post(s) > post(o) ? s : o, oop = ip === s ? o : s;
      const m = this.model({raises: L.raises, ip, oop, aggr: L.aggr === s || L.aggr === o ? L.aggr : ip, key: `${L.raises}:${ip}:${oop}:${L.aggr === s || L.aggr === o ? L.aggr : ip}`});
      const x = ip === s ? m.RA : m.RB;
      for (let i = 0; i < H; i++) out[i] *= Math.sqrt(x ? x[i] : Math.max(0.3, 1 + 2 * (ip === s ? m.A : m.B)[i]));
    }
    return c[s] = out;
  }
  strategy(n, average, sig) {
    const A = n.kids.length, src = average ? n.sum : n.reg;
    for (let i = 0; i < H; i++) {
      let t = 0;
      for (let a = 0; a < A; a++) { const x = src[a * H + i]; if (x > 0) t += x; }
      for (let a = 0; a < A; a++) { const x = src[a * H + i]; sig[a * H + i] = t > 0 ? (x > 0 ? x / t : 0) : 1 / A; }
    }
  }
  // R[s] = range object per seat, dead = product of folded seats' removal masses (as seen by each hand)
  walk(n, R, dead, mode, d) {
    const B = this.buf(d), out = B.val;
        // two players who never get here: everybody's value is 0, skip the subtree
    let never = 0;
    for (const p of n.live) if (R[p].z) never++;
    if (never > 1) { for (const p of n.live) out[p].fill(0); return out; }
    if (n.leaf) { this.evalLeaf(n, R, dead, out); return out; }
    if (n.auto) {                                                    // forced folds
      const D = B.dead; D.set(dead);
      for (const s of n.auto) { const m = R[s].m; for (let i = 0; i < H; i++) D[i] *= m[i]; }
      const v = this.walk(n.kid, R, D, mode, d + 1);
      for (const s of n.live) {
        if (!n.auto.includes(s)) { out[s].set(v[s]); continue; }
        const o = out[s], c = -n.put[s];
        for (let i = 0; i < H; i++) o[i] = c * dead[i];
        for (const p of n.live) if (p !== s) { const m = R[p].m; for (let i = 0; i < H; i++) o[i] *= m[i]; }
      }
      return out;
    }
    const A = n.kids.length, s = n.seat, mine = R[s], sig = B.sig, live = n.live, kv = B.kv, rg = B.rg;
    this.strategy(n, mode !== "train", sig);
    for (const p of live) out[p].fill(0);
    for (let a = 0; a < A; a++) {
      for (let i = 0; i < H; i++) { const x = mine.r[i] * sig[a * H + i]; rg.r[i] = x > 1e-6 ? x : 0; }
      massOf(rg.r, rg.m); rg.hasE = false;
      let mass = 0; for (let i = 0; i < H; i++) mass += rg.r[i] * CB[i];
      rg.z = mass < 0.01;                                            // out of 1326 combos
      const fold = n.acts[a].code === "F";
      R[s] = rg;
      let D = dead;
      if (fold) { D = B.dead; for (let i = 0; i < H; i++) D[i] = dead[i] * rg.m[i]; }
      const v = this.walk(n.kids[a], R, D, mode, d + 1);
      for (const p of live) {
        if (p === s) continue;
        const x = v[p], o = out[p];
        for (let i = 0; i < H; i++) o[i] += x[i];
      }
      const f = kv[a];
      if (fold) {                                                    // lose what is in: - put * P(this point is reached)
        const c = -n.put[s];
        for (let i = 0; i < H; i++) f[i] = c * dead[i];
        for (const p of live) if (p !== s) { const m = R[p].m; for (let i = 0; i < H; i++) f[i] *= m[i]; }
      } else f.set(v[s]);
    }
    R[s] = mine;
    const o = out[s];
    for (let a = 0; a < A; a++) { const v = kv[a]; for (let i = 0; i < H; i++) o[i] += sig[a * H + i] * v[i]; }
    if (mode === "train") {
      const {reg, sum} = n, dp = this.dp, dn = this.dn, w = this.w;
      for (let a = 0; a < A; a++) {
        const v = kv[a];
        for (let i = 0; i < H; i++) {
          const k = a * H + i; let x = reg[k]; x *= x > 0 ? dp : dn;
          x += v[i] - o[i]; reg[k] = x > 1e-18 || x < -1e-18 ? x : 0;
          x = sum[k] * w + (mine.r[i] + 1e-5) * sig[k]; sum[k] = x > 1e-12 ? x : 0;
        }
      }
    } else if (mode === "final") {
      // EV in bb given this spot is reached, measured so that folding = 0; best response for exploitability
      n.sig = Float32Array.from(sig.subarray(0, A * H)); n.ev = new Float32Array(A * H); n.reachP = mine.r.slice();
      const p = this.tmp2 || (this.tmp2 = new Float64Array(H));
      for (let i = 0; i < H; i++) p[i] = dead[i];
      for (const q of live) if (q !== s) { const m = R[q].m; for (let i = 0; i < H; i++) p[i] *= m[i]; }
      let reach = 0, tot = 0;
      for (let i = 0; i < H; i++) { reach += p[i] * mine.r[i] * CB[i]; tot += CB[i]; }
      n.prob = reach / tot;
      for (let a = 0; a < A; a++) for (let i = 0; i < H; i++) n.ev[a * H + i] = p[i] > 1e-13 ? kv[a][i] / p[i] + n.put[s] : 0;
    } else if (mode === "best" && s === this.br) {
      for (let i = 0; i < H; i++) { let m = -1e99; for (let a = 0; a < A; a++) if (kv[a][i] > m) m = kv[a][i]; o[i] = m; }
    }
    return out;
  }
  start() { const R = []; for (const s of this.g.seats) R[s] = this.full; return R; }
  run(iters) {
    const one = new Float64Array(H).fill(1);
    for (let k = 0; k < iters; k++) {
      const t = ++this.t;
      this.dp = Math.pow(t, 1.5) / (Math.pow(t, 1.5) + 1); this.dn = 0.5; this.w = Math.pow((t - 1) / t, 2) || 0;
      if (t === 1) this.w = 0;
      this.training = true; this.walk(this.g.root, this.start(), one, "train", 0); this.training = false;
    }
    return this;
  }
  // per seat: bb/hand a best responder gains against everybody else's average strategy
  exploitability() {
    const one = new Float64Array(H).fill(1), base = this.walk(this.g.root, this.start(), one, "avg", 0), res = {};
    const mean = v => { let x = 0; for (let i = 0; i < H; i++) x += v[i] * CB[i]; return x / 1326; };
    const b = {}; for (const s of this.g.seats) b[s] = mean(base[s]);
    for (const s of this.g.seats) { this.br = s; res[s] = mean(this.walk(this.g.root, this.start(), one, "best", 0)[s]) - b[s]; }
    return {gain: res, ev: b};
  }
  finish() { this.walk(this.g.root, this.start(), new Float64Array(H).fill(1), "final", 0); return this; }
  // heads-up flops with their ranges: the spots flopev has to price
  scenarios() {
    const out = {}, R = this.start(), one = new Float64Array(H).fill(1);
    const mean = (r, m) => { let x = 0; for (let i = 0; i < H; i++) x += r[i] * m[i] * CB[i]; return x / 1326; };
    const dig = (n, R, dead) => {
      if (n.leaf) {
        if (n.leaf !== "flop" || n.live.length !== 2) return;
        const f = new Float64Array(H); for (let i = 0; i < H; i++) f[i] = dead[i] * R[n.oop].m[i];
        const p = mean(R[n.ip].r, f), o = out[n.key] || (out[n.key] = {key: n.key, prob: 0, best: 0});
        o.prob += p;
        if (p > o.best) Object.assign(o, {best: p, ip: Array.from(R[n.ip].r), oop: Array.from(R[n.oop].r), pot: n.pot, stack: n.stack});
        return;
      }
      if (n.auto) {
        const d = Float64Array.from(dead);
        for (const s of n.auto) for (let i = 0; i < H; i++) d[i] *= R[s].m[i];
        return dig(n.kid, R, d);
      }
      const sig = new Float64Array(n.kids.length * H);
      this.strategy(n, true, sig);
      const s = n.seat;
      n.kids.forEach((k, a) => {
        const r = new Float64Array(H); for (let i = 0; i < H; i++) r[i] = R[s].r[i] * sig[a * H + i];
        const rg = {r, m: massOf(r, new Float64Array(H))}, Q = R.slice(); Q[s] = rg;
        let d = dead;
        if (n.acts[a].code === "F") { d = new Float64Array(H); for (let i = 0; i < H; i++) d[i] = dead[i] * rg.m[i]; }
        dig(k, Q, d);
      });
    };
    dig(this.g.root, R, one);
    return Object.values(out);
  }
}

module.exports = {POS, buildGame, Solver, setEquity, massOf, equityMass, defaultModel, sizing};
