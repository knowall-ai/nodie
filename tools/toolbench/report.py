#!/usr/bin/env python3
"""Re-score results/*.jsonl with the current metrics, print a table per run and the failures per run.
Usage: report.py [results-dir] [label ...]"""
import json, sys
from collections import Counter
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import toolbench as t

d = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parent / "results"
labels = sys.argv[2:] or [p.name[:-6] for p in sorted(d.glob("*.jsonl"))]
cols = ["tool_correct", "args_valid", "false_calls_on_negatives", "refusals_when_tool_needed", "fabricated_without_tool", "stalled_without_tool", "extra_calls_with_right_tool", "serious_extra_write_calls", "unprefixed_name",
        "tool_call_as_text", "multi_turn_ok", "context_answers_ok", "followup_ok", "false_silence_on_requests", "gate_silent_ok",
        "gate_unclear_not_silenced", "gate_unclear_asked", "first_token_p50", "first_token_p95", "total_p50", "total_p95", "tok_per_s_p50", "prompt_tokens_max"]


def load(label):
    recs = [json.loads(l) for l in (d / f"{label}.jsonl").read_text().splitlines() if l.strip()]
    for r in recs:
        if "tool_ok" in r:  # always re-score with the current heuristic; old records carry the old "claimed_without_tool"
            kind = t.classify_no_tool(r["content"]) if not r["calls"] and not r["tool_ok"] else None
            r["fabricated"] = kind == "fabricated"; r["stalled"] = kind == "stalled"
            r.setdefault("extra_calls", [])  # old records only list calls other than the expected tools
            r["serious_extra_calls"] = [n for n in r["extra_calls"] if t.SERIOUS_WRITE.match(n)]
        r.setdefault("silenced", not r.get("calls") and bool(t.SILENT.match(r.get("content", ""))))
    return recs


runs = {l: load(l) for l in labels}
print("| metric | " + " | ".join(labels) + " |"); print("|---" * (len(labels) + 1) + "|")
sums = {l: t.summarise([r for r in recs if "error" not in r], sum(1 for r in recs if "error" in r)) for l, recs in runs.items()}
for c in ["runs"] + cols:
    if any(sums[l].get(c) not in (None, "-") for l in labels):
        print(f"| {c} | " + " | ".join(str(sums[l].get(c)) for l in labels) + " |")
for label, recs in runs.items():
    fails = Counter()
    for r in recs:
        if "error" in r: fails[(r["id"], "ERROR " + r["error"][:80])] += 1; continue
        why = []
        if r.get("tool_ok") is False: why.append(f"no/wrong tool {[c['name'] for c in r['calls']]}" + (" REFUSAL" if r.get("refusal") else "") + " :: " + r["content"][:90].replace("\n", " "))
        if r.get("args_ok") is False: why.append("args " + "; ".join(r["args_errors"])[:120])
        if r.get("false_call"): why.append(f"false call {r['bad_calls']}")
        if r.get("answer_ok") is False: why.append("answer " + r["content"][:100].replace("\n", " "))
        if r.get("gate_ok") is False: why.append(f"gate {r['gate']} got: " + r["content"][:90].replace("\n", " "))
        if r.get("followup") and not r["followup"]["ok"]: why.append("followup " + (str(r["followup"]["recalled"]) if r["followup"]["recalled"] else "") + r["followup"]["content"][:110].replace("\n", " "))
        for w in why: fails[(r["id"], w)] += 1
    print(f"\n### {label} failures")
    for (cid, w), n in sorted(fails.items()): print(f"- {cid} x{n}: {w}")
