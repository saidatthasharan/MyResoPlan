#!/usr/bin/env python3
"""Recount the classification column of docs/phase-4/fit-gap.md (sections 1-6) to check the summaries."""
import re, sys
from pathlib import Path
txt = Path(sys.argv[1] if len(sys.argv) > 1 else Path(__file__).parent.parent / "docs/phase-4/fit-gap.md").read_text()
classes = ["Available natively", "Available through a compatible extension", "Requires a MyMark custom application",
           "Requires external integration", "Not validated", "Not supported (as tested)"]
body = txt.split("## Overall view")[0]
total = [0] * 6
for sec in re.split(r"\n## \d\. ", body)[1:]:
    cnt = [0] * 6
    for line in sec.splitlines():
        if line.startswith("| ") and not line.startswith("| Feature"):
            cell = line.split("|")[2].strip().replace("**", "")
            if cell in classes:
                cnt[classes.index(cell)] += 1
    total = [a + b for a, b in zip(total, cnt)]
    print(f"{sec.splitlines()[0]:28s} {cnt} = {sum(cnt)}")
print(f"{'TOTAL':28s} {total} = {sum(total)}")
