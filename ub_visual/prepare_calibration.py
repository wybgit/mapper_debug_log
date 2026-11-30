"""Prepare the raw FP32 calibration input for a single static NCHW ONNX input."""
import math
import sys
from pathlib import Path

import numpy as np
import onnx

job = Path(sys.argv[1])
model = onnx.load(str(job / "model.onnx"), load_external_data=False)
initializers = {value.name for value in model.graph.initializer}
inputs = [value for value in model.graph.input if value.name not in initializers]
if len(inputs) != 1:
    raise SystemExit("当前支持单输入 ONNX 模型。")
tensor = inputs[0].type.tensor_type
shape = [dim.dim_value for dim in tensor.shape.dim]
if tensor.elem_type != onnx.TensorProto.FLOAT or len(shape) != 4 or not all(shape):
    raise SystemExit("需要固定形状的 FP32 NCHW 输入。")
count = math.prod(shape)
if count > 16_777_216:
    raise SystemExit("校准张量超过 64 MiB。")
calibration = job / "calibration.bin"
if calibration.exists():
    if calibration.stat().st_size != count * 4:
        raise SystemExit(f"校准文件应为连续 FP32 NCHW，共 {count * 4} 字节。")
else:
    np.random.default_rng(19).random(count, dtype=np.float32).astype("<f4", copy=False).tofile(calibration)
print(" × ".join(map(str, shape)))
