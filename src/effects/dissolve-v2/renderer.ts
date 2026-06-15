/**
 * 消散特效 v2 —— WebGL 双 draw 渲染器（底图纹理擦除 + 粒子闭式位移）。
 *
 * 唯一规格口径：docs/plan/2026-06-13-dissolve-v2-design.md
 *   - §2 渲染管线（双 draw / 像素中心映射 / canvas 设备像素钉死 / 预乘混合 /
 *     ALIASED_POINT_SIZE_RANGE 断言 / CPU 二分 [begin,end)）
 *   - §3 参数表（uniform 定义）
 *   - §6 裁决 V2-5（底图+擦除）/ V2-9（并发=1，GL 资源单套复用）
 *
 * 职责：
 *   - 管理 WebGL 上下文、shader 程序、缓冲区、纹理等 GL 资源
 *   - uploadBake()：接收 bake.ts 输出，上传 VBO + 底图纹理 + t_a 纹理
 *   - draw(uT)：每帧仅更新 1 个 uniform 时钟 + 2 个 draw call + CPU 二分
 *   - resize()：canvas 设备像素钉死（§2）
 *   - destroy()：释放全部 GL 资源
 *
 * 性能预算（§0）：300k 粒子 < 桌面核显 1% ALU；每帧 < 0.1ms CPU。
 *
 * WebGL 兼容性：WebGL2 优先，WebGL1 自动回退（GLSL ES 1.0 语法）。
 */

import { VERT_SRC, FRAG_SRC, BASE_VERT_SRC, BASE_FRAG_SRC } from "./shaders";
import type { BakeResult } from "./bake";
import type { V2Params } from "./formulas";

/* ====================================================================== *
 * 类型定义
 * ====================================================================== */

/**
 * v2 渲染器公共接口。
 *
 * 生命周期：createV2Renderer() → uploadBake() → [draw() 每帧] → destroy()
 * resize() 在窗口尺寸变化时调用（engine.ts 绑 ResizeObserver）。
 * isContextLost() 在 draw 前检查（引擎据此走降级路径——§4 裁决 V2-10）。
 */
export interface V2Renderer {
  /**
   * 上传烘焙结果和底图到 GPU。
   *
   * @param result    bake.ts 输出（VBO + taBitmap + prefix 表）
   * @param baseImage 光栅化底图（RGBA8 预乘——engine.ts 从 rasterize 获取）
   * @param params    当前参数集（已 ×dpr 缩放到设备像素域）
   * @param Tsweep    扫掠时长（s），来自 timing.ts
   * @param Lmax      粒子寿命上限（s），来自 timing.ts
   */
  uploadBake(
    result: BakeResult,
    baseImage: ImageData,
    params: V2Params,
    Tsweep: number,
    Lmax: number,
  ): void;

  /**
   * 每帧绘制：更新 uT uniform → draw#1 底图 → CPU 二分 → draw#2 粒子。
   *
   * @param uT 当前释放时钟 t_rel（s），engine.ts 的双精度时钟
   */
  draw(uT: number): void;

  /** 窗口 resize 时重新钉死 canvas 设备像素并更新视口。 */
  resize(): void;

  /** WebGL 上下文是否已丢失（引擎据此跳过绘制、走降级路径）。 */
  isContextLost(): boolean;

  /** 释放全部 GL 资源（buffers/textures/programs）。 */
  destroy(): void;
}

/* ====================================================================== *
 * 内部常量
 * ====================================================================== */

/**
 * VBO 每粒子字节数（§2 布局：aPos u16×2 + aColor u8×4 + aMeta u8×4 = 12B）。
 * 与 bake.ts 的 BYTES_PER_PARTICLE 保持一致。
 */
const BYTES_PER_PARTICLE = 12;

/**
 * 全屏 quad 顶点数据（2 个三角形组成矩形，TRIANGLE_STRIP 顺序）。
 * NDC 坐标：左下(−1,−1)、右下(+1,−1)、左上(−1,+1)、右上(+1,+1)。
 * WebGL1 无 gl_VertexID——必须用 attribute 传入顶点坐标。
 */
const QUAD_VERTICES = new Float32Array([
  -1, -1,   /* 左下 */
  +1, -1,   /* 右下 */
  -1, +1,   /* 左上 */
  +1, +1,   /* 右上 */
]);

/* ====================================================================== *
 * 内部辅助
 * ====================================================================== */

/**
 * 编译单个 GLSL shader（顶点或片元）。
 * 编译失败抛错带日志——开发期可见，生产由调用方捕获降级。
 */
function compileShader(
  gl: WebGLRenderingContext,
  type: number,
  source: string,
): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error("createShader 失败");
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? "(无日志)";
    gl.deleteShader(shader);
    throw new Error(`GLSL 编译失败: ${log}`);
  }
  return shader;
}

/**
 * 链接 shader 程序（顶点 + 片元）。
 * 链接失败抛错带日志。
 */
function linkProgram(
  gl: WebGLRenderingContext,
  vs: WebGLShader,
  fs: WebGLShader,
): WebGLProgram {
  const prog = gl.createProgram();
  if (!prog) throw new Error("createProgram 失败");
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) ?? "(无日志)";
    gl.deleteProgram(prog);
    throw new Error(`Program 链接失败: ${log}`);
  }
  return prog;
}

/**
 * CPU 二分查找：在 prefix 表中找到 uT 对应的活跃粒子范围 [begin, end)。
 *
 * prefix[b] = t_a ≤ b 的粒子数（累积前缀计数表）。
 * 活跃粒子条件：已点火（t_a ≤ 当前量化桶）且未死亡。
 * 由于 VBO 按 t_a 升序排列，活跃范围是连续的 [begin, end)。
 *
 * begin = 第一个 t_a 满足 t_i ≥ uT - Lmax 的桶的起始（最早可能存活的粒子）
 * end = prefix[当前量化桶]（最后一个已点火的粒子之后）
 *
 * @param prefix   256 桶前缀计数表
 * @param uT       当前时钟（s）
 * @param Tsweep   扫掠时长（s）
 * @param Lmax     粒子寿命上限（s）
 * @param tGlow    预燃辉光时长（s）——辉光前的粒子也需要激活
 * @param count    粒子总数
 * @returns [begin, end) 索引对
 */
function computeActiveRange(
  prefix: Uint32Array,
  uT: number,
  Tsweep: number,
  Lmax: number,
  tGlow: number,
  count: number,
): [number, number] {
  if (count === 0) return [0, 0];

  /* 当前时钟对应的最大量化桶：uT 时刻之前的所有粒子都已点火 */
  /* t_a = round(t_i / Tsweep * 254)，所以 uT 对应桶 = floor(uT / Tsweep * 254) + 0.5 向上取 */
  const endBucket = Math.min(254, Math.floor(uT / Tsweep * 254 + 0.5));
  /* end = prefix[endBucket]（endBucket < 0 表示尚无粒子点火） */
  const end = endBucket < 0 ? 0 : prefix[endBucket];

  /* 最早可能存活（或正在辉光）的粒子的点火时刻：
   * t_i_min = uT − Lmax − tGlow（τ = uT - t_i ≤ Lmax 且辉光前 tGlow 也要显示）
   * 对应桶 = floor(t_i_min / Tsweep * 254) */
  const tMin = uT - Lmax;
  const beginBucket = Math.max(0, Math.floor(tMin / Tsweep * 254));
  /* begin = prefix[beginBucket - 1]（beginBucket = 0 时 begin = 0） */
  const begin = beginBucket <= 0 ? 0 : prefix[beginBucket - 1];

  /* 安全边界：不越界 */
  return [
    Math.max(0, Math.min(begin, count)),
    Math.max(0, Math.min(end, count)),
  ];
}

/* ====================================================================== *
 * 工厂函数
 * ====================================================================== */

/**
 * 创建 v2 渲染器。
 *
 * @param canvas       目标 canvas 元素（全屏 overlay，CSS position:fixed 原点 (0,0)）
 * @param maxParticles 粒子容量上限（桌面 300k / 移动 100k）
 * @returns V2Renderer 实例，或 null（WebGL 完全不可用——调用方走淡出降级路径）
 *
 * 初始化步骤：
 *   1. 获取 WebGL 上下文（WebGL2 优先、WebGL1 回退）
 *   2. ALIASED_POINT_SIZE_RANGE 断言（§2：max ≥ 5 警告）
 *   3. 编译链接粒子程序 + 底图程序
 *   4. 设置混合模式 (ONE, ONE_MINUS_SRC_ALPHA)（§2：预乘 alpha 普通混合）
 *   5. 创建全屏 quad VBO（底图用）
 *   6. canvas 设备像素钉死
 */
export function createV2Renderer(
  canvas: HTMLCanvasElement,
  maxParticles: number,
): V2Renderer | null {
  /* ================================================================== *
   * 步骤 1：获取 WebGL 上下文（§2 管线要求）
   * ================================================================== */

  /* 上下文属性（§2 硬约束）：
   * antialias:false（像素保真硬约束）
   * alpha:true、premultipliedAlpha:true（预乘 alpha 输出）
   * preserveDrawingBuffer:false（性能——每帧重绘） */
  const attrs: WebGLContextAttributes = {
    alpha: true,
    premultipliedAlpha: true,
    antialias: false,           /* §2 硬约束：保真 */
    depth: false,               /* 2D 渲染不需要深度缓冲 */
    stencil: false,             /* 不需要模板缓冲 */
    preserveDrawingBuffer: false,
    powerPreference: "high-performance",
  };

  /* WebGL2 优先，回退 WebGL1（§2 "webgl2 || webgl"） */
  const gl = (
    canvas.getContext("webgl2", attrs) ??
    canvas.getContext("webgl", attrs)
  ) as WebGLRenderingContext | WebGL2RenderingContext | null;
  if (!gl) return null;  /* WebGL 完全不可用——调用方走淡出降级（裁决 V2-10） */

  /* ================================================================== *
   * 步骤 2：ALIASED_POINT_SIZE_RANGE 断言（§2）
   * ================================================================== */

  /* 查询 GL 实现支持的点大小范围——粒子渲染依赖 gl_PointSize */
  const pointSizeRange = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE) as Float32Array;
  if (pointSizeRange[1] < 5) {
    /* max < 5：k=2 时 gl_PointSize=2.3 仍可工作，但 warn 表示降级风险 */
    console.warn(
      `[dissolve-v2] ALIASED_POINT_SIZE_RANGE max = ${pointSizeRange[1]}（推荐 ≥ 5）`,
    );
  }

  /* ================================================================== *
   * 步骤 3：编译链接 shader 程序
   * ================================================================== */

  /* 粒子程序（VERT_SRC + FRAG_SRC） */
  const particleVS = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
  const particleFS = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
  const particleProg = linkProgram(gl, particleVS, particleFS);

  /* 底图程序（BASE_VERT_SRC + BASE_FRAG_SRC） */
  const baseVS = compileShader(gl, gl.VERTEX_SHADER, BASE_VERT_SRC);
  const baseFS = compileShader(gl, gl.FRAGMENT_SHADER, BASE_FRAG_SRC);
  const baseProg = linkProgram(gl, baseVS, baseFS);

  /* ---- 粒子程序 attribute/uniform 位置 ---- */
  const pLoc = {
    aPos:     gl.getAttribLocation(particleProg, "aPos"),
    aColor:   gl.getAttribLocation(particleProg, "aColor"),
    aMeta:    gl.getAttribLocation(particleProg, "aMeta"),
    uT:       gl.getUniformLocation(particleProg, "uT"),
    uTsweep:  gl.getUniformLocation(particleProg, "uTsweep"),
    uLmax:    gl.getUniformLocation(particleProg, "uLmax"),
    uTglow:   gl.getUniformLocation(particleProg, "uTglow"),
    uInvRes:  gl.getUniformLocation(particleProg, "uInvRes"),
    uVw:      gl.getUniformLocation(particleProg, "uVw"),
    uTauD:    gl.getUniformLocation(particleProg, "uTauD"),
    uGb:      gl.getUniformLocation(particleProg, "uGb"),
    uTauT:    gl.getUniformLocation(particleProg, "uTauT"),
    uSigmaV:  gl.getUniformLocation(particleProg, "uSigmaV"),
    uTL:      gl.getUniformLocation(particleProg, "uTL"),
    uChiMax:  gl.getUniformLocation(particleProg, "uChiMax"),
    uTauDec:  gl.getUniformLocation(particleProg, "uTauDec"),
    uEta:     gl.getUniformLocation(particleProg, "uEta"),
    uEllL:    gl.getUniformLocation(particleProg, "uEllL"),
    uSL:      gl.getUniformLocation(particleProg, "uSL"),
    uSH:      gl.getUniformLocation(particleProg, "uSH"),
    uCL:      gl.getUniformLocation(particleProg, "uCL"),
    uCH:      gl.getUniformLocation(particleProg, "uCH"),
    uEmber:   gl.getUniformLocation(particleProg, "uEmber"),
    uAsh:     gl.getUniformLocation(particleProg, "uAsh"),
  };

  /* ---- 底图程序 attribute/uniform 位置 ---- */
  const bLoc = {
    aQuadPos:  gl.getAttribLocation(baseProg, "aQuadPos"),
    uBaseTex:  gl.getUniformLocation(baseProg, "uBaseTex"),
    uTaTex:    gl.getUniformLocation(baseProg, "uTaTex"),
    uT:        gl.getUniformLocation(baseProg, "uT"),
    uTsweep:   gl.getUniformLocation(baseProg, "uTsweep"),
    uTglow:    gl.getUniformLocation(baseProg, "uTglow"),
    uEmber:    gl.getUniformLocation(baseProg, "uEmber"),
  };

  /* ================================================================== *
   * 步骤 4：混合模式（§2 预乘 alpha 普通混合——禁加色）
   * ================================================================== */

  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  /* ================================================================== *
   * 步骤 5：全屏 quad VBO（底图用）
   * ================================================================== */

  const quadVBO = gl.createBuffer()!;
  gl.bindBuffer(gl.ARRAY_BUFFER, quadVBO);
  gl.bufferData(gl.ARRAY_BUFFER, QUAD_VERTICES, gl.STATIC_DRAW);

  /* ================================================================== *
   * 步骤 6：粒子 VBO（预分配容量，uploadBake 时填充数据）
   * ================================================================== */

  const particleVBO = gl.createBuffer()!;
  gl.bindBuffer(gl.ARRAY_BUFFER, particleVBO);
  gl.bufferData(gl.ARRAY_BUFFER, maxParticles * BYTES_PER_PARTICLE, gl.STATIC_DRAW);

  /* ================================================================== *
   * 纹理占位（uploadBake 时创建/更新）
   * ================================================================== */

  let baseTex: WebGLTexture | null = null;   /* 底图 RGBA8 纹理 */
  let taTex: WebGLTexture | null = null;     /* t_a ALPHA 纹理 */

  /* ================================================================== *
   * 状态：uploadBake 后的运行时数据
   * ================================================================== */

  let uploaded = false;       /* 是否已上传过烘焙数据 */
  let particleCount = 0;      /* 当前粒子总数 */
  let prefixTable: Uint32Array = new Uint32Array(256);  /* CPU 二分用前缀表 */
  let currentTsweep = 1;      /* 当前 Tsweep（s） */
  let currentLmax = 1;        /* 当前 Lmax（s） */
  let currentTglow = 0.3;     /* 当前 t_glow（s） */
  let texWidth = 0;           /* 纹理宽度（设备像素） */
  let texHeight = 0;          /* 纹理高度（设备像素） */

  /* ================================================================== *
   * 步骤 7：canvas 设备像素钉死 + 初始 resize
   * ================================================================== */

  /**
   * canvas 设备像素钉死（§2 pixel-center 映射的前提）：
   *   1. W_dev = Math.round(rect.width * dpr)
   *   2. canvas.width = W_dev; canvas.height = H_dev
   *   3. 反向钉死 CSS 宽高：canvas.style.width = (W_dev/dpr)+'px'
   *      ——消除非整数 dpr 取整误差
   *   4. 更新 gl.viewport 和 uInvRes uniform
   */
  function doResize(): void {
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();

    /* 精确设备像素（§2：Math.round 消除非整数 dpr 取整误差） */
    const wDev = Math.round(rect.width * dpr);
    const hDev = Math.round(rect.height * dpr);

    /* 设置 canvas backing store 尺寸 */
    canvas.width = wDev;
    canvas.height = hDev;

    /* 反向钉死 CSS 宽高——确保 CSS px 与设备像素精确对应（§2） */
    canvas.style.width = `${wDev / dpr}px`;
    canvas.style.height = `${hDev / dpr}px`;

    /* 更新 GL 视口 */
    gl!.viewport(0, 0, wDev, hDev);

    /* 更新粒子程序的 uInvRes uniform（像素中心 NDC 公式需要） */
    if (wDev > 0 && hDev > 0) {
      gl!.useProgram(particleProg);
      gl!.uniform2f(pLoc.uInvRes, 1 / wDev, 1 / hDev);
    }
  }

  /* 初始 resize */
  doResize();

  /* 清理编译产物（shader 对象链接后可删除，释放内存） */
  gl.deleteShader(particleVS);
  gl.deleteShader(particleFS);
  gl.deleteShader(baseVS);
  gl.deleteShader(baseFS);

  /* ================================================================== *
   * 返回渲染器对象
   * ================================================================== */

  return {
    /* ---------------------------------------------------------------- *
     * uploadBake：上传烘焙数据到 GPU
     * ---------------------------------------------------------------- */
    uploadBake(
      result: BakeResult,
      baseImage: ImageData,
      params: V2Params,
      Tsweep: number,
      Lmax: number,
    ): void {
      particleCount = result.count;
      prefixTable = result.prefix;
      currentTsweep = Tsweep;
      currentLmax = Lmax;
      currentTglow = params.tGlow;
      texWidth = baseImage.width;
      texHeight = baseImage.height;

      /* ---- 上传粒子 VBO（§2：STATIC_DRAW，一次上传后不再修改） ---- */
      gl.bindBuffer(gl.ARRAY_BUFFER, particleVBO);
      if (result.count * BYTES_PER_PARTICLE <= maxParticles * BYTES_PER_PARTICLE) {
        /* 容量足够——subData 更新（避免重分配） */
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, new Uint8Array(result.vbo));
      } else {
        /* 容量不足——重新分配（裁决 V2-9：单套复用） */
        gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array(result.vbo), gl.STATIC_DRAW);
      }

      /* ---- 上传底图纹理（§2：RGBA8 预乘，UNPACK_PREMULTIPLY_ALPHA_WEBGL） ---- */
      if (!baseTex) baseTex = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, baseTex);
      /* UNPACK_PREMULTIPLY_ALPHA_WEBGL = true：GL 上传时自动将直通 RGBA
       * 转为预乘 RGBA——与管线的 premultipliedAlpha:true 配合（§2）。
       * 注意：ImageData 通常是直通 alpha，需要此标志。 */
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
      gl.texImage2D(
        gl.TEXTURE_2D, 0, gl.RGBA,
        baseImage.width, baseImage.height, 0,
        gl.RGBA, gl.UNSIGNED_BYTE,
        new Uint8Array(baseImage.data.buffer),
      );
      /* 纹理过滤：NEAREST——像素级保真（§2：1:1 映射不需要插值） */
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      /* 恢复默认——防止影响后续纹理上传 */
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);

      /* ---- 上传 t_a 纹理（§2：ALPHA 格式，单通道存 t_a/255） ---- */
      if (!taTex) taTex = gl.createTexture();
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, taTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
      /*
       * UNPACK_ALIGNMENT 设为 1——ALPHA 单通道纹理每行 width 字节，
       * 不一定是 4 的倍数（默认 UNPACK_ALIGNMENT=4 会要求行对齐到 4 字节，
       * 导致 ArrayBufferView not big enough 错误）。
       */
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(
        gl.TEXTURE_2D, 0, gl.ALPHA,
        baseImage.width, baseImage.height, 0,
        gl.ALPHA, gl.UNSIGNED_BYTE,
        result.taBitmap,
      );
      /* 恢复默认对齐（防止影响后续纹理操作） */
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      /* t_a 纹理过滤：NEAREST（量化值不可插值——插值会产生虚假中间值） */
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

      /* ---- 上传粒子程序的静态 uniforms（只需上传一次，draw 只更新 uT） ---- */
      gl.useProgram(particleProg);

      /* 采样频率 s_L = 1/ℓ_L, s_H = 1/ℓ_H（§1.3 噪声域频率） */
      const sL = 1 / params.ellL;
      const sH = 1 / params.ellH;

      /* 对流速度 ĉ = convection · s · V_w（§1.3 Taylor 冻结场） */
      const cLx = params.convection * sL * params.windX;
      const cLy = params.convection * sL * params.windY;
      const cHx = params.convection * sH * params.windX;
      const cHy = params.convection * sH * params.windY;

      gl.uniform1f(pLoc.uTsweep, Tsweep);
      gl.uniform1f(pLoc.uLmax, Lmax);
      gl.uniform1f(pLoc.uTglow, params.tGlow);
      gl.uniform2f(pLoc.uVw, params.windX, params.windY);
      gl.uniform1f(pLoc.uTauD, params.tauD);
      gl.uniform1f(pLoc.uGb, params.gB);
      gl.uniform1f(pLoc.uTauT, params.tauT);
      gl.uniform1f(pLoc.uSigmaV, params.sigmaV);
      gl.uniform1f(pLoc.uTL, params.TL);
      gl.uniform1f(pLoc.uChiMax, params.chiMax);
      gl.uniform1f(pLoc.uTauDec, params.tauDec);
      gl.uniform1f(pLoc.uEta, params.eta);
      gl.uniform1f(pLoc.uEllL, params.ellL);
      gl.uniform1f(pLoc.uSL, sL);
      gl.uniform1f(pLoc.uSH, sH);
      gl.uniform2f(pLoc.uCL, cLx, cLy);
      gl.uniform2f(pLoc.uCH, cHx, cHy);
      gl.uniform3f(pLoc.uEmber, 0, 0, 0);  /* 占位——engine 调用 setTheme 更新 */
      gl.uniform3f(pLoc.uAsh, 0, 0, 0);

      /* ---- 底图程序静态 uniforms ---- */
      gl.useProgram(baseProg);
      gl.uniform1i(bLoc.uBaseTex, 0);   /* TEXTURE0 = 底图 */
      gl.uniform1i(bLoc.uTaTex, 1);     /* TEXTURE1 = t_a */
      gl.uniform1f(bLoc.uTsweep, Tsweep);
      gl.uniform1f(bLoc.uTglow, params.tGlow);
      gl.uniform3f(bLoc.uEmber, 0, 0, 0);  /* 占位 */

      uploaded = true;
    },

    /* ---------------------------------------------------------------- *
     * draw：每帧绘制（§2 管线——仅 2 个 draw call + 1 个 uniform + CPU 二分）
     * ---------------------------------------------------------------- */
    draw(uT: number): void {
      if (gl.isContextLost() || !uploaded) return;

      /* 清除帧缓冲（透明背景——canvas overlay 叠在页面上） */
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);

      /* ---- draw#1：底图 quad（§2 管线 draw#1） ---- */
      /* 底图 FS 负责擦除已点火的像素并混入辉光 */
      gl.useProgram(baseProg);

      /* 更新时钟 uniform（每帧唯一变化的值） */
      gl.uniform1f(bLoc.uT, uT);

      /* 绑定纹理（每次 draw 确保绑定状态正确——防止其他代码修改） */
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, baseTex);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, taTex);

      /* 绑定全屏 quad VBO 并绘制 */
      gl.bindBuffer(gl.ARRAY_BUFFER, quadVBO);
      gl.enableVertexAttribArray(bLoc.aQuadPos);
      gl.vertexAttribPointer(bLoc.aQuadPos, 2, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.disableVertexAttribArray(bLoc.aQuadPos);

      /* ---- CPU 二分：计算活跃粒子范围 [begin, end)（§2 管线） ---- */
      const [begin, end] = computeActiveRange(
        prefixTable, uT, currentTsweep, currentLmax, currentTglow, particleCount,
      );

      /* 无活跃粒子——跳过 draw#2 */
      if (end <= begin) return;

      /* ---- draw#2：粒子 POINTS（§2 管线 draw#2） ---- */
      gl.useProgram(particleProg);

      /* 更新时钟 uniform */
      gl.uniform1f(pLoc.uT, uT);

      /* 绑定粒子 VBO 并设置交错属性指针（§2 布局：12B/粒子） */
      gl.bindBuffer(gl.ARRAY_BUFFER, particleVBO);

      /* aPos: offset 0, u16×2（4 字节）——UNSIGNED_SHORT, normalized=false
       * WebGL1 无 vertexAttribIPointer，用 vertexAttribPointer + normalize=false
       * → GL 不除 65535，直接得设备像素坐标的浮点表示 */
      gl.enableVertexAttribArray(pLoc.aPos);
      gl.vertexAttribPointer(
        pLoc.aPos, 2, gl.UNSIGNED_SHORT, false,
        BYTES_PER_PARTICLE, 0,
      );

      /* aColor: offset 4, u8×4——UNSIGNED_BYTE, normalized=true → /255 → [0,1] */
      gl.enableVertexAttribArray(pLoc.aColor);
      gl.vertexAttribPointer(
        pLoc.aColor, 4, gl.UNSIGNED_BYTE, true,
        BYTES_PER_PARTICLE, 4,
      );

      /* aMeta: offset 8, u8×4——UNSIGNED_BYTE, normalized=true → /255 → [0,1] */
      gl.enableVertexAttribArray(pLoc.aMeta);
      gl.vertexAttribPointer(
        pLoc.aMeta, 4, gl.UNSIGNED_BYTE, true,
        BYTES_PER_PARTICLE, 8,
      );

      /* drawArrays(POINTS, begin, count)——只画活跃范围的粒子（§2 零成本设计） */
      gl.drawArrays(gl.POINTS, begin, end - begin);

      /* 关闭 vertex attrib arrays（良好实践——防止状态泄漏） */
      gl.disableVertexAttribArray(pLoc.aPos);
      gl.disableVertexAttribArray(pLoc.aColor);
      gl.disableVertexAttribArray(pLoc.aMeta);
    },

    /* ---------------------------------------------------------------- *
     * resize：canvas 设备像素钉死 + 视口更新
     * ---------------------------------------------------------------- */
    resize: doResize,

    /* ---------------------------------------------------------------- *
     * isContextLost
     * ---------------------------------------------------------------- */
    isContextLost: () => gl.isContextLost(),

    /* ---------------------------------------------------------------- *
     * destroy：释放全部 GL 资源
     * ---------------------------------------------------------------- */
    destroy(): void {
      /* 删除缓冲区 */
      gl.deleteBuffer(particleVBO);
      gl.deleteBuffer(quadVBO);

      /* 删除纹理 */
      if (baseTex) gl.deleteTexture(baseTex);
      if (taTex) gl.deleteTexture(taTex);

      /* 删除程序（shader 已在初始化后删除） */
      gl.deleteProgram(particleProg);
      gl.deleteProgram(baseProg);

      uploaded = false;
    },
  };
}
