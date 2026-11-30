# Hi3519DV500 Mapper Debug 日志分析台

在浏览器上传 mapper_debug.log 或选择内置日志，可查看 UB 地址分布、C1Pitch 间隙、网络结构与 Tiling 融合尝试。

## 启动

从项目根目录运行 `python3 ub_visual/server.py`，打开 [本机分析台](http://localhost:8765/)。日志分析使用浏览器 Worker，内置样例由本机服务提供。

## 验证

使用现代 Node.js（已在 Node.js 22 验证），在项目根目录运行：

```sh
node ub_visual/verify.cjs
node ub_visual/verify-operators.cjs
node ub_visual/verify-presets.cjs
node ub_visual/verify-ram.cjs
```
