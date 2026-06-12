/**
 * 消散特效 v2 闭式位移场公式库 —— 数值验证全测。
 *
 * 规格唯一口径：
 *   - 公式与参数：docs/plan/2026-06-13-dissolve-v2-design.md §1（数学）/ §3（参数表）
 *   - 测试规格：docs/plan/2026-06-13-dissolve-v2-implementation-plan.md Task V2-1（8 项断言）
 *
 * 本文件是 TDD 的"先行测试"：所有期望值均来自设计文档的闭式推导与
 * 独立数值验证（v_y 零点 τ*≈2.36s、峰高≈30px、H_max=66px、σ(4s)≈65px），
 * 不是从实现反推的回归快照——实现错了测试必须挂。
 *
 * 【对计划规格第 5 条的一处数学修正（阈值未弱化，见各 it 注释）】
 * 计划写"τ=10·T_L 时 σ≈σ_v·√(2·T_L·τ)（<2%）"，但 Taylor 1921 精确解
 * σ=σ_v·√(2·T_L·S(τ;T_L)) 的长时渐近线是 σ_v·√(2·T_L·(τ−T_L))（S→τ−λ 带相位
 * 滞后 λ，设计文档 §1.0 性质），在 τ=10·T_L 处与无滞后形式 √(2·T_L·τ) 的差
 * 恒为 5.13%>2%——该字面断言对正确实现不可满足。本测试改为：
 *   ① τ=10·T_L 对照真渐近线 σ_v·√(2·T_L·(τ−T_L))，仍取 <2%（实际 2.5e-6）；
 *   ② 加测 τ=100·T_L 对照计划字面形式 σ_v·√(2·T_L·τ)，<2%（实际 0.50%）。
 * 即：相同阈值、相同检查点、数学上成立的渐近形式 + 更远处的字面形式补测。
 */
import { describe, it, expect } from "vitest";
import {
  S,
  DEFAULT_PARAMS,
  dispDrag,
  dispBuoy,
  sigmaTaylor,
  chi,
  ampL,
  maxDisplacement,
  validateParams,
  type V2Params,
} from "@/effects/dissolve-v2/formulas";

/** 相对误差工具：|a−b| / |b|（b 为参照真值/渐近值）。 */
const relErr = (a: number, b: number) => Math.abs(a - b) / Math.abs(b);

/** 默认参数的局部快捷引用（所有测试都以 §3 默认值为基准）。 */
const P = DEFAULT_PARAMS;

/* ------------------------------------------------------------------ */
/* 规格 0（附加）：DEFAULT_PARAMS 必须逐字段等于设计文档 §3 默认值        */
/* ------------------------------------------------------------------ */
describe("§3 参数表：DEFAULT_PARAMS 逐字段对照", () => {
  it("默认值与 §3 参数表完全一致（CSS px 域）", () => {
    expect(P.windX).toBe(40); // V_w,x = 40 px/s
    expect(P.windY).toBe(12); // V_w,y = +12 px/s（y 向下为正）
    expect(P.tauD).toBe(0.5); // τ_d 风阻弛豫时间
    expect(P.gB).toBe(120); // g_b 浮力初始加速度
    expect(P.tauT).toBe(1.1); // τ_T 热衰减时间
    expect(P.sigmaV).toBe(25); // σ_v 湍流 RMS 速度
    expect(P.TL).toBe(1.2); // T_L Lagrangian 积分时间
    expect(P.chiMax).toBe(0.9); // χ_max 终态失相干
    expect(P.tauDec).toBe(1.2); // τ_dec 失相干时间
    expect(P.ellL).toBe(128); // ℓ_L = max(128, 1.5·32) = 128（F=32 基准）
    expect(P.ellH).toBe(4); // ℓ_H 高频层相关长度
    expect(P.eta).toBe(0.1); // η 防折叠系数
    expect(P.convection).toBe(0.7); // ĉ = 0.7·s·V_w 冻结场对流系数
    expect(P.kappaN).toBe(0.2); // κ_n 颗粒噪声权重（标准档）
    expect(P.kappaE).toBe(0.25); // κ_e 边缘偏置权重（标准档）
    expect(P.lambdaE).toBeCloseTo(9.6, 12); // λ_e = clamp(0.3·32, 4, 10) = 9.6
    expect(P.tGlow).toBe(0.3); // t_glow = clamp(0.6·T_char₅₀, 0.12, 0.30) 上限档
  });

  it("派生量与设计文档一致：H_max = g_b·τ_d·τ_T = 66px、σ(4s)≈65px", () => {
    expect(P.gB * P.tauD * P.tauT).toBeCloseTo(66, 9); // §3 g_b 行约束列
    expect(sigmaTaylor(4, P)).toBeGreaterThan(63); // §3 T_L 行"σ(4s)≈65px"
    expect(sigmaTaylor(4, P)).toBeLessThan(67);
  });
});

/* ------------------------------------------------------------------ */
/* 规格 1：统一核函数 S(τ;λ) 的两个渐近极限（设计文档 §1.0）              */
/* ------------------------------------------------------------------ */
describe("§1.0 统一核函数 S(τ;λ) = τ − λ·(1−e^(−τ/λ))", () => {
  it("弹道极限：τ=1e-4·λ 时 S ≈ τ²/(2λ)，相对误差 < 1e-3", () => {
    // 覆盖三个公式组实际用到的 λ：τ_d=0.5、τ_T=1.1、T_L=1.2
    for (const lambda of [P.tauD, P.tauT, P.TL]) {
      const tau = 1e-4 * lambda;
      const ballistic = (tau * tau) / (2 * lambda); // 二阶泰勒展开主项
      expect(relErr(S(tau, lambda), ballistic)).toBeLessThan(1e-3);
    }
  });

  it("线性漂移极限：τ=100·λ 时 S ≈ τ−λ，相对误差 < 1e-6", () => {
    for (const lambda of [P.tauD, P.tauT, P.TL]) {
      const tau = 100 * lambda;
      // 残差 λ·e^(−100) ≈ 1e-44，远低于 1e-6 阈值
      expect(relErr(S(tau, lambda), tau - lambda)).toBeLessThan(1e-6);
    }
  });

  it("附加性质：S(0)=0；dS/dτ = 1−e^(−τ/λ)（数值微分对照）；S 对 λ 单调递减", () => {
    expect(S(0, 1)).toBe(0); // 局部时间起点位移恒为零（Phase 2 激活首帧）
    // dS/dτ 解析式（§1.0）vs 中心差分
    for (const tau of [0.2, 1, 3]) {
      const h = 1e-6;
      const numeric = (S(tau + h, P.tauD) - S(tau - h, P.tauD)) / (2 * h);
      expect(relErr(numeric, 1 - Math.exp(-tau / P.tauD))).toBeLessThan(1e-6);
    }
    // λ 越大相位滞后越大 → S 越小（§1.0"S 对 λ 单调递减"）
    expect(S(2, 0.5)).toBeGreaterThan(S(2, 1.1));
    expect(S(2, 1.1)).toBeGreaterThan(S(2, 1.2));
  });
});

/* ------------------------------------------------------------------ */
/* 规格 2：风阻渐进位移 Δ_drag（设计文档 §1.1）                          */
/* ------------------------------------------------------------------ */
describe("§1.1 风阻渐进位移 Δ_drag(τ) = V_w·S(τ;τ_d)", () => {
  it("弹道起步：τ→0 时 Δ ≈ ½·(V_w/τ_d)·τ²（灰烬从静止被风缓慢带起）", () => {
    const tau = 1e-4 * P.tauD;
    const [dx, dy] = dispDrag(tau, P);
    // x/y 分量分别对照弹道展开，相对误差对齐规格 1 的 1e-3
    expect(relErr(dx, 0.5 * (P.windX / P.tauD) * tau * tau)).toBeLessThan(1e-3);
    expect(relErr(dy, 0.5 * (P.windY / P.tauD) * tau * tau)).toBeLessThan(1e-3);
  });

  it("终端漂移：τ=10s 时 Δ ≈ V_w·(τ−τ_d)（相位滞后 τ_d 的直线漂移）", () => {
    const tau = 10;
    const [dx, dy] = dispDrag(tau, P);
    // 残差 V_w·τ_d·e^(−20)，相对误差 ~1e-10，取 1e-6 阈值
    expect(relErr(dx, P.windX * (tau - P.tauD))).toBeLessThan(1e-6);
    expect(relErr(dy, P.windY * (tau - P.tauD))).toBeLessThan(1e-6);
  });
});

/* ------------------------------------------------------------------ */
/* 规格 3：冷却浮力位移 Δ_buoy —— 风阻耦合解数值验证（设计文档 §1.2，      */
/* 裁决 V2-1：v1 的非耦合式参数窗口为空集，被否决，禁止实现）              */
/* ------------------------------------------------------------------ */
describe("§1.2 风阻耦合浮力 Δ_buoy = −g_b·C_τ·[S(τ;τ_d)−S(τ;τ_T)]", () => {
  /** 总位移 y 分量：风阻 y 分量 + 浮力（屏幕坐标 y 向下为正，负=向上）。 */
  const yTotal = (tau: number) => dispDrag(tau, P)[1] + dispBuoy(tau, P);
  /** v_y(τ)：总位移 y 分量的中心差分数值微分（计划规格 3 指定方法）。 */
  const vY = (tau: number) => (yTotal(tau + 1e-5) - yTotal(tau - 1e-5)) / 2e-5;

  it("先升后落：v_y 先负（上升）后正（下落），且符号仅翻转一次", () => {
    expect(vY(0.5)).toBeLessThan(0); // 早期：浮力主导，向上
    expect(vY(5)).toBeGreaterThan(0); // 后期：浮力冷却殆尽，风的 +y 分量主导
    // 扫描 [0.01, 6]s 统计符号翻转次数——必须恰好一次（单峰轨迹）
    let flips = 0;
    let prev = vY(0.01);
    for (let tau = 0.02; tau <= 6; tau += 0.01) {
      const v = vY(tau);
      if (prev < 0 && v >= 0) flips++;
      if (prev >= 0 && v < 0) flips++;
      prev = v;
    }
    expect(flips).toBe(1);
  });

  it("峰值时刻 τ* ∈ [2.0, 2.8]s、峰高 ∈ [25, 35]px（独立数值验证 τ*≈2.36s、≈30px）", () => {
    // 细网格扫描找 v_y 的负→正过零点（即 y 的最高点）
    let tauStar = NaN;
    let prev = vY(0.001);
    for (let tau = 0.002; tau <= 6; tau += 0.001) {
      const v = vY(tau);
      if (prev < 0 && v >= 0) {
        tauStar = tau;
        break;
      }
      prev = v;
    }
    expect(tauStar).toBeGreaterThanOrEqual(2.0);
    expect(tauStar).toBeLessThanOrEqual(2.8);
    // 峰高 = 最高点的抬升量（y 向下为正，故取 −y）
    const peakLift = -yTotal(tauStar);
    expect(peakLift).toBeGreaterThanOrEqual(25);
    expect(peakLift).toBeLessThanOrEqual(35);
  });

  it("总抬升 τ→∞ 趋于 −g_b·τ_d·τ_T = −66px（相对误差 < 1%）", () => {
    const hMax = -P.gB * P.tauD * P.tauT; // 设计文档 §1.2 H_max 的负值（向上）
    expect(relErr(dispBuoy(100, P), hMax)).toBeLessThan(0.01);
    // 附加：收敛是单调逼近（|残差| 随 τ 递减），确认不是巧合性穿越
    const r = (tau: number) => Math.abs(dispBuoy(tau, P) - hMax);
    expect(r(5)).toBeGreaterThan(r(10));
    expect(r(10)).toBeGreaterThan(r(20));
  });

  it("附加：符号约定——括号 [S(τ;τ_d)−S(τ;τ_T)] 恒正（τ_d<τ_T），Δ_buoy 恒负=全程向上贡献", () => {
    for (const tau of [0.1, 0.5, 1, 2, 4, 8]) {
      expect(S(tau, P.tauD) - S(tau, P.tauT)).toBeGreaterThan(0);
      expect(dispBuoy(tau, P)).toBeLessThan(0);
    }
    // 起点零位移（取绝对值：IEEE 下 −g_b·C_τ·0 = −0，数学上与 0 等同）
    expect(Math.abs(dispBuoy(0, P))).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* 规格 4：参数校验 validateParams（设计文档 §1.2 / §3 约束列）           */
/* ------------------------------------------------------------------ */
describe("参数校验 validateParams（不依赖 T_sweep 的全部约束）", () => {
  it("DEFAULT_PARAMS 通过全部校验（违例数组为空）", () => {
    expect(validateParams(P)).toEqual([]);
  });

  it("先升后落条件 0 < V_w,y < g_b·τ_d 在默认参数下成立", () => {
    expect(P.windY).toBeGreaterThan(0);
    expect(P.windY).toBeLessThan(P.gB * P.tauD); // 12 < 60
  });

  it("违反 0 < V_w,y < g_b·τ_d 时报告违例", () => {
    // V_w,y = 0：永不下落（违反"后落"）
    expect(validateParams({ ...P, windY: 0 }).length).toBeGreaterThan(0);
    // V_w,y = g_b·τ_d（边界取等不允许，须严格小于）
    expect(validateParams({ ...P, windY: P.gB * P.tauD }).length).toBeGreaterThan(0);
    // V_w,y 合法范围内不报此违例
    expect(validateParams({ ...P, windY: 30 })).toEqual([]);
  });

  it("|τ_T − τ_d| ≥ 0.1s（C_τ 防退化守卫，设计文档 §1.2）", () => {
    expect(Math.abs(P.tauT - P.tauD)).toBeGreaterThanOrEqual(0.1);
    // 间距 0.08 < 0.1 → 违例（C_τ = τ_d·τ_T/(τ_T−τ_d) 趋于发散）
    expect(validateParams({ ...P, tauT: 0.58 }).length).toBeGreaterThan(0);
    // 恰好 0.1 → 合法（取等允许）
    expect(validateParams({ ...P, tauT: 0.6 })).toEqual([]);
  });

  it("附加：时间常数必须为正；σ_v/|V_w| ≤ 0.6（§3 风格化上限）", () => {
    expect(validateParams({ ...P, tauD: 0 }).length).toBeGreaterThan(0);
    expect(validateParams({ ...P, tauT: -1 }).length).toBeGreaterThan(0);
    expect(validateParams({ ...P, TL: 0 }).length).toBeGreaterThan(0);
    expect(validateParams({ ...P, tauDec: 0 }).length).toBeGreaterThan(0);
    // 默认 σ_v/|V_w| = 25/√(40²+12²) ≈ 0.5986 ≤ 0.6 通过；σ_v=30 → 0.718 违例
    expect(validateParams({ ...P, sigmaV: 30 }).length).toBeGreaterThan(0);
  });
});

/* ------------------------------------------------------------------ */
/* 规格 5：Taylor 弥散包络 σ(τ) 两极限（设计文档 §1.3，Taylor 1921 精确解） */
/* ------------------------------------------------------------------ */
describe("§1.3 Taylor 弥散包络 σ(τ) = σ_v·√(2·T_L·S(τ;T_L))", () => {
  it("短时弹道极限：τ≪T_L 时 σ ≈ σ_v·τ（相对误差 < 2%）", () => {
    // τ=0.01·T_L（实际误差 0.17%）与 τ=0.1·T_L（实际误差 1.64%）双点验证
    for (const frac of [0.01, 0.1]) {
      const tau = frac * P.TL;
      expect(relErr(sigmaTaylor(tau, P), P.sigmaV * tau)).toBeLessThan(0.02);
    }
  });

  it("长时扩散极限：τ=10·T_L 时 σ ≈ σ_v·√(2·T_L·(τ−T_L))（相对误差 < 2%）", () => {
    // 【对计划字面规格的数学修正，详见文件头注释】Taylor 精确解的真渐近线
    // 带相位滞后 T_L（S→τ−λ，§1.0）；无滞后形式在 τ=10·T_L 处恒差 5.13%，
    // 对正确实现不可满足。此处用真渐近线、保持原阈值与原检查点。
    const tau = 10 * P.TL;
    const asymptote = P.sigmaV * Math.sqrt(2 * P.TL * (tau - P.TL));
    expect(relErr(sigmaTaylor(tau, P), asymptote)).toBeLessThan(0.02);
  });

  it("补测：τ=100·T_L 时计划字面形式 σ ≈ σ_v·√(2·T_L·τ) 收敛（相对误差 < 2%）", () => {
    // 无滞后形式的误差 ~T_L/(2τ)：τ=100·T_L 处实际 0.50% < 2%
    const tau = 100 * P.TL;
    expect(relErr(sigmaTaylor(tau, P), P.sigmaV * Math.sqrt(2 * P.TL * tau))).toBeLessThan(0.02);
  });

  it("附加：σ(0)=0 且 σ 单调递增（弥散不可逆）", () => {
    expect(sigmaTaylor(0, P)).toBe(0);
    let prev = 0;
    for (let tau = 0.1; tau <= 8; tau += 0.1) {
      const s = sigmaTaylor(tau, P);
      expect(s).toBeGreaterThan(prev);
      prev = s;
    }
  });
});

/* ------------------------------------------------------------------ */
/* 规格 6：失相干比例 χ(τ)（设计文档 §1.3，Richardson 标度的单旋钮）       */
/* ------------------------------------------------------------------ */
describe("§1.3 失相干比例 χ(τ) = χ_max·(1−e^(−τ/τ_dec))", () => {
  it("早期线性：χ(0.1·τ_dec) ≈ χ_max·0.1（相对误差 < 5%）", () => {
    // 实际误差 (1−e^(−0.1))/0.1 − 1 ≈ −4.84%，恰在 5% 阈值内
    expect(relErr(chi(0.1 * P.tauDec, P), P.chiMax * 0.1)).toBeLessThan(0.05);
  });

  it("终态饱和：χ(∞) → χ_max（残余字形相干度 1−χ_max = 0.1）", () => {
    expect(chi(100 * P.tauDec, P)).toBeCloseTo(P.chiMax, 9);
    // χ 单调递增且始终 < χ_max（指数饱和不过冲）
    let prev = -1;
    for (const tau of [0, 0.3, 0.6, 1.2, 2.4, 4.8, 9.6]) {
      const c = chi(tau, P);
      expect(c).toBeGreaterThan(prev);
      expect(c).toBeLessThanOrEqual(P.chiMax);
      prev = c;
    }
    expect(chi(0, P)).toBe(0); // 点火瞬间整字完全相干
  });
});

/* ------------------------------------------------------------------ */
/* 规格 7：L 层振幅钳制 A_L（设计文档 §1.3 防折叠/防聚束约束）             */
/* ------------------------------------------------------------------ */
describe("§1.3 L 层振幅 A_L(τ) = min(σ(τ)·√(1−χ(τ)), η·ℓ_L)", () => {
  it("钳制生效：σ√(1−χ) > η·ℓ_L 时 ampL 恰返回 η·ℓ_L = 12.8", () => {
    const cap = P.eta * P.ellL; // 0.10 × 128 = 12.8（防折叠工程钳制）
    // 独立验证：τ=1s 时 σ√(1−χ) ≈ 15.39 > 12.8（必触发钳制）
    for (const tau of [1, 2, 4]) {
      const raw = sigmaTaylor(tau, P) * Math.sqrt(1 - chi(tau, P));
      expect(raw).toBeGreaterThan(cap); // 前提确认：确实越界
      expect(ampL(tau, P)).toBe(cap); // 恰好钳到 η·ℓ_L（严格相等）
    }
  });

  it("未钳制区：σ√(1−χ) < η·ℓ_L 时 ampL 原样返回（早期整字相干摆动幅度）", () => {
    // 独立验证：τ=0.3s 时 σ√(1−χ) ≈ 6.44 < 12.8
    for (const tau of [0.1, 0.3, 0.5]) {
      const raw = sigmaTaylor(tau, P) * Math.sqrt(1 - chi(tau, P));
      expect(raw).toBeLessThan(P.eta * P.ellL);
      expect(ampL(tau, P)).toBeCloseTo(raw, 12);
    }
  });
});

/* ------------------------------------------------------------------ */
/* 规格 8：烘焙带位移上界 maxDisplacement（设计文档 §2"无魔法数"要求）     */
/* ------------------------------------------------------------------ */
describe("§2 烘焙带上界 ‖Δ‖_max = |V_w|·L_max + g_b·τ_d·τ_T + σ_v·√(2·T_L·L_max)", () => {
  it("公式直接对照（多组 L_max，由参数推导、无魔法数）", () => {
    for (const Lmax of [2.0, 3.0, 4.5]) {
      const expected =
        Math.hypot(P.windX, P.windY) * Lmax + // 风漂移上界（|Δ_drag| ≤ |V_w|·τ）
        P.gB * P.tauD * P.tauT + // 浮力抬升上界 H_max（§1.2）
        P.sigmaV * Math.sqrt(2 * P.TL * Lmax); // 湍流弥散上界（σ 的无滞后渐近 ≥ σ(τ)）
      expect(maxDisplacement(P, Lmax)).toBeCloseTo(expected, 10);
    }
  });

  it("附加：确为上界——任意 τ ≤ L_max 时各分量位移之和不超过 ‖Δ‖_max", () => {
    const Lmax = 4.5;
    const bound = maxDisplacement(P, Lmax);
    for (let tau = 0; tau <= Lmax; tau += 0.05) {
      const [dx, dy] = dispDrag(tau, P);
      const total = Math.hypot(dx, dy) + Math.abs(dispBuoy(tau, P)) + sigmaTaylor(tau, P);
      expect(total).toBeLessThanOrEqual(bound + 1e-9);
    }
  });
});
