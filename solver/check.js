// Read the solved files the way the page does and print the numbers worth looking at:
//   node solver/check.js [depth ...]
"use strict";
const fs = require("fs"), path = require("path"), zlib = require("zlib");
globalThis.window = globalThis;
require("../viz/static/gto_tree.js");
const G = globalThis.GTree, C = require("./core.js"), DIR = path.join(__dirname, "..", "precompute", "gto");
const have = fs.readdirSync(DIR).filter(f => f.endsWith(".bin.gz")).map(f => parseInt(f)).sort((a, b) => a - b);
const load = d => G.parse(new Uint8Array(zlib.gunzipSync(fs.readFileSync(path.join(DIR, d + ".bin.gz")))));
const last = W => W.steps[W.steps.length - 1], p1 = x => (100 * x).toFixed(1).padStart(5);
const mix = st => st.acts.map((a, k) => a.code + p1(G.totals(st, C.COMBOS).mix[k])).join(" ");
const share = (st, codes) => { const t = G.totals(st, C.COMBOS); return st.acts.reduce((s, a, k) => s + (codes.includes(a.code) ? t.mix[k] : 0), 0); };

const list = process.argv.slice(2).map(Number).filter(Boolean), depths = list.length ? list : have;
console.log("First-in raise or jam %, by seat; then BB defence vs BTN; SB 3-bet vs BTN; BTN fold to BB 3-bet; worst best-response gain (bb/hand)");
console.log("depth " + G.POS.slice(0, 7).map(p => p.padStart(6)).join("") + "  SBlimp  BBdef  SB3b  BTNf3b  gain");
let bad = 0;
for (const d of depths) {
  const T = load(d), W = (k, h, v) => G.walk(T, 8, G.spot(k, h, v));
  const rfi = G.POS.slice(0, 7).map(p => share(last(W("rfi", p)), "RA")), sb = last(W("rfi", "SB"));
  const bb = last(W("vsopen", "BB", "BTN")), s3 = last(W("vsopen", "SB", "BTN")), f3 = W("vs3bet", "BTN", "BB");
  console.log(String(d).padStart(5) + " " + rfi.map(p1).join(" ") + "   " + p1(share(sb, "C")) + "  " + p1(share(bb, "RAC")) + " " + p1(share(s3, "RA")) + "  " +
    (f3.end ? "    -" : p1(share(last(f3), "F"))) + "   " + T.games.map(g => Math.max(...g.gain).toFixed(3)).join(" "));
  // every stored strategy must be a distribution
  const scan = (g, n) => { if (!n || n.s === undefined) return; const v = G.values(T, g, n); for (let i = 0; i < 169; i++) { let t = 0; for (let a = 0; a < n.a.length; a++) t += v.f(a, i); if (Math.abs(t - 1) > 1e-9) bad++; } n.k.forEach(k => scan(g, k)); };
  T.games.forEach(g => scan(g, g.tree));
}
console.log("rows that do not sum to 100%:", bad);
for (const d of depths.filter(d => d <= 25)) {
  const T = load(d), W = G.walk(T, 2, () => null), st = last(W), jam = G.walk(T, 2, s => s.raises ? null : s.acts.findIndex(a => a.code === "A"));
  console.log(`heads-up ${d}bb: SB ${mix(st)} | BB vs jam ${last(jam).raises ? mix(last(jam)) : "-"}`);
}
