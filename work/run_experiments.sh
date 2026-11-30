#!/bin/bash
# 19DV500 对照实验批量转换脚本(在容器内执行)
# 19DV500 无 CV610 的 --tile_number/--tilingw_fusion_*/--ub_alloc_opt 等参数, 对照组相应精简
set -e
ATC=/usr/local/Ascend/ascend-toolkit/svp_latest/atc/bin/atc
W=/workspace/work
run() { # run <name> <model> <extra args...>
  local name=$1; local model=$2; shift 2
  echo "===== $name : $* ====="
  mkdir -p $W/out_$name
  $ATC --model=$W/$model --framework=5 --output=$W/out_$name/out \
    --soc_version=Hi3519DV500 --image_list="data:$W/${model%.onnx}_calib.bin" \
    --log_level=0 "$@" > $W/out_$name/atc_stdout.log 2>&1 || { echo "FAILED: $name"; tail -5 $W/out_$name/atc_stdout.log; }
  grep -o "NET_INFO.*" $W/out_$name/cnn_net_tree_after_tiling_seg_0.dot 2>/dev/null | head -1 || echo "(no dot)"
}
# 基线四分辨率
run base32   conv_chain_32.onnx
run base56   conv_chain_56.onnx
run base112  conv_chain_112.onnx
run base224  conv_chain.onnx
# 开关对照(32 与 224)
run m32off   conv_chain_32.onnx  --layer_m2m_enable=0
run f32off   conv_chain_32.onnx  --layer_fusion_enable=0
run m224off conv_chain.onnx     --layer_m2m_enable=0
run f224off  conv_chain.onnx    --layer_fusion_enable=0
# l0c 优先开关
run lc32off  conv_chain_32.onnx  --tiling_cube_l0c_priority_enable=0
