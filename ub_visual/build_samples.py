"""Pack local ATC log excerpts for offline use. Run with python3 build_samples.py."""
import json
import re
from pathlib import Path

HERE = Path(__file__).resolve().parent
WORK = HERE.parent / "work"
SOURCES = {
    "32 × 32 · M2M": "ub_probe/m2m32",
    "224 × 224 · 深度融合": "out_l3_224",
    "1×1 · Cin 8": "ub_probe/c8",
    "1×1 · Cin 64": "ub_probe/c64",
}

samples = {}
for label, folder in SOURCES.items():
    path = WORK / folder / "mapper_debug.log"
    lines = path.read_text(errors="replace").splitlines()
    graph = path.with_name("cnn_net_tree_after_tiling_seg_0.dot")
    match = re.search(r"UB Util Rate: ([\d.]+)", graph.read_text() if graph.exists() else "")
    relevant = re.compile(
        r"\[PrintMem\]\[\d+\] (?:bg |type:|ub total)"
        r"|\[PrintUbMemInfo\]\[(?:4227|4233|4257|4279|4287)\]"
        r"|trying fusion time|fusion time\[\d+\] success|pick m2m"
        r"|\[GetC1IntervalAlignBytesInner\]|\[AllocInputBuf\].*curShape5D"
        r"|^\(m_(?:c1|w|c0),|^m_(?:isUb|dataType|isC1PitchInterval|c1PitchIntervalAlignBytes)\s*:"
        r"|\[GenInstForBlock\]|\[VarchInstBase(?:Mmad|Dld|Dstr|Dtrans|Vadd|Vmul|Vmad|Vcomb|Vsltc|Vmax|Vmin)\]|\[GetGplpSize\]"
    )
    samples[label] = {
        "path": str(path.relative_to(WORK.parent)),
        "rate": float(match[1]) if match else None,
        "lines": [[i, line] for i, line in enumerate(lines, 1) if relevant.search(line)],
    }

(HERE / "samples.js").write_text(
    "const UB_SAMPLES = " + json.dumps(samples, ensure_ascii=False, separators=(",", ":")) + ";\n"
)
