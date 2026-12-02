// Heads-up postflop solver for one board. Runs in a browser worker (gto.html) and in Node.
//
// River start: every combo, exact. Turn start: every combo, all 48 rivers, exact.
// Flop start: every combo has its own flop strategy; turn and river play is shared between
// similar hands (equity/volatility buckets) and trained on sampled run-outs. When the turn card
// is dealt the page solves the turn again from the ranges that got there, so the coarse part
// only ever prices the future.
(function (root) {
  "use strict";
  if (typeof importScripts === "function" && !root.Core) importScripts("core.js");
  const C = typeof require === "function" ? require("./core.js") : root.Core;
  const TB = 80, RB = 50, CATS = 3;

  // Player 0 = out of position. inv = chips each put in since the start of this solve.
  function buildTree(pot, stack, s0, bets) {
    const nodes = [], r2 = x => Math.round(x * 100) / 100;
    const make = (street, p, inv, raises, checked) => {
      const n = {p, street, kids: [], acts: [], inv, pot: r2(pot + inv[0] + inv[1]), id: nodes.length};
      nodes.push(n);
      const me = inv[p], opp = inv[1 - p], need = opp - me, left = stack - me, P = pot + me + opp;
      const over = a => {
        if (a[0] >= stack - 1e-9 || street === 2) return {show: true, inv: a};
        return {chance: true, inv: a, kid: make(street + 1, 0, a, 0, false)};
      };
      const raise = to => { const a = inv.slice(); a[p] = to; return make(street, 1 - p, a, raises + 1, false); };
      const add = (code, to, kid) => { n.acts.push({code, to: r2(to)}); n.kids.push(kid); };
      let jam = false;
      const tryBet = to => {
        if (to - me >= 0.67 * left) { jam = true; return; }
        add(need > 1e-9 ? "R" : "B", to, raise(to));
      };
      if (need > 1e-9) {
        add("F", me, {fold: p, inv});
        const a = inv.slice(); a[p] = opp; add("C", opp, over(a));
        if (left > need + 1e-9 && raises < 3) { if (raises === 2) jam = true; else tryBet(opp + bets.raise * (P + need)); }
      } else {
        add("X", me, p === 1 || checked ? over(inv) : make(street, 1, inv, 0, true));
        for (const f of bets.bet[street]) tryBet(me + f * P);
        if (left <= 1.5 * P) jam = true;
      }
      if (jam) add("A", stack, raise(stack));
      return n;
    };
    const top = make(s0, 0, [0, 0], 0, false);
    return {top, nodes};
  }

  class Postflop {
    // ranges: Float array of 1326 weights per player (or 169 classes); board: 3 to 5 card numbers
    constructor({board, oop, ip, pot, stack, bets}) {
      Object.assign(this, {board, pot, stack});
      this.s0 = board.length - 3;
      bets = bets || {bet: [[0.33, 0.75], [0.66], [0.75]], raise: 0.75};
      const {top, nodes} = buildTree(pot, stack, this.s0, bets);
      this.top = top; this.nodes = nodes;
      const w = (r, k) => r.length === 169 ? r[C.CLS[k]] : r[k], combos = [];
      for (let k = 0; k < 1326; k++) {
        if (board.includes(C.C1[k]) || board.includes(C.C2[k])) continue;
        if (w(oop, k) > 0.004 || w(ip, k) > 0.004) combos.push(k);
      }
      const K = this.K = combos.length;
      this.combos = Int16Array.from(combos);
      this.a1 = Uint8Array.from(combos, k => C.C1[k]); this.a2 = Uint8Array.from(combos, k => C.C2[k]);
      this.w = [oop, ip].map(r => Float64Array.from(combos, k => w(r, k) > 0.004 ? w(r, k) : 0));
      this.pos = new Int16Array(1326).fill(-1); combos.forEach((k, i) => { this.pos[k] = i; });
      for (const n of nodes) {
        n.exact = n.street === this.s0;
        const size = n.exact ? K : n.street === 1 ? TB * CATS : RB * CATS;
        n.size = size;
        if (!n.exact && this.s0 === 1) { n.store = {}; n.size = K; }       // turn start: one table per river card
        else { n.reg = new Float32Array(n.kids.length * size); n.sum = new Float32Array(n.kids.length * size); }
      }
      this.pool = []; this.card = new Float64Array(52); this.gl = new Float64Array(52);
      this.t = 0; this.boards = new Map(); this.turns = new Map(); this.R = C.rng(12345);
      this.ident = Int16Array.from({length: K}, (_, i) => i);
      this.st = new Int32Array(1326);
    }
    buf(d) { return this.pool[d] || (this.pool[d] = {v: Array.from({length: 6}, () => new Float64Array(this.K)), r: new Float64Array(this.K), sig: new Float64Array(0)}); }

    // combos in order of strength on a full board
    river(bd) {
      const e0 = bd[3] === undefined ? 0 : bd[3], e1 = bd[4], key = e0 < e1 ? e0 * 52 + e1 : e1 * 52 + e0;   // the flop never changes
      let x = this.boards.get(key); if (x) return x;
      const {K, combos, st} = this;
      C.strengths(bd, st);
      const keys = []; for (let i = 0; i < K; i++) if (st[combos[i]] >= 0) keys.push(st[combos[i]] * 2048 + i);
      const a = Float64Array.from(keys).sort(), n = a.length, order = new Int16Array(n), group = new Int16Array(n), bk = new Int16Array(K);
      let g = -1, last = -1;
      for (let i = 0; i < n; i++) { const s = Math.floor(a[i] / 2048); if (s !== last) { g++; last = s; } order[i] = a[i] % 2048; group[i] = g; }
      x = {order, group, bk};
      if (this.s0 === 0) {                                                  // percentile among the hands in play
        const pr = this.percentile(x);
        for (let i = 0; i < K; i++) bk[i] = Math.min(RB - 1, Math.max(0, Math.floor(pr[i] * RB)));
      }
      this.boards.set(key, x);
      return x;
    }
    percentile({order, group}) {
      const p = new Float64Array(this.K).fill(-1), n = order.length;
      for (let i = 0; i < n;) { let j = i; while (j < n && group[j] === group[i]) j++; const q = (i + j) / 2 / n; for (; i < j; i++) p[order[i]] = q; }
      return p;
    }
    // turn buckets: equity vs the hands in play and how much the river can change it
    turn(c) {
      let x = this.turns.get(c); if (x) return x;
      const {K, board} = this, s1 = new Float64Array(K), s2 = new Float64Array(K), n = new Float64Array(K), four = [...board, c];
      for (let r = 0; r < 52; r++) {
        if (four.includes(r)) continue;
        const p = this.percentile(this.river([...four, r]));
        for (let i = 0; i < K; i++) if (p[i] >= 0) { s1[i] += p[i]; s2[i] += p[i] * p[i]; n[i]++; }
      }
      const suit = four.filter(y => (y & 3) === (c & 3)).length, pair = board.some(y => y >> 2 === c >> 2);
      const cat = pair ? 1 : suit >= 3 ? 2 : 0, bk = new Int16Array(K);
      for (let i = 0; i < K; i++) {
        if (!n[i]) continue;
        const m = s1[i] / n[i], v = Math.sqrt(Math.max(0, s2[i] / n[i] - m * m)) / Math.sqrt(Math.max(1e-6, m * (1 - m)));
        bk[i] = cat * TB + Math.min(19, Math.floor(m * 20)) * 4 + (v < 0.28 ? 0 : v < 0.42 ? 1 : v < 0.56 ? 2 : 3);
      }
      this.turns.set(c, x = {bk, cat});
      return x;
    }

    foldValue(opp, amt, out) {
      const {K, a1, a2, card} = this; card.fill(0);
      let tot = 0;
      for (let i = 0; i < K; i++) { const x = opp[i]; if (x) { tot += x; card[a1[i]] += x; card[a2[i]] += x; } }
      for (let i = 0; i < K; i++) out[i] = amt * (tot - card[a1[i]] - card[a2[i]] + opp[i]);
    }
    showValue(opp, up, down, bd, out) {
      const {a1, a2, card, gl} = this, {order, group} = bd, n = order.length, mid = (up + down) / 2, half = (up - down) / 2;
      card.fill(0); gl.fill(0); out.fill(0);
      let tot = 0, less = 0;
      for (let q = 0; q < n; q++) { const i = order[q], x = opp[i]; if (x) { tot += x; card[a1[i]] += x; card[a2[i]] += x; } }
      for (let q = 0; q < n;) {
        let e = q, same = 0; const g = group[q];
        for (; e < n && group[e] === g; e++) { const i = order[e]; out[i] = less - gl[a1[i]] - gl[a2[i]]; }
        for (let k = q; k < e; k++) { const i = order[k], x = opp[i]; if (x) { same += x; gl[a1[i]] += x; gl[a2[i]] += x; } }
        less += same;
        for (let k = q; k < e; k++) {
          const i = order[k], all = tot - card[a1[i]] - card[a2[i]] + opp[i], leq = less - gl[a1[i]] - gl[a2[i]] + opp[i];
          out[i] = mid * all + half * (out[i] - (all - leq));
        }
        q = e;
      }
    }
    table(n, run) {
      if (!n.store) return n;
      const c = run[run.length - 1];
      return n.store[c] || (n.store[c] = {reg: new Float32Array(n.kids.length * n.size), sum: new Float32Array(n.kids.length * n.size)});
    }
    index(n, run) {
      if (n.exact || n.store) return this.ident;
      return n.street === 1 ? this.turn(run[0]).bk : this.riverIndex(run);
    }
    riverIndex(run) {                                                       // river buckets, kept apart by turn type
      const cat = this.turn(run[0]).cat, x = this.river([...this.board, ...run]);
      const o = x.off || (x.off = []);
      return o[cat] || (o[cat] = Int16Array.from(x.bk, b => b + cat * RB));
    }
    // counterfactual values of `hero` against the opponent's reach; run = cards dealt after the start
    walk(n, opp, out, d, run, mode) {
      const {K, hero, pot} = this;
      if (n.fold !== undefined) { this.foldValue(opp, n.fold === hero ? -n.inv[hero] : pot + n.inv[1 - hero], out); this.clear(out, run); return; }
      if (n.show || n.chance) {
        const full = run.length + this.board.length;
        if (n.show && full === 5) return this.showValue(opp, pot + n.inv[1 - hero], -n.inv[hero], this.river([...this.board, ...run]), out);
        if (this.s0 === 0) {                                                // sampled run-out
          const next = n.show ? this.sample : this.sample.slice(0, run.length + 1), r = this.buf(d).r;
          for (let i = 0; i < K; i++) r[i] = opp[i];
          this.clear(r, next);
          this.walk(n.show ? n : n.kid, r, out, d + 1, next, mode);
          this.clear(out, next);
          return;
        }
        const {r} = this.buf(d), v = this.buf(d).v[0], {a1, a2} = this;     // turn start: all rivers
        out.fill(0);
        for (let c = 0; c < 52; c++) {
          if (this.board.includes(c)) continue;
          for (let i = 0; i < K; i++) r[i] = a1[i] === c || a2[i] === c ? 0 : opp[i] / 44;
          this.walk(n.show ? n : n.kid, r, v, d + 1, [c], mode);
          for (let i = 0; i < K; i++) if (a1[i] !== c && a2[i] !== c) out[i] += v[i];
        }
        return;
      }
      const T = this.buf(d), A = n.kids.length, Z = n.size, ix = this.index(n, run), tb = this.table(n, run), avg = mode !== "train";
      if (T.sig.length < A * Z) T.sig = new Float64Array(A * Math.max(Z, K, TB * CATS));
      const sig = T.sig, src = avg ? tb.sum : tb.reg;
      for (let b = 0; b < Z; b++) {
        let s = 0;
        for (let a = 0; a < A; a++) { const x = src[a * Z + b]; if (x > 0) s += x; }
        for (let a = 0; a < A; a++) { const x = src[a * Z + b]; sig[a * Z + b] = s > 0 ? (x > 0 ? x / s : 0) : 1 / A; }
      }
      out.fill(0);
      if (n.p === hero) {
        for (let a = 0; a < A; a++) {
          const v = T.v[a], o = a * Z;
          this.walk(n.kids[a], opp, v, d + 1, run, mode);
          if (mode === "best") { for (let i = 0; i < K; i++) if (!a || v[i] > out[i]) out[i] = v[i]; }
          else for (let i = 0; i < K; i++) out[i] += sig[o + ix[i]] * v[i];
        }
        if (mode === "train") {
          const {reg} = tb, own = this.own;
          if (n.exact || n.store) {
            const t = this.t, dp = Math.pow(t, 1.5) / (Math.pow(t, 1.5) + 1), dn = this.s0 === 0 ? 0 : 0.5;
            for (let a = 0; a < A; a++) { const v = T.v[a], o = a * K; for (let i = 0; i < K; i++) { let x = reg[o + i]; x = x * (x > 0 ? dp : dn) + v[i] - out[i]; reg[o + i] = x < 1e-18 && x > -1e-18 ? 0 : x; } }
          } else {
            for (let a = 0; a < A; a++) { const v = T.v[a], o = a * Z; for (let i = 0; i < K; i++) reg[o + ix[i]] += own[i] * (v[i] - out[i]); }
            for (let k = 0; k < reg.length; k++) if (reg[k] < 0) reg[k] = 0;
          }
        } else if (mode === "report" && n.exact) {
          const e = n.ev || (n.ev = new Float64Array(A * K));
          const m = n.mass || (n.mass = new Float64Array(K)), mv = T.v[5];
          for (let a = 0; a < A; a++) for (let i = 0; i < K; i++) e[a * K + i] += T.v[a][i];
          if (this.s0 === 0) { for (let i = 0; i < K; i++) mv[i] = opp[i]; this.clear(mv, this.sample); this.foldValue(mv, 1, mv); this.clear(mv, this.sample); }
          else this.foldValue(opp, 1, mv);
          for (let i = 0; i < K; i++) m[i] += mv[i];
        }
      } else {
        if (mode === "train") {
          const {sum} = tb, w = this.weight;
          for (let a = 0; a < A; a++) { const o = a * Z; for (let i = 0; i < K; i++) sum[o + ix[i]] += w * (opp[i] + 1e-5) * sig[o + ix[i]]; }
        }
        const r = T.r, v = T.v[5];
        for (let a = 0; a < A; a++) {
          const o = a * Z; let any = 0;
          for (let i = 0; i < K; i++) any += r[i] = opp[i] * sig[o + ix[i]];
          if (any < 1e-9) continue;
          this.walk(n.kids[a], r, v, d + 1, run, mode);
          for (let i = 0; i < K; i++) out[i] += v[i];
        }
      }
    }
    clear(x, run) { const {K, a1, a2} = this; for (const c of run) for (let i = 0; i < K; i++) if (a1[i] === c || a2[i] === c) x[i] = 0; }
    draw() {
      const pick = used => { for (;;) { const c = Math.floor(this.R() * 52); if (!used.includes(c)) return c; } };
      const a = pick(this.board), b = pick([...this.board, a]); this.sample = [a, b];
    }
    step(n) {
      const out = new Float64Array(this.K);
      for (let k = 0; k < n; k++) {
        this.t++; this.weight = this.t * this.t * 1e-4;
        if (this.s0 === 0) this.draw();
        for (this.hero = 0; this.hero < 2; this.hero++) {
          this.own = this.s0 === 0 ? this.w[this.hero].map(x => x + 0.003) : null;
          this.walk(this.top, this.w[1 - this.hero], out, 0, [], "train");
        }
      }
      return this;
    }
    // how much (share of the pot) the two best responses win together; exact starts only
    exploitability() {
      if (this.s0 === 0) return null;
      const out = new Float64Array(this.K); let tot = 0, mass = 0;
      for (this.hero = 0; this.hero < 2; this.hero++) {
        this.walk(this.top, this.w[1 - this.hero], out, 0, [], "best");
        for (let i = 0; i < this.K; i++) tot += this.w[this.hero][i] * out[i];
        if (!this.hero) { const m = new Float64Array(this.K); this.foldValue(this.w[1], 1, m); for (let i = 0; i < this.K; i++) mass += this.w[0][i] * m[i]; }
      }
      return (tot / mass - this.pot) / 2 / this.pot;
    }
    // strategy and EV (bb won from this solve's start, pot share included) at every node of the first street
    report(samples = 500, seconds = 1e9) {
      const t0 = Date.now();
      const {K} = this, out = new Float64Array(K);
      for (const n of this.nodes) { n.ev = n.mass = null; }
      const runs = this.s0 === 0 ? samples : 1;
      for (let s = 0; s < runs && (s < 60 || Date.now() - t0 < seconds * 1000); s++) {
        if (this.s0 === 0) this.draw();
        for (this.hero = 0; this.hero < 2; this.hero++) this.walk(this.top, this.w[1 - this.hero], out, 0, [], "report");
      }
      const dig = (n, r0, r1) => {
        if (n.fold !== undefined) return {fold: n.fold};
        if (n.show || n.chance) return {next: n.chance ? "deal" : "show", inv: n.inv, r: [Float32Array.from(r0), Float32Array.from(r1)]};
        const A = n.kids.length, f = new Float32Array(A * K), ev = new Float32Array(A * K);
        for (let i = 0; i < K; i++) {
          let s = 0; for (let a = 0; a < A; a++) s += n.sum[a * K + i];
          for (let a = 0; a < A; a++) {
            f[a * K + i] = s > 0 ? n.sum[a * K + i] / s : 1 / A;
            ev[a * K + i] = n.ev && n.mass[i] > 1e-9 ? n.ev[a * K + i] / n.mass[i] + n.inv[n.p] : NaN;   // folding here = 0
          }
        }
        const kids = n.kids.map((k, a) => {
          const r = Float32Array.from(n.p ? r1 : r0, (x, i) => x * f[a * K + i]);
          return n.p ? dig(k, r0, r) : dig(k, r, r1);
        });
        return {p: n.p, pot: n.pot, inv: n.inv, acts: n.acts, f, ev, r: [Float32Array.from(r0), Float32Array.from(r1)], kids};
      };
      return {combos: this.combos, K, tree: dig(this.top, this.w[0], this.w[1]), board: this.board, pot: this.pot, stack: this.stack};
    }
  }

  const api = {Postflop, buildTree};
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.PostflopSolver = api;
})(typeof self !== "undefined" ? self : globalThis);

// browser worker: {cfg, budget seconds} -> progress messages, then the solution
if (typeof importScripts === "function") {
  self.onmessage = e => {
    const {id, cfg, seconds, target} = e.data, S = new self.PostflopSolver.Postflop(cfg), t0 = Date.now();
    let next = 0, ex = null;
    const left = () => seconds * (S.s0 ? 1 : 0.75) - (Date.now() - t0) / 1000;   // a flop solve keeps a quarter for measuring EVs
    const go = () => {
      const until = Date.now() + 250;
      do S.step(1); while (Date.now() < until && left() > 0);
      const el = (Date.now() - t0) / 1000;
      if (el >= next && S.s0) { ex = S.exploitability(); next = el * 1.35 + 0.5; }
      const done = left() <= 0 || (ex !== null && ex < target);
      postMessage({id, t: S.t, el, ex, done: false});
      if (done) { if (S.s0) ex = S.exploitability(); postMessage({id, t: S.t, el, ex, done: true, res: S.report(1500, seconds * 0.25)}); } else setTimeout(go, 0);
    };
    go();
  };
}
