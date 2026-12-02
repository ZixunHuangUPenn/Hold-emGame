"""Cross-check solver/core.js against engine.cards.evaluate.   python -m solver.test_core"""
import json, os, random, subprocess
from engine.cards import evaluate

HERE = os.path.dirname(os.path.abspath(__file__))
rng = random.Random(1)
hands = [rng.sample(range(52), 7) for _ in range(60000)]
js = "const C=require('./core.js');let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.stringify(JSON.parse(s).map(C.evaluate))))"
conv = [[(c % 13) * 4 + c // 13 for c in h] for h in hands]
theirs = json.loads(subprocess.run(["node", "-e", js], input=json.dumps(conv), capture_output=True, text=True, cwd=HERE, check=True).stdout)
ours = [evaluate(h) for h in hands]
order = sorted(range(len(hands)), key=lambda i: ours[i])
bad = sum((ours[a] == ours[b]) != (theirs[a] == theirs[b]) or theirs[a] > theirs[b] for a, b in zip(order, order[1:]))
print("evaluator order mismatches:", bad, "of", len(hands))
assert bad == 0
