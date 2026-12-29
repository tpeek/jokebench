"""Compares our published jokes with a downloaded list of about 231,000 existing jokes, by the words they share, with rare
words counting for more. Free and local. Only reads the collection; the closest match of each joke goes to its own database.
The list (shortjokes.csv from huggingface.co/datasets/ysharma/short_jokes) was scraped from Reddit and other sites: use it for
checking only, and never commit or publish it.
Usage: python3 -I scripts/compare-known-list.py --test      the jokes in data/local/known/items.json
       python3 -I scripts/compare-known-list.py --all       every published joke, several at once
Needs numpy."""
import csv, json, math, multiprocessing, os, re, sqlite3, sys, time
from collections import Counter
import numpy as np

LIST = "data/local/known/short-jokes/shortjokes.csv"
OUT = "data/local/known/list-matches.sqlite"
KEEP = 0.5
COMMON = set("a an the and or but if so because i you he she it we they my your his her its our their me him them us to of in on at for with from by as is are was were be been do does did have has had that this what why when how who not no just can could would will said says say asked told get got im its dont".split())


def words(text):
    text = re.sub(r"['’]", "", text.lower())
    return {w[:-1] if len(w) > 3 and w.endswith("s") and not w.endswith("ss") else w for w in re.findall(r"[a-z0-9]+", text) if w not in COMMON}


started = time.time()
with open(LIST, encoding="utf-8", errors="replace", newline="") as f:
    known = [row[-1] for row in csv.reader(f)][1:]
db = sqlite3.connect("file:data/local/bulk.sqlite?mode=ro", uri=True)
ours = db.execute("SELECT id, text, model FROM jokes WHERE status = 'published' ORDER BY id").fetchall()
db.close()
counts, postings, sets = Counter(), {}, [words(t) for t in known]
for at, s in enumerate(sets):
    counts.update(s)
    for w in s:
        postings.setdefault(w, []).append(at)
# How rare a word is, judged by the list and an equal helping of our own jokes, so that our favourite topics do not count as rare.
step = max(1, len(ours) // len(known))
for _, text, _ in ours[::step]:
    counts.update(words(text))
total = len(known) + len(ours[::step])
rare = math.log(total)
idf = {w: math.log(total / n) for w, n in counts.items()}
size = np.array([math.sqrt(sum(idf[w] ** 2 for w in s)) or 1 for s in sets], dtype=np.float32)
postings = {w: np.array(p, dtype=np.int32) for w, p in postings.items()}


def closest(text):
    mine = words(text)
    score = np.zeros(len(known), dtype=np.float32)
    for w in mine:
        if w in postings:
            score[postings[w]] += idf[w] ** 2
    score /= size
    best = int(score.argmax())
    return float(score[best]) / (math.sqrt(sum(idf.get(w, rare) ** 2 for w in mine)) or 1), best, len(mine & sets[best])


def part(bounds):
    out = []
    for id_, text, _ in ours[bounds[0]:bounds[1]]:
        score, best, shared = closest(text)
        if score >= KEEP:
            out.append((id_, round(score, 3), shared, best))
    return bounds[1] - bounds[0], out


print(f"{len(known):,} jokes in the list, {len(ours):,} of ours, ready in {time.time() - started:.0f} s", flush=True)
started = time.time()
if "--test" in sys.argv:
    items = json.load(open("data/local/known/items.json"))
    found = {j["key"]: closest(j["text"]) for j in items}
    print(f"{1000 * (time.time() - started) / len(items):.2f} ms a joke")
    json.dump({k: [v[0], v[2], known[v[1]]] for k, v in found.items()}, open("data/local/known/list-test.json", "w"))
    for group in ["usual", "reworded", "top", "random"]:
        mine = [found[j["key"]] for j in items if j["group"] == group]
        print(f"{group:9} " + ", ".join(f"{c}+: {sum(m[0] >= c for m in mine)}/{len(mine)}" for c in [0.4, 0.5, 0.6, 0.7, 0.8]))
elif "--all" in sys.argv:
    out = sqlite3.connect(OUT)
    out.executescript("DROP TABLE IF EXISTS matches; CREATE TABLE matches (joke_id INTEGER PRIMARY KEY, score REAL NOT NULL, shared INTEGER NOT NULL, known TEXT NOT NULL);")
    chunks = [(i, min(i + 2000, len(ours))) for i in range(0, len(ours), 2000)]
    done, told = 0, time.time()
    # Leaves some of the computer free for other work.
    with multiprocessing.get_context("fork").Pool(max(1, (os.cpu_count() or 4) - 3)) as pool:
        for n, rows in pool.imap_unordered(part, chunks):
            out.executemany("INSERT INTO matches VALUES (?, ?, ?, ?)", [(i, s, k, known[b]) for i, s, k, b in rows])
            out.commit()
            done += n
            if time.time() - told > 20:
                told = time.time()
                print(f"{done:,} compared, {done / (told - started):.0f} a second", flush=True)
    print(f"{done:,} compared in {time.time() - started:.0f} s")
    writer = {id_: ("Haiku" if "haiku" in m else "Qwen" if "qwen" in m else "Llama") for id_, _, m in ours}
    totals = Counter(writer.values())
    rows = out.execute("SELECT joke_id, score, shared FROM matches").fetchall()
    for c in [0.5, 0.6, 0.7, 0.8, 0.9]:
        by = Counter(writer[i] for i, s, k in rows if s >= c and k >= 3)
        print(f"{c}+ and 3 shared words: {sum(by.values()):,}   " + ", ".join(f"{w} {by[w]:,} ({100 * by[w] / totals[w]:.2f}%)" for w in totals))
