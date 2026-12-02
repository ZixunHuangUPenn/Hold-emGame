// All-in equity of every starting hand class against every other (169x169).
//   node solver/equity.js [boards]     writes precompute/hu_equity.json
// Each random board is scored for ALL hand pairs at once, so one board yields about
// half a million matchups.
const {Worker, isMainThread, workerData, parentPort} = require("worker_threads");
const fs = require("fs"), path = require("path"), C = require("./core.js");

function run(boards, seed) {
  const R = C.rng(seed), win = new Float64Array(169 * 169), n = new Float64Array(169 * 169), st = new Int32Array(1326);
  const deck = Array.from({length: 52}, (_, i) => i), ids = new Int32Array(1326);
  for (let b = 0; b < boards; b++) {
    for (let i = 0; i < 5; i++) { const j = i + Math.floor(R() * (52 - i)); const t = deck[i]; deck[i] = deck[j]; deck[j] = t; }
    C.strengths(deck.slice(0, 5), st);
    let m = 0;
    for (let k = 0; k < 1326; k++) if (st[k] >= 0) ids[m++] = k;
    for (let x = 0; x < m; x++) {
      const i = ids[x], a1 = C.C1[i], a2 = C.C2[i], s = st[i], ci = C.CLS[i] * 169;
      for (let y = 0; y < x; y++) {
        const j = ids[y], b1 = C.C1[j], b2 = C.C2[j];
        if (a1 === b1 || a1 === b2 || a2 === b1 || a2 === b2) continue;
        const at = ci + C.CLS[j], t = st[j];
        n[at]++; win[at] += s > t ? 1 : s === t ? 0.5 : 0;
      }
    }
  }
  return {win, n};
}

if (isMainThread) {
  const total = +(process.argv[2] || 300000), T = Math.max(1, require("os").cpus().length - 2), t0 = Date.now();
  Promise.all(Array.from({length: T}, (_, i) => new Promise((ok, no) => {
    new Worker(__filename, {workerData: {boards: Math.ceil(total / T), seed: 7000 + i}}).on("message", ok).on("error", no);
  }))).then(rs => {
    const win = new Float64Array(169 * 169), n = new Float64Array(169 * 169);
    for (const r of rs) for (let k = 0; k < win.length; k++) { win[k] += r.win[k]; n[k] += r.n[k]; }
    const eq = [];
    for (let i = 0; i < 169; i++) {
      eq.push([]);
      for (let j = 0; j < 169; j++) {                           // combine (i,j) with the mirrored (j,i)
        const a = i * 169 + j, b = j * 169 + i;
        eq[i].push(i === j ? 0.5 : (win[a] + n[b] - win[b]) / (n[a] + n[b]));
      }
    }
    fs.writeFileSync(path.join(__dirname, "../precompute/hu_equity.json"),
      JSON.stringify({hands: C.HANDS, boards: total, eq: eq.map(r => r.map(x => +(x * 1000).toFixed(1)))}));
    const e = (a, b) => eq[C.IDX[a]][C.IDX[b]].toFixed(4);
    console.log(`${((Date.now() - t0) / 1000).toFixed(0)}s  AA-KK ${e("AA", "KK")}  AKs-QQ ${e("AKs", "QQ")}  AKo-22 ${e("AKo", "22")}  72o-AA ${e("72o", "AA")}  JTs-AKo ${e("JTs", "AKo")}`);
  });
} else parentPort.postMessage(run(workerData.boards, workerData.seed));
