// Cards, 7-card evaluation and starting-hand classes for the GTO solver.
// Plain script: works with require() in Node and as <script>/importScripts in the browser.
// Cards are ints rank*4+suit (rank 0 = deuce .. 12 = ace, suits "shdc").
(function (root) {
  "use strict";
  const RANKS = "23456789TJQKA", SUITS = "shdc";
  const POP = new Uint8Array(8192), TOP5 = new Uint16Array(8192), TOP3 = new Uint16Array(8192), ST = new Uint8Array(8192);
  for (let m = 1; m < 8192; m++) {
    POP[m] = POP[m >> 1] + (m & 1);
    let t = 0, k = 0;
    for (let r = 12; r >= 0 && k < 5; r--) if (m >> r & 1) { t |= 1 << r; if (++k === 3) TOP3[m] = t; }
    if (k < 3) TOP3[m] = t;
    TOP5[m] = t;
    for (let r = 12; r >= 4; r--) if ((m >> (r - 4) & 31) === 31) { ST[m] = r + 1; break; }
    if (!ST[m] && (m & 0x100F) === 0x100F) ST[m] = 4;          // wheel, five high
  }
  const hi = m => 31 - Math.clz32(m);

  // suit masks in, comparable int out (category in the top bits)
  function evalMasks(a, b, c, d) {
    const f = POP[a] > 4 ? a : POP[b] > 4 ? b : POP[c] > 4 ? c : POP[d] > 4 ? d : 0;
    if (f && ST[f]) return (8 << 21) | ST[f];
    const any = a | b | c | d, ab = a & b, cd = c & d, aob = a | b, cod = c | d;
    const two = ab | cd | (aob & cod);
    if (!two) {
      if (f) return (5 << 21) | TOP5[f];
      return ST[any] ? (4 << 21) | ST[any] : TOP5[any];
    }
    const four = ab & cd;
    if (four) { const q = hi(four); return (7 << 21) | (q << 13) | (1 << hi(any & ~(1 << q))); }
    const three = (ab & cod) | (cd & aob);
    if (three) {
      const t = hi(three), rest = two & ~(1 << t);
      if (rest) return (6 << 21) | (t << 4) | hi(rest);
      if (f) return (5 << 21) | TOP5[f];
      if (ST[any]) return (4 << 21) | ST[any];
      const k = any & ~(1 << t), k1 = hi(k);
      return (3 << 21) | (t << 13) | (1 << k1) | (1 << hi(k & ~(1 << k1)));
    }
    if (f) return (5 << 21) | TOP5[f];
    if (ST[any]) return (4 << 21) | ST[any];
    const p = hi(two), r2 = two & ~(1 << p);
    if (r2) { const q = hi(r2); return (2 << 21) | (p << 17) | (q << 13) | (1 << hi(any & ~(1 << p) & ~(1 << q))); }
    return (1 << 21) | (p << 13) | TOP3[any & ~(1 << p)];
  }
  function evaluate(cards) {
    const s = [0, 0, 0, 0];
    for (const c of cards) s[c & 3] |= 1 << (c >> 2);
    return evalMasks(s[0], s[1], s[2], s[3]);
  }

  // all 1326 hole-card combos; CLS = 169-class in the usual 13x13 grid order (AA first)
  const C1 = new Uint8Array(1326), C2 = new Uint8Array(1326), CLS = new Uint8Array(1326), COMBO = new Int16Array(52 * 52).fill(-1);
  const HANDS = [], COMBOS = new Uint8Array(169), HR = new Uint8Array(169), LR = new Uint8Array(169);
  for (let i = 0; i < 13; i++) for (let j = 0; j < 13; j++) {
    const x = RANKS[12 - i], y = RANKS[12 - j], k = HANDS.length;
    HANDS.push(i === j ? x + x : j > i ? x + y + "s" : y + x + "o");
    COMBOS[k] = i === j ? 6 : j > i ? 4 : 12;
    HR[k] = 12 - Math.min(i, j); LR[k] = 12 - Math.max(i, j);
  }
  const classOf = (a, b) => {
    const h = Math.max(a >> 2, b >> 2), l = Math.min(a >> 2, b >> 2);
    return (a & 3) === (b & 3) ? (12 - h) * 13 + 12 - l : (12 - l) * 13 + 12 - h;
  };
  for (let a = 0, k = 0; a < 52; a++) for (let b = a + 1; b < 52; b++, k++) {
    C1[k] = a; C2[k] = b; CLS[k] = classOf(a, b); COMBO[a * 52 + b] = COMBO[b * 52 + a] = k;
  }

  // strength of every combo on a board of 3-5 cards; -1 where it collides
  function strengths(board, out) {
    const s = [0, 0, 0, 0], dead = new Uint8Array(52), t = [0, 0, 0, 0];
    for (const c of board) { s[c & 3] |= 1 << (c >> 2); dead[c] = 1; }
    for (let k = 0; k < 1326; k++) {
      const a = C1[k], b = C2[k];
      if (dead[a] | dead[b]) { out[k] = -1; continue; }
      t[0] = s[0]; t[1] = s[1]; t[2] = s[2]; t[3] = s[3];
      t[a & 3] |= 1 << (a >> 2); t[b & 3] |= 1 << (b >> 2);
      out[k] = evalMasks(t[0], t[1], t[2], t[3]);
    }
    return out;
  }
  function rng(seed) {                                          // mulberry32
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const parse = s => RANKS.indexOf(s[0].toUpperCase()) * 4 + SUITS.indexOf(s[1].toLowerCase());
  const str = c => RANKS[c >> 2] + SUITS[c & 3];
  const api = {RANKS, SUITS, evalMasks, evaluate, C1, C2, CLS, COMBO, HANDS, COMBOS, HR, LR, classOf, strengths, rng, parse, str,
    IDX: Object.fromEntries(HANDS.map((h, i) => [h, i]))};
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.Core = api;
})(typeof self !== "undefined" ? self : globalThis);
