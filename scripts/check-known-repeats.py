"""Counts how many of our published jokes tell nearly the same joke as each one in data/local/known/items.json (check-known.ts).
Jokes are compared by the words they share, with rare words counting for more. Free and local; only reads the collection.
Usage: python3 scripts/check-known-repeats.py"""
import json, math, re, sqlite3, time
from collections import Counter
import numpy as np

COMMON = set("a an the and or but if so because i you he she it we they my your his her its our their me him them us to of in on at for with from by as is are was were be been do does did have has had that this what why when how who not no just can could would will said says say asked told get got im its dont".split())


def words(text):
    text = re.sub(r"['’]", "", text.lower())
    # Crude, but enough to match "atom" with "atoms".
    return {w[:-1] if len(w) > 3 and w.endswith("s") and not w.endswith("ss") else w for w in re.findall(r"[a-z0-9]+", text) if w not in COMMON}


started = time.time()
items = json.load(open("data/local/known/items.json"))
wanted = set().union(*(words(j["text"]) for j in items))
db = sqlite3.connect("file:data/local/bulk.sqlite?mode=ro", uri=True)
rows = db.execute("SELECT id, text FROM jokes WHERE status = 'published'").fetchall()
ids = np.array([r[0] for r in rows])
counts, postings, sets = Counter(), {}, []
for at, (_, text) in enumerate(rows):
    found = words(text)
    counts.update(found)
    sets.append(found)
    for w in found & wanted:
        postings.setdefault(w, []).append(at)
total = len(rows)
idf = {w: math.log(total / n) for w, n in counts.items()}
size = np.array([math.sqrt(sum(idf[w] ** 2 for w in s)) or 1 for s in sets])
postings = {w: np.array(p, dtype=np.int32) for w, p in postings.items()}
out = {}
for j in items:
    mine = words(j["text"])
    score = np.zeros(total)
    for w in mine:
        if w in postings:
            score[postings[w]] += idf[w] ** 2
    top = math.log(total)
    score /= size * (math.sqrt(sum(idf.get(w, top) ** 2 for w in mine)) or 1)
    if j["key"].isdigit():
        score[ids == int(j["key"])] = 0
    order = np.argsort(-score)[:3]
    out[j["key"]] = {"near": int((score >= 0.6).sum()), "loose": int((score >= 0.45).sum()), "like": [[round(float(score[i]), 2), int(ids[i]), rows[i][1]] for i in order]}
json.dump(out, open("data/local/known/repeats.json", "w"))
for group in ["usual", "reworded", "top", "random"]:
    mine = [out[j["key"]] for j in items if j["group"] == group]
    print(f"{group:9} " + ", ".join(f"{name} >= {n}: {sum(m[name] >= n for m in mine)}/{len(mine)}" for name in ["near", "loose"] for n in [1, 3, 10]))
print(f"{time.time() - started:.0f} s")
