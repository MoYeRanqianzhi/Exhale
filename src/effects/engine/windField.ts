/**
 * curl noise 风场（Bridson 2007《Curl-Noise for Procedural Fluid Flow》）。
 *
 * 数学：取标量势 ψ(x,y,t)（多八度 simplex），速度场 v = (∂ψ/∂y, −∂ψ/∂x)。
 * 混合偏导相等 ⇒ div v ≡ 0（无散度 = 不可压缩流 = 粒子不聚团不发散），
 * 这是它优于"直接拿 noise 当速度"的原因——流线天然呈烟/风回旋质感。
 *
 * 成本（裁决 §14-14）：逐粒子求 curl 是 8–12 次 simplex/粒/帧，40k 粒子会撑爆
 * 帧预算。因此每帧只在【粗网格】（单元 ~24px）上求 curl 并缓存（典型 ≤2400 点，
 * <1ms），粒子做双线性插值——成本与粒子数解耦。风场是低频场，插值视觉无损。
 */

export type Noise3D = (x: number, y: number, z: number) => number;

/** 风场参数（量纲：baseFreq px⁻¹ 控制涡旋大小；timeScale s⁻¹ 控制场演化速度）。 */
export interface CurlParams {
  baseFreq: number;   // ≈0.002–0.005，越小涡越大越柔（技术路线 §4.3）
  octaves: number;    // 2–3，高频八度给灰烬细碎抖动
  eps: number;        // 中心差分步长 px，≈1–3
  time: number;       // 当前时间 s
  timeScale: number;  // ≈0.1–0.3
}

/** 多八度标量势 ψ：ψ = Σ 0.5^k · noise(2^k·f·x, 2^k·f·y, t·τ)。 */
function psi(noise: Noise3D, x: number, y: number, p: CurlParams): number {
  let sum = 0, amp = 1, freq = p.baseFreq;
  for (let k = 0; k < p.octaves; k++) {
    sum += amp * noise(x * freq, y * freq, p.time * p.timeScale);
    amp *= 0.5; freq *= 2;
  }
  return sum;
}

/** 在任意点直接求 curl（中心差分）。仅用于建网格与单测——禁止逐粒子调用！ */
export function evalCurl(noise: Noise3D, x: number, y: number, p: CurlParams): { vx: number; vy: number } {
  const e = p.eps;
  const dpdy = (psi(noise, x, y + e, p) - psi(noise, x, y - e, p)) / (2 * e);
  const dpdx = (psi(noise, x + e, y, p) - psi(noise, x - e, y, p)) / (2 * e);
  return { vx: dpdy, vy: -dpdx }; // v = (∂ψ/∂y, −∂ψ/∂x)
}

/** 粗网格缓存：cols×rows 个格点上的 (vx, vy)。 */
export interface CurlGrid {
  x0: number; y0: number;      // 网格世界坐标原点
  cellSize: number;
  cols: number; rows: number;  // 格点数（含边界，= 单元数+1）
  vx: Float32Array; vy: Float32Array;
}

/** 每帧调用：在覆盖活跃粒子包围盒的粗网格上求 curl 并缓存。 */
export function buildCurlGrid(
  noise: Noise3D,
  opts: { x0: number; y0: number; width: number; height: number; cellSize: number } & CurlParams,
): CurlGrid {
  const cols = Math.ceil(opts.width / opts.cellSize) + 1;
  const rows = Math.ceil(opts.height / opts.cellSize) + 1;
  const vx = new Float32Array(cols * rows), vy = new Float32Array(cols * rows);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const v = evalCurl(noise, opts.x0 + c * opts.cellSize, opts.y0 + r * opts.cellSize, opts);
      const i = r * cols + c;
      vx[i] = v.vx; vy[i] = v.vy;
    }
  }
  return { x0: opts.x0, y0: opts.y0, cellSize: opts.cellSize, cols, rows, vx, vy };
}

/**
 * 双线性插值采样（写入 out 避免每粒子分配对象——热路径零 GC）。
 * 越界坐标钳制到边缘格（粒子飘出包围盒时风场取边缘值，安全且视觉无感）。
 */
export function sampleCurl(g: CurlGrid, x: number, y: number, out: { vx: number; vy: number }): void {
  const fx = Math.min(Math.max((x - g.x0) / g.cellSize, 0), g.cols - 1.001);
  const fy = Math.min(Math.max((y - g.y0) / g.cellSize, 0), g.rows - 1.001);
  const c0 = fx | 0, r0 = fy | 0;
  const tx = fx - c0, ty = fy - r0;
  const i00 = r0 * g.cols + c0, i10 = i00 + 1, i01 = i00 + g.cols, i11 = i01 + 1;
  const a = 1 - tx, b = 1 - ty;
  out.vx = (g.vx[i00] * a + g.vx[i10] * tx) * b + (g.vx[i01] * a + g.vx[i11] * tx) * ty;
  out.vy = (g.vy[i00] * a + g.vy[i10] * tx) * b + (g.vy[i01] * a + g.vy[i11] * tx) * ty;
}
