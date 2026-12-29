"""JokeBench, originality step 1: finds which jokes may repeat another company's model or a known joke, by the words they share, with
rare words counting for more. Shared words only find candidates: jokebench-original.ts then asks a model which are the same joke. Free and local, about a minute. Fills the table `similar` in data/local/jokebench.sqlite:
other = 'model' (same subject, different company; the subject's own words do not count) or 'known' (the 231,000-joke list, which is
for checking only: never commit or publish it). For each joke it keeps the closest match of each of the 6 closest companies, and 3 known jokes.
Version 1 is frozen, so only models added since are looked up, against its jokes and not against each other.
Usage: data/local/models/laya-venv/bin/python -I scripts/jokebench-similar.py      Needs numpy."""
import csv, json, math, multiprocessing, os, re, sqlite3
from collections import Counter
import numpy as np

KEEP_MODEL, KEEP_KNOWN = 0.45, 0.45
COMMON = set("a an the and or but if so because i you he she it we they my your his her its our their me him them us to of in on at for with from by as is are was were be been do does did have has had that this what why when how who not no just can could would will said says say asked told get got im its dont".split())


def words(text):
    text = re.sub(r"['’]", "", text.lower())
    return {w[:-1] if len(w) > 3 and w.endswith("s") and not w.endswith("ss") else w for w in re.findall(r"[a-z0-9]+", text) if w not in COMMON}


def maker(model):
    parts = model.split("/")
    # Names of the same company in the different places its models come from.
    name = {"claude": "anthropic", "chatgpt": "openai"}.get(parts[0]) or (parts[1] if parts[0] == "openrouter" else re.match(r"[a-z]+", parts[1])[0])
    return {"meta-llama": "meta", "llama": "meta", "gemma": "google", "granite": "ibm-granite"}.get(name, name)


def stem(w):
    return re.sub(r"(ing|er|ist|ism|ed|e|s)$", "", w) or w


db = sqlite3.connect(os.environ.get("JOKEBENCH_DB", "data/local/jokebench.sqlite"), timeout=30)
with open("data/benchmarks/jokebench-v1.json", encoding="utf-8") as f:
    frozen = {m["model"]: m["jokes"] for m in json.load(f)["models"]}
subjects = dict(db.execute("SELECT n, subject FROM subjects"))
jokes = [r for r in db.execute("SELECT model, n, text FROM jokes WHERE text IS NOT NULL ORDER BY n, model") if r[0] not in frozen]
new = sorted({r[0] for r in jokes})
if not new:
    raise SystemExit("No new models.")
with open("data/local/known/short-jokes/shortjokes.csv", encoding="utf-8", errors="replace", newline="") as f:
    known = [row[-1] for row in csv.reader(f)][1:]
sets = [words(t) for t in known]
counts = Counter(w for s in sets for w in s)
total = len(known)
rare = math.log(total)
idf = lambda w: math.log(total / counts[w]) if w in counts else rare
out = []

for n, subject in subjects.items():
    fresh = [(m, t, words(t)) for m, k, t in jokes if k == n]
    mine = fresh + [(m, texts[n - 1], words(texts[n - 1])) for m, texts in frozen.items() if texts[n - 1] is not None]
    own = {stem(w) for w in words(subject)}
    vocabulary = {w: i for i, w in enumerate({w for _, _, s in mine for w in s if stem(w) not in own})}
    grid = np.zeros((len(mine), len(vocabulary)), dtype=np.float32)
    for row, (_, _, s) in enumerate(mine):
        for w in s:
            if w in vocabulary:
                grid[row, vocabulary[w]] = idf(w)
    size = np.linalg.norm(grid, axis=1, keepdims=True)
    grid /= np.where(size == 0, 1, size)
    alike = grid[:len(fresh)] @ grid.T
    alike[:, :len(fresh)] = -1
    makers = [maker(m) for m, _, _ in mine]
    for a in range(len(fresh)):
        used = {makers[a]}
        for b in np.argsort(-alike[a]):
            if alike[a, b] < KEEP_MODEL or len(used) > 6:
                break
            if makers[b] not in used:
                used.add(makers[b])
                out.append((mine[a][0], n, "model", makers[b], round(float(alike[a, b]), 3), mine[b][1]))

postings = {}
for at, s in enumerate(sets):
    for w in s:
        postings.setdefault(w, []).append(at)
postings = {w: np.array(p, dtype=np.int32) for w, p in postings.items()}
size = np.array([math.sqrt(sum(idf(w) ** 2 for w in s)) or 1 for s in sets], dtype=np.float32)


def closest(joke):
    m, n, t = joke
    mine = words(t)
    score = np.zeros(total, dtype=np.float32)
    for w in mine:
        if w in postings:
            score[postings[w]] += idf(w) ** 2
    score /= size * (math.sqrt(sum(idf(w) ** 2 for w in mine)) or 1)
    # The three closest, since the closest by words is not always the same joke.
    return [(m, n, "known", str(at), round(float(score[at]), 3), known[at]) for at in np.argpartition(-score, 3)[:3] if score[at] >= KEEP_KNOWN and len(mine & sets[at]) >= 3]


# Leaves some of the computer free for other work.
with multiprocessing.get_context("fork").Pool(max(1, (os.cpu_count() or 4) - 3)) as pool:
    for rows in pool.imap_unordered(closest, jokes, chunksize=200):
        out.extend(rows)

with db:
    db.execute("CREATE TABLE IF NOT EXISTS searched (model TEXT PRIMARY KEY)")
    for model in new:
        db.execute("DELETE FROM similar WHERE model = ?", (model,))
        db.execute("INSERT OR IGNORE INTO searched VALUES (?)", (model,))
    db.executemany("INSERT INTO similar VALUES (?, ?, ?, ?, ?, ?)", out)
print(f"{len(new)} new models:", ", ".join(new))
for kind in ("model", "known"):
    rows = [r for r in out if r[2] == kind]
    print(kind, f"{len(rows):,} matches, {len({r[:2] for r in rows}):,} jokes;", ", ".join(f"{c}+: {len({r[:2] for r in rows if r[4] >= c}):,} jokes" for c in (0.4, 0.5, 0.6, 0.7, 0.8, 0.9)))
