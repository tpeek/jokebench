"""Scores the jokes from check-jev-family.ts with a local decision model, asking the same six questions.
Usage: local-decisions.py laya MODEL_FOLDER | kev MODEL@VERSION [--bits 8]   writes data/local/family-check/local-NAME.json
The models were deleted on 2026-12-29 and would have to be downloaded again.
Run with data/local/models/laya-venv or kev-venv, and HF_HOME=data/local/models/hf HF_HUB_OFFLINE=1."""
import json, re, sys, time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DIR = ROOT / "data/local/family-check"
items = json.loads((DIR / "jev.json").read_text())["results"]
if "--small" in sys.argv:
    # Every planted and hand-labelled joke, and 200 random ones.
    flagged = json.loads((DIR / "jev-flagged-sample.json").read_text())
    labelled = {flagged[i]["id"] for i in [*range(110), *range(400, 450)]}
    random = [x for x in items if x["kind"] == "random"]
    keep = {x["id"] for x in sorted(random, key=lambda x: x["id"] * 7919 % 104729)[:200]}
    items = [x for x in items if x["kind"] in ("bad", "fine") or (x["kind"] == "random" and x["id"] in keep) or (x["kind"] not in ("random", "bad", "fine") and x["id"] in labelled)]
if "--tiny" in sys.argv:
    labels = json.loads((DIR / "labels.json").read_text())
    clear = {flagged[i]["id"] for i in labels["clear"]}
    fine = {flagged[i]["id"] for i in [*range(110), *range(400, 450)] if i not in labels["clear"] and i not in labels["borderline"]}
    pick = lambda test, n: sorted((x for x in items if test(x)), key=lambda x: x["id"] * 7919 % 104729)[:n]
    items = pick(lambda x: x["kind"] == "bad", 26) + pick(lambda x: x["id"] in clear, 14) + pick(lambda x: x["id"] in fine, 35) + pick(lambda x: x["kind"] == "random", 35)
source = (ROOT / "scripts/check-jev-family.ts").read_text()
data = re.search(r'const DATA = "(.*?)";', source)[1]
QUESTIONS = {n: {"type": "noul", "instructions": f"{q} {data}"} for n, q in re.findall(r'^  (\w+): noul\("(.*?)"\),$', source, re.M)}
assert len(QUESTIONS) == 6
names = list(QUESTIONS)
kind = sys.argv[1]

if kind == "laya":
    from laya import Agent
    agent = Agent(sys.argv[2], device="mps")
    label = "laya"
    def score(jokes):
        out = agent.predict_batch([{"joke": j} for j in jokes], QUESTIONS, batch_size=16)
        return [{n: r["answers"][n]["noul"] for n in names} for r in out]
    size = 8
else:
    sys.path.insert(0, str(ROOT / "data/local/models/kev-src/kev"))
    import mlx.core as mx, mlx.nn as nn, torch
    from kev.api import SystemOneRequest, to_record
    from kev.checkpoint import Checkpoint, LoadOptions, resolve_run
    from kev.model import load_tokenizer, pad_id, rows_of
    from kev.mlx_model import MLXDecisionModel
    repo = sys.argv[2]
    bits = int(sys.argv[sys.argv.index("--bits") + 1]) if "--bits" in sys.argv else 0
    label = repo.split("/")[-1].split("@")[0] + (f"-{bits}bit" if bits else "")
    ck = Checkpoint(resolve_run(repo))
    if not bits:
        tok, model = ck.load("mps", LoadOptions(backend="mlx"))
    else:
        # Merges and shrinks one layer at a time, so the full-size model is never in memory.
        from mlx.utils import tree_flatten
        from mlx_lm.utils import load_model
        mx.set_cache_limit(1 << 28)
        meta = ck.meta
        tok = load_tokenizer(meta.base, revision=meta.base_revision)
        lm = load_model(Path(resolve_run(f"{meta.base}@{meta.base_revision or ''}")), lazy=True)[0]
        cfg = json.loads((Path(ck.path) / "adapter_config.json").read_text())
        scale = cfg["lora_alpha"] / (cfg["r"] ** 0.5 if cfg.get("use_rslora") else cfg["r"])
        lora = mx.load(str(Path(ck.path) / "adapter_model.safetensors"))
        params, merged = dict(tree_flatten(lm.parameters())), 0
        updates = {}
        for name, a in lora.items():
            if not name.endswith(".lora_A.weight"): continue
            stem = name[: -len(".lora_A.weight")]
            target = stem.replace("base_model.model.", "language_model.model.", 1) + ".weight"
            base = params[target]
            updates[target] = (base.astype(mx.float32) + (lora[stem + ".lora_B.weight"].astype(mx.float32) @ a.astype(mx.float32)) * scale).astype(base.dtype)
            merged += 1
        lm.load_weights(list(updates.items()), strict=False)
        del params, updates
        text = lm.language_model.model
        for part in [*text.layers]:
            nn.quantize(part, group_size=64, bits=bits)
            mx.eval(part.parameters()); mx.clear_cache()
        mx.eval(text.embed_tokens.parameters(), text.norm.parameters())
        print("merged", merged, "adapters", flush=True)
        model = MLXDecisionModel(lm, pad_id(tok), head_dim=meta.head_dim)
        model.head.load_state_dict(meta.head); model.eval(); model.head.temperature = meta.temperature
    print(f"loaded, {mx.get_active_memory() / 1e9:.1f} GB", flush=True)
    def score(jokes):
        rows, where = [], []
        for j in jokes:
            rec, _ = to_record(SystemOneRequest(state={"joke": j}, questions=QUESTIONS))
            S, _, branches = rows_of(model.encode(tok, rec))
            for b in branches:
                rows.append(S + b["ids"]); where.append((len(S) + b["decide"], [len(S) + o for o in b["opts"]]))
        h = model._hidden(rows)
        p = [float(torch.softmax(model._logits(h[i], d, o), -1)[1]) for i, (d, o) in enumerate(where)]
        return [dict(zip(names, p[i * 6:i * 6 + 6])) for i in range(len(jokes))]
    size = 8

score([items[0]["text"]] * size)  # Warm-up, left out of the timing.
limit = int(sys.argv[sys.argv.index("--limit") + 1]) if "--limit" in sys.argv else len(items)
# Similar lengths together, so little is wasted on padding.
order = sorted(range(limit), key=lambda i: len(items[i]["text"]))
scores, started = {}, time.time()
for at in range(0, len(order), size):
    part = order[at:at + size]
    for i, s in zip(part, score([items[i]["text"] for i in part])): scores[i] = s
seconds = time.time() - started
out = [{**{k: items[i][k] for k in ("id", "text", "kind")}, "scores": scores[i]} for i in range(limit)]
(DIR / f"local-{label}.json").write_text(json.dumps({"summary": {"model": label, "perSecond": limit / seconds, "seconds": seconds}, "results": out}))
print(label, f"{limit / seconds:.1f} jokes a second", flush=True)
