"""Offline: solve preflop ranges for every position against every position.

    python -m precompute.build_preflop_gto              # 100, 40 and 25bb
    python -m precompute.build_preflop_gto --iters 3000 --depths 100

Writes precompute/gto_charts.json (copied to viz/static by the viewer).

What is solved
--------------
An 8-max table (UTG UTG1 LJ HJ CO BTN SB BB), blinds 0.5/1bb, no ante, every
player starting with the same stack S. The preflop game tree:

  first in:      fold | open (2.5/2.2/2.0bb; SB 3/2.5bb) | open-jam (25bb only)
  vs an open:    fold | call | 3-bet (IP 3x, blinds 4x) | 3-bet jam (S <= 40)
  vs a 3-bet:    fold | call | 4-bet (2.2x) | 4-bet jam (S <= 40)
  vs a 4-bet:    fold | call | jam
  vs any jam:    fold | call
A bet that would put in 45% or more of the stack is played as a jam.

The solver is vector CFR+ over the 169 hand classes (linear averaging),
all eight players updating at once.

Simplifications (read before trusting a cell)
---------------------------------------------
- Heads-up after the first continue: once someone calls or 3-bets an open,
  everyone left folds. No squeezes, no multiway pots, no cold 4-bets, no limps.
- Card removal is ignored between players, except between the two players who
  reach a showdown (exact class-vs-class combo counts).
- Postflop play is not solved. A called pot is split by "equity realization":
  all-in equity, plus an in-position edge (up to 9% of min(eq, 1-eq), smaller
  when the stack-to-pot ratio is low), plus a small bonus for suited and
  connected hands (they realize more). All-in pots use plain equity.
Because players before the opener only matter through card removal, which is
ignored, the 8-max solution also IS the 6-max solution (6-max = LJ..BB).

Output format
-------------
{"hands": [169 class names, the 13x13 grid order of viz/static/gto.js],
 "depths": {"100": {
     "rfi":     {"CO": {"open": [..169 %], "jam": [...]}},             # missing action = 0
     "vsopen":  {"BTN": {"CO": {"call": [...], "3bet": [...], "jam": [...]}}},  # hero -> opener
     "vs3bet":  {"CO": {"BTN": {"call": [...], "4bet": [...], "jam": [...]}}},  # opener -> 3-bettor
     "vs4bet":  {"BTN": {"CO": {"call": [...], "jam": [...]}}},              # 3-bettor -> opener
     "vsjam":   {...}   # facing a jam: hero -> villain -> stage -> {"call": [...]}
     # "range": [...] when present: % of each class that reaches this spot by the hero's
     # own earlier choices; classes under 2% get no advice (all zeros = fold)
   }, ...},
 "meta": {...}}
Values are action frequencies in whole percent; fold is what is left.
"""
import argparse, json, os, time
import numpy as np

HERE = os.path.dirname(__file__)
POS = ["UTG", "UTG1", "LJ", "HJ", "CO", "BTN", "SB", "BB"]
SB, BB = 6, 7
N = 8
R = "AKQJT98765432"


# ------------------------------------------------------------------ hands, equity
def grid_hands():
    out = []
    for i in range(13):
        for j in range(13):
            out.append(R[i] + R[j] if i == j else (R[i] + R[j] + "s" if j > i else R[j] + R[i] + "o"))
    return out


HANDS = grid_hands()
IDX = {h: k for k, h in enumerate(HANDS)}


def combos(h):
    S = "shdc"
    a, b = h[0], h[1]
    if len(h) == 2:
        return [(a + S[x], b + S[y]) for x in range(4) for y in range(x + 1, 4)]
    if h[2] == "s":
        return [(a + S[x], b + S[x]) for x in range(4)]
    return [(a + S[x], b + S[y]) for x in range(4) for y in range(4) if x != y]


COMBOS = [combos(h) for h in HANDS]
NC = np.array([len(c) for c in COMBOS], float)          # 6 / 4 / 12
PRIOR = NC / 1326.0


def load_equity():
    d = json.load(open(os.path.join(HERE, "hu_equity.json")))
    order = [IDX[h] for h in d["hands"]]
    eq = np.zeros((169, 169))
    src = np.array(d["eq"], float) / 1000.0
    for a in range(169):
        eq[order[a], order] = src[a]
    return eq


def compat():
    """W[i][j]: expected live combos of class j given a random combo of class i."""
    W = np.zeros((169, 169))
    for i in range(169):
        for j in range(169):
            s = 0
            for c in COMBOS[i]:
                s += sum(1 for d in COMBOS[j] if c[0] not in d and c[1] not in d)
            W[i, j] = s / len(COMBOS[i])
    return W


def playability():
    """Realization bonus for hands that play well postflop: suited and connected
    hands (draws), and small/medium pairs (set value when called deep)."""
    p = np.zeros(169)
    for k, h in enumerate(HANDS):
        if len(h) == 2:
            if h[0] not in "AKQJ":
                p[k] += 0.8
            continue
        gap = R.index(h[1]) - R.index(h[0]) - 1          # 0 = connector
        if h[2] == "s":
            p[k] += 1.0
        if gap == 0:
            p[k] += 0.6
        elif gap == 1:
            p[k] += 0.3
        elif gap >= 3 and h[0] not in "AK":
            p[k] -= 0.3
    return p


# ------------------------------------------------------------------ game tree
POSTFLOP_RANK = {SB: 0, BB: 1, **{p: p + 2 for p in range(6)}}   # higher acts later (in position)


class Node:
    __slots__ = ("kind", "player", "actions", "children", "regret", "avg", "key", "term", "reach")

    def __init__(self, kind, player=None, key=None):
        self.kind, self.player, self.key = kind, player, key
        self.actions, self.children = [], []
        self.term = None


class Tree:
    def __init__(self, S):
        self.S = S
        self.nodes = []                                  # decision nodes
        self.open = {SB: 3.0 if S >= 100 else 2.5}
        self.open_size = 2.5 if S >= 100 else 2.2 if S >= 40 else 2.0
        self.root = self.rfi(0)

    def size(self, x):
        """A bet of x total; returns (x, is_jam)."""
        return (self.S, True) if x >= 0.45 * self.S else (x, False)

    def decision(self, player, key, acts):
        nd = Node("dec", player, key)
        for name, child in acts:
            nd.actions.append(name)
            nd.children.append(child)
        nd.regret = np.zeros((169, len(acts)))
        nd.avg = np.zeros((169, len(acts)))
        nd.reach = np.zeros(169)                          # sum over iterations of the player's own reach
        self.nodes.append(nd)
        return nd

    def terminal(self, inv, active, allin=False, behind=None):
        nd = Node("term")
        nd.term = (np.array(inv, float), tuple(active), allin, behind)
        return nd

    @staticmethod
    def blinds():
        inv = [0.0] * N
        inv[SB], inv[BB] = 0.5, 1.0
        return inv

    # first in from position p (everyone before folded)
    def rfi(self, p):
        if p == BB:                                       # folded to the big blind
            return self.terminal(self.blinds(), [BB])
        o, jam = self.size(self.open.get(p, self.open_size))
        acts = [("fold", self.rfi(p + 1)), ("open", self.after_open(p, o, jam, p + 1))]
        if self.S <= 25 and not jam:
            acts.append(("jam", self.after_open(p, self.S, True, p + 1)))
        return self.decision(p, ("rfi", POS[p]), acts)

    def after_open(self, p, o, jam, j):
        inv = self.blinds()
        inv[p] = max(inv[p], o)
        if j > BB:                                        # everyone folded to the opener
            return self.terminal(inv, [p])
        fold = self.after_open(p, o, jam, j + 1)
        if jam:
            return self.decision(j, ("vsjam", POS[j], POS[p], "open"),
                                 [("fold", fold), ("call", self.showdown(p, j, self.S, self.S, True))])
        # players still to act behind a cold caller (they could squeeze or overcall)
        behind = (j, BB - j) if j != BB else None
        acts = [("fold", fold), ("call", self.showdown(p, j, o, o, False, behind))]
        blind_oop = j in (SB, BB) and not (j == BB and p == SB)
        t, tj = self.size((4.0 if blind_oop else 3.0) * o)
        acts.append(("3bet", self.after_3bet(p, j, o, t, tj)))
        if self.S <= 40 and not tj:
            acts.append(("jam", self.after_3bet(p, j, o, self.S, True)))
        return self.decision(j, ("vsopen", POS[j], POS[p]), acts)

    def showdown(self, a, b, xa, xb, allin, behind=None):
        inv = self.blinds()
        inv[a] = max(inv[a], xa)
        inv[b] = max(inv[b], xb)
        return self.terminal(inv, [a, b], allin, behind)

    def folded_to(self, winner, a, xa, b, xb):
        inv = self.blinds()
        inv[a] = max(inv[a], xa)
        inv[b] = max(inv[b], xb)
        return self.terminal(inv, [winner])

    def after_3bet(self, p, j, o, t, tj):
        fold = self.folded_to(j, p, o, j, t)
        if tj:
            return self.decision(p, ("vsjam", POS[p], POS[j], "3bet"),
                                 [("fold", fold), ("call", self.showdown(p, j, self.S, self.S, True))])
        acts = [("fold", fold), ("call", self.showdown(p, j, t, t, False))]
        f, fj = self.size(2.2 * t)
        acts.append(("4bet", self.after_4bet(p, j, t, f, fj)))
        if self.S <= 40 and not fj:
            acts.append(("jam", self.after_4bet(p, j, t, self.S, True)))
        return self.decision(p, ("vs3bet", POS[p], POS[j]), acts)

    def after_4bet(self, p, j, t, f, fj):
        fold = self.folded_to(p, p, f, j, t)
        if fj:
            return self.decision(j, ("vsjam", POS[j], POS[p], "4bet"),
                                 [("fold", fold), ("call", self.showdown(p, j, self.S, self.S, True))])
        acts = [("fold", fold), ("call", self.showdown(p, j, f, f, False))]
        jam_fold = self.folded_to(j, p, f, j, self.S)
        acts.append(("jam", self.decision(p, ("vsjam", POS[p], POS[j], "5bet"),
                                          [("fold", jam_fold), ("call", self.showdown(p, j, self.S, self.S, True))])))
        return self.decision(j, ("vs4bet", POS[j], POS[p]), acts)


# ------------------------------------------------------------------ CFR+
class Solver:
    def __init__(self, S, EQ, W, PLAY, r_ip=1.0, r_oop=0.85, slope=0.4, kappa=0.07, spr_full=4.0, behind_pen=0.03,
                 low_eq=0.4, low_pen=1.5):
        self.S, self.EQ, self.W = S, EQ, W
        self.Wn = W / 1225.0
        self.PLAY = PLAY
        self.r_ip, self.r_oop, self.slope, self.kappa = r_ip, r_oop, slope, kappa
        self.spr_full, self.behind_pen = spr_full, behind_pen
        self.low_eq, self.low_pen = low_eq, low_pen
        self.tree = Tree(S)
        self.t = 0
        self._share = {}

    def share(self, a, b, inv, allin, behind=None):
        """S[h][g]: pot share of player a holding h against b holding g.

        All-in: plain equity. Otherwise each side realizes eq * R, with
        R = base(position) + slope*(eq - 0.5) - low_pen*max(0, low_eq - eq)
            + kappa*playability(hand)
        (weak hands fold to bets and realize much less of their equity). All of the
        position and hand effects shrink linearly as the stack-to-pot ratio drops
        below spr_full (little postflop play left). A cold caller with players still
        to act behind loses behind_pen of realization per such player (a stand-in for
        squeezes and multiway pots, which the tree leaves out). Shares are normalized
        to sum to 1, so the game stays zero-sum.
        """
        if allin:
            return self.EQ
        pot = inv.sum()
        spr = (self.S - inv[a]) / pot
        k = min(1.0, spr / self.spr_full)
        a_ip = POSTFLOP_RANK[a] > POSTFLOP_RANK[b]
        pen_a = pen_b = 0.0
        if behind:
            if behind[0] == a: pen_a = self.behind_pen * behind[1]
            else: pen_b = self.behind_pen * behind[1]
        key = (round(k, 4), a_ip, pen_a, pen_b)
        if key not in self._share:
            base_a = 1 - (1 - (self.r_ip if a_ip else self.r_oop)) * k - pen_a
            base_b = 1 - (1 - (self.r_oop if a_ip else self.r_ip)) * k - pen_b
            ea, eb = self.EQ, 1 - self.EQ
            low = lambda e: self.low_pen * np.maximum(0, self.low_eq - e)
            Ra = base_a + k * (self.slope * (ea - 0.5) - low(ea) + self.kappa * self.PLAY[:, None])
            Rb = base_b + k * (self.slope * (eb - 0.5) - low(eb) + self.kappa * self.PLAY[None, :])
            sa, sb = ea * np.clip(Ra, 0.3, 1.5), eb * np.clip(Rb, 0.3, 1.5)
            self._share[key] = sa / np.maximum(sa + sb, 1e-9)
        return self._share[key]

    def terminal(self, nd, reach):
        inv, active, allin, behind = nd.term
        pot = inv.sum()
        mass = np.array([reach[k] @ PRIOR for k in range(N)])
        vals = np.zeros((N, 169))
        if len(active) == 1:
            a = active[0]
            for k in range(N):
                others = np.prod(np.delete(mass, k))
                u = (pot - inv[a]) if k == a else -inv[k]
                vals[k, :] = u * others
            return vals
        a, b = active
        for k in range(N):
            if k in active:
                continue
            vals[k, :] = -inv[k] * np.prod(np.delete(mass, k))
        rest = np.prod([mass[k] for k in range(N) if k not in active])
        for x, y in ((a, b), (b, a)):
            Sx = self.share(x, y, inv, allin, behind)
            # value per combo of class h: sum_g P(y holds g | x holds h) * reach_y[g] * (share*pot - inv_x)
            vals[x] = rest * ((self.Wn * (Sx * pot - inv[x])) @ reach[y])
        return vals

    def walk(self, nd, reach):
        if nd.kind == "term":
            return self.terminal(nd, reach)
        i = nd.player
        pos = np.maximum(nd.regret, 0)
        tot = pos.sum(1, keepdims=True)
        sigma = np.where(tot > 0, pos / np.where(tot > 0, tot, 1), 1.0 / len(nd.actions))
        vals = np.zeros((N, 169))
        child_vals = []
        for a, ch in enumerate(nd.children):
            r2 = list(reach)
            r2[i] = reach[i] * sigma[:, a]
            v = self.walk(ch, r2)
            child_vals.append(v[i].copy())
            vals += v
            vals[i] -= v[i]
            vals[i] += sigma[:, a] * v[i]
        node_v = vals[i]
        for a in range(len(nd.actions)):
            nd.regret[:, a] += child_vals[a] - node_v
        np.maximum(nd.regret, 0, out=nd.regret)            # CFR+
        nd.avg += (self.t + 1) * reach[i][:, None] * sigma  # linear averaging
        nd.reach += (self.t + 1) * reach[i]
        return vals

    def iterate(self, n):
        for _ in range(n):
            self.walk(self.tree.root, [np.ones(169) for _ in range(N)])
            self.t += 1

    def avg_strategy(self, nd):
        s = nd.avg.sum(1, keepdims=True)
        return np.where(s > 0, nd.avg / np.where(s > 0, s, 1), 1.0 / len(nd.actions))

    def in_range(self, nd):
        """Average share of each class that reaches this node by its owner's own earlier choices."""
        return nd.reach / ((self.t * (self.t + 1)) / 2)

    def charts(self):
        out = {"rfi": {}, "vsopen": {}, "vs3bet": {}, "vs4bet": {}, "vsjam": {}}
        for nd in self.tree.nodes:
            st = self.avg_strategy(nd)
            rng = self.in_range(nd)
            live = rng >= 0.02                            # a hand that (almost) never gets here: no advice
            acts = {a: [int(round(100 * x)) if live[h] else 0 for h, x in enumerate(st[:, k])]
                    for k, a in enumerate(nd.actions) if a != "fold"}
            acts = {a: v for a, v in acts.items() if any(v)}
            if not live.all():
                acts["range"] = [int(round(100 * x)) for x in rng]
            kind = nd.key[0]
            if kind == "rfi":
                out["rfi"][nd.key[1]] = acts
            elif kind == "vsjam":
                out["vsjam"].setdefault(nd.key[1], {}).setdefault(nd.key[2], {})[nd.key[3]] = acts
            else:
                out[kind].setdefault(nd.key[1], {})[nd.key[2]] = acts
        return out


def snapshot(sol):
    return {id(nd): (sol.avg_strategy(nd).copy(), sol.in_range(nd).copy()) for nd in sol.tree.nodes}


def drift(a, b, sol):
    """Largest change in any node's average strategy between two snapshots, counting
    only the hands that reach the node (weighted by combos and reach). Returns (value, node key)."""
    worst, where = 0.0, None
    for nd in sol.tree.nodes:
        (sa, ra), (sb, _) = a[id(nd)], b[id(nd)]
        w = PRIOR * ra
        if w.sum() < 1e-3:                    # a spot almost nobody reaches
            continue
        d = (np.abs(sa - sb).sum(1) / 2) @ w / w.sum()
        if d > worst:
            worst, where = d, nd.key
    return worst, where


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--iters", type=int, default=2000)
    ap.add_argument("--depths", default="100,40,25")
    ap.add_argument("--out", default=os.path.join(HERE, "gto_charts.json"))
    ap.add_argument("--merge", action="store_true", help="keep the other depths already in --out")
    ap.add_argument("--r-oop", type=float, default=0.9, help="base realization out of position")
    ap.add_argument("--slope", type=float, default=0.4, help="extra realization per unit of equity above 50%%")
    ap.add_argument("--spr-full", type=float, default=4.0, help="SPR at which position/hand realization is fully on")
    ap.add_argument("--behind", type=float, default=0.03, help="cold-call realization lost per player still behind")
    ap.add_argument("--kappa", type=float, default=0.07, help="realization per playability point (suited, connected, small pair)")
    ap.add_argument("--low-eq", type=float, default=0.38, help="below this equity, realization drops faster")
    ap.add_argument("--low-pen", type=float, default=1.0, help="extra realization lost per unit of equity below low-eq")
    a = ap.parse_args()
    t0 = time.time()
    EQ, W, PLAY = load_equity(), compat(), playability()
    print(f"equity + card removal tables ready ({time.time() - t0:.1f}s)")
    old = json.load(open(a.out)) if a.merge and os.path.exists(a.out) else None
    result = {"hands": HANDS, "depths": dict(old["depths"]) if old else {}, "meta": {
        "positions": POS, "iters": a.iters, "blinds": [0.5, 1], "ante": 0,
        "realization": {"ip": 1.0, "oop": a.r_oop, "slope": a.slope, "spr_full": a.spr_full, "behind": a.behind,
                        "low_eq": a.low_eq, "low_pen": a.low_pen, "kappa": a.kappa},
        "notes": "Vector CFR+ preflop solve with equity realization; heads-up after the first continue. "
                 "See precompute/build_preflop_gto.py for every simplification."}}
    if old:
        result["meta"].update({k: v for k, v in old["meta"].items() if k.startswith("drift_")})
    for S in [int(x) for x in a.depths.split(",")]:
        sol = Solver(S, EQ, W, PLAY, r_oop=a.r_oop, slope=a.slope, spr_full=a.spr_full, behind_pen=a.behind,
                     low_eq=a.low_eq, low_pen=a.low_pen, kappa=a.kappa)
        t1 = time.time()
        checkpoints = []
        step = max(1, a.iters // 10)
        prev = None
        while sol.t < a.iters:
            sol.iterate(step)
            snap = snapshot(sol)
            if prev is not None:
                checkpoints.append((sol.t, *drift(prev, snap, sol)))
            prev = snap
        print(f"{S}bb: {len(sol.tree.nodes)} decision nodes, {sol.t} iterations in {time.time() - t1:.0f}s; "
              f"strategy drift per {step} iters: " + ", ".join(f"{t}:{d:.3f}" for t, d, _ in checkpoints[-4:]) +
              f"  (largest last: {checkpoints[-1][2]})")
        result["depths"][str(S)] = sol.charts()
        result["meta"][f"drift_{S}"] = round(checkpoints[-1][1], 4) if checkpoints else None
    with open(a.out, "w") as f:
        json.dump(result, f, separators=(",", ":"))
    print("wrote", a.out, f"{os.path.getsize(a.out) / 1024:.0f} KB")


if __name__ == "__main__":
    main()
