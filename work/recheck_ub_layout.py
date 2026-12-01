"""Reproduce the Hi3519DV500 Shape5D study in the svp19 container.

Run: docker exec svp19 python3 /workspace/work/recheck_ub_layout.py
"""
import csv
import hashlib
import re
import subprocess
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper


ROOT = Path("/workspace/work/ub_layout_recheck/deep")
ATC = Path("/usr/local/Ascend/ascend-toolkit/svp_latest/atc/bin/atc")


@dataclass(frozen=True)
class Case:
    name: str
    w: int = 32
    cin: int = 8
    cout: int = 16
    kernel: int = 1
    batch: int = 1
    consumer: str = "Identity"


def cases():
    for width in range(8, 81):
        yield Case(f"w{width:02}", w=width)
    for channels in [1, 3, 7, 16, 24, 32, 33, 40, 48, 55, 56, 57, 63, 64, 65, 72, 128]:
        yield Case(f"cin{channels:03}", cin=channels)
    for channels in [3, 7, 8, 9, 15, 17, 24, 32]:
        yield Case(f"cout{channels:02}", cout=channels)
    for kernel in [3, 5, 7]:
        yield Case(f"k{kernel}-c3", cin=3, kernel=kernel)
    for width in [17, 32, 33, 36, 64]:
        for channels in [56, 64]:
            yield Case(f"w{width}-cin{channels}", w=width, cin=channels)
    yield Case("batch2", batch=2)
    yield Case("batch2w33", w=33, batch=2)
    yield Case("back-to-back", consumer="Conv")
    yield Case("direct-output", consumer="")


def build(case, target):
    rng = np.random.default_rng(19)
    shape = [case.batch, case.cin, 32, case.w]
    output = "mid" if case.consumer else "output"
    weights = (rng.standard_normal((case.cout, case.cin, case.kernel, case.kernel)) * .05).astype(np.float32)
    initializers = [numpy_helper.from_array(weights, "weights")]
    nodes = [helper.make_node("Conv", ["data", "weights"], [output], name="conv0", pads=[case.kernel // 2] * 4)]
    if case.consumer == "Conv":
        extra = (rng.standard_normal((case.cout, case.cout, 1, 1)) * .05).astype(np.float32)
        initializers.append(numpy_helper.from_array(extra, "next_weights"))
        nodes.append(helper.make_node("Conv", [output, "next_weights"], ["output"], name="consumer"))
    elif case.consumer:
        nodes.append(helper.make_node(case.consumer, [output], ["output"], name="output_copy"))
    graph = helper.make_graph(
        nodes, case.name, [helper.make_tensor_value_info("data", TensorProto.FLOAT, shape)],
        [helper.make_tensor_value_info("output", TensorProto.FLOAT, [case.batch, case.cout, 32, case.w])],
        initializers,
    )
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 11)])
    model.ir_version = 6
    onnx.checker.check_model(model)
    onnx.save(model, target / "model.onnx")
    rng.random(shape, dtype=np.float32).tofile(target / "calibration.bin")


def read_output(target):
    """Match the last node snapshot with the downstream Shape5D and UB range."""
    result = {}
    lines = (target / "mapper_debug.log").read_text(errors="replace").splitlines()
    node, snapshot = None, False
    output = None
    last_nonempty_output = None
    current_layout = None
    links = []
    layouts = []
    for line, text in enumerate(lines, 1):
        if "GetC1IntervalAlignBytesInner" in text:
            est = re.search(r"node 1 c0 (\d+) cubeCyclePerCell (\d+), vectorCyclePerCell (\d+)", text)
            if est:
                result.update(estimated_c0=int(est[1]), cube=int(est[2]), vector=int(est[3]), estimate_line=line)
        align = re.search(r"CalcOutputShape5D(\w+)\]\[\d+\] node 1 shape 0 alignBytes (\d+)", text)
        if align:
            result.update({"align_" + align[1]: int(align[2])})
        if "print ubmemInfo" in text:
            node, snapshot, output_in_snapshot = None, True, None
        header = re.search(r"\[PrintUbMemInfo\]\[\d+\] node: (\d+), name: ", text)
        if header:
            node = int(header[1])
        buf = re.search(r"\[PrintUbMemInfo\]\[\d+\] (\w+)Buf:\s+m2m: (\d+), ddr: (\d+), addr: (0x[\da-f]+), size: (0x[\da-f]+), producerId: 1,", text)
        if buf and buf[1] == "output" and node == 1 and snapshot and int(buf[5], 16):
            output_in_snapshot = (int(buf[4], 16), int(buf[5], 16), line, int(buf[3]), int(buf[2]))
        if snapshot and "free space size:" in text:
            if output_in_snapshot:
                last_nonempty_output = output_in_snapshot
            output = output_in_snapshot
            result["snapshot_end_line"] = line
            snapshot = False
        layout = re.search(r"node (\d+) input buffer \d+ use node 1 output buffer, curShape5D", text)
        if layout:
            current_layout = {"consumer": int(layout[1]), "shape_line": line}
        elif current_layout is not None and buf and buf[1] == "input":
            layouts.append((current_layout, int(buf[4], 16), int(buf[5], 16), line))
            current_layout = None
        elif current_layout is not None:
            dim = re.match(r"\(m_(\w+),\s*\w+\)\s*:\s*(0x[\da-f]+),\s*(0x[\da-f]+)", text)
            if dim:
                current_layout[dim[1]] = int(dim[2], 16)
                current_layout[dim[1] + "_pitch"] = int(dim[3], 16)
            flag = re.match(r"m_(dataType|axisOrder|c1PitchIntervalAlignBytes|isC1PitchInterval|isUb|cTail|c0Start)\s*:\s*(\w+)", text)
            if flag:
                key, value = flag.groups()
                current_layout[key] = value if key in {"dataType", "axisOrder"} else int(value, 16)
            if text.startswith("["):
                current_layout = None
        if "[AllocOutputBuf]" in text:
            links.append(line)
    if output:
        address, size, line, ddr, m2m = output
        result.update(base=hex(address), end=hex(address + size), buffer_size=size, alloc_line=line, ddr=ddr, m2m=m2m)
        if not ddr:
            match = next((record for record in reversed(layouts) if record[1:3] == (address, size)), None)
            if match:
                shape, _, _, input_line = match
                result.update(shape, input_line=input_line)
                if shape.get("dataType") in {"S8", "F16", "S16"} and {"w", "c0", "c1_pitch"} <= shape.keys():
                    element = 1 if shape["dataType"] == "S8" else 2
                    result["span"] = shape["w"] * shape["c0"] * element
                    result["gap"] = shape["c1_pitch"] - result["span"]
        elif links:
            result["last_alloc_output_line"] = links[-1]
    elif last_nonempty_output:
        address, size, line, _, _ = last_nonempty_output
        result.update(earlier_base=hex(address), earlier_size=size, earlier_alloc_line=line)
    return result


def main():
    ROOT.mkdir(parents=True, exist_ok=True)
    (ROOT / "atc.sha256").write_text(hashlib.sha256(ATC.read_bytes()).hexdigest() + "\n")
    rows = []
    for case in cases():
        target = ROOT / case.name
        target.mkdir(exist_ok=True)
        for name in ("mapper_debug.log", "out.om"):
            (target / name).unlink(missing_ok=True)
        build(case, target)
        with (target / "atc_stdout.log").open("w") as log:
            process = subprocess.run(
                [str(ATC), "--framework=5", "--soc_version=Hi3519DV500", "--log_level=3",
                 "--model=" + str(target / "model.onnx"), "--output=" + str(target / "out"),
                 "--image_list=data:" + str(target / "calibration.bin")],
                cwd=target, stdout=log, stderr=subprocess.STDOUT, check=False,
            )
        ok = process.returncode == 0 and all((target / name).is_file() for name in ("mapper_debug.log", "out.om"))
        row = dict(vars(case), status="ok" if ok else "failed")
        if ok:
            row.update(read_output(target))
        rows.append(row)
        print(case.name, row["status"], row.get("c1_pitch"), row.get("gap"), flush=True)
    # Preserve stable column order while allowing cases with missing shape records.
    columns = list(dict.fromkeys(key for row in rows for key in row))
    with (ROOT / "results.csv").open("w", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=columns)
        writer.writeheader()
        writer.writerows(rows)


if __name__ == "__main__":
    main()
