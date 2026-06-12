/**
 * 消散特效 v2 —— 闭式解析位移场公式库（TypeScript 参考实现）。
 *
 * 唯一规格口径：docs/plan/2026-06-13-dissolve-v2-design.md §1（数学推导）/ §3（参数表）。
 * 本文件是 GLSL 顶点着色器公式的 golden 镜像（shaders.ts 与此逐项同源），
 * 引擎运行时也用它计算烘焙带上界 ‖Δ‖_max（maxDisplacement，无魔法数要求 §2）。
 *
 * 物理图景：释放后，每粒"墨水像素灰烬"的运动 = 三个闭式位移分量的叠加
 *   Δ(τ) = Δ_drag(τ) + Δ_buoy(τ) + Δ_turb(p₀, τ, ξ)
 * 其中前两项是本文件的纯解析函数；湍流项的"包络"（σ、χ、A_L 钳制）在此实现，
 * 噪声采样本体属于 GPU（shaders.ts）与 CPU 烘焙（bake.ts）。
 *
 * 设计约束（必须遵守）：
 *   - 纯函数、零依赖、零副作用——node 环境可直接单测（tests/effects/v2-formulas.test.ts）。
 *   - 全部量在 CSS px 域定义（§3 总则），renderer 上传 uniform 前才 ×dpr。
 *   - 坐标系：屏幕坐标，y 向下为正——所以"向上"的位移是负值。
 *   - 时间变量 τ 是粒子局部时间 τ = max(0, uT − t_i)，恒 ≥ 0；本库对 τ<0
 *     防御性地按 0 处理（与 GLSL 端 max(0.0, ...) 语义一致）。
 */

/* ====================================================================== *
 * 内部工具（不导出，零依赖）
 * ====================================================================== */

/** 数值夹取：v 限制到 [lo, hi]。参数派生公式（λ_e / t_glow）用。 */
const clamp = (v: number, lo: number, hi: number): number =>
  Math.min(Math.max(v, lo), hi);

/**
 * 主字号基准（CSS px）。设计文档 §3 表头规定 V_w / g_b / σ_v 随主字号
 * ∝ F/32 缩放——32 即缩放基准；DEFAULT_PARAMS 的所有默认值都在 F=32 下给出。
 */
const BASE_FONT_CSS_PX = 32;

/* ====================================================================== *
 * §1.0 统一核函数 S —— 全公式组唯一的指数原语
 * ====================================================================== */

/**
 * 统一核函数 S(τ; λ) ≡ τ − λ·(1 − e^(−τ/λ))（设计文档 §1.0）。
 *
 * 这是整个位移场公式组共用的唯一指数原语（GLSL 端只需一个 helper）：
 *   - Δ_drag 用 S(τ; τ_d)（§1.1）
 *   - Δ_buoy 用 S(τ; τ_d) − S(τ; τ_T)（§1.2）
 *   - Taylor 弥散 σ 用 S(τ; T_L)（§1.3）
 *
 * 物理意义：一阶线性弛豫系统（时间常数 λ）从静止起步的累计位移核。
 * 渐近性质（均进单测）：
 *   - τ ≪ λ：S → τ²/(2λ)（弹道起步——速度从 0 线性建立）
 *   - τ ≫ λ：S → τ − λ（线性漂移，相位滞后恰为 λ）
 *   - dS/dτ = 1 − e^(−τ/λ)（速度饱和曲线）；S 对 λ 单调递减。
 *
 * 数值实现：τ − λ·(1−e^(−x)) 在 τ≪λ 时存在灾难性相消，故用
 * Math.expm1 改写为等价式 τ + λ·expm1(−τ/λ)（双精度全程稳定）。
 * GLSL 端无 expm1，用原式 + highp float 即可（τ 域有限，可接受）。
 *
 * 前置条件：λ > 0（由 validateParams 保证）；τ < 0 按 0 处理。
 */
export const S = (tau: number, lambda: number): number => {
  if (tau <= 0) return 0; // 未点火/起点：位移核恒为零（镜像 GLSL 的 max(0., τ)）
  return tau + lambda * Math.expm1(-tau / lambda);
};

/* ====================================================================== *
 * §3 参数表 —— 唯一口径（CSS px 域；F=32 基准）
 * ====================================================================== */

/**
 * v2 位移场全量参数（设计文档 §3 参数表的 1:1 映射）。
 *
 * 字段按公式分组：风/阻、浮力、湍流（含包络与钳制）、侵蚀、辉光。
 * 侵蚀权重 κ_n/κ_e 与 λ_e/t_glow 由 bake.ts 消费，但与位移参数同源同表
 * （单一事实源原则）——避免 bake 与 shader 各持一份参数漂移。
 */
export interface V2Params {
  /* ---- 风 / 阻（§1.1 Stokes 风阻渐进位移） ---- */
  /** V_w,x：终端风速 x 分量（px/s，向右为正）。默认 40。 */
  windX: number;
  /** V_w,y：终端风速 y 分量（px/s，y 向下为正）。默认 +12——灰烬最终缓慢沉降。 */
  windY: number;
  /** τ_d：风阻弛豫时间（s）。初始加速度 a(0)=V_w/τ_d。默认 0.5。 */
  tauD: number;

  /* ---- 浮力（§1.2 风阻耦合的冷却热浮力） ---- */
  /** g_b：浮力初始加速度（px/s²）。H_max = g_b·τ_d·τ_T。默认 120。 */
  gB: number;
  /** τ_T：热衰减时间（s）——热羽冷却的指数时标。约束 |τ_T−τ_d|≥0.1s。默认 1.1。 */
  tauT: number;

  /* ---- 湍流（§1.3 分层冻结湍流：Taylor 包络 + χ 失相干 + A_L 钳制） ---- */
  /** σ_v：湍流 RMS 速度（px/s）。约束 σ_v/|V_w| ≲ 0.6。默认 25。 */
  sigmaV: number;
  /** T_L：Lagrangian 积分时间（s）——弹道→扩散的转折时标。默认 1.2（σ(4s)≈65px）。 */
  TL: number;
  /** χ_max：终态失相干比例 ∈ [0,1]。残余字形相干度 = 1−χ_max。默认 0.90。 */
  chiMax: number;
  /** τ_dec：失相干时间（s）——"整字摆动→个体灰烬"过渡时标。默认 1.2。 */
  tauDec: number;
  /** ℓ_L：共享低频层相关长度（px）= max(128, 1.5F)，保证整字相干摆动。默认 128（F=32）。 */
  ellL: number;
  /** ℓ_H：每粒高频层相关长度（px）。默认 4。 */
  ellH: number;
  /** η：防折叠系数——L 层振幅钳制 A_L ≤ η·ℓ_L（κ_max=10 实测标定）。默认 0.10。 */
  eta: number;
  /** ĉ 系数：冻结场对流速度 ĉ = convection·s·V_w（涡随风漂移）。默认 0.7。 */
  convection: number;

  /* ---- 侵蚀（§1.4 点火顺序场；bake.ts 消费，同表同源） ---- */
  /** κ_n：颗粒侵蚀噪声权重（标准档）。默认 0.20。 */
  kappaN: number;
  /** κ_e：边缘密度偏置权重（烧焦从边缘剥离，标准档）。默认 0.25。 */
  kappaE: number;
  /** λ_e：侵蚀粒径（设备px）= clamp(0.3·F, 4, 10)；采样尺度 s_e = 1/λ_e。默认 9.6（F=32）。 */
  lambdaE: number;

  /* ---- 辉光（§1.4 预燃辉光 w_glow；bake/shader 消费，同表同源） ---- */
  /** t_glow：预燃辉光时长（s）= clamp(0.6·T_char₅₀, 0.12, 0.30)。默认 0.30（上限档）。 */
  tGlow: number;
}

/**
 * §3 默认参数（标准档，F=32 基准，CSS px 域）——逐字段对照设计文档参数表。
 * 派生型默认（ℓ_L / λ_e / t_glow）取其派生公式在基准输入下的值，
 * 派生公式本身见下方 ellLFromFont / lambdaEFromFont / tGlowFromTchar。
 */
export const DEFAULT_PARAMS: V2Params = {
  windX: 40, //  V_w = (40, +12) px/s
  windY: 12,
  tauD: 0.5, //  τ_d = 0.5 s
  gB: 120, //    g_b = 120 px/s²（H_max = 120·0.5·1.1 = 66px）
  tauT: 1.1, //  τ_T = 1.1 s
  sigmaV: 25, // σ_v = 25 px/s（σ_v/|V_w| ≈ 0.5986 ≤ 0.6）
  TL: 1.2, //    T_L = 1.2 s
  chiMax: 0.9, // χ_max = 0.90（残余相干度 0.1）
  tauDec: 1.2, // τ_dec = 1.2 s
  ellL: 128, //  ℓ_L = max(128, 1.5·32) = 128 px
  ellH: 4, //    ℓ_H = 4 px
  eta: 0.1, //   η = 0.10
  convection: 0.7, // ĉ = 0.7·s·V_w
  kappaN: 0.2, //  κ_n = 0.20（标准档）
  kappaE: 0.25, // κ_e = 0.25（标准档）
  lambdaE: 9.6, // λ_e = clamp(0.3·32, 4, 10) = 9.6 设备px
  tGlow: 0.3, //   t_glow = clamp 上限档 0.30 s（bake 时按 0.6·T_char₅₀ 重算）
};

/* ---------------------------------------------------------------------- *
 * §3 派生公式（参数表"默认值"列中以公式给出的项；bake/engine 调用）
 * ---------------------------------------------------------------------- */

/** ℓ_L 派生：max(128, 1.5·F)——相关长度 ≥ 1.5 倍字号才能保证整字相干摆动（§1.3）。 */
export const ellLFromFont = (fontPx: number): number => Math.max(128, 1.5 * fontPx);

/** λ_e 派生：clamp(0.3·F, 4, 10) 设备px——侵蚀颗粒尺寸随字号但有物理上下限（§3）。 */
export const lambdaEFromFont = (fontPx: number): number => clamp(0.3 * fontPx, 4, 10);

/** t_glow 派生：clamp(0.6·T_char₅₀, 0.12, 0.30) s——预燃辉光约为单字燃烧中位时长之 0.6（§3）。 */
export const tGlowFromTchar = (tChar50: number): number => clamp(0.6 * tChar50, 0.12, 0.3);

/**
 * 字号缩放（§3 表头总则）：V_w / g_b / σ_v 随主字号 ∝ F/32 等比缩放，
 * 同时按派生公式更新 ℓ_L 与 λ_e。比例缩放保持两条无量纲约束不变：
 *   - 先升后落 0 < V_w,y < g_b·τ_d（两边同乘 F/32）
 *   - σ_v/|V_w| ≤ 0.6（分子分母同乘）
 * 因此缩放后的参数无需重新校验这两项（validateParams 仍可整体复跑）。
 */
export function scaleForFont(p: V2Params, fontPx: number): V2Params {
  const k = fontPx / BASE_FONT_CSS_PX;
  return {
    ...p,
    windX: p.windX * k,
    windY: p.windY * k,
    gB: p.gB * k,
    sigmaV: p.sigmaV * k,
    ellL: ellLFromFont(fontPx),
    lambdaE: lambdaEFromFont(fontPx),
  };
}

/* ====================================================================== *
 * §1.1 风阻渐进位移 Δ_drag
 * ====================================================================== */

/**
 * Δ_drag(τ) = V_w · S(τ; τ_d)（设计文档 §1.1，Stokes 闭式）。
 *
 * 由一阶风阻 ODE dv/dτ = (V_w − v)/τ_d、v(0)=0 二重积分得到。
 * 物理意义："轻"的数学来源——灰烬从静止被风**缓慢带起**（τ→0 时
 * Δ ≈ ½(V_w/τ_d)τ²，首帧位移 ~0.004px），而非瞬间获得风速；
 * τ→∞ 趋于终端直线漂移 V_w·(τ−τ_d)。
 *
 * @returns [Δx, Δy]，CSS px；y 向下为正。
 */
export function dispDrag(tau: number, p: V2Params): [number, number] {
  const s = S(tau, p.tauD); // 共享核：风阻弛豫累计核
  return [p.windX * s, p.windY * s];
}

/* ====================================================================== *
 * §1.2 冷却浮力位移 Δ_buoy（裁决 V2-1：风阻耦合解）
 * ====================================================================== */

/**
 * Δ_buoy(τ) = −g_b · C_τ · [S(τ; τ_d) − S(τ; τ_T)]，
 * C_τ = τ_d·τ_T / (τ_T − τ_d)（设计文档 §1.2，裁决 V2-1）。
 *
 * 【重要】这是"风阻耦合解"：浮力建立的速度同样经受风阻（物理正确），
 * 完整 ODE 为 dv/dτ = (V_w − v)/τ_d − g_b·e^(−τ/τ_T)·ĵ。
 * v1 提案的非耦合浮力被证明参数窗口为空集（要求 V_w,y ∈ (g_b·τ_T, g_b·τ_d)
 * 而 τ_T > τ_d），已被裁决否决——禁止实现非耦合式。
 *
 * 性质（均进单测）：
 *   - τ_d < τ_T 时括号 [S(τ;τ_d) − S(τ;τ_T)] 恒正（S 对 λ 单调递减），
 *     C_τ > 0，故返回值恒 ≤ 0 ——全程向上贡献（y 向下为正，负=向上）。
 *   - 总抬升收敛于有限值：τ→∞ 时 S→τ−λ，括号→τ_T−τ_d，
 *     Δ_buoy → −g_b·τ_d·τ_T = −H_max（默认 −66px）——热羽冷却后浮力
 *     停止，这正是"冷却"的语义；非耦合模型给不出有限抬升。
 *   - 先升后落条件简化为 0 < V_w,y < g_b·τ_d（validateParams 校验）；
 *     默认参数下数值验证峰值 τ*≈2.36s、峰高≈30px。
 *   - C_τ 在 τ_T→τ_d 时发散，须由 validateParams 守卫 |τ_T−τ_d| ≥ 0.1s。
 *
 * @returns y 分量位移（CSS px）；负值=向上。x 分量恒 0（浮力沿 −ĵ）。
 */
export function dispBuoy(tau: number, p: V2Params): number {
  const cTau = (p.tauD * p.tauT) / (p.tauT - p.tauD); // C_τ：双时标耦合系数
  return -p.gB * cTau * (S(tau, p.tauD) - S(tau, p.tauT));
}

/* ====================================================================== *
 * §1.3 湍流包络：Taylor 弥散 σ、失相干 χ、L 层钳制 A_L
 * ====================================================================== */

/**
 * Taylor 弥散包络 σ(τ) = σ_v · √(2·T_L · S(τ; T_L))
 * （设计文档 §1.3，Taylor 1921 单粒子弥散精确解，复用 S 核）。
 *
 * 物理意义：湍流中示踪粒子位移的 RMS 随时间的精确增长律：
 *   - 短时（τ≪T_L）：σ ≈ σ_v·τ ——弹道区，粒子还"记得"初始涡速度；
 *   - 长时（τ≫T_L）：σ ≈ σ_v·√(2·T_L·(τ−T_L)) ——扩散区（√t 律，
 *     带相位滞后 T_L；无滞后形式 √(2·T_L·τ) 仅在 τ≫10·T_L 后收敛）。
 * v1 提案的"有界饱和"包络被替换为此精确解（两个极限都正确）。
 */
export function sigmaTaylor(tau: number, p: V2Params): number {
  return p.sigmaV * Math.sqrt(2 * p.TL * S(tau, p.TL));
}

/**
 * 失相干比例 χ(τ) = χ_max · (1 − e^(−τ/τ_dec))（设计文档 §1.3）。
 *
 * "整字随风摆动 → 个体灰烬散开"全过程的**单旋钮**：
 *   - L 层（共享相干）幅度 ∝ √(1−χ)，H 层（每粒独立）幅度 ∝ √χ，
 *     二者平方和恒为 σ²——总弥散能量守恒，只是相干性在转移；
 *   - 早期 χ ∝ τ 使 H 层幅度 A_H = σ·√χ ∝ τ^(3/2)，恰好对应
 *     Richardson 配对弥散标度（湍流物理的真实标度律）；
 *   - 相邻粒子相干度 C(τ) ≈ 1 − χ(τ)，终态残余相干度 1 − χ_max = 0.1。
 *
 * 数值实现：1 − e^(−x) ≡ −expm1(−x)（小 τ 不丢精度）。τ<0 按 0 处理。
 */
export function chi(tau: number, p: V2Params): number {
  if (tau <= 0) return 0; // 点火瞬间：整字完全相干，无个体散乱
  return p.chiMax * -Math.expm1(-tau / p.tauDec);
}

/**
 * L 层（共享低频层）振幅钳制 A_L(τ) = min(σ(τ)·√(1−χ(τ)), η·ℓ_L)
 * （设计文档 §1.3 防折叠/防聚束约束）。
 *
 * 背景：无散度位移场的面积畸变一阶项恒为零（tr(R·H)≡0 ⟹
 * det J = 1 + ε²·det H），但二阶项要求 ε = A_L/ℓ_L 足够小。
 * 按 1-octave quintic 值噪声实测曲率 κ_max=10，工程上钳制 η=0.10：
 * A_L ≤ η·ℓ_L 保证字形整体摆动时局部不折叠、不聚束成焦散细丝。
 * （H 层因每粒独立相位、期望密度平滑而豁免此约束，可承载 60px 级弥散。）
 */
export function ampL(tau: number, p: V2Params): number {
  const raw = sigmaTaylor(tau, p) * Math.sqrt(1 - chi(tau, p)); // 未钳制 L 层幅度
  return Math.min(raw, p.eta * p.ellL); // 防折叠工程钳制
}

/* ====================================================================== *
 * §2 烘焙带位移上界 ‖Δ‖_max（"代码内按当前参数推导，禁止魔法数"）
 * ====================================================================== */

/**
 * 闭式位移场的全局上界 ‖Δ‖_max = |V_w|·L_max + g_b·τ_d·τ_T + σ_v·√(2·T_L·L_max)
 * （设计文档 §2"长文本分带烘焙"——视口外缓冲带的宽度即此值）。
 *
 * 三项分别是三个位移分量在整个寿命 τ ∈ [0, L_max] 内的逐项上界：
 *   - 风漂移：|Δ_drag(τ)| = |V_w|·S(τ;τ_d) ≤ |V_w|·τ ≤ |V_w|·L_max（S(τ)≤τ）；
 *   - 浮力抬升：|Δ_buoy| 单调增并收敛于 H_max = g_b·τ_d·τ_T（§1.2）；
 *   - 湍流弥散：σ(τ) = σ_v·√(2·T_L·S(τ;T_L)) ≤ σ_v·√(2·T_L·L_max)（同因 S(τ)≤τ）。
 * 任何粒子的总位移模长不超过三项之和（三角不等式），因此带外像素
 * 永远飘不进视口——分带烘焙的正确性根基。
 *
 * @param Lmax 粒子寿命上限（s），来自 timing.ts deriveTiming（唯一事实源，裁决 V2-3）。
 */
export function maxDisplacement(p: V2Params, Lmax: number): number {
  const windSpeed = Math.hypot(p.windX, p.windY); // |V_w|：终端风速模长
  return windSpeed * Lmax + p.gB * p.tauD * p.tauT + p.sigmaV * Math.sqrt(2 * p.TL * Lmax);
}

/* ====================================================================== *
 * 参数校验（CPU 端一次性，GLSL 端假定参数已合法）
 * ====================================================================== */

/**
 * 校验参数表中**不依赖 T_sweep** 的全部约束（设计文档 §1.2 / §3 约束列），
 * 返回违例描述数组（空数组 = 全部通过）。
 *
 * 依赖 T_sweep 的编排约束（(0.34κ_n + 0.25κ_e)·T_sweep ≥ 0.2s，§3）
 * 由 bake.ts 在拿到 timing 后校验——此处不重复。
 *
 * 校验项：
 *   1. 时间常数 τ_d / τ_T / T_L / τ_dec 必须为正（所有指数核的定义域）；
 *   2. |τ_T − τ_d| ≥ 0.1s（§1.2：防 C_τ = τ_d·τ_T/(τ_T−τ_d) 退化发散）；
 *   3. 0 < V_w,y < g_b·τ_d（§1.2"先升后落"：下界保证终将沉降，
 *      上界保证早期浮力压过风的下沉分量、灰烬先升起）；
 *   4. σ_v/|V_w| ≤ 0.6（§3：风格化上限——超出则湍流盖过风的方向感）；
 *   5. χ_max ∈ [0,1]（比例量定义域）；η > 0、ℓ_L > 0、ℓ_H > 0（钳制有意义）；
 *   6. g_b > 0、σ_v > 0、κ_n ≥ 0、κ_e ≥ 0（物理量符号约定）；
 *   7. λ_e ∈ [4,10]、t_glow ∈ [0.12,0.30]（§3 的 clamp 值域，派生后应已在域内）。
 */
export function validateParams(p: V2Params): string[] {
  const issues: string[] = [];

  // —— 1. 时间常数为正：S(τ;λ) / e^(−τ/τ_dec) 的定义域要求 ——
  if (!(p.tauD > 0)) issues.push(`τ_d 必须为正（当前 ${p.tauD}）`);
  if (!(p.tauT > 0)) issues.push(`τ_T 必须为正（当前 ${p.tauT}）`);
  if (!(p.TL > 0)) issues.push(`T_L 必须为正（当前 ${p.TL}）`);
  if (!(p.tauDec > 0)) issues.push(`τ_dec 必须为正（当前 ${p.tauDec}）`);

  // —— 2. C_τ 防退化（§1.2）：τ_T→τ_d 时 C_τ 发散，钳 0.1s 安全间距 ——
  // 比较带 1e-9 容差：IEEE 双精度下 0.6−0.5 = 0.09999999999999998，
  // 人类语义上"恰好 0.1s"的边界输入不应被浮点表示噪声误判为违例
  // （1e-9 远小于任何物理上有意义的时标差，不会放过真实退化）。
  if (Math.abs(p.tauT - p.tauD) < 0.1 - 1e-9) {
    issues.push(`|τ_T−τ_d| 必须 ≥ 0.1s 防止 C_τ 退化（当前 ${Math.abs(p.tauT - p.tauD).toFixed(3)}s）`);
  }

  // —— 3. 先升后落（§1.2）：0 < V_w,y < g_b·τ_d ——
  if (!(p.windY > 0 && p.windY < p.gB * p.tauD)) {
    issues.push(`先升后落条件 0 < V_w,y < g_b·τ_d 不满足（V_w,y=${p.windY}, g_b·τ_d=${p.gB * p.tauD}）`);
  }

  // —— 4. 湍流/风强度比（§3）：σ_v/|V_w| ≤ 0.6 风格化上限 ——
  const windSpeed = Math.hypot(p.windX, p.windY);
  if (!(windSpeed > 0) || p.sigmaV / windSpeed > 0.6) {
    issues.push(`σ_v/|V_w| 必须 ≤ 0.6（当前 ${windSpeed > 0 ? (p.sigmaV / windSpeed).toFixed(3) : "|V_w|=0"}）`);
  }

  // —— 5. 比例/钳制量定义域 ——
  if (!(p.chiMax >= 0 && p.chiMax <= 1)) issues.push(`χ_max 必须 ∈ [0,1]（当前 ${p.chiMax}）`);
  if (!(p.eta > 0)) issues.push(`η 必须为正（当前 ${p.eta}）`);
  if (!(p.ellL > 0)) issues.push(`ℓ_L 必须为正（当前 ${p.ellL}）`);
  if (!(p.ellH > 0)) issues.push(`ℓ_H 必须为正（当前 ${p.ellH}）`);

  // —— 6. 物理量符号约定 ——
  if (!(p.gB > 0)) issues.push(`g_b 必须为正（当前 ${p.gB}）`);
  if (!(p.sigmaV > 0)) issues.push(`σ_v 必须为正（当前 ${p.sigmaV}）`);
  if (!(p.kappaN >= 0)) issues.push(`κ_n 不得为负（当前 ${p.kappaN}）`);
  if (!(p.kappaE >= 0)) issues.push(`κ_e 不得为负（当前 ${p.kappaE}）`);

  // —— 7. §3 clamp 值域（派生公式输出应天然在域内，此处兜底） ——
  if (!(p.lambdaE >= 4 && p.lambdaE <= 10)) issues.push(`λ_e 必须 ∈ [4,10] 设备px（当前 ${p.lambdaE}）`);
  if (!(p.tGlow >= 0.12 && p.tGlow <= 0.3)) issues.push(`t_glow 必须 ∈ [0.12,0.30]s（当前 ${p.tGlow}）`);

  return issues;
}
