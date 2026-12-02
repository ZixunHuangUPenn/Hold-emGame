// Solved preflop trees (solver/run.js -> precompute/gto/<depth>.bin.gz): loading, walking the
// action line by line, frequencies, EVs and ranges. Used by gto.html and the table hints.
//
// File: u32 header length | JSON {S, games:[{first, hu, base, tree}]} | bytes.
// Tree node {s: seat, o: offset, a: [[code, to]..], k: [child..]}; at base+o: frequencies
// (u8 /250, action by action) then EVs (i16 /100 bb, non-fold actions; folding = 0).
// Child: node | 0 (rarer than 1 in 100,000, not stored) | {w: winner} | {l: "flop"/"allin", n, pot, st}
//        | {nx: 1} the next seat is first in; any of them may carry f: seats that fold on the way.
(function (root) {
  "use strict";
  const POS = ["UTG", "UTG1", "LJ", "HJ", "CO", "BTN", "SB", "BB"], H = 169;
  const tx = (zh, en) => (root.I18N && root.I18N.lang === "en") ? en : zh;
  const cache = new Map();
  let depths = [5, 8, 10, 12, 15, 20, 25, 30, 40, 50, 60, 80, 100, 150, 200];

  async function load(d) {
    if (cache.has(d)) return cache.get(d);
    const p = (async () => {
      const r = await fetch(`gto/${d}.bin.gz`);
      if (!r.ok) throw new Error("gto/" + d);
      let buf = new Uint8Array(await r.arrayBuffer());
      // some servers already undo the gzip
      if (buf[0] === 0x1f && buf[1] === 0x8b) buf = new Uint8Array(await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
      return parse(buf);
    })();
    cache.set(d, p);
    p.then(T => { T.ready = true; cache.set("ok" + d, T); }, () => cache.delete(d));
    return p;
  }
  const loaded = d => cache.get("ok" + d) || null;
  async function index() {
    try { const r = await fetch("gto/index.json"); if (r.ok) depths = (await r.json()).depths; } catch (e) {}
    return depths;
  }
  function parse(buf) {
    const n = buf[0] | buf[1] << 8 | buf[2] << 16 | buf[3] << 24, head = JSON.parse(new TextDecoder().decode(buf.subarray(4, 4 + n)));
    return {...head, data: buf.subarray(4 + n)};
  }
  const nearest = bb => depths.reduce((a, d) => Math.abs(Math.log(d / bb)) < Math.abs(Math.log(a / bb)) ? d : a, depths[0]);

  // frequencies and EVs of one node: {f(a, i), ev(a, i)}; ev of a fold is 0
  function values(T, game, node) {
    if (node.v) return node.v;
    const at = game.base + node.o, D = T.data, A = node.a.length, row = []; let k = 0;
    node.a.forEach((a, i) => { row[i] = a[0] === "F" ? -1 : k++; });
    const evAt = at + A * H;
    return node.v = {
      f: (a, i) => D[at + a * H + i] / 250,
      ev: (a, i) => { if (row[a] < 0) return 0; const q = evAt + (row[a] * H + i) * 2; return ((D[q] | D[q + 1] << 8) << 16 >> 16) / 100; },
    };
  }

  // Follow a line of actions. `choose` is an array of action indexes or a function(step) -> index / null.
  // Returns {steps, end}: steps are decisions (the last one may be open), end says how the line finished.
  function walk(T, n, choose) {
    const hu = n === 2, start = hu ? 6 : 8 - n, steps = [], put = [0, 0, 0, 0, 0, 0, 0.5, 1], reach = [], live = [];
    for (let s = start; s < 8; s++) { reach[s] = new Float64Array(H).fill(1); live.push(s); }
    const gameOf = s => T.games.find(g => g.first === s && !!g.hu === hu);
    let game = gameOf(start), node = game.tree, raises = 0, end = null, limp = false;
    const drop = s => { const i = live.indexOf(s); if (i >= 0) live.splice(i, 1); };
    for (let k = 0; ; k++) {
      const st = {seat: node.s, node, game, v: values(T, game, node), raises, limp, reach: reach[node.s], put: put.slice(), live: live.slice(),
        pot: put.reduce((a, b) => a + b, 0), cur: Math.max(...put), chosen: null};
      st.acts = node.a.map(([code, to]) => ({code, to, label: label(code, to, st, T.S)}));
      steps.push(st);
      const c = typeof choose === "function" ? choose(st, steps) : choose[k];
      if (c == null || c < 0 || c >= node.a.length) break;
      st.chosen = c;
      const [code, to] = node.a[c], kid = node.k[c], s = node.s, r = new Float64Array(H);
      for (let i = 0; i < H; i++) r[i] = reach[s][i] * st.v.f(c, i);
      reach[s] = r; put[s] = to;
      if (code === "F") drop(s);
      if (code === "R" || code === "A") raises++;
      if (code === "C" && !raises) limp = true;
      if (!kid) { end = {type: "rare"}; break; }
      if (kid.f) { kid.f.forEach(drop); st.after = kid.f; }
      if (kid.nx) { game = gameOf(s + 1); node = game.tree; continue; }
      if (kid.w !== undefined) { end = {type: "win", seat: kid.w}; break; }
      if (kid.l) { end = {type: kid.l, live: kid.n, pot: kid.pot, stack: kid.st}; break; }
      node = kid;
    }
    return {steps, end, reach, put, live, hu};
  }
  const num = x => String(Math.round(x * 10) / 10);
  function label(code, to, st, S) {
    if (code === "F") return tx("弃牌", "Fold");
    if (code === "X") return tx("过牌", "Check");
    if (code === "C") return st.raises ? tx("跟注 ", "Call ") + num(to) : tx("平跟", "Limp");
    if (code === "A") return tx("全下 ", "All-in ") + num(to);
    const k = st.raises;
    return (k === 0 ? (st.limp ? tx("加注 ", "Raise ") : tx("开池 ", "Open ")) : k === 1 ? "3-bet " : k === 2 ? "4-bet " : tx("再加注 ", "Re-raise ")) + num(to);
  }

  // index of an action by code; "R" falls back to the jam where there is no smaller raise
  const find = (st, code) => {
    let i = st.acts.findIndex(a => a.code === code);
    if (i < 0 && code === "R") i = st.acts.findIndex(a => a.code === "A");
    if (i < 0 && code === "C") i = st.acts.findIndex(a => a.code === "X");
    return i;
  };
  // The usual spots, as a chooser for walk(): rfi / vsopen / vs3bet / vs4bet / squeeze
  function spot(kind, hero, vs) {
    const h = POS.indexOf(hero), v = POS.indexOf(vs);
    return st => {
      const s = st.seat, r = st.raises;
      if (kind === "rfi") return s === h && !r ? null : find(st, "F");
      if (kind === "vsopen") return r === 0 ? find(st, s === v ? "R" : "F") : s === h ? null : find(st, "F");
      if (kind === "vs3bet") return r === 0 ? find(st, s === h ? "R" : "F") : r === 1 ? find(st, s === v ? "R" : "F") : s === h ? null : find(st, "F");
      if (kind === "vs4bet") return r === 0 ? find(st, s === v ? "R" : "F") : r === 1 ? find(st, s === h ? "R" : "F") : r === 2 ? find(st, s === v ? "R" : "F") : s === h ? null : find(st, "F");
      if (kind === "limped") return r === 0 && s === 6 && h === 7 ? find(st, "C") : s === h ? null : find(st, "F");
      return null;
    };
  }
  // share of the range taking each action, reach-weighted: {mix[a], combos, ev[a], avg}
  function totals(st, combos) {
    const A = st.acts.length, mix = new Array(A).fill(0); let w = 0, avg = 0;
    for (let i = 0; i < H; i++) {
      const k = combos[i] * st.reach[i]; if (k < 1e-6) continue; w += k;
      for (let a = 0; a < A; a++) { const f = st.v.f(a, i); mix[a] += k * f; if (f) avg += k * f * st.v.ev(a, i); }
    }
    return {mix: mix.map(x => w ? x / w : 0), combos: w, avg: w ? avg / w : 0};
  }
  const color = (a, st) => a.code === "F" ? "#2c4f80" : a.code === "X" || a.code === "C" ? "#2fbf71" : a.code === "A" ? "#8f1230" : "#e0603f";

  // Table hints: replay the hand's real preflop actions in the tree for the nearest depth.
  // Returns null when the line is not in the tree (limps by early seats, rare lines) or the file is
  // still loading; gto.js then falls back to its other methods.
  let waiting = new Set(), onReady = null;
  function advise(st, G) {
    const me = st.human_seat, {pos, order} = G.seatPositions(st), n = order.length, bb = st.bb;
    if (n < 2 || n > 8) return null;
    const start = i => st.seats[i].stack + st.seats[i].bet;
    const others = order.filter(i => i !== me && !st.seats[i].folded);
    if (!others.length) return null;
    const eff = Math.min(start(me), Math.max(...others.map(start))) / bb, d = nearest(eff), T = loaded(d);
    if (!T) { if (!waiting.has(d)) { waiting.add(d); load(d).then(() => onReady && onReady(), () => {}); } return null; }
    const acts = st.preflop || [], name = i => pos[i]; let k = 0, ok = true, top = bb, lastRaiser = null, lastLabel = "";
    const W = walk(T, n, (s, steps) => {
      const prev = steps[steps.length - 2];
      if (prev && prev.after) for (const f of prev.after) { const a = acts[k]; if (a && name(a.seat) === POS[f] && a.code === "F") k++; else { ok = false; return null; } }
      const a = acts[k];
      if (!a) { if (POS[s.seat] !== name(me)) ok = false; return null; }
      if (name(a.seat) !== POS[s.seat]) { ok = false; return null; }
      k++;
      const has = c => s.acts.findIndex(x => x.code === c); let c;
      if (a.code === "F") c = has("F");
      else if (a.to <= top) c = has("C") >= 0 ? has("C") : has("X");
      else {
        const to = a.to / bb, jam = to >= 0.75 * Math.min(d, eff);
        c = has("R") >= 0 && !jam ? has("R") : has("A") >= 0 && (jam || to > 0.25 * d) ? has("A") : -1;
        top = a.to; lastRaiser = name(a.seat); lastLabel = c >= 0 ? s.acts[c].label : "";
      }
      if (c < 0) ok = false;
      return c < 0 ? null : c;
    });
    const s = W.steps[W.steps.length - 1];
    if (!ok || W.end || s.chosen !== null || POS[s.seat] !== name(me)) return null;
    const hand = G.handOf(st.seats[me].cards), i = G.IDX[hand], f = {r: 0, a: 0, c: 0, f: 0}, ev = {}, L = {fold: tx("弃牌", "Fold"), call: tx("跟注", "Call"), raise: tx("加注", "Raise"), jam: tx("全下", "All-in")};
    s.acts.forEach((a, j) => {
      const p = s.v.f(j, i), e = s.v.ev(j, i), g = a.code === "F" ? "f" : a.code === "C" || a.code === "X" ? "c" : "r";
      f[g] += p; if (a.code === "A") f.a += p;
      ev[g] = Math.max(ev[g] === undefined ? -1e9 : ev[g], e);
      if (g === "c") L.call = a.label; else if (a.code === "R") L.raise = a.label; else if (a.code === "A") { L.jam = a.label; if (s.acts.every(x => x.code !== "R")) L.raise = a.label; }
    });
    f.ev = ev;
    const sign = x => (x > 0 ? "+" : "") + x.toFixed(2);
    let note = "EV (bb): " + s.acts.map((a, j) => `${a.label} ${sign(s.v.ev(j, i))}`).join(" · ");
    if (Math.abs(Math.log(eff / d)) > 0.06) note += tx(`；用 ${d}bb 的解（有效筹码 ${eff.toFixed(0)}bb）`, `; using the ${d}bb solution (effective stack ${eff.toFixed(0)}bb)`);
    if (s.reach[i] < 0.02) note += tx("；这手牌按 GTO 通常不会走到这里", "; GTO would rarely hold this hand here");
    return {hero: name(me), hand, eff, cards: st.seats[me].cards, tree: true, freqs: f, labels: L, note, chart: {depth: d},
      title: !lastRaiser ? tx(`${name(me)} 首先入池`, `${name(me)} first in`) : tx(`${name(me)} 面对 ${lastRaiser} ${lastLabel}`, `${name(me)} vs ${lastRaiser} ${lastLabel}`)};
  }
  function setReady(fn) { onReady = fn; }

  root.GTree = {advise, setReady, POS, H, load, loaded, index, parse, nearest, values, walk, spot, find, totals, color, num, depths: () => depths};
})(typeof window !== "undefined" ? window : globalThis);
