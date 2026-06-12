# 消散特效 v2 实现计划

> **For agentic workers:** 实现者按任务派发（Fable 级模型）。规格唯一口径：
> `docs/plan/2026-06-13-dissolve-v2-design.md`（含全部公式/参数/裁决 V2-1…11）。
> 本计划只定义文件契约、测试规格与验收口径——公式细节一律以设计文档为准，
> 不得重新发明。CLAUDE.md 注释规则（每文件/函数/关键行中文详注）适用。

**Goal:** 用"静态像素粒子 + 闭式解析位移场"替换 v1 消散引擎，通过 A1–A9 验收。

**版本:** 完成后 tag `v0.1.1-alpha.1`（特效 v2）。

---

## File Structure

```
src/effects/dissolve-v2/
├─ formulas.ts    # S 核 + Δ_drag/Δ_buoy/Δ_turb 包络 + χ/σ/A_L 钳制的 TS 参考实现
│                 #（GLSL 的 golden 镜像；引擎运行时也用它算烘焙带 ‖Δ‖_max）
├─ bake.ts        # CPU 烘焙纯函数：位图 → {vbo: ArrayBuffer, taTex: Uint8Array,
│                 #   count, ranges, meta}（墨水提取/ρ/n₀/t_i/u8量化/基数排序/分带）
├─ shaders.ts     # VS/FS GLSL 源（公式与 formulas.ts 同源，注释逐项对应设计文档 §1）
├─ renderer.ts    # GL 资源：底图纹理+t_a纹理+VBO、双 draw、二分范围、像素中心映射、
│                 #   canvas 设备像素钉死、ALIASED_POINT_SIZE_RANGE 断言
└─ engine.ts      # 门面（保持 v1 DissolveSpec API）：时钟重映射（accelerate/pause）、
                  #   prewarm、降级触发器（p75>22ms→下次升k）、资源复用、context-lost
tests/effects/v2-formulas.test.ts
tests/effects/v2-bake.test.ts
删除：src/effects/{engine/particles.ts, engine/windField.ts, engine/glRenderer.ts,
      dissolve/sampling.ts} + 对应测试；src/effects/index.ts 改为 re-export v2 engine；
      hooks/useDissolveEffect.ts 删除全部 mask 推进逻辑（底图自擦除）
沿用：noise.ts（CPU n₀）、timing.ts、mirror.ts、rasterize.ts
```

---

### Task V2-1: formulas.ts（TDD）

接口：
```ts
export const S = (tau: number, lambda: number): number  // 统一核函数
export interface V2Params { /* 设计文档 §3 参数表全量，CSS px 域 */ }
export const DEFAULT_PARAMS: V2Params                   // §3 默认值
export function dispDrag(tau: number, p: V2Params): [number, number]
export function dispBuoy(tau: number, p: V2Params): number  // 返回 y 分量（负=向上）
export function sigmaTaylor(tau: number, p: V2Params): number
export function chi(tau: number, p: V2Params): number
export function ampL(tau: number, p: V2Params): number      // A_L 含 η·ℓ_L 钳制
export function maxDisplacement(p: V2Params, Lmax: number): number // 烘焙带（无魔法数）
```

测试（完整断言，不得弱化）：
1. `S(τ;λ)` 渐近：τ=1e-4·λ 时 S≈τ²/(2λ)（相对误差<1e-3）；τ=100λ 时 S≈τ−λ（<1e-6）。
2. Δ_drag 弹道起步：τ→0 时 ≈½(V_w/τ_d)τ²；τ=10s 时 ≈V_w·(τ−τ_d)。
3. **Δ_buoy 风阻耦合解数值验证**：默认参数下 v_y(τ)（数值微分 Δ_total,y）满足
   先负（上升）后正（下落），峰值时刻 τ* ∈ [2.0, 2.8]s、峰高 ∈ [25, 35]px；
   总抬升 τ→∞ 趋于 −g_b·τ_d·τ_T（相对误差<1%）。
4. 先升后落条件断言：`0 < V_w,y < g_b·τ_d`（DEFAULT_PARAMS 校验）；|τ_T−τ_d|≥0.1。
5. σ Taylor 两极限：τ≪T_L 时 σ≈σ_v·τ；τ=10·T_L 时 σ≈σ_v·√(2·T_L·τ)（各<2%）。
6. χ 早期线性：χ(0.1·τ_dec)≈χ_max·0.1（<5%）；χ(∞)→χ_max。
7. A_L 钳制：存在 τ 使 σ√(1−χ) > η·ℓ_L 时 ampL 恰返回 η·ℓ_L。
8. maxDisplacement 公式 = |V_w|·L + g_b·τ_d·τ_T + σ_v·√(2·T_L·L)（直接对照）。

Commit: `feat(v2): 闭式位移场公式库（S核/耦合浮力/Taylor弥散/χ失相干，数值验证全测）`

### Task V2-2: bake.ts（TDD）

接口：
```ts
export interface BakeInput {
  pixels: { data: Uint8ClampedArray; width: number; height: number } // 设备像素位图
  lines: { yTop: number; height: number }[]   // rasterize.ts 行几何（设备像素域）
  sweepStartY: number; Tsweep: number; Lmax: number
  fontSizeDevPx: number; cap: number          // 粒子上限（分档）
  viewportBand: { yMin: number; yMax: number } // 烘焙带（含 ‖Δ‖_max 缓冲）
  noise: (x: number, y: number, z: number) => number  // 注入 noise.ts 实例（确定性测试）
  random: () => number
}
export interface BakeResult {
  vbo: ArrayBuffer            // 交错 12B/粒（设计文档 §2 布局），按 t_a 升序
  count: number
  taBitmap: Uint8Array        // 与位图同尺寸的 t_a 量化场（255=永不点火/非墨水）
  prefix: Uint16Array | Uint32Array  // 每个 t_a 桶的前缀计数（CPU 二分用）
  kUsed: 1 | 2                // 实际采样档
}
export function bake(input: BakeInput): BakeResult
```

测试（合成位图，确定性注入）：
1. **量化互补性（方案 B 的命门）**：对每粒子，VBO 中 t_a == taBitmap[其像素索引]
   （严格相等——共享同一量化值）。
2. 排序正确性：VBO 内 t_a 单调不减；prefix 与桶计数一致。
3. ρ 单调性断言：构造"实心方块带 AA 边缘"位图，AA 边缘 ρ < 直边 ρ < 内部 ρ，
   且边缘像素 t_i 均值 < 内部像素 t_i 均值（κ_e 生效=烧焦从边缘开始）。
4. 恒等式：max(t_a)/255·Tsweep + Lmax ≤ Tsweep + Lmax（自明）且 clamp 后 t_i ∈ [0, Tsweep]。
5. 颗粒噪声场化：n₀ 用 2–4px 相关长度采样（同字内相邻像素 t_i 差 < 0.3·κ_n·Tsweep
   的比例 ≥80%——非白噪声断言）。
6. 分带：cap 缩小时 kUsed 升为 2，count ≤ cap；2×2 聚合的颜色为预乘均值（构造
   纯色块断言）；带外像素不产出粒子。
7. 源 alpha 保留：AA 边缘像素的 VBO α₀ == 源 alpha（抗锯齿进粒子）。
8. 编排约束①：(0.34κ_n+0.25κ_e)·Tsweep ≥ 0.2s 进参数校验断言。

Commit: `feat(v2): CPU 烘焙器（t_i 场/共享量化/基数排序/分带聚合，合成位图全测）`

### Task V2-3: shaders.ts + renderer.ts

- GLSL 公式逐行注释对应设计文档 §1 编号；mod-289 哈希；L 层 1-octave 值噪声解析
  梯度；H 层相位 φ 由 aPos 哈希派生（裁决 V2-11）；w_glow 独立渐变量；
  像素中心 NDC 公式（§2）；FS 方形→软圆盘渐变（τ/L 0~0.15）。
- renderer：canvas 设备像素钉死（round + 反向钉 CSS）；底图 RGBA8 预乘 +
  UNPACK_PREMULTIPLY_ALPHA_WEBGL；t_a ALPHA 纹理；初始化断言
  ALIASED_POINT_SIZE_RANGE max ≥5；双 draw；CPU 二分 [begin,end)。
- 验证：tsc + 一个开发页内冒烟（构建通过即可，视觉在 V2-5）。
- GLSL/TS 公式同源性测试：用 formulas.ts 对 5 组 (τ, 参数) 计算 Δ，与 shaders.ts
  中以字符串形式导出的公式做"结构对照注释审查"（实现者自审 + 审查者核对——
  GLSL 无法 node 执行，同源性靠 V2-5 的视觉验收兜底）。

Commit: `feat(v2): GLSL 闭式位移着色器 + 双 draw 渲染器（像素中心映射/共享量化擦除）`

### Task V2-4: engine.ts 门面 + 接线 + v1 清理

- engine.ts 保持 v1 `DissolveSpec` 签名（hooks 改动最小化）；时钟 t_rel 双精度
  重定基；accelerate=时钟倍速；prewarm=编译 shader+查询限制；降级触发器（§4）；
  WebGL 不可用→1.2s 淡出路径。
- hooks/useDissolveEffect.ts：删除 mask 体系（onFrontier 留空或删除）、镜像
  rasterize 后即 dispose、textarea color:transparent 交接语义不变、finish() 兜底不变。
- 删除 v1 四模块及测试；src/effects/index.ts re-export v2；全量 `npm test` 仍绿
  （v2 新测试 + 保留的 timing/noise/facade-parseCssColor 等）。
- `npm run build` 通过。

Commit: `feat(v2)!: 引擎切换至闭式位移场架构，删除 v1 CPU 粒子体系`

### Task V2-5: Playwright 验收 A1–A9 + 修复回合 + tag

- 生产构建 + static-serve；逐项跑设计文档 §5 的 A1–A9（A1 用 readPixels/截图
  逐像素比对；A3/A5 用 400% 缩放截图人审 + 控制器判读）；
- 隐私回归：零网络请求/零存储重跑；
- CPU 4× 节流帧率（p75 ≤ 18ms）；
- 修复回合（每修一项 commit）；
- 更新 docs/MEMORY.md、TODO.md；tag `v0.1.1-alpha.1`。

---

## Self-Review
- 公式与参数全部引用设计文档（唯一口径），计划不复制公式正文避免双事实源。
- 测试规格完整给出断言阈值；bake/formulas 可在 node 确定性复现。
- v1 删除清单与沿用清单明确；hooks 改动范围圈定。
