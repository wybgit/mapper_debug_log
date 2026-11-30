"""构造 conv 级联 ONNX 模型用于 19DV500 ATC 转换分析
- 8 层 3x3 conv 级联 (stride=1, pad=1)
- 每 conv 后接 ReLU (观察 ReluMerge 融合)
- conv2/conv5 后接 BN (观察 BatchNormMergeToConvWeight 融合)
- 与 CV610 分析保持同构, 便于跨代对比
"""
import numpy as np
import onnx
from onnx import helper, TensorProto

def make_conv(name, in_ch, out_ch, k=3, with_relu=True, with_bn=False, inp=None):
    nodes = []
    weight = helper.make_tensor(name + "_w", TensorProto.FLOAT,
                                 [out_ch, in_ch, k, k],
                                 np.random.randn(out_ch, in_ch, k, k).astype(np.float32) * 0.05)
    bias = helper.make_tensor(name + "_b", TensorProto.FLOAT, [out_ch],
                              np.random.randn(out_ch).astype(np.float32) * 0.05)
    inits = [weight, bias]
    nodes.append(helper.make_node("Conv", [inp, name + "_w", name + "_b"],
                                  [name + "_c"], name=name, kernel_shape=[k, k],
                                  pads=[1, 1, 1, 1], strides=[1, 1]))
    cur = name + "_c"
    if with_bn:
        bn_g = helper.make_tensor(name + "_bn_g", TensorProto.FLOAT, [out_ch], np.ones(out_ch, dtype=np.float32))
        bn_b = helper.make_tensor(name + "_bn_b", TensorProto.FLOAT, [out_ch], np.zeros(out_ch, dtype=np.float32))
        bn_m = helper.make_tensor(name + "_bn_m", TensorProto.FLOAT, [out_ch], np.zeros(out_ch, dtype=np.float32))
        bn_v = helper.make_tensor(name + "_bn_v", TensorProto.FLOAT, [out_ch], np.ones(out_ch, dtype=np.float32))
        inits += [bn_g, bn_b, bn_m, bn_v]
        nodes.append(helper.make_node("BatchNormalization",
                                      [cur, name + "_bn_g", name + "_bn_b", name + "_bn_m", name + "_bn_v"],
                                      [name + "_bn"], name=name + "_bn", epsilon=1e-5))
        cur = name + "_bn"
    if with_relu:
        nodes.append(helper.make_node("Relu", [cur], [name + "_r"], name=name + "_relu"))
        cur = name + "_r"
    return nodes, inits, cur

chans = [3, 16, 32, 32, 64, 64, 96, 96, 3]

import sys
sizes = [int(x) for x in sys.argv[1:]] or [224, 112, 56, 32]
for size in sizes:
    nodes, inits = [], []
    cur = "data"
    for i in range(8):
        n, init, cur = make_conv("conv%d" % (i + 1), chans[i], chans[i + 1],
                                 with_relu=(i < 6), with_bn=(i in (1, 4)), inp=cur)
        nodes += n
        inits += init
    graph = helper.make_graph(nodes, "conv_chain",
                              [helper.make_tensor_value_info("data", TensorProto.FLOAT, [1, 3, size, size])],
                              [helper.make_tensor_value_info(cur, TensorProto.FLOAT, [1, 3, size, size])],
                              initializer=inits)
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 11)])
    model.ir_version = 6
    onnx.checker.check_model(model)
    fn = "conv_chain_%d.onnx" % size if size != 224 else "conv_chain.onnx"
    onnx.save(model, fn)
    raw = (np.random.rand(1, 3, size, size) * 255).astype(np.uint8)
    raw.tofile(fn.replace(".onnx", "_calib.bin"))
    print("saved", fn, "with calib bin")

with open("image_list.txt", "w") as f:
    f.write("/workspace/work/calib_input.bin\n")
raw = (np.random.rand(1, 3, 224, 224) * 255).astype(np.uint8)
raw.tofile("calib_input.bin")
print("saved calib_input.bin + image_list.txt")
