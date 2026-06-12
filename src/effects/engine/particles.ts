/**
 * SoA 粒子池 —— 引擎热路径核心。
 *
 * 设计决策（技术路线 §4.3 / §5 / §14-15）：
 * - SoA（Structure of Arrays）布局：posX/posY/velX… 各自连续 Float32Array，
 *   缓存友好且可整段 bufferSubData 上传 GPU。
 * - 预算语义 = 并发活跃峰值：池容量固定为预算 N；待激活粒子排队（pending），
 *   死亡槽位回收给后续波次 ——"燃烧前沿"下总量可远大于并发。
 * - 积分：半隐式（辛）欧拉 + 指数阻力 v·e^(−c·dt)，任意 dt 无条件稳定；
 *   dt 钳制上限 ≤33ms（切后台回来 rAF 的 dt 可达数秒，未钳位置积分会全员瞬移）。
 *   但指数阻力使用原始 rawDt——衰减是精确解析解，不受积分步长影响，
 *   这保证了即使跳帧，速度也能正确收敛而非"冻结"。
 */

/* ---------- 类型 ---------- */

/** 待激活粒子描述（由采样器产出，已含 delay/life/颜色）。 */
export interface PendingParticle {
  x: number; y: number;          // 初始位置（视口坐标 px）
  delay: number; life: number;   // 激活延迟 / 寿命（秒）
  size: number;                  // 基础点径（px）
  r: number; g: number; b: number; // 基色（采样像素 RGB，emoji 保色 §14-10）
}

/** step() 的物理参数（每帧可变；风场经 sampleWind 注入，避免池依赖风场模块）。 */
export interface StepParams {
  windX: number; windY: number;      // 基础风（px/s）
  curlStrength: number;              // 湍流强度 k_c
  /** 采样风场函数：接收世界坐标 (x,y) 和复用输出对象 out（热路径零 GC） */
  sampleWind: (x: number, y: number, out: { vx: number; vy: number }) => void;
  buoyancy: number;                  // 浮力 g_b（px/s²，向上）
  buoyancyDecay: number;             // 浮力衰减时间常数 τ_T（秒）
  gravity: number;                   // 重力（px/s²，向下）
  drag: number;                      // 阻力系数 c_d（s⁻¹）
}

/* ---------- 常量 ---------- */

/**
 * dt 钳制上限（秒）—— 技术路线 §4.3 红线。
 * 仅用于力积分与位置更新；指数阻力使用原始 dt（解析解不依赖步长）。
 */
const MAX_DT = 0.033;

/* ---------- 粒子池 ---------- */

export class ParticlePool {
  /** 池容量（并发活跃粒子上限） */
  readonly capacity: number;

  /* --- SoA 数据（public 只读访问供渲染器/测试使用；写入只经 step/enqueue） --- */
  readonly posX: Float32Array;   // 位置 X（px）
  readonly posY: Float32Array;   // 位置 Y（px）
  readonly velX: Float32Array;   // 速度 X（px/s）
  readonly velY: Float32Array;   // 速度 Y（px/s）
  readonly age: Float32Array;    // 已存活时间（秒）
  readonly life: Float32Array;   // 总寿命（秒）
  readonly size: Float32Array;   // 基础点径（px）
  readonly color: Float32Array;  // RGB 归一化，每粒子 3 个元素
  readonly seed: Float32Array;   // 每粒子随机种子（湍流强度抖动 ±30% 等）

  /** 槽位是否存活（0 = 空闲，1 = 存活） */
  private readonly slotAlive: Uint8Array;

  /** 按 delay 升序排列的待激活队列 */
  private pending: PendingParticle[] = [];
  /** 待激活队列的队首指针（避免 shift 的 O(n) 开销） */
  private pendingHead = 0;
  /** 本次消散的累计时间（秒） */
  private elapsed = 0;
  /** 当前存活粒子数 */
  private aliveCount = 0;
  /** 累计已激活粒子总数（含已死亡的） */
  private activatedTotal = 0;
  /** 空闲槽位栈（LIFO 回收，pop/push O(1)） */
  private readonly freeSlots: number[] = [];
  /** 风场采样复用对象（热路径零 GC，避免每帧每粒子分配临时对象） */
  private readonly scratch = { vx: 0, vy: 0 };
  /**
   * step() 返回复用对象（修正案 B：零分配修正）。
   * 返回复用对象，调用方须在下一次 step 前读取完毕。
   */
  private readonly stepResult = { alive: 0, activatedTotal: 0 };

  /**
   * @param capacity 池容量——即并发活跃粒子的峰值上限。
   *   所有 SoA 数组以此长度预分配，运行时零扩容。
   */
  constructor(capacity: number) {
    this.capacity = capacity;

    /* 预分配所有 SoA 数组 */
    this.posX = new Float32Array(capacity);
    this.posY = new Float32Array(capacity);
    this.velX = new Float32Array(capacity);
    this.velY = new Float32Array(capacity);
    this.age  = new Float32Array(capacity);
    this.life = new Float32Array(capacity);
    this.size = new Float32Array(capacity);
    this.color = new Float32Array(capacity * 3); // 每粒子 R/G/B 3 个分量
    this.seed = new Float32Array(capacity);
    this.slotAlive = new Uint8Array(capacity);

    /* 初始化空闲槽位栈：倒序 push 使 slot 0 最先被取出（调试友好） */
    for (let i = capacity - 1; i >= 0; i--) {
      this.freeSlots.push(i);
    }
  }

  /**
   * 入队一批待激活粒子（采样完成后一次性调用）。
   * 内部按 delay 升序排列，配合 pendingHead 指针实现 O(1) 逐帧激活。
   */
  enqueue(batch: PendingParticle[]): void {
    this.pending = batch.slice().sort((a, b) => a.delay - b.delay);
    this.pendingHead = 0;
    this.elapsed = 0;
    this.activatedTotal = 0;
  }

  /**
   * 测试钩子：直接注入速度（生产代码不得调用）。
   * 用于测试积分器而不依赖外部力场。
   */
  setVelocityForTest(slot: number, vx: number, vy: number): void {
    this.velX[slot] = vx;
    this.velY[slot] = vy;
  }

  /**
   * 加速收尾（用户轻点 / 提前结束动画）：
   * 压缩所有剩余 delay 与 life，使粒子更快激活并更快消亡。
   * @param factor 压缩比（0~1，越小越快结束）
   */
  accelerate(factor = 0.4): void {
    /* 压缩待激活粒子的 delay */
    for (let i = this.pendingHead; i < this.pending.length; i++) {
      this.pending[i].delay =
        this.elapsed + (this.pending[i].delay - this.elapsed) * factor;
      this.pending[i].life *= factor;
    }
    /* 压缩已存活粒子的剩余寿命 */
    for (let s = 0; s < this.capacity; s++) {
      if (this.slotAlive[s]) {
        this.life[s] = this.age[s] + (this.life[s] - this.age[s]) * factor;
      }
    }
  }

  /**
   * 推进一帧。返回 { alive, activatedTotal } 供引擎判断结束与测试断言。
   *
   * 帧内执行顺序：
   *   1) 时钟推进（elapsed += clampedDt）
   *   2) 死亡回收（age ≥ life → 释放槽位）
   *   3) 激活到期粒子（delay ≤ elapsed 且有空槽）
   *   4) 物理积分（半隐式欧拉 + 指数阻力）
   *
   * dt 分离策略：
   *   - clampedDt = min(rawDt, MAX_DT)：用于力积分、位置更新、年龄推进
   *     → 防止切后台回来的巨大 dt 导致粒子瞬移
   *   - rawDt：仅用于指数阻力 e^(-drag·rawDt)
   *     → 指数衰减是 ODE 的精确解析解 v(t)=v₀·e^(-c·t)，
   *       不受离散步长影响，大 dt 下速度也能正确收敛到 0
   */
  step(
    rawDt: number,
    p: StepParams,
  ): { alive: number; activatedTotal: number } {
    /* 钳制 dt：下限 0（防负），上限 MAX_DT（防瞬移） */
    const dt = Math.min(Math.max(rawDt, 0), MAX_DT);

    /* 1) 时钟推进 */
    this.elapsed += dt;

    /* 2) 死亡回收：age ≥ life 的槽位释放（渲染端此时 u≥1，alpha 已为 0） */
    for (let s = 0; s < this.capacity; s++) {
      if (this.slotAlive[s] && this.age[s] >= this.life[s]) {
        this.slotAlive[s] = 0;
        this.aliveCount--;
        this.freeSlots.push(s);
      }
    }

    /* 3) 激活：delay 到期且有空槽（无空槽则顺延到下一帧——轻微延迟可接受） */
    while (
      this.pendingHead < this.pending.length &&
      this.pending[this.pendingHead].delay <= this.elapsed &&
      this.freeSlots.length > 0
    ) {
      const d = this.pending[this.pendingHead++];
      const s = this.freeSlots.pop()!;
      /* 初始化槽位的全部 SoA 字段 */
      this.posX[s] = d.x;
      this.posY[s] = d.y;
      this.velX[s] = 0;
      this.velY[s] = 0;
      this.age[s] = 0;
      this.life[s] = d.life;
      this.size[s] = d.size;
      /* 颜色：从 [0,255] 整数归一化到 [0,1] 浮点（GPU 友好） */
      this.color[s * 3]     = d.r / 255;
      this.color[s * 3 + 1] = d.g / 255;
      this.color[s * 3 + 2] = d.b / 255;
      /* 确定性伪随机种子（Knuth 乘法散列），用于湍流强度 ±30% 抖动 */
      this.seed[s] = ((s * 2654435761) % 1000) / 1000;
      this.slotAlive[s] = 1;
      this.aliveCount++;
      this.activatedTotal++;
    }

    /* 4) 物理积分（半隐式欧拉 + 指数阻力，技术路线 §4.3） */

    /*
     * dragMul 使用原始 rawDt（非钳制值）：
     *   指数阻力 v(t) = v₀·e^(-c·t) 是 ODE dv/dt = -c·v 的精确解析解，
     *   无论 dt 多大都无条件稳定——不需要小步长保证精度。
     *   这样即使 rawDt 很大（如切后台回来的 5 秒），速度也能
     *   正确衰减到接近 0，而不会"冻结"在切换前的值。
     *
     * 而力积分与位置更新使用钳制后的 dt：
     *   力 F·dt 和位移 v·dt 是线性近似，大 dt 会导致不稳定/瞬移。
     *   钳制到 MAX_DT 保证位移增量不会过大。
     */
    const dragMul = Math.exp(-p.drag * Math.max(rawDt, 0));

    for (let s = 0; s < this.capacity; s++) {
      if (!this.slotAlive[s]) continue;

      /* 推进年龄（使用钳制 dt，与时钟一致） */
      this.age[s] += dt;

      /* 采样风场（湍流 curl noise 等通过 sampleWind 回调注入） */
      p.sampleWind(this.posX[s], this.posY[s], this.scratch);

      /* 每粒子湍流强度抖动 ±30%（避免群体同步感，视觉更自然） */
      const kc = p.curlStrength * (0.7 + 0.6 * this.seed[s]);

      /*
       * 浮力随"冷却"指数衰减；重力恒定 → 先升后落（灰烬叙事 §4.3）。
       * buoyancy > 0 表示向上的力，y 轴正方向朝下，所以取负号。
       * buoyancyDecay 是衰减时间常数 τ_T：age/τ_T 越大浮力越弱。
       */
      const buoy = -p.buoyancy * Math.exp(-this.age[s] / p.buoyancyDecay);

      /*
       * 外力加速度（不含阻力——阻力由指数乘子 dragMul 单独处理）：
       *   - 风 + 湍流卷曲力：additive force，直接加速粒子
       *   - 浮力（buoy）：向上（负 Y），随年龄衰减
       *   - 重力（gravity）：向下（正 Y），恒定
       *
       * 注意：这里不做 (v_target - v) 速度匹配，
       * 因为阻力已经通过 dragMul 独立处理。
       * 风/湍流作为附加力直接叠加。
       */
      const ax = p.windX + this.scratch.vx * kc;
      const ay = p.windY + this.scratch.vy * kc + buoy + p.gravity;

      /* 半隐式欧拉：先更新速度（含力积分 + 指数阻力），再用新速度更新位置 */
      this.velX[s] = (this.velX[s] + ax * dt) * dragMul;
      this.velY[s] = (this.velY[s] + ay * dt) * dragMul;

      this.posX[s] += this.velX[s] * dt;
      this.posY[s] += this.velY[s] * dt;
    }

    /* 返回复用对象（修正案 B），调用方须在下一次 step 前读取完毕 */
    this.stepResult.alive = this.aliveCount;
    this.stepResult.activatedTotal = this.activatedTotal;
    return this.stepResult;
  }

  /**
   * 是否完全结束（无存活也无待激活）→ 引擎据此停 rAF（省电 §5）。
   */
  isFinished(): boolean {
    return this.aliveCount === 0 && this.pendingHead >= this.pending.length;
  }
}
