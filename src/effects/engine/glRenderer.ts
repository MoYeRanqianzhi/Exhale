/**
 * WebGL 点精灵渲染器 —— 一次 drawArrays(gl.POINTS) 画全部粒子。
 *
 * 设计（技术路线 §4 推荐管线）：
 * - WebGL2 优先，WebGL1 自动回退（shader 写成 GLSL ES 1.0 兼容语法）
 * - 预乘 alpha 普通混合 blendFunc(ONE, ONE_MINUS_SRC_ALPHA)
 *   —— 禁纯加色：白色主题下加色粒子会不可见（风险清单 §4.1-6）
 * - 每帧动态上传：pos(2) + u(1)；静态（spawn 时一次）：size(1) + color(3)
 *   → 注意：门面（Task 11）每帧重打包活跃段后全部重传，故 sizeBuf/colorBuf
 *     也使用 DYNAMIC_DRAW hint（诚实反映实际使用模式）。
 * - 颜色 ramp 在 shader 内做：基色 →(u:0~0.2)→ ember →(0.2~0.55)→ ash → 透明
 * - alpha 曲线 α(u) = 1 − smoothstep(0.45, 1, u)；尺寸 s(u) = s₀(1+0.4u)(1−u²)
 */

/* ---------- 顶点着色器 ---------- */

const VERT = `
attribute vec2 aPos;      // 粒子位置（CSS px，视口坐标）
attribute float aU;       // 生命周期进度 u ∈ [0,1]（CPU 端已钳制）
attribute float aSize;    // 基础点径 s₀（px）
attribute vec3 aColor;    // 基色（采样像素 RGB，已归一化）
uniform vec2 uViewport;   // 视口尺寸（CSS px）
uniform float uDpr;       // 设备像素比（点径需要物理像素）
varying float vU;
varying vec3 vColor;
void main() {
  vU = aU;
  vColor = aColor;
  // CSS px → NDC（y 翻转：DOM y 向下，NDC y 向上）
  vec2 ndc = (aPos / uViewport) * 2.0 - 1.0;
  gl_Position = vec4(ndc.x, -ndc.y, 0.0, 1.0);
  // 尺寸曲线：先微膨化再坍缩归零（§4.3）
  float s = aSize * (1.0 + 0.4 * vU) * (1.0 - vU * vU);
  gl_PointSize = max(s * uDpr, 0.0);
}`;

/* ---------- 片元着色器 ---------- */

const FRAG = `
precision mediump float;
uniform vec3 uEmber;      // --fx-ember（主题契约，风格约束 §1.3）
uniform vec3 uAsh;        // --fx-ash
varying float vU;
varying vec3 vColor;
void main() {
  // 软圆盘：gl_PointCoord 距中心 smoothstep 羽化
  float d = length(gl_PointCoord - vec2(0.5));
  float disc = 1.0 - smoothstep(0.35, 0.5, d);
  // 颜色 ramp：基色 → 暖金橙(ember) → 暖灰白(ash)（治愈系，禁火红）
  vec3 c = mix(vColor, uEmber, smoothstep(0.0, 0.2, vU));
  c = mix(c, uAsh, smoothstep(0.2, 0.55, vU));
  // alpha 曲线：前 45% 生命期满格（"字还在"），后程加速消散
  float a = (1.0 - smoothstep(0.45, 1.0, vU)) * disc;
  // 预乘 alpha 输出（与 blendFunc(ONE, ONE_MINUS_SRC_ALPHA) 配套）
  gl_FragColor = vec4(c * a, a);
}`;

/* ---------- 类型 ---------- */

/** 主题色（归一化 RGB [0,1]），由 CSS 变量桥接。 */
export interface FxTheme { ember: [number, number, number]; ash: [number, number, number]; glow: [number, number, number] }

/** 渲染器公共接口。 */
export interface GlRenderer {
  /** 每帧调用：上传动态数据并绘制 count 个粒子。 */
  draw(posXY: Float32Array, u: Float32Array, count: number): void;
  /** spawn 后调用一次：上传静态属性。 */
  uploadStatic(size: Float32Array, color: Float32Array, count: number): void;
  setTheme(theme: FxTheme): void;
  resize(): void;
  /** 上下文是否已丢失（引擎据此跳 afterglow，§3 转移守卫）。 */
  isContextLost(): boolean;
  destroy(): void;
}

/* ---------- 工厂函数 ---------- */

/** 创建渲染器；WebGL 完全不可用时返回 null（调用方走 Canvas2D 兜底或淡出降级）。 */
export function createGlRenderer(canvas: HTMLCanvasElement, capacity: number): GlRenderer | null {
  /* WebGL 上下文获取：优先 WebGL2，回退 WebGL1 */
  const attrs: WebGLContextAttributes = {
    alpha: true, premultipliedAlpha: true, antialias: false,
    depth: false, stencil: false, powerPreference: "high-performance",
  };
  const gl = (canvas.getContext("webgl2", attrs) ?? canvas.getContext("webgl", attrs)) as
    | WebGLRenderingContext | WebGL2RenderingContext | null;
  if (!gl) return null;

  /* ---------- shader 编译与链接 ---------- */

  /** 编译 shader，失败抛错并带日志（开发期可见，生产由调用方捕获降级）。 */
  function compile(type: number, src: string): WebGLShader {
    const sh = gl!.createShader(type)!;
    gl!.shaderSource(sh, src); gl!.compileShader(sh);
    if (!gl!.getShaderParameter(sh, gl!.COMPILE_STATUS))
      throw new Error(`shader 编译失败: ${gl!.getShaderInfoLog(sh)}`);
    return sh;
  }
  const prog = gl.createProgram()!;
  gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERT));
  gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FRAG));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS))
    throw new Error(`program 链接失败: ${gl.getProgramInfoLog(prog)}`);
  gl.useProgram(prog);

  /* ---------- 混合模式 ---------- */

  // 混合：预乘 alpha 普通混合（禁加色）
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  /* ---------- 顶点缓冲 ---------- */

  /*
   * 缓冲区全部使用 DYNAMIC_DRAW：
   *   - posBuf / uBuf 每帧上传动态数据，DYNAMIC_DRAW 语义精确。
   *   - sizeBuf / colorBuf 虽然在概念上是"静态"属性（spawn 时设定），
   *     但门面（Task 11）每帧重打包活跃段后整段重传，实际行为等同动态上传，
   *     故 usage hint 也使用 DYNAMIC_DRAW 以诚实反映使用模式。
   *     （usage hint 不影响正确性，但正确的 hint 有助于驱动优化内存策略。）
   */
  const posBuf = gl.createBuffer()!;   // 2 float/粒，DYNAMIC_DRAW
  const uBuf = gl.createBuffer()!;     // 1 float/粒，DYNAMIC_DRAW
  const sizeBuf = gl.createBuffer()!;  // 1 float/粒，DYNAMIC_DRAW（门面每帧重打包活跃段）
  const colorBuf = gl.createBuffer()!; // 3 float/粒，DYNAMIC_DRAW（门面每帧重打包活跃段）
  gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
  gl.bufferData(gl.ARRAY_BUFFER, capacity * 2 * 4, gl.DYNAMIC_DRAW);
  gl.bindBuffer(gl.ARRAY_BUFFER, uBuf);
  gl.bufferData(gl.ARRAY_BUFFER, capacity * 4, gl.DYNAMIC_DRAW);
  gl.bindBuffer(gl.ARRAY_BUFFER, sizeBuf);
  gl.bufferData(gl.ARRAY_BUFFER, capacity * 4, gl.DYNAMIC_DRAW);
  gl.bindBuffer(gl.ARRAY_BUFFER, colorBuf);
  gl.bufferData(gl.ARRAY_BUFFER, capacity * 3 * 4, gl.DYNAMIC_DRAW);

  /* ---------- attribute / uniform 位置 ---------- */

  const locPos = gl.getAttribLocation(prog, "aPos");
  const locU = gl.getAttribLocation(prog, "aU");
  const locSize = gl.getAttribLocation(prog, "aSize");
  const locColor = gl.getAttribLocation(prog, "aColor");
  const locViewport = gl.getUniformLocation(prog, "uViewport");
  const locDpr = gl.getUniformLocation(prog, "uDpr");
  const locEmber = gl.getUniformLocation(prog, "uEmber");
  const locAsh = gl.getUniformLocation(prog, "uAsh");

  /* ---------- 辅助函数 ---------- */

  /** 绑定缓冲到 attribute：设置指针并启用 vertex attrib。 */
  function bindAttr(buf: WebGLBuffer, loc: number, comps: number) {
    gl!.bindBuffer(gl!.ARRAY_BUFFER, buf);
    gl!.enableVertexAttribArray(loc);
    gl!.vertexAttribPointer(loc, comps, gl!.FLOAT, false, 0, 0);
  }

  /** 更新视口尺寸与物理像素匹配。 */
  function resize() {
    // 画布物理像素 = CSS 尺寸 × dpr（dpr 钳 ≤2，§6 参数表）
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr; canvas.height = h * dpr;
    }
    gl!.viewport(0, 0, canvas.width, canvas.height);
    gl!.useProgram(prog);
    gl!.uniform2f(locViewport, w, h);
    gl!.uniform1f(locDpr, dpr);
  }
  /* 初始 resize：设置初始视口与 uniform */
  resize();

  /* ---------- 返回渲染器对象 ---------- */

  return {
    uploadStatic(size, color, count) {
      gl.bindBuffer(gl.ARRAY_BUFFER, sizeBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, size.subarray(0, count));
      gl.bindBuffer(gl.ARRAY_BUFFER, colorBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, color.subarray(0, count * 3));
    },
    draw(posXY, u, count) {
      if (gl.isContextLost()) return;
      gl.useProgram(prog);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      if (count === 0) return;
      gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, posXY.subarray(0, count * 2));
      gl.bindBuffer(gl.ARRAY_BUFFER, uBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, u.subarray(0, count));
      bindAttr(posBuf, locPos, 2);
      bindAttr(uBuf, locU, 1);
      bindAttr(sizeBuf, locSize, 1);
      bindAttr(colorBuf, locColor, 3);
      gl.drawArrays(gl.POINTS, 0, count);
    },
    setTheme(t) {
      gl.useProgram(prog);
      gl.uniform3fv(locEmber, t.ember);
      gl.uniform3fv(locAsh, t.ash);
    },
    resize,
    isContextLost: () => gl.isContextLost(),
    destroy() {
      [posBuf, uBuf, sizeBuf, colorBuf].forEach((b) => gl.deleteBuffer(b));
      gl.deleteProgram(prog);
    },
  };
}
