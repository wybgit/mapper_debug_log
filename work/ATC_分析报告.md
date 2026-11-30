# Hi3519DV500 SVP ATC (6.10.t03spc011b090) 逆向分析报告

> 分析对象:镜像 `swr.cn-north-4.myhuaweicloud.com/hi_spark/qiankunbp:2.1.0-atc-mindcmd`(自建)内 `Ascend-cann-toolkit 6.10.t03spc011b090`
> ATC 二进制:`/usr/local/Ascend/ascend-toolkit/svp_latest/atc/bin/atc`(34.8MB,stripped ELF,符号字符串大量保留)
> Mapper 版本:`Mapper Version 1.1.0.0_B010 (PICO_1.1) 2412191446d3b7964(CPU) (INST_5.0.7)`
> 对比基准:同级目录 CV610 研究(`/home/wyb/AI_tools/CV610/work/ATC_分析报告.md`,PICO_2.0 / Mapper 2.0.0.0_B010)
> 方法:与 610 研究同构——`atc --help` 全量抓取 + `strings` 符号逆向 + 4 组分辨率 conv 级联对照实验 + `mapper_debug.log`(log_level=3)逐段分析 + om→json 结构解析
> 实验产物:`/home/wyb/AI_tools/19DV500/work/`(out_base32/56/112/224、out_m32off、out_f32off、out_m224off、out_f224off、out_lc32off、out_l3_32、out_l3_224 全量日志)

---

## 0. 与 CV610 (PICO_2.0) 的代际定位

| 维度 | 19DV500 (本文) | CV610 (对照) |
|---|---|---|
| Mapper | **1.1.0.0_B010 (PICO_1.1)** | 2.0.0.0_B010 (PICO_2.0) |
| CANN | 6.10.t03spc011b090 (2024-12) | 6.10.t06spc030b170 (2025-10) |
| 虚拟架构 | **仅 v110** | v110 + v200 |
| soc_version | {Hi3516DV500, Hi3519DV500} | {Hi3516CV610,...} |
| 量化档位 | A8W8 / A16W8 / 5:A8W8 CubeOnly+FP16 Vec / 6:A16W8 CubeOnly+FP16 Vec(2/3/4 Reserved) | 增加 **A4W4 / A8W4** |
| atc 参数量 | 174 行 help,无 AIISP 专属参数 | 多 **37 个参数**(tile_number/tilingw_fusion_*/ub_alloc_opt/pb_share_config/dynamic_ub_reuse/AIISP 系) |
| 主频假设 | 594MHz | 594MHz |
| 核心机制 | M2M/depth_fusion/tiling/C1Pitch 同名同义 | 同 |

**结论:19DV500 的 ATC 是 CV610 的前一代(PICO_1.1 vs PICO_2.0),编译决策核心(带宽择优/UB 分配/M2M/深度融合)完全同构,但缺少 W4 量化、AIISP 场景、UB 高级复用等新特性。** 610 研究中的方法论与结论大部分可直接迁移。

---

## 1. ATC 内部软件架构(逆向结论)

strings 还原出与 CV610 同构的三层编译栈:

```
Parser(caffe/onnx) → NetAdapt(BatchNormMergeToConvWeight/ReluMerge/BatchNormTransfromToDepthwiseConv/CanBeMergeToMatMul...)
    → Quantization(mapper_quant/mapper_q/mapper_simulate;IFMR data + ARQ weight,--quant_mode 0/1)
    → mapper(核心编译器, PicoMapper)
        ├── tiling 命名空间: ConvTilingAlgoCH/ConvTilingAlgoHW/ConvTilingAlgoMode/ConvTilingAlgoNormal + FcTilingAlgoL0aS/L0bS/L0cS/L0cSqrt + DeconvTilingAlgo + DepthwiseCalcL0bShape
        ├── depth_fusion 命名空间: S2SStrategy/FusionStrategy/GreedyStrategy/ForwardStrategy/MaxGainStrategy + 22 种 Fusion*ParserNode(Conv/Deconv/Pool/Concat/Slice/Eltwise/Softmax/Argmax/Prelu/Mish/Dlut/LayerNorm/Interp/Nearest/Crop/PosEncode/OutDtrans...)
        ├── M2M: CheckM2MContinueCondition/CombineM2MStrategy/CombineM2MAndFusion/M2MFusionSubNetChoose/CheckWinPartitionLoopM2MCondition
        └── 指令生成: virtualarch(**仅 v110**) → middleware(CommonPipe/ScalarPipe/DataLoadPipe) → hal(HalDldImpl/HalVecImpl/HalMmadImpl)
```

- **决策核心同样是带宽模型**:`bestIndex = %d, bandWidth = %d, fusionBw = %d, nonFusionBw = %d, rate = %f` + `pick m2m: %d-%d, fusion %d-%d` + `m2mBandWidth`。
- 决策顺序(日志实证,32 模型):`depth fusion begin` → 逐 subnet `GetBestStrategy`(带宽择优) → `M2MFusionSubNetChoose: pick m2m: 1-8, fusion 1-8` → `M2MOverlapFusion: pick m2m: 1-8, clear fusion: 1-8`——**M2M 与深度融合二选一,选中 M2M 则清除融合标记**。

## 2. M2M(--layer_m2m_enable,默认 1)

**定义与 610 相同**:层间数据在 UB 零拷贝共享,不读写 DDR;配套 `--layer_m2m_no_event_enable`(默认 1,层间免同步等待)。

**实证(32×32, conv1→conv2,输出 1×16×32×32 S8)**:
```
conv1 outputBuf: m2m: 1, ddr: 0, addr: 0xfb800, size: 0x4000, producerId: 1, life: 2, reuseId: 3
conv2 inputBuf:  m2m: 1, ddr: 0, addr: 0xfb800, size: 0x4000, producerId: 1, life: 2, reuseId: 3   ← 同址零拷贝
```
om json 佐证:conv1~conv7 全部 `output_m2m_flag: ["1"]`,整网形成 `M2MNet: 0 startId: 1 endId: 8`(8 层 conv 全链 M2M)。
日志控制字段:`isInputM2M: 0x1; needDld: 0x0`(输入无需 DLD)、`isOutputM2M: 0x1; needDstr: 0x0`(输出无需 DSTR)——**M2M 层的输入输出都不产生 DDR 搬运指令**。

**与 CV610 的关键差异(本代特征)**:
| 实验 | 19DV500 | CV610 |
|---|---|---|
| 32×32 | 整网 8 层全 M2M(M2MNet 1-8) | conv1-3 M2M + conv4-5 融合 |
| 56×56 | **整网 8 层全 M2M** | M2M 消失,全融合 |

**触发容量更大**:19DV500 的 UB 是 **1MB(0x100000)**,而 CV610 只有 80KB——56×56×32ch 中间层(56×56×4×8=100KB)在 19DV500 仍可整层驻留 UB,所以 56 仍是全 M2M;112×112(400KB/层)起才切换为深度融合(`fusionNet: 0 startId: 1 endId: 8`)。

**开关实验(m32off,--layer_m2m_enable=0)**:M2M 链自动退化为同范围深度融合(`fusionNet: 0 startId: 1 endId: 8, UB Util Rate: 0.626053`),带宽不变(0.2305MB)但指令数 1061→2054(+93%)——M2M 是零开销直通,融合需要切条带循环的控制开销。

**反向开关(f32off,--layer_fusion_enable=0)**:32 模型仍走 M2M(两者互斥,关融合不影响 M2M 链)。224 模型关融合则退化为逐层落 DDR:带宽 1.356→**39.64MB(29 倍)**,tmp_buf 0→11.48MB,指令 2222→3667。

## 3. 层间深度融合(--layer_fusion_enable,默认 1)

**定义同 610**:多层融合为子网,切条带循环计算,数据在内部 RAM 传递。

**实证(112/224,整网融合 `fusionNet: 0 startId: 1 endId: 8`)**:
- 112:UB Util Rate 0.962753,inst 2054;224:0.8293,inst 2222。
- **迭代搜索(224 日志)**:`trying fusion time[1..20]: subnet[1, 8] rowProdNumBase: N bufIncreCnt: M`——共尝试 20 轮(rowProdNumBase 从 1 递增到 3,bufIncreCnt 0→1),12 次 success;最终以 rowProdNumBase=3(条带行数组合)落定。这是**条带行积搜索**:调整每层条带高度组合试图把全子网 buffer 塞进 UB。
- **条带 tiling(first/middle/last)**:224 融合子网 conv1 输入 height cutNum=0x70(112 条带),`first: length 3, requiredLength 4, shift 2`、`middle: length 2, requiredLength 4, shift 2`、`last: pieceNum 1, length 1, shift 4`——逐条带滑窗,与 610 的 first/middle/last + shift 机制一致(610 描述的 overlap 在本代日志字段中存在但本模型为 0——pad=1 小卷积核不需要重算重叠区)。
- **融合 buffer 时间步交错**:224 子网 input(0x35050 起)/output(0x36c90 起)/weight(0x0 起)按节点流水交错分配(见 §6.2 实测表)。
- 关融合代价(见 §2):29 倍带宽 + 11.5MB tmp_buf。

**与 610 差异**:610 有 `tilingw_fusion_enable`(AIISP 专属)与本代无关;19DV500 无 `tile_number` 整网 W 切块参数,224 大图靠融合子网内部 height cutNum=0x70 条带流 + 条带级循环处理,无整网 W 切 16 块的机制(这是 PICO_2.0/AIISP 引入的)。

## 4. tiling(切块)

三层含义,与 610 同构:

1. **Cube 算子内 tiling(ConvTilingAlgo\*)**:
   - 32 模型日志:`Layer[conv1]:nNormal=[0] nNormalNum=[0] nLast=[16]`、`kNormal/kNormalNum/kLast=0`、`cNormal=0`——单块装下,只有尾块。
   - M2M 链内 `ConvTilingCout: maxCoutUnit is 16/32` + `GetM2MCubeCout: bestCout is 16, maxCout is 16/32`——**M2M 模式 Cout 块上限 16**(把输出通道切成 16 份保证 UB 放得下)。
   - 224 融合模式:`nNormal=[0] nLast=[32/64/96]`(整层 Cout 一次)——融合条带已把 H/W 切小,Cout 无需再切。
   - 完整 tilingShape 含 batch/channel/height/width 四轴的 cutNum + first/middle/last(pieceNum/length/requiredLength/startPos/endPos/shift/overlap/needCalcValidLenOnline)。
   - `--tiling_cube_l0c_priority_enable`(默认 1):Conv 优先切 Cin 进 L0C;lc32off 实验 32 模型结果与 base 完全一致(小图不触发 L0C 切分)。
2. **层间融合 tiling**:即 §3 的条带 cutNum(0x70=112 条带/0xe0=224 输入行)。
3. **无 AIISP 专属 tiling**(tile_number/combine_tiling_info_enable 均不存在于本代)。

**L0B 权重乒乓实证(与 610 相同)**:`GetL0bSize: m_startMode:CUBE_START_MODE_MMAD_CONV, ubAlignSize:8, weight size:1024(0x400), double weight size:2048(0x800)`——权重 ×2 乒乓。
**L0A/L0B ringbuf**:`ringbuf cube l0a Saddr[0x1], Eaddr[0x480]` / `l0b Saddr[0], Eaddr[0xffffff]` / `out Saddr[0], Eaddr[0x80]`。

## 5. C1Pitch(5D 布局的通道块跨距)——本代有独立新发现

ATC 内部所有数据按 **5D (N, C1, H, W, C0)** 布局,C0=cube 原生通道宽(S8 时=8),C1=ceil(C/C0)。C1Pitch 即 C1 块(一组 C0 通道)在内存中的地址跨距。

**实证(32×32, 5 种 shape5D 逐类打印)**:
```
DDR 输入 (NC1HWC0, F32):    nPitch=0x3000  c1Pitch=0x1000  hPitch=0x80   wPitch=0x20   c0Pitch=0x20(bits)
UB 加载后 (HNC1WC0, S8):    nPitch=0x60    c1Pitch=0x20    hPitch=0x60   wPitch=0x8    c0Pitch=0x8(bits)
DDR 输出 (NC1HWC0, S8):     nPitch=0xc00   c1Pitch=0x400   hPitch=0x20   wPitch=0x8    c0Pitch=0x8
UB→DDR 转换 (HNC1WC0, S8):  nPitch=0x100   c1Pitch=0x100    hPitch=0x100  wPitch=0x40   c0Pitch=0x8
```
验证:`c1Pitch(UB,S8) = W×C0×1B = 32×8 = 0x100`... 等等——实测 c1Pitch=0x20 对应 w=0x20:实际关系是 **c1Pitch = W×C0×dtype 仅当轴序为 HNC1WC0 时按物理序推导**;日志同时给出 `m_axisOrder` 与每维 pitch,buffer 大小 = 各维 size×pitch 的最大乘积:
- UB 中间层(1, 32, 32, 32, 8) S8:`(m_c1, c1Pitch): 0x4, 0x100` → c1Pitch = W×C0 = 32×8×1B = 256B ✓;nPitch = C1×c1Pitch = 0x400 ✓
- `GetUbSize: shape[1 2 3 32 8] pitch[0x200 0x100 0x200 0x40 0x8] ubSize=...`(pitch 单位:n/c1/h 为字节,w/c0 为位)——UB buffer 尺寸直接由 5D shape×pitch 算出。

**本代新发现(610 报告未展开)**——**轴序随数据流向切换**:
- DDR 侧:`MEM_AXIS_NC1HWC0`(NHWC 类物理序)
- UB 内:`MEM_AXIS_HNC1WC0`(**H 在最外**——为条带滑窗设计,DLD/DSTR 按行搬运)
- 指令链:`CalcOutputShape5DUbToDdr / CalcOutputShape5DUbToUb / CalcOutputShape5DUbToUbUpdateC1`(UbToUb 时还要 UpdateC1——M2M 共享 buffer 的 C1 重排)+ `VarchUpdateOnlineC1Pitch / VarchUpdateOnlineHWC0Pitch / VarchUpdateOnlineRpC1Pitch`(在线 pitch 更新)+ hal 层 `HalDldParam::SetInC1Pitch`。
- `m_isC1PitchInterval: 0, m_c1PitchIntervalAlignBytes: 8`(C1 间隔 8 字节对齐;本代**无** 610 的 `--pitch_align_opt` 参数,对齐策略固定)。

## 6. 内存层级与分配规则(核心成果,与 CV610 差异最大处)

### 6.1 片上存储层级
| 层级 | 19DV500 实测 | CV610 对照 |
|---|---|---|
| **UB (core RAM)** | **0x100000 = 1MB,分 8 个 bg × 0x20000(128KB)** | 80KB = 5 bg × 16KB |
| L0A / L0B | mmad 操作数,权重 ×2 乒乓(ringbuf l0b Eaddr 0xffffff) | 相同 |
| L0C | mmad 输出(tiling_cube_l0c_priority) | 相同 |
| paraBuf | 节点参数,**固定在 UB 顶部 0xff800~0x100000(2×0x400)** | 节点级 |
| DDR workbuf | tmp_buf_size(f224off=11.48MB) | 相同机制 |
| 指令缓冲 | gplp per pipeType(2/3/4/7) | instBuf |

bg 实证(32 模型):`bg 0 bgSize: 0x20000, freePtr: 0x20000` ... `bg 7 bgSize: 0x20000, freePtr: 0xe0000`——**8 个 128KB bank 连续编址 0x0~0x100000**。
Ubm 指令集(V110 专属,管理 bg):`GenInstUbmAllocbg / GenInstUbmFrvbg / GenInstUbmRmpvbg / GenInstUbmActva`——运行时按 bg 动态分配/释放/激活;对应日志字段 `m_actvaFlag / m_frvbgFlag`。

### 6.2 每节点 UB buffer 分类(nodeUbBuffer,224 融合子网实测)
| buffer | PrintMem type | dataType/ddrFlag | 224 实测地址 | 说明 |
|---|---|---|---|---|
| m_inputBufferVec | **0** | S8, ddrFlag=1 | 0x35050~0x36c90 (0x1c40) | DLD 条带加载,`dldBuffNumPerInput: 0x2` 乒乓 |
| m_outputBufferVec | **3** | S8, ddrFlag=0 | 0x36c90~0x39690 (0x2a00) | 条带输出,M2M 时同址共享 |
| m_weightBufferVec | **2** | FP16, ddrFlag=0 | 0x0~0x400 起,逐层递增 | 权重(bg0 从 0 起) |
| m_pwlBufferVec | (type 未单列) | FP16 | 本模型 size 0 | 激活分段线性表 |
| m_in/outTransBufferVec | — | — | size 0 | 格式转换缓冲 |
| paraBuf | — | — | 0xff800 顶部固定 | AllocUnifiedParaBuf |

bg 按用途分区(224 融合,`bg N load: x, store: y, para: z`):
- **bg0**:weight(type2, para=1)整段打满(7 层权重 0x0~0x34600)
- **bg1**:load=1——input 条带(type0)+ 首层 output(type3)+ 尾层 weight,use rate 1.0
- **bg2/3**:type3 output 按流水交错(bg2: conv3-6 的 output;bg3: conv6-8 尾部)
- **bg4~7**:空闲(总用量 0x79490,47.4%)

**与 610 的机制差异**:610 的 bg 选择是 `GetBgIndex(load, store, para)` 动态三态查表 + `CheckAndAvoidBgConflict` 挪 buffer;19DV500 同样有这套符号(GetBgIndex/GetLoadBgIndex/GetNormBgIndex/GetFarBgIndex/CheckAndAvoidBgConflict/Adjust startAddr to avoid BG conflict),但 bg 数量 8 个 vs 5 个、单 bg 128KB vs 16KB,**load(DLD)与 store(DSTR)分 bg 防读写冲突的策略一致**。

### 6.3 UB 空间分配算法(日志完整还原,与 610 同构)
1. **空间链表**:`space start: 0x0, end: 0x100000, size: 0x100000, left: 0xa, right: 0xa, reuse: 0, side: 0/1`——buddy 式左右子树分配。
2. **两级分配**:`GetUbBufSizeFromBlockNode: graph size: 8, startId: 1, endId: 8, total buffer size: 0xd44d0`(224)/`0xa0450`(32-M2M)→ 逐 bg PrintMem 汇总 `ub total use size / rate`。
3. **越界即失败重试**:32-M2M 峰值 0xa0450/1MB=62.6%;224 融合 0x79490/1MB=47.4%——**本代 UB 富余,不触发 610 的 UbAllocByCompactLayout 缩图**(该符号存在但未触发;`CalcSmallestUbSize`、`no enough UB space` 兜底)。
4. ringBuffer 复用:input/output buffer 带 `m_reuseFlag/m_recycleUsed`,M2M 层间同址(`producer/consumer opId` 关联)。

### 6.4 分配随分辨率的策略演变(对照实验汇总)
| 分辨率 | 层间策略 | UB 用量 | inst | 带宽 | temp buf |
|---|---|---|---|---|---|
| 32×32 | **整网 M2M**(1-8) | 0xa0450 (62.6%) | 1061 | 0.2305MB | 0 |
| 56×56 | **整网 M2M**(1-8) | — | 1061 | 0.2789MB | 0 |
| 112×112 | 整网融合(1-8),Util 0.9628 | — | 2054 | 0.4942MB | 0 |
| 224×224 | 整网融合(1-8),Util 0.8293 | 0x79490 (47.4%) | 2222 | 1.356MB | 0 |
| 32-m2moff | 整网融合,Util 0.6261 | 0xa0450 | 2054 | 0.2305MB | 0 |
| 224-fusionoff | 逐层 DDR | — | 3667 | **39.64MB** | **11.48MB** |

规律与 610 相同但**阈值整体上移一档**:数据越小越 M2M(零开销直通)→ 放不下用融合(条带流水)→ 融合也放不下逐层落 DDR。1MB UB 让 M2M 的适用范围从 610 的 32×32 扩展到 56×56。

## 7. 指令集与 om 结构(编译产物逆向)

### 7.1 V110 指令集(strings 完整还原,6 类 pipe)
| pipe | 指令(GenInst\*) | 说明 |
|---|---|---|
| **Mte**(数据搬运) | Dld/Dstr/Dtrans/Dcpy/Pld/Dwarp/Imgld | 搬运类;gplpSize 实测 pipeType[2] |
| **Cube**(矩阵) | Mmad/Pool | pipeType[7] |
| **Simd**(向量) | Vadd/Vsub/Vmul/Vdiv/Vmad/Vmax/Vmin/Vcmp/Vand/Vor/Vxor/Vsqrt/Vexp/Vlog/Vlut/Vsltc/Vset/Vsel/Vsum/Vabs/Vbsort/Vcpadd/Vsemad/Vcomb/Vmath/Vrotate/Vasltc/Vbfilter/Vbnms/Vnot | pipeType[3] |
| **Scalar**(标量) | Add/Sub/Mul/Div/Max/Min/Cmp/Mov/Cvt/Shl/Shr/And/Or/Xor/Neg/Not/Abs/*i 立即数系列/Addc/Subc/Addic/Subic/Insert/Ldxr/Stxr | pipeType[4] |
| **Ctrl**(控制流) | Jmp/Jc/Jnc/Jdnz/Bar/End/Nop/Cset/Cnew/Cget/Eset/Enew/Ewait/Fset/Fwait/Trap | 分支/事件/同步 |
| **Ubm**(UB 管理,V110 专属) | Allocbg/Frvbg/Rmpvbg/Actva | bg 动态分配/释放/激活 |
| **Glm**(GPLP) | Ldgp/Sglp | 参数组加载/存储 |

### 7.2 om 文件结构(mode=1 转 json)
- 模型级 attr:`tmp_buf_size / model_param_size / bandwidth_size / atc_version / sdk_arch / npu_arch / net_seg_number / ddr_internal_stride(16,对应 --internal_stride)`
- **op 级关键字段**:`output_m2m_flag`(M2M 标记)、`is_fusion_layer`(融合标记)、`output_address`(UB 地址!0x6200 实测)、`first_inst_addr/last_inst_addr`(指令区间)、`dequant_scale/dequant_offset`(A8W8 反量化参数)、`data_flow`(input S8 → forward S8/S32 → output S8——**mmad 输出 S32 再量化回 S8**)、`_datadump_original_op_names`(融合前原始算子链,如 conv2+bn+relu 合并为一个 Convolution op)。
- 每 op 实测融合痕迹:`_datadump_original_op_names: [conv2, conv2_bn_bn, conv2_bn, conv2_relu]`——**BN 和 ReLU 在 NetAdapt 阶段就融进 conv 权重**(BatchNormMergeToConvWeight),10 层 op(8 conv+data+report)对应原始 30+ 节点。

## 8. 关键结论速查

1. **UB = 1MB = 8 bg × 128KB**(610 是 80KB=5×16KB),Ubm 指令集(Allocbg/Frvbg/Rmpvbg/Actva)运行时管理 bg;load/store/para 分 bg 防冲突策略与 610 一致。
2. **M2M 适用范围更广**:1MB UB 下 56×56 仍全链 M2M(610 只到 32×32);M2M 与深度融合互斥,`M2MFusionSubNetChoose` 择优后 `M2MOverlapFusion` 清除另一者;关 M2M 退化融合(+93% 指令),关融合 224 带宽 ×29、tmp_buf 11.5MB。
3. **深度融合迭代搜索**:`trying fusion time[1..20] rowProdNumBase: N bufIncreCnt: M`(条带行积组合搜索),224 尝试 20 轮 12 次成功;条带 first/middle/last+shift 滑窗同 610;**无整网 W 切块**(tile_number 是 PICO_2.0/AIISP 特性)。
4. **tiling**:M2M 链 Cout 块上限 16(GetM2MCubeCout),融合链 nLast=Cout 整层;L0B 权重 ×2 乒乓;l0c_priority 小图无差异。
5. **C1Pitch** = 5D (N,C1,H,W,C0) 中 C1 块地址跨距;**DDR 侧 NC1HWC0 ↔ UB 侧 HNC1WC0 轴序切换**(H 外置为条带滑窗),UbToUb 时 CalcOutputShape5DUbToUbUpdateC1 重排;`c1PitchIntervalAlignBytes=8` 固定(无 pitch_align_opt)。
6. **数据流**:S8(DLD 加载)→ FP16(weight)/S32(mmad 输出)→ S8(DSTR 量化回存);A8W8 默认(compile_mode 0),本代无 W4。
7. **代际定位**:PICO_1.1(仅 v110)→ 610 的 PICO_2.0(v110+v200);少 37 个 atc 参数、无 A4W4/A8W4、无 AIISP、无 UB 高级复用(ub_alloc_opt/dynamic_ub_reuse/pb_share_config);带宽择优/M2M/融合/tiling/分配算法符号完全同构。

## 9. 复现命令备忘
```bash
# 容器(镜像已含 ATC+mindcmd)
docker run -d --name svp19 --entrypoint /bin/bash \
  -v /home/wyb/AI_tools/19DV500:/workspace \
  swr.cn-north-4.myhuaweicloud.com/hi_spark/qiankunbp:2.1.0-atc-mindcmd -c "sleep infinity"

# 全量日志转换(log_level=3)
docker exec svp19 bash -c '/usr/local/Ascend/ascend-toolkit/svp_latest/atc/bin/atc \
  --model=/workspace/work/conv_chain_32.onnx --framework=5 \
  --output=/workspace/work/out_l3_32/out --soc_version=Hi3519DV500 \
  --image_list=data:/workspace/work/conv_chain_32_calib.bin --log_level=3'
# 注意:calib bin 必须是 float32 原始数据(NCHW 连续),尺寸须匹配输入 shape

# om → json(结构逆向)
... atc --mode=1 --om=out.om --json=out.json

# 日志检索要点
grep -nE "m2m: 1|GetBgIndex success|bg [0-9] bgSize|ub total use|trying fusion time|pick m2m|c1Pitch|GetL0bSize|nNormal|cutNum" out_l3_32/mapper_debug.log
```
