#!/usr/bin/env python3
# C1PitchInterval 触发条件实验矩阵: 构造变体模型
# 维度: W 奇偶 / Cin / 内部通道 / kernel / stride / dtype / compile_mode / 单层
# 输出: /workspace/work/c1m/<name>.onnx + <name>_calib.bin
import numpy as np
import onnx
from onnx import helper, TensorProto, numpy_helper

def mk(name, N, C, H, W, convs, kernel=3, stride=1, pad=None, input_type="FP32"):
    """convs: list of (in_ch, out_ch); model = chain of conv(no bias) only (no relu, 避免 NetAdapt 干扰)"""
    if pad is None:
        pad = (kernel - 1) // 2
    nodes = [helper.make_node("QuantizeLinear" if False else "Identity", ["data"], ["in0"])]
    # 单纯用 conv 链, 输入直接 data
    nodes = []
    cur = "data"
    for i, (ic, oc) in enumerate(convs):
        w = np.random.randn(oc, ic, kernel, kernel).astype(np.float32) * 0.05
        nodes.append(helper.make_node(
            "Conv", [cur, f"w{i}"], [f"c{i}"],
            kernel_shape=[kernel, kernel], strides=[stride, stride],
            pads=[pad, pad, pad, pad], name=f"conv{i}"))
        wt = numpy_helper.from_array(w, f"w{i}")
        globals()[f"wt_{name}_{i}"] = wt
        cur = f"c{i}"
    nodes.append(helper.make_node("Identity", [cur], ["out"]))
    inits = [globals()[f"wt_{name}_{i}"] for i in range(len(convs))]
    graph = helper.make_graph(nodes, name,
        [helper.make_tensor_value_info("data", TensorProto.FLOAT, [N, C, H, W])],
        [helper.make_tensor_value_info("out", TensorProto.FLOAT, None)], inits)
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 13)])
    model.ir_version = 8
    onnx.save(model, f"/workspace/work/c1m/{name}.onnx")
    np.save(f"/workspace/work/c1m/{name}_calib.npy",
            np.random.randn(N, C, H, W).astype(np.float32))
    with open(f"/workspace/work/c1m/{name}_calib.bin", "wb") as f:
        f.write(np.random.randn(N, C, H, W).astype(np.float32).tobytes())
    print("built", name)

import os
os.makedirs("/workspace/work/c1m", exist_ok=True)

rng = np.random.RandomState(0)
# 矩阵: (name, N,C,H,W, convs, kernel, stride)
CASES = [
    # W 奇数 + 各种通道 —— C1>1 时 c1Pitch=W*C0, stride2 时输出 W 奇数
    ("w33_c3",      1, 3,  32, 33, [(3,16)],                       3, 1),
    ("w33_c17",     1, 17, 32, 33, [(17,32)],                      3, 1),
    ("w33_c3_s2",   1, 3,  64, 64, [(3,16)],                       3, 2),  # out W=33
    ("w33_c7_s2",   1, 7,  64, 64, [(7,24)],                       3, 2),
    ("w17_c3",      1, 3,  16, 17, [(3,16)],                       3, 1),
    ("w100_c3",     1, 3,  32, 100, [(3,16)],                      3, 1),
    # kernel 1x1 (khExten=1) & 5x5 & 7x7
    ("k1_c3",       1, 3,  32, 32, [(3,16)],                       1, 1),
    ("k5_c3",       1, 3,  32, 32, [(3,16)],                       5, 1),
    ("k7_c3",       1, 3,  32, 32, [(3,16)],                       7, 1),
    # 大通道: Cin=64/128 (C1=8/16), 小 W
    ("cin128_w17",  1, 128, 16, 17, [(128,16)],                    3, 1),
    ("cin64_w33",   1, 64,  32, 33, [(64,16)],                      3, 1),
    # 通道不齐 8: C1 有尾块 (Cin=7→C1=1 尾 C0=7)
    ("c7_tail",     1, 7,  32, 32, [(7,7)],                        3, 1),
    ("c17_tail",    1, 17, 32, 32, [(17,17)],                       3, 1),
    # 深层链 3 层(保证有 conv 消费者, 测 m2m 链)
    ("chain3_w33",  1, 3,  32, 33, [(3,16),(16,32),(32,32)],        3, 1),
    ("chain3_s2w33",1, 3,  64, 64, [(3,16),(16,32),(32,32)],        3, 2),
    # 大图融合链 (112: 走融合条带)
    ("chain112_w33",1, 3, 112,112, [(3,16),(16,32),(32,32),(32,16)],3, 1),
    ("chain112_oddC",1,7, 112,113, [(7,17),(17,24),(24,32),(32,16)],3, 1),
    # 大通道大图: 融合 + C1 大
    ("big_c64_112", 1, 64, 112,112, [(64,64),(64,64)],              3, 1),
]
for name, N, C, H, W, convs, k, s in CASES:
    mk(name, N, C, H, W, convs, k, s)
print("done")
