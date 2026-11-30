#!/usr/bin/env python3
"""
19DV500 ATC (PICO_1.1) conv 正向计算模型——由二进制逆向 + 30 组对照实验归纳。
输入: conv 参数 (Cin, Cout, W(out), kernel, C0, dtype)
输出: C1Pitch / isC1PitchInterval / c1PitchIntervalAlignBytes / tiling 相关
"""
import math

def align_up(x, a):
    return (x + a - 1) // a * a

class Conv5D:
    C0 = 8          # S8 时 cube 原生通道宽 (dtype enum 8)
    UB_SIZE = 0x100000
    def __init__(self, cin, cout, w_out, k=3, dtype="S8"):
        self.cin, self.cout, self.W, self.k = cin, cout, w_out, k
        self.c0 = 8 if dtype == "S8" else 16   # F16 → C0=16
        self.dtype_sz = 1 if dtype == "S8" else 2

    # ---- C1 (通道块) ----
    @property
    def c1_in(self):
        # FirstConvOptEn: cin<8 时 DLD 按扩块加载; k=1 时补到 4, k>1 时按自然 C1
        c1 = math.ceil(self.cin / self.c0)
        if self.cin < 8 and self.k == 1:
            return 4
        return c1
    @property
    def c1_out(self):
        return math.ceil(self.cout / self.c0)

    # ---- GetC1IntervalAlignBytesInner (实测公式) ----
    @property
    def cube_cycle_per_cell(self):
        return self.c1_in * self.k * self.k
    @property
    def vector_cycle_per_cell(self):
        return self.c0
    @property
    def c1_interval_align_bytes(self):
        """cubePerCell < vectorPerCell(S8:8) 时, 间隔字节 = (8 - cube%C0... 实测恒 0x20=32)"""
        if self.cube_cycle_per_cell < self.vector_cycle_per_cell:
            return 0x20   # 实测: S8 全部 = 32B (=4 个 c0 块)
        return 8

    # ---- ShouldC1PitchInterval (输出 UB buffer 侧) ----
    @property
    def is_c1_pitch_interval(self):
        return 1 if self.cube_cycle_per_cell < self.vector_cycle_per_cell else 0

    # ---- c1Pitch (输出 UB 侧, HNC1WC0) ----
    @property
    def c1_pitch_ub(self):
        if self.is_c1_pitch_interval:
            # W_padded = align_up(W+3, 4) → pitch = W_padded * C0 * dtype
            w_pad = align_up(self.W + 3, 4)
            return w_pad * self.c0 * self.dtype_sz
        return self.W * self.c0 * self.dtype_sz

    # ---- DDR 侧 c1Pitch (NC1HWC0): 无间隔, 自然值 ----
    @property
    def c1_pitch_ddr(self):
        return self.W * self.c0 * self.dtype_sz

if __name__ == "__main__":
    # 回归: 全部实验数据
    cases = [
        # (cin, cout, W_out, k, dtype, exp_interval, exp_pitch)
        (3,  16, 32, 1, "S8", 1, 0x120),  # k1_c3 系列(cube=4)
        (3,  16, 17, 1, "S8", 1, 0xa0),
        (3,  16, 64, 1, "S8", 1, 0x220),
        (3,  16, 33, 1, "S8", 1, 0x120),
        (40, 16, 32, 1, "S8", 1, 0x120),  # cube=5
        (3,  16, 31, 2, "S8", 1, 0x120),  # k2: cube=4
        (64, 16, 32, 1, "S8", 0, 0x100),  # cube=8 → 无 interval
        (128,16, 32, 1, "S8", 0, 0x100),  # cube=16
        (3,  16, 32, 3, "S8", 0, 0x100),  # cube=9
        (3,  16, 32, 5, "S8", 0, 0x100),  # cube=25
        (3,  16, 32, 7, "S8", 0, 0x100),  # cube=49
        (3,  16, 224,3, "S8", 0, 224*8),  # conv_chain 224
    ]
    ok = 0
    for cin, cout, W, k, dt, exp_iv, exp_p in cases:
        c = Conv5D(cin, cout, W, k, dt)
        iv, p = c.is_c1_pitch_interval, c.c1_pitch_ub
        status = "OK" if (iv == exp_iv and p == exp_p) else "MISMATCH"
        ok += status == "OK"
        print(f"cin={cin:>3} cout={cout:>3} W={W:>3} k={k} cube={c.cube_cycle_per_cell:>3} "
              f"interval={iv}(exp {exp_iv}) pitch={hex(p)}(exp {hex(exp_p)}) {status}")
    print(f"\n{ok}/{len(cases)} passed")
