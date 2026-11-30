#!/bin/bash
# C1PitchInterval 实验矩阵: log_level=3 全量日志 + interval 触发检查
set -e
ATC=/usr/local/Ascend/ascend-toolkit/svp_latest/atc/bin/atc
W=/workspace/work/c1m
declare -A EXTRA
EXTRA[cin128_w17]="--compile_mode=1"       # 试 A16W8
EXTRA[w33_c3]="--input_type=FP16 --compile_mode=1"  # 试 FP16 输入
cd /workspace/work/c1m
for m in *.onnx; do
  name=${m%.onnx}
  mkdir -p out_$name
  echo "===== $name ${EXTRA[$name]:-} ====="
  $ATC --model=$W/$m --framework=5 --output=$W/out_$name/out \
    --soc_version=Hi3519DV500 --image_list="data:$W/${name}_calib.bin" \
    --log_level=3 ${EXTRA[$name]:-} > $W/out_$name/atc_stdout.log 2>&1 \
    || echo "FAILED: $name (see out_$name/atc_stdout.log)"
done
echo ALL DONE
grep -c "m_isC1PitchInterval            : 1" out_*/mapper_debug.log 2>/dev/null | grep -v ":0$" || echo "NO INTERVAL=1 FOUND"
