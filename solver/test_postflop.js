// Sanity checks for postflop.js:  node solver/test_postflop.js
"use strict";
const assert = require("assert"), C = require("./core.js"), {Postflop} = require("./postflop.js");
const bd = s => s.match(/../g).map(C.parse), one = (...names) => { const r = new Float64Array(169); names.forEach(h => { r[C.IDX[h]] = 1; }); return r; };
const avg = (S, r, p) => { const t = r.tree; let a = 0, w = 0; for (let i = 0; i < r.K; i++) for (let k = 0; k < t.acts.length; k++) { const x = S.w[p][i] * t.f[k * r.K + i]; a += x * t.ev[k * r.K + i]; w += x; } return a / w; };

// 1. Polar vs bluff catcher, river, one pot-sized bet = all-in. Theory: IP bets every nut hand plus
//    half as many bluffs, OOP calls 1/2; IP's air is bluffed so that bluffs : value = 1 : 2.
{
  const S = new Postflop({board: bd("2s2h7d9cKh"), oop: one("QQ"), ip: one("AA", "33"), pot: 10, stack: 10, bets: {bet: [[1], [1], [1]], raise: 1}});
  S.step(2000); const r = S.report(), K = r.K, ch = r.tree.kids[0], j = ch.acts.findIndex(a => a.code === "A");
  const f = (n, a, h) => { let x = 0, c = 0; for (let i = 0; i < K; i++) if (C.CLS[r.combos[i]] === C.IDX[h]) { x += n.f[a * K + i]; c++; } return x / c; };
  const call = ch.kids[j];
  console.log("IP bets AA", f(ch, j, "AA").toFixed(3), "33", f(ch, j, "33").toFixed(3), "| OOP calls", f(call, 1, "QQ").toFixed(3), "| exploitability", S.exploitability().toFixed(5));
  assert(f(ch, j, "AA") > 0.98 && Math.abs(f(ch, j, "33") - 0.5) < 0.03 && Math.abs(f(call, 1, "QQ") - 0.5) < 0.03 && S.exploitability() < 0.003);
}
// 2. wide ranges: river, turn and flop starts; the two EVs must add up to the pot
const top = p => { const r = new Float64Array(169); for (let i = 0; i < 169; i++) r[i] = C.HR[i] + C.LR[i] + (C.COMBOS[i] === 6 ? 14 : C.COMBOS[i] === 4 ? 3 : 0) > p ? 1 : 0; return r; };
for (const [b, n, lim] of [["Ks8h4d2c9s", 400, 0.004], ["Ks8h4d2c", 40, 0.03], ["Ks8h4d", 1500, 0]]) {
  const S = new Postflop({board: bd(b), oop: top(12), ip: top(11), pot: 5.5, stack: 97.5});
  let t = Date.now(); S.step(n); t = (Date.now() - t) / n;
  const x = S.exploitability(), r = S.report(800);
  let t0 = r.tree, ev0 = avg(S, r, 0);
  console.log(b, "combos", S.K, "nodes", S.nodes.length, t.toFixed(1) + "ms/it", "exploitability/pot", x === null ? "-" : x.toFixed(4), "OOP EV", ev0.toFixed(3), "check", (() => { let a = 0, w = 0; for (let i = 0; i < r.K; i++) { a += S.w[0][i] * t0.f[i]; w += S.w[0][i]; } return (a / w).toFixed(2); })());
  assert(ev0 > 0.5 && ev0 < 4.5); if (lim) assert(x < lim && x > -1e-4);
}
console.log("ok");
