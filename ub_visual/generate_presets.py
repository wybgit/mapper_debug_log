"""Generate and compile the preset studies inside the svp19 container."""
import json
import re
import subprocess
from pathlib import Path

import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper

ROOT = Path("/workspace/work/ub_presets")
ATC = "/usr/local/Ascend/ascend-toolkit/svp_latest/atc/bin/atc"
CASES = [
    ("gap-c8", "1×1 · 小通道，带间隙", "Cin 8，宽 32。观察 Cube 写入 UB 后的向量处理和通道块间隙。", 32, 32, [8, 16], 1),
    ("gap-w33", "1×1 · 奇数宽度", "Cin 8，宽 33。对比有效数据长度与实际跨距。", 32, 33, [8, 16], 1),
    ("no-gap-c64", "1×1 · 大通道对照", "Cin 64，宽 32。与小通道模型对比。", 32, 32, [64, 16], 1),
    ("tiles-small", "3×3 · 小图卷积链", "32×32 的多层卷积链，观察层间复用与输出通道切块。", 32, 32, [3, 16, 32, 32, 64, 64, 96, 96, 3], 3),
    ("tiles-large", "3×3 · 大图卷积链", "224×224 的同一卷积链，观察条带切块。", 224, 224, [3, 16, 32, 32, 64, 64, 96, 96, 3], 3),
]
manifest = []
for key, title, detail, h, w, channels, kernel in CASES:
    folder = ROOT / key
    folder.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(19)
    nodes, initializers = [], []
    current = "data"
    for i, (cin, cout) in enumerate(zip(channels, channels[1:])):
        weights = (rng.standard_normal((cout, cin, kernel, kernel)) * .05).astype(np.float32)
        initializers.append(numpy_helper.from_array(weights, f"weight{i}"))
        output = f"tensor{i}"
        nodes.append(helper.make_node("Conv", [current, f"weight{i}"], [output],
                                      name=f"conv{i}", pads=[kernel // 2] * 4))
        current = output
    nodes.append(helper.make_node("Identity", [current], ["output"], name="output_copy"))
    graph = helper.make_graph(nodes, key, [helper.make_tensor_value_info("data", TensorProto.FLOAT, [1, channels[0], h, w])],
                              [helper.make_tensor_value_info("output", TensorProto.FLOAT, [1, channels[-1], h, w])], initializers)
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 11)])
    model.ir_version = 6
    onnx.checker.check_model(model)
    onnx.save(model, folder / "model.onnx")
    rng.random((1, channels[0], h, w), dtype=np.float32).tofile(folder / "calibration.bin")
    with (folder / "atc_stdout.log").open("w") as log:
        subprocess.run([ATC, "--framework=5", "--soc_version=Hi3519DV500", "--log_level=3",
                        "--model=" + str(folder / "model.onnx"), "--output=" + str(folder / "out"),
                        "--image_list=data:" + str(folder / "calibration.bin")], cwd=folder, stdout=log,
                       stderr=subprocess.STDOUT, check=True)
    if not (folder / "out.om").is_file() or not (folder / "mapper_debug.log").is_file():
        raise RuntimeError("ATC did not produce the OM and debug log: " + key)
    dot = (folder / "cnn_net_tree_after_tiling_seg_0.dot").read_text()
    rates = set(re.findall(r"UB Util Rate: ([\d.]+)", dot))
    manifest.append({"id": key, "name": title, "detail": detail,
                     "rate": float(next(iter(rates))) if len(rates) == 1 else None})
    print("Compiled", key, flush=True)
(ROOT / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False))
