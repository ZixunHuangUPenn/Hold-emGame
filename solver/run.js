// Solve the preflop charts for every stack depth and position.
//
//   node solver/run.js models [--rounds 2] [--threads 8]     price heads-up flops at the anchor depths
//   node solver/run.js solve  [--depths 100,40] [--iters 600] solve and write precompute/gto/<depth>.bin.gz
//
// "models" alternates preflop solve -> flop ranges -> postflop solve (flopev.js) -> new leaf
// values. Depths between two anchors interpolate the corrections. Both steps resume: models are
// saved after each round in precompute/gto/models.json, solved depths are skipped with --resume.
"use strict";
const {Worker, isMainThread, parentPort, workerData} = require("worker_threads");
const fs = require("fs"), path = require("path"), zlib = require("zlib");
const C = require("./core.js"), P = require("./preflop.js"), F = require("./flopev.js");
const OUT = path.join(__dirname, "..", "precompute", "gto"), H = 169;
const ANCHORS = [8, 11, 15, 25, 50, 100, 200];
const DEPTHS = [5, 8, 10, 12, 15, 20, 25, 30, 40, 50, 60, 80, 100, 150, 200];
const KEEP = 1e-5;                                     // drop spots rarer than this share of first-in hands

// ---------------------------------------------------------------- work done in the threads
function solveGame({first, S, hu, models, iters}) {
  const s = new P.Solver(P.buildGame(first, S, hu), unpackModels(models));
  return s.run(iters);
}
const TASKS = {
  lib({lib, from, to}) { F.buildLibrary(lib, from, to, 20261); return 1; },
  scenarios(t) { return solveGame(t).scenarios(); },
  flop({lib, sc, train, evals, offset}) {
    const r = F.solve(lib, {oop: sc.oop, ip: sc.ip, pot: sc.pot, stack: sc.stack, train, evals, offset});
    const avg = (w, v) => { let a = 0, b = 0; for (let i = 0; i < H; i++) { const k = w[i] * C.COMBOS[i]; a += k * v[i]; b += k; } return a / b; };
    const A = [], B = [], RA = [], RB = [], clip = x => Math.min(2.2, Math.max(0.15, x));
    for (let i = 0; i < H; i++) {
      B.push(r.ev[0][i] / sc.pot - r.eq[0][i]); A.push(r.ev[1][i] / sc.pot - r.eq[1][i]);
      RB.push(clip(r.ev[0][i] / sc.pot / r.eq[0][i])); RA.push(clip(r.ev[1][i] / sc.pot / r.eq[1][i]));
    }
    return {A, B, RA, RB, c: (avg(sc.oop, B) - avg(sc.ip, A)) / 2, ipEV: avg(sc.ip, r.ev[1]) / sc.pot, ipEq: avg(sc.ip, r.eq[1])};
  },
  final(t) {
    const s = solveGame(t), x = s.exploitability();
    s.finish();
    return pack(s, x);
  },
};
const unpackModels = m => { const o = {}; for (const k in m || {}) o[k] = {...m[k], A: Float64Array.from(m[k].A), B: Float64Array.from(m[k].B)}; return o; };

// one solved subgame -> tree (JSON) + bytes: per node, frequencies (u8, /250) then EVs (i16, /100 bb) of the non-fold actions
function pack(s, x) {
  const parts = []; let size = 0, count = 0;
  const r2 = v => Math.round(v * 100) / 100;
  const dig = n => {
    if (n.leaf) return n.leaf === "next" ? {nx: 1} : n.leaf === "fold" ? {w: n.live[0]} : {l: n.leaf, n: n.live, pot: r2(n.pot), st: r2(n.stack === undefined ? Math.max(0, s.g.S - Math.max(...n.live.map(p => n.put[p]))) : n.stack)};
    if (n.auto) { const k = dig(n.kid); if (k) k.f = n.auto; return k; }
    if (!(n.prob >= KEEP)) return 0;
    const A = n.kids.length, freq = new Uint8Array(A * H), rows = n.acts.map((a, i) => i).filter(i => n.acts[i].code !== "F"), ev = new Int16Array(rows.length * H);
    for (let i = 0; i < H; i++) {
      const f = []; let t = 0;
      for (let a = 0; a < A; a++) { let v = n.sig[a * H + i]; if (v < 0.015) v = 0; f.push(v); t += v; }
      let left = 250, top = 0;
      for (let a = 0; a < A; a++) { const q = Math.round(f[a] / t * 250); freq[a * H + i] = q; left -= q; if (f[a] > f[top]) top = a; }
      freq[top * H + i] += left;
      rows.forEach((a, k) => { ev[k * H + i] = Math.max(-32000, Math.min(32000, Math.round(n.ev[a * H + i] * 100))); });
    }
    const o = size;
    parts.push(Buffer.from(freq.buffer), Buffer.from(ev.buffer)); size += freq.length + ev.byteLength; count++;
    return {s: n.seat, o, p: +n.prob.toPrecision(3), a: n.acts.map(a => [a.code, r2(a.to)]), k: n.kids.map(dig)};
  };
  const tree = dig(s.g.root);
  return {first: s.g.first, tree, data: Buffer.concat(parts), count, total: s.g.nodes.length,
    gain: Object.values(x.gain).map(v => +v.toFixed(4)), ev: Object.values(x.ev).map(v => +v.toFixed(3))};
}

if (!isMainThread) {
  P.setEquity(JSON.parse(fs.readFileSync(path.join(__dirname, "..", "precompute", "hu_equity.json"))).eq);
  parentPort.on("message", m => parentPort.postMessage({id: m.id, out: TASKS[m.type](m)}));
} else main().catch(e => { console.error(e); process.exit(1); });

// ---------------------------------------------------------------- main thread
function pool(n) {
  const idle = [], queue = [], wait = new Map(); let id = 0;
  const pump = () => { while (idle.length && queue.length) idle.pop().postMessage(queue.shift()); };
  for (let i = 0; i < n; i++) {
    const w = new Worker(__filename, {resourceLimits: {maxOldGenerationSizeMb: 3000}});
    w.on("message", m => { wait.get(m.id)(m.out); wait.delete(m.id); idle.push(w); pump(); });
    w.on("error", e => { console.error(e); process.exit(1); });
    idle.push(w);
  }
  return (type, t) => new Promise(ok => { const k = ++id; wait.set(k, ok); queue.push({...t, type, id: k}); pump(); });
}
// corrections at depth S: log-interpolated between the two nearest anchors
function modelsAt(all, S, hu) {
  const tag = d => d + (hu ? "hu" : ""), have = ANCHORS.filter(d => all[tag(d)]);
  if (!have.length) return {};
  const lo = have.filter(d => d <= S).pop() || have[0], hi = have.find(d => d >= S) || have[have.length - 1];
  if (lo === hi) return all[tag(lo)];
  const t = Math.log(S / lo) / Math.log(hi / lo), a = all[tag(lo)], b = all[tag(hi)], out = {}, mix = (x, y) => x.map((v, i) => v * (1 - t) + y[i] * t);
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = a[k], y = b[k];
    if (!x || !y) out[k] = x || y;
    else out[k] = {A: mix(x.A, y.A), B: mix(x.B, y.B), RA: mix(x.RA, y.RA), RB: mix(x.RB, y.RB), c: x.c * (1 - t) + y.c * t};
  }
  return out;
}
function pick(list) {                                  // the most frequent heads-up flops of each kind
  const by = {}; for (const s of list) if (s.best > 1e-5) (by[Math.min(3, s.key[0])] ||= []).push(s);
  const take = {0: 1, 1: 26, 2: 12, 3: 4};
  return Object.keys(by).flatMap(r => by[r].sort((a, b) => b.best - a.best).slice(0, take[r]));
}
async function main() {
  const arg = (k, d) => { const i = process.argv.indexOf("--" + k); return i < 0 ? d : process.argv[i + 1]; };
  const cmd = process.argv[2], run = pool(+arg("threads", 8)), t0 = Date.now();
  const log = (...a) => console.log(`[${((Date.now() - t0) / 60000).toFixed(1)}m]`, ...a);
  fs.mkdirSync(OUT, {recursive: true});
  const file = path.join(OUT, "models.json");
  let all = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : {};
  if (cmd === "models") {
    const rounds = +arg("rounds", 3), full = +arg("boards", 3600), lib = F.allocLibrary(full);
    const step = Math.ceil(full / 32), jobs = [];
    for (let b = 0; b < full; b += step) jobs.push(run("lib", {lib, from: b, to: Math.min(full, b + step)}));
    await Promise.all(jobs); log("board library", full);
    const anchors = arg("depths") ? arg("depths").split(",").map(Number) : ANCHORS;
    for (let r = 0; r < rounds; r++) {
      const boards = r === rounds - 1 ? full : 900, train = Math.min(600, Math.round(boards * 0.45));
      const games = [];
      for (const S of anchors) {
        for (let f = 0; f < 7; f++) games.push({S, first: f, hu: false});
        games.push({S, first: 6, hu: true});
      }
      games.sort((a, b) => a.first - b.first || b.S - a.S);
      const found = {};
      await Promise.all(games.map(async g => {
        const tag = g.S + (g.hu ? "hu" : "");
        const sc = await run("scenarios", {...g, models: all[tag], iters: g.first < 2 ? 220 : g.first < 4 ? 400 : 900});
        for (const s of sc) { const m = found[tag] ||= {}; if (!m[s.key] || m[s.key].best < s.best) m[s.key] = s; }
      }));
      log(`round ${r + 1}: preflop solved`);
      await Promise.all(Object.entries(found).flatMap(([tag, m]) => pick(Object.values(m)).map(async sc => {
        const x = await run("flop", {lib, sc, train, evals: boards - train, offset: r * 900});
        const o = (all[tag] ||= {})[sc.key];
        if (o) { const h = k => x[k] = x[k].map((v, i) => 0.65 * v + 0.35 * o[k][i]); ["A", "B", "RA", "RB"].forEach(h); x.c = 0.65 * x.c + 0.35 * o.c; }
        for (const k of ["A", "B", "RA", "RB"]) x[k] = x[k].map(v => +v.toFixed(4));
        all[tag][sc.key] = x;
      })));
      fs.writeFileSync(file, JSON.stringify(all));
      log(`round ${r + 1}: flops priced`, Object.entries(all).map(([k, v]) => k + ":" + Object.keys(v).length).join(" "));
    }
  } else if (cmd === "solve") {
    const list = arg("depths") ? arg("depths").split(",").map(Number) : DEPTHS.slice().reverse(), iters = +arg("iters", 600);
    const jobs = [];
    for (const S of list) {
      const out = path.join(OUT, S + ".bin.gz");
      if (process.argv.includes("--resume") && fs.existsSync(out)) continue;
      const g = [0, 1, 2, 3, 4, 5, 6].map(f => run("final", {first: f, S, iters: f < 2 ? iters : iters * 2, models: modelsAt(all, S, false)}));
      g.push(run("final", {first: 6, S, hu: true, iters: iters * 2, models: modelsAt(all, S, true)}));
      jobs.push(Promise.all(g).then(res => {
        let base = 0; const data = [], games = res.map((r, i) => {
          const d = Buffer.from(r.data), o = {first: r.first, hu: i === 7, base, tree: r.tree, gain: r.gain, ev: r.ev}; base += d.length; data.push(d); return o;
        });
        const head = Buffer.from(JSON.stringify({S, games})), len = Buffer.alloc(4); len.writeUInt32LE(head.length);
        const gz = zlib.gzipSync(Buffer.concat([len, head, ...data]), {level: 9});
        fs.writeFileSync(out, gz);
        log(`${S}bb`, res.reduce((a, r) => a + r.count, 0), "spots kept of", res.reduce((a, r) => a + r.total, 0), (gz.length / 1e6).toFixed(2) + "MB",
          "max gain/seat (bb)", res.map(r => Math.max(...r.gain).toFixed(3)).join(" "));
      }));
    }
    await Promise.all(jobs);
    fs.writeFileSync(path.join(OUT, "index.json"), JSON.stringify({depths: DEPTHS.filter(d => fs.existsSync(path.join(OUT, d + ".bin.gz")))}));
  } else console.log("usage: node solver/run.js models|solve");
  log("done"); process.exit(0);
}
