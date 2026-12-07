#!/usr/bin/env python3
"""Aggregate results/*.summary.json into a Markdown/AsciiDoc-friendly table and list failures per model."""
import json, sys
from collections import Counter
from pathlib import Path
d = Path(sys.argv[1] if len(sys.argv) > 1 else Path(__file__).with_name("results"))
cols = ["tool_correct", "args_valid", "false_calls_on_negatives", "refusals_when_tool_needed", "unprefixed_name", "tool_call_as_text", "multi_turn_ok",
        "context_answers_ok", "followup_ok", "first_token_p50", "first_token_p95", "total_p50", "total_p95", "tok_per_s_p50", "prompt_tokens_max"]
sums = [json.loads(p.read_text()) for p in sorted(d.glob("*.summary.json"))]
print("| label | " + " | ".join(cols) + " |"); print("|---" * (len(cols) + 1) + "|")
for s in sums:
    print(f"| {s['label']} | " + " | ".join(str(s.get(c)) for c in cols) + " |")
for s in sums:
    recs = [json.loads(l) for l in (d / f"{s['label']}.jsonl").read_text().splitlines()]
    fails = Counter()
    for r in recs:
        if "error" in r: fails[(r["id"], "ERROR")] += 1; continue
        why = []
        if r.get("tool_ok") is False: why.append(f"no/wrong tool {[c['name'] for c in r['calls']]}" + (" REFUSAL" if r.get("refusal") else ""))
        if r.get("args_ok") is False: why.append("args " + "; ".join(r["args_errors"])[:120])
        if r.get("false_call"): why.append(f"false call {r['bad_calls']}")
        if r.get("answer_ok") is False: why.append("answer " + r["content"][:100].replace("\n", " "))
        if r.get("followup") and not r["followup"]["ok"]: why.append("followup " + (str(r["followup"]["recalled"]) if r["followup"]["recalled"] else "") + r["followup"]["content"][:100].replace("\n", " "))
        for w in why: fails[(r["id"], w)] += 1
    print(f"\n### {s['label']} failures")
    for (cid, w), n in sorted(fails.items()): print(f"- {cid} x{n}: {w}")
