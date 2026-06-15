/**
 * 消散特效 v2 —— GLSL 着色器源代码（顶点 + 片元，粒子 + 底图两套）。
 *
 * 唯一规格口径：docs/plan/2026-06-13-dissolve-v2-design.md
 *   - §1 全部位移场公式（S 核 / Δ_drag / Δ_buoy / 分层湍流）
 *   - §2 渲染管线（像素中心 NDC / 双 draw / 方形→软圆盘 / 预乘混合）
 *   - §3 参数表（uniform 定义与默认值）
 *   - §6 裁决 V2-5（底图+擦除）/ V2-6（ε=0）/ V2-8（颜色规格）/ V2-11（aPos 哈希）
 *
 * 本文件是 formulas.ts 的 GLSL 同源镜像——公式逐行注释引用 §1 编号，
 * 同源性靠开发者自审 + V2-5 视觉验收兜底（GLSL 无法 node 执行）。
 *
 * WebGL1 兼容性约束（§2）：
 *   - GLSL ES 1.0 语法（attribute/varying/gl_FragColor）
 *   - 无 bitwise 运算——哈希用 mod-289 多项式置换（fp32 精确、无 sin、移动 GPU 安全）
 *   - 无 expm1——原式 τ − λ·(1 − exp(−τ/λ))（§1.0 GLSL 注释确认可接受）
 *   - 无 gl_VertexID——底图 quad 使用 4 顶点 attribute
 */

/* ====================================================================== *
 * §1.0 GLSL 值噪声（mod-289 多项式置换哈希，解析梯度，旋转梯度=curl）
 *
 * 设计文档 §2 要求 WebGL1 兼容的值噪声：
 *   - 无 sin 哈希（移动 GPU sin 精度不一致）
 *   - 无 bitwise（GLSL ES 1.0 不支持）
 *   - 支持解析梯度（curl = ∇⊥ψ = (∂ψ/∂y, −∂ψ/∂x) 不需要差分）
 *
 * 实现：Gustavson/McEwan mod-289 方案的 2D 值噪声，
 * quintic Hermite 插值（C² 连续——梯度可微），返回 vec3(value, dv/dx, dv/dy)。
 * ====================================================================== */

/**
 * GLSL 值噪声辅助函数块（mod-289 哈希 + quintic Hermite + 解析梯度）。
 *
 * 在 VS 中 #include 此块后，调用 valueNoise2D(vec2 p) → vec3(v, dvdx, dvdy)，
 * 再由 curl2D() 取旋转梯度得无散度位移方向。
 *
 * 算法概要：
 *   1. 取整数格点 i = floor(p)，小数部分 f = fract(p)
 *   2. 四角格点值 = permute 哈希（mod-289 多项式置换，fp32 精确到 ~2^23）
 *   3. quintic 插值 u(t) = t³(6t²−15t+10)，du/dt = 30t²(t−1)²
 *   4. 双线性插值 + 解析导数 dv/dx = du/df.x · (...), dv/dy = ...
 *   5. 输出归一化到 [-1, 1]（除以 144.5 的近似上界）
 */
const GLSL_VALUE_NOISE = /* glsl */ `
/* ---- mod-289 多项式置换哈希（§2：fp32 精确、无 sin、无 bitwise、移动 GPU 安全） ---- */
/* 原理：p(x) = (34x+10)x mod 289，289=17²，对 0..288 产生伪随机置换。 */
/* 输入值域需 < 289 以保 fp32 精确——floor(p) 后 mod 289 即可。 */
float mod289f(float x) { return x - floor(x / 289.0) * 289.0; }
vec2  mod289v2(vec2  x) { return x - floor(x / 289.0) * 289.0; }
vec3  mod289v3(vec3  x) { return x - floor(x / 289.0) * 289.0; }
vec4  mod289v4(vec4  x) { return x - floor(x / 289.0) * 289.0; }

/* 置换函数 P(x) = ((34x + 10) * x) mod 289 */
float permute1(float x) { return mod289f(((x * 34.0) + 10.0) * x); }
vec4  permute4(vec4  x) { return mod289v4(((x * 34.0) + 10.0) * x); }

/**
 * 2D 值噪声 + 解析梯度（quintic Hermite 插值，C² 连续）。
 *
 * @param p  采样坐标（噪声域）
 * @return   vec3(value, dv/dx, dv/dy)
 *           value ∈ 约 [-1, 1]（permute 输出 / 144.5 归一）
 *           梯度同比例归一化
 *
 * 步骤：
 *   1. 整数格点 i = floor(p)；小数 f = fract(p)
 *   2. 四角哈希值 h00/h10/h01/h11 = permute(permute(i.y+{0,1}) + i.x+{0,1}) / 144.5 - 1.0
 *   3. quintic u(t) = t³(6t²−15t+10)；du = 30t²(t−1)²
 *   4. 双线性值 = mix(mix(h00,h10,ux), mix(h01,h11,ux), uy)
 *   5. dv/dx = du.x · (mix(h10-h00, h11-h01, uy))
 *      dv/dy = du.y · (mix(mix(h01,h11,ux) - mix(h00,h10,ux)))
 */
vec3 valueNoise2D(vec2 p) {
  /* 整数格点（mod 289 保证哈希输入在 fp32 精确范围内） */
  vec2 i = mod289v2(floor(p));
  vec2 f = fract(p);

  /* 四角置换哈希 → 伪随机值 ∈ [-1, 1] */
  /* 行 y=0: permute(permute(i.y) + i.x), permute(permute(i.y) + i.x+1) */
  /* 行 y=1: permute(permute(i.y+1) + i.x), permute(permute(i.y+1) + i.x+1) */
  float py0 = permute1(i.y);
  float py1 = permute1(i.y + 1.0);
  vec4 h = vec4(
    permute1(py0 + i.x),        /* h00 */
    permute1(py0 + i.x + 1.0),  /* h10 */
    permute1(py1 + i.x),        /* h01 */
    permute1(py1 + i.x + 1.0)   /* h11 */
  );
  /* 归一化到 [-1, 1]：289/2 ≈ 144.5 */
  h = h / 144.5 - 1.0;

  /* quintic Hermite 插值（C² 连续——梯度可微，防 Hessian 跳变） */
  /* u(t) = t³(6t² − 15t + 10)，du/dt = 30t²(t−1)² */
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  vec2 du = 30.0 * f * f * (f * (f - 2.0) + 1.0);

  /* 双线性混合 + 解析偏导 */
  /* 沿 x 插值两行 */
  float a = mix(h.x, h.y, u.x);  /* mix(h00, h10, ux) */
  float b = mix(h.z, h.w, u.x);  /* mix(h01, h11, ux) */
  float v = mix(a, b, u.y);      /* 最终值 */

  /* dv/dx = du.x * mix(h10-h00, h11-h01, u.y) */
  float dvdx = du.x * mix(h.y - h.x, h.w - h.z, u.y);
  /* dv/dy = du.y * (b - a)  即  du.y * (mix(h01,h11,ux) - mix(h00,h10,ux)) */
  float dvdy = du.y * (b - a);

  return vec3(v, dvdx, dvdy);
}

/**
 * curl 旋转梯度（§1.3 N̂ = ∇⊥ψ / G_rms）：
 * 给定值噪声梯度 (dv/dx, dv/dy)，旋转 90° 得无散度方向。
 * curl = (dv/dy, -dv/dx)——保证位移场无散度（面积畸变一阶项为零）。
 *
 * 返回未归一化的 curl 向量（调用方负责 × 振幅）。
 */
vec2 curl2D(vec3 noise_vdxdy) {
  return vec2(noise_vdxdy.z, -noise_vdxdy.y);
}
`;

/* ====================================================================== *
 * 粒子顶点着色器（precision highp float —— §2 VS 强制可用）
 * ====================================================================== */

/**
 * 粒子顶点着色器 GLSL 源。
 *
 * 职责（§2 管线）：
 *   1. 解码 12B/粒子的交错属性（aPos u16×2、aColor u8×4、aMeta u8×4）
 *   2. 计算局部时间 τ = max(0, uT − t_i)
 *   3. 闭式位移 Δ = Δ_drag + Δ_buoy + Δ_turb（§1.1–1.3 公式同源）
 *   4. 像素中心 NDC 映射（§2 pixel-center formula）
 *   5. 颜色 ramp：base→ember→ash + alpha 淡出（§2 颜色规格，裁决 V2-8）
 *   6. 死粒子剔除（off-screen cull）
 *
 * attribute 编码说明（与 bake.ts VBO 布局 1:1 对应）：
 *   - aPos: u16×2，设备像素索引（WebGL1 无 vertexAttribIPointer，
 *     只能 UNSIGNED_SHORT + normalized=false → GL 不除 65535，直接得设备像素坐标）
 *   - aColor: u8×4，GL_UNSIGNED_BYTE + normalized=true → 自动除 255 → [0,1]
 *     预乘 RGB + 源 alpha
 *   - aMeta: u8×4，GL_UNSIGNED_BYTE + normalized=true → 自动除 255 → [0,1]
 *     .x = t_a/255（需反量化），.y = L_norm/255，.z = seed/255，.w = k/255
 */
export const VERT_SRC = /* glsl */ `
precision highp float;
/* §2 管线：VS 使用 highp float（WebGL 规范强制 VS 支持 highp） */

/* ---- 属性（12B/粒子交错 VBO，bake.ts §2 布局） ---- */
attribute vec2 aPos;     /* u16×2，设备像素索引（non-normalized，UNSIGNED_SHORT） */
attribute vec4 aColor;   /* u8×4 normalized，预乘 RGBA */
attribute vec4 aMeta;    /* u8×4 normalized：t_a/255, L_norm/255, seed/255, k/255 */

/* ---- uniforms ---- */
/* 时钟与时域参数 */
uniform float uT;         /* 当前释放时钟 t_rel（s） */
uniform float uTsweep;    /* 扫掠时长 T_sweep（s） */
uniform float uLmax;      /* 粒子寿命上限 L_max（s） */
uniform float uTglow;     /* 预燃辉光时长 t_glow（s）——§1.4 w_glow 独立渐变量 */

/* 视口 */
uniform vec2 uInvRes;     /* 1/viewport_width_dev, 1/viewport_height_dev */

/* §1.1 风 / 阻参数 */
uniform vec2 uVw;         /* 终端风速 V_w (px/s)，设备像素域（已 ×dpr） */
uniform float uTauD;      /* 风阻弛豫时间 τ_d (s) */

/* §1.2 浮力参数 */
uniform float uGb;        /* 浮力初始加速度 g_b (px/s²)，设备像素域 */
uniform float uTauT;      /* 热衰减时间 τ_T (s) */

/* §1.3 湍流参数 */
uniform float uSigmaV;    /* 湍流 RMS 速度 σ_v (px/s)，设备像素域 */
uniform float uTL;        /* Lagrangian 积分时间 T_L (s) */
uniform float uChiMax;    /* 终态失相干比例 χ_max ∈ [0,1] */
uniform float uTauDec;    /* 失相干时间 τ_dec (s) */
uniform float uEta;       /* 防折叠系数 η */
uniform float uEllL;      /* L 层相关长度 ℓ_L (px)，设备像素域 */
uniform float uSL;        /* L 层采样频率 s_L = 1/ℓ_L */
uniform float uSH;        /* H 层采样频率 s_H = 1/ℓ_H */
uniform vec2 uCL;         /* L 层对流速度 ĉ_L = convection · s_L · V_w */
uniform vec2 uCH;         /* H 层对流速度 ĉ_H = convection · s_H · V_w */

/* §2 颜色（裁决 V2-8，FxTheme 契约） */
uniform vec3 uEmber;      /* ember 辉光色（归一化 RGB） */
uniform vec3 uAsh;        /* ash 灰烬色（归一化 RGB） */

/* ---- varyings → 片元着色器 ---- */
varying vec3 vColor;       /* 预乘 RGB（已乘 alpha） */
varying float vAlpha;      /* alpha 值 */
varying float vUlife;      /* 归一化生命进度 u_life = τ/L ∈ [0,1] */

/* ---- §1.0 值噪声函数库 ---- */
${GLSL_VALUE_NOISE}

/* ---- §1.0 统一核函数 S(τ; λ) ---- */
/**
 * S(τ; λ) ≡ τ − λ·(1 − e^(−τ/λ))（设计文档 §1.0）
 *
 * GLSL 无 expm1，使用原式——fp32 在 τ ≪ λ 时的灾难性相消约 ≤0.001px
 * 误差，设计文档 §1.0 GLSL 注释确认可接受（不需要分支处理）。
 *
 * formulas.ts 同源：S(tau, lambda) = tau + lambda * expm1(-tau/lambda)
 * ≡ tau - lambda * (1.0 - exp(-tau/lambda))（数学恒等）。
 */
float S_kern(float tau, float lam) {
  return tau - lam * (1.0 - exp(-tau / lam));
}

/* ---- 位置哈希（裁决 V2-11：H 层相位 φ 由 aPos 哈希派生，无限熵） ---- */
/**
 * 从像素坐标派生 H 层噪声相位偏移 φ(ξ)（裁决 V2-11）。
 *
 * 原理：u8 seed 只有 256 级——不足以支撑独立抽样前提，但 aPos
 * 组合有 65536² 种——哈希后熵无限充足。
 * 实现：mod-289 置换哈希对两个坐标做级联置换，输出 φ ∈ [0, 2π)。
 */
float posHash(vec2 pos) {
  float h = permute1(mod289f(pos.x));
  h = permute1(mod289f(h + pos.y));
  return h / 289.0 * 6.283185307;  /* φ ∈ [0, 2π) */
}

void main() {
  /* ================================================================== *
   * 步骤 1：属性解码（§2 VBO 布局）
   * ================================================================== */

  /* aPos：u16 non-normalized，GL 直接传入设备像素坐标（整数值浮点表示） */
  vec2 pixPos = aPos;  /* 设备像素索引 (x, y) */

  /* aMeta 解码（u8 normalized = GL 自动 /255）：
   *   .x = t_a_byte / 255.0  →  t_a_byte = aMeta.x * 255.0
   *   t_i = t_a_byte / 254.0 * Tsweep（bake 量化：t_a = round(tNorm * 254)）
   *   .y = L_norm / 255.0 → L = (0.55 + 0.45 * aMeta.y) * Lmax
   *   .z = seed / 255.0（仅用于寿命抖动，H 层相位由 posHash 派生）
   *   .w = k / 255.0 → k = aMeta.w * 255.0（1 或 2） */
  float taByte = aMeta.x * 255.0;                /* 恢复 u8 值 [0, 254] */
  float ti = taByte / 254.0 * uTsweep;           /* 反量化为点火时刻（s） */
  float L = (0.55 + 0.45 * aMeta.y) * uLmax;     /* 粒子寿命（s） */
  float k = aMeta.w * 255.0;                      /* 采样档 k（1 或 2） */

  /* ================================================================== *
   * 步骤 2：局部时间 τ 与死粒子剔除
   * ================================================================== */

  /* τ = max(0, uT − t_i)：粒子点火后的局部时间（§1 总则） */
  float tau = max(0.0, uT - ti);
  /* 归一化生命进度 u_life = τ/L ∈ [0, ∞)——超过 1.0 即死亡 */
  float uLife = tau / L;

  /* 死粒子剔除：τ/L ≥ 1.0（已死）或 uT < t_i − t_glow（辉光前） → off-screen */
  if (uLife >= 1.0 || uT < ti - uTglow) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);  /* NDC 裁剪域外 → GPU 自动剔除 */
    gl_PointSize = 0.0;
    vColor = vec3(0.0);
    vAlpha = 0.0;
    vUlife = 0.0;
    return;
  }

  /* ================================================================== *
   * 步骤 3：闭式位移 Δ = Δ_drag + Δ_buoy + Δ_turb（§1.1–1.3）
   * ================================================================== */

  /* ---- §1.1 风阻渐进位移 Δ_drag = V_w · S(τ; τ_d) ---- */
  float sk_drag = S_kern(tau, uTauD);
  vec2 dDrag = uVw * sk_drag;

  /* ---- §1.2 冷却浮力位移（裁决 V2-1：风阻耦合解） ---- */
  /* C_τ = τ_d·τ_T / (τ_T − τ_d)（双时标耦合系数） */
  float cTau = uTauD * uTauT / (uTauT - uTauD);
  /* Δ_buoy = −g_b · C_τ · [S(τ;τ_d) − S(τ;τ_T)]（y 分量，负=向上） */
  float dBuoy = -uGb * cTau * (sk_drag - S_kern(tau, uTauT));

  /* ---- §1.3 分层冻结湍流 ---- */

  /* Taylor 弥散包络 σ(τ) = σ_v · √(2·T_L · S(τ; T_L))（§1.3 Taylor 1921） */
  float sigma = uSigmaV * sqrt(2.0 * uTL * S_kern(tau, uTL));

  /* 失相干比例 χ(τ) = χ_max · (1 − e^(−τ/τ_dec))（§1.3） */
  float chi_val = uChiMax * (1.0 - exp(-tau / uTauDec));

  /* L 层振幅 A_L = min(σ·√(1−χ), η·ℓ_L)（§1.3 防折叠钳制） */
  float aL = min(sigma * sqrt(1.0 - chi_val), uEta * uEllL);
  /* H 层振幅 A_H = σ · √χ（§1.3 因每粒独立相位豁免防折叠约束） */
  float aH = sigma * sqrt(chi_val);

  /* L 层噪声采样（§1.3：1-octave 值噪声，全局释放时钟 uT，无种子）
   * 采样点 = s_L · pixPos + ĉ_L · uT（冻结场假设——Taylor frozen turbulence） */
  vec2 sampleL = uSL * pixPos + uCL * uT;
  vec3 noiseL = valueNoise2D(sampleL);
  vec2 curlL = curl2D(noiseL);
  /* 归一化 curl 向量（RMS 归一：∇⊥ψ / G_rms；G_rms 近似为 length，防零除） */
  float lenL = length(curlL);
  vec2 nL = (lenL > 0.001) ? curlL / lenL : vec2(0.0);

  /* H 层噪声采样（§1.3：每粒独立相位 φ 由 aPos 哈希派生——裁决 V2-11）
   * φ(ξ) = posHash(pixPos) → 偏移噪声域坐标，使每粒相位独立 */
  float phi = posHash(pixPos);
  vec2 phiOffset = vec2(cos(phi), sin(phi)) * 7.0;  /* 偏移量足够大使采样点去相关 */
  vec2 sampleH = uSH * pixPos + uCH * uT + phiOffset;
  vec3 noiseH = valueNoise2D(sampleH);
  vec2 curlH = curl2D(noiseH);
  float lenH = length(curlH);
  vec2 nH = (lenH > 0.001) ? curlH / lenH : vec2(0.0);

  /* 总湍流位移 Δ_turb = A_L · N̂_L + A_H · N̂_H（§1.3 分层叠加） */
  vec2 dTurb = aL * nL + aH * nH;

  /* ---- 三项叠加（§1 总公式 Δ = Δ_drag + Δ_buoy + Δ_turb） ---- */
  vec2 disp = dDrag + vec2(0.0, dBuoy) + dTurb;

  /* ================================================================== *
   * 步骤 4：像素中心 NDC 映射（§2 pixel-center formula）
   * ================================================================== */
  /* ndc = (pixPos + 0.5 + disp) * uInvRes * 2.0 - 1.0; ndc.y 取反
   * 原理：设备像素 (x,y) 的中心在 (x+0.5, y+0.5)；
   * uInvRes = 1/W_dev, 1/H_dev → 归一化到 [0,1] → ×2−1 到 NDC [-1,1]；
   * y 翻转因 DOM y 向下而 NDC y 向上。
   * 裁决 V2-6：ε=0（无位置微颤），呼吸感由 w_glow 亮度脉动承担。 */
  vec2 ndc = (pixPos + 0.5 + disp) * uInvRes * 2.0 - 1.0;
  ndc.y = -ndc.y;
  gl_Position = vec4(ndc, 0.0, 1.0);

  /* ================================================================== *
   * 步骤 5：点大小（§2 gl_PointSize = 1.15 · k）
   * ================================================================== */
  /* k=1 时 size=1.15（方形覆盖 1 像素 + 0.15 余量保证光栅化规则下覆盖）
   * k=2 时 size=2.30（覆盖 2×2 聚合块）
   * 裁决 V2-6 确认 Phase 0 位置恒在中心，1.15 恰覆盖本像素。 */
  gl_PointSize = 1.15 * k;

  /* ================================================================== *
   * 步骤 6：颜色 ramp（§2 颜色规格，裁决 V2-8）
   * ================================================================== */

  /* w_glow 独立预燃辉光渐变量（§1.4）：
   * w_glow = clamp((uT − (t_i − t_glow)) / t_glow, 0, 1)
   * 注意：τ 在点火前恒为 0，不能用 τ 驱动辉光——审查抓出的缺口。 */
  float wGlow = clamp((uT - (ti - uTglow)) / uTglow, 0.0, 1.0);

  /* base → ember 混合（§2 颜色规格：mix(base, ember, 0.85·w_glow)）
   * 保字形明度结构——混合而非替换（裁决 V2-8） */
  vec3 baseRGB = aColor.rgb;  /* 预乘 RGB（u8 normalized） */
  float baseA = aColor.a;     /* 源 alpha */
  /* 辉光颜色计算：ember 色需要与预乘 RGB 正确混合
   * 预乘空间中：mix(baseRGB, ember * baseA, 0.85 * wGlow) */
  vec3 c = mix(baseRGB, uEmber * baseA, 0.85 * wGlow);

  /* ember → ash 混合（§2：mix(→ash, smoothstep(0.2, 0.55, τ/L))） */
  c = mix(c, uAsh * baseA, smoothstep(0.2, 0.55, uLife));

  /* alpha 曲线（§2：α = α₀ · (1 − smoothstep(0.45, 1, τ/L))） */
  float a = baseA * (1.0 - smoothstep(0.45, 1.0, uLife));

  /* ---- varyings 输出 ---- */
  vColor = c;        /* 预乘 RGB（已与 alpha 耦合） */
  vAlpha = a;        /* alpha */
  vUlife = uLife;    /* 片元着色器需要做方形→软圆盘渐变 */
}
`;

/* ====================================================================== *
 * 粒子片元着色器（precision mediump float —— §2 "mediump 足够"）
 * ====================================================================== */

/**
 * 粒子片元着色器 GLSL 源。
 *
 * 职责（§2 管线 FS）：
 *   1. 方形→软圆盘渐变（τ/L 0~0.15：Phase 0 方形全覆盖，之后渐变为软圆盘）
 *   2. 预乘 alpha 输出 vec4(c·a, a)（与 blendFunc(ONE, ONE_MINUS_SRC_ALPHA) 配套）
 *
 * gl_PointCoord：[0,0]=左上，[1,1]=右下——距中心 (0.5,0.5) 的距离判断是否在圆盘内。
 */
export const FRAG_SRC = /* glsl */ `
precision mediump float;
/* §2：FS 使用 mediump 即足够（颜色/alpha 不需要 highp 精度） */

varying vec3 vColor;    /* 预乘 RGB */
varying float vAlpha;   /* alpha */
varying float vUlife;   /* 归一化生命进度 */

void main() {
  /* 方形→软圆盘渐变（§2 FS 规格）：
   * u_life=0 时 disc_r=0.5——disc=1.0 everywhere（方形全覆盖，Phase 0 像素保真）；
   * u_life>0.15 时 disc_r=0.35——标准软圆盘（smoothstep 羽化边缘）。
   * 物理意义：灰烬从方形像素渐变为圆形粒子。 */
  float d = length(gl_PointCoord - vec2(0.5));
  float discR = mix(0.5, 0.35, smoothstep(0.0, 0.15, vUlife));
  float disc = 1.0 - smoothstep(discR, 0.5, d);

  /* 预乘 alpha 输出（§2：与 blendFunc(ONE, ONE_MINUS_SRC_ALPHA) 配套） */
  gl_FragColor = vec4(vColor * disc, vAlpha * disc);
}
`;

/* ====================================================================== *
 * 底图顶点着色器（全屏 quad，4 顶点 attribute —— WebGL1 无 gl_VertexID）
 * ====================================================================== */

/**
 * 底图顶点着色器 GLSL 源。
 *
 * 职责：把 4 顶点（±1 NDC 四角）画为全屏三角扇/strip，传递 UV 给 FS。
 * WebGL1 没有 gl_VertexID，所以使用 aQuadPos attribute（vec2: NDC 坐标）。
 *
 * UV 映射：NDC [-1,1] → UV [0,1]，y 翻转（NDC y 向上，纹理 y 向下）。
 */
export const BASE_VERT_SRC = /* glsl */ `
precision highp float;

attribute vec2 aQuadPos;   /* 全屏 quad 顶点位置（NDC 坐标，±1） */
varying vec2 vUV;          /* 纹理坐标 [0,1]² */

void main() {
  gl_Position = vec4(aQuadPos, 0.0, 1.0);
  /* NDC → UV：x 方向 (-1,+1)→(0,1)；y 方向翻转 (-1,+1)→(1,0)
   * 因为纹理坐标 (0,0) = 左上，NDC (-1,-1) = 左下 */
  vUV = vec2(aQuadPos.x * 0.5 + 0.5, 1.0 - (aQuadPos.y * 0.5 + 0.5));
}
`;

/* ====================================================================== *
 * 底图片元着色器（裁决 V2-5：底图纹理 + 共享量化擦除）
 * ====================================================================== */

/**
 * 底图片元着色器 GLSL 源。
 *
 * 职责（§2 draw#1）：
 *   1. 采样底图纹理（RGBA8 预乘）和 t_a 纹理（ALPHA 通道存 t_a/255）
 *   2. uT ≥ t_i 的像素执行 discard（擦除——粒子将在 draw#2 替代）
 *   3. 辉光域内的像素混入 ember 色（w_glow 渐变——燃烧前沿辉光在底图上发生）
 *   4. 哨兵像素（t_a=255，非墨水区）始终原样渲染
 *
 * 共享量化互补性（方案 B 的命门——§2）：
 *   底图 FS 使用的 t_a 量化值与粒子 VS 中的 t_a 完全相同（同一 bake 输出），
 *   因此擦除时刻和粒子激活时刻精确同步——构造性消除了 DOM mask 类 bug。
 */
export const BASE_FRAG_SRC = /* glsl */ `
precision mediump float;

varying vec2 vUV;

uniform sampler2D uBaseTex;   /* 底图纹理（RGBA8 预乘） */
uniform sampler2D uTaTex;     /* t_a 量化纹理（ALPHA 通道存 t_a/255） */
uniform float uT;             /* 当前释放时钟 t_rel（s） */
uniform float uTsweep;        /* 扫掠时长 T_sweep（s） */
uniform float uTglow;         /* 预燃辉光时长 t_glow（s） */
uniform vec3 uEmber;          /* ember 辉光色（归一化 RGB） */

void main() {
  /* 采样底图和 t_a 纹理 */
  vec4 baseColor = texture2D(uBaseTex, vUV);
  /* t_a 纹理格式 ALPHA：texture2D 返回 (0,0,0,alpha)
   * alpha = t_a_byte / 255.0 → 恢复 t_a_byte */
  float taByte = texture2D(uTaTex, vUV).a * 255.0;

  /* 哨兵判定（§2）：t_a ≈ 255 的像素是非墨水区，始终原样渲染 */
  /* 使用 254.5 阈值：t_a ∈ [0,254] 是墨水像素，255 是哨兵 */
  if (taByte >= 254.5) {
    /* 非墨水/带外哨兵——原样输出 */
    gl_FragColor = baseColor;
    return;
  }

  /* 反量化点火时刻 t_i = taByte / 254 * Tsweep */
  float ti = taByte / 254.0 * uTsweep;

  /* 擦除判定（§2 draw#1）：uT ≥ t_i → 该像素已被粒子替代 → discard */
  /* 使用 taByte 直接比较：uT 对应的量化值 = uT / uTsweep * 254.0
   * 若 uT / uTsweep * 254.0 ≥ taByte − 0.5 则擦除
   * 0.5 偏移处理 u8 四舍五入——与粒子 VS 的反量化一致 */
  if (uT / uTsweep * 254.0 >= taByte - 0.5) {
    discard;
  }

  /* 辉光域（§1.4 w_glow 独立渐变量）：
   * w_glow = clamp((uT − (t_i − t_glow)) / t_glow, 0, 1)
   * 辉光在点火前 t_glow 时段内渐变混入 ember 色 */
  float wGlow = clamp((uT - (ti - uTglow)) / uTglow, 0.0, 1.0);

  /* ember 辉光混合（§2 颜色规格，裁决 V2-8）：
   * mix(baseColor, ember, 0.85·w_glow)——保字形明度结构
   * 预乘空间：ember 需乘以 baseColor.a 以保持预乘正确性 */
  vec3 c = mix(baseColor.rgb, uEmber * baseColor.a, 0.85 * wGlow);

  gl_FragColor = vec4(c, baseColor.a);
}
`;
