/**
 * 极光网格渐变 —— WebGL 渲染引擎。
 *
 * 导出工厂函数 createMeshAurora()，返回 MeshAuroraRenderer 实例。
 * 负责管理 WebGL 上下文生命周期、shader 编译链接、rAF 循环、
 * canvas 尺寸钉死、上下文丢失恢复等。
 *
 * 设计决策：
 *   - powerPreference: 'low-power' —— 极光是持续运行的背景特效，
 *     与消散（短时爆发、用 'high-performance'）不同，应优先节能
 *   - 单一 draw call（triangle strip 全屏四边形）+ 仅更新 uTime uniform
 *     —— 每帧 GPU/CPU 开销极低
 *   - 无外部依赖，不引入 React（effects/ 层是纯渲染引擎）
 *
 * 使用方式（由上层 React 组件调用）：
 *   const renderer = createMeshAurora(canvasEl);
 *   if (!renderer) { /* WebGL 不可用，走降级路径 * / }
 *   renderer.setColors([...]);  // 设置极光 5 色
 *   renderer.start();           // 启动 rAF 循环
 *   // ... 窗口 resize 时调用 renderer.resize()
 *   renderer.destroy();         // 组件卸载时释放
 */

import { AURORA_VERT_SRC, AURORA_FRAG_SRC } from "./meshShaders";

/* ====================================================================== *
 * 公共接口类型
 * ====================================================================== */

/**
 * 极光网格渐变渲染器的公共接口。
 *
 * 生命周期：createMeshAurora() → setColors() → start() → [resize/setDim/setMouse] → destroy()
 */
export interface MeshAuroraRenderer {
  /** 设置极光 5 色（RGB 归一化 0-1，数组长度必须为 5） */
  setColors(colors: [number, number, number][]): void;

  /** 设置调光因子（0=正常亮度，1=完全暗——焦点模式使用） */
  setDim(dim: number): void;

  /** 设置鼠标归一化坐标（0-1，左上角为原点） */
  setMouse(x: number, y: number): void;

  /** 设置 DOM 元素位置（像素坐标，内部自动换算为 3D 坐标） */
  setDOMRects(
    cardRect: { x: number; y: number; w: number; h: number },
    btnRect: { x: number; y: number; w: number; h: number },
  ): void;

  /** 启动 rAF 渲染循环 */
  start(): void;

  /** 暂停渲染循环（保留 GL 资源，可 start() 恢复） */
  pause(): void;

  /** 处理 canvas 尺寸变化（设备像素钉死 + 视口更新） */
  resize(): void;

  /** 释放全部 GL 资源（canvas 上下文、buffers、program），不可恢复 */
  destroy(): void;

  /** 当前 WebGL 上下文是否已丢失（调用方据此跳过绘制或走降级路径） */
  readonly isContextLost: boolean;
}

/* ====================================================================== *
 * 内部常量
 * ====================================================================== */

/**
 * 全屏 quad 顶点数据（triangle strip 顺序：左下→右下→左上→右上）。
 *
 * NDC 坐标系：x ∈ [-1, +1]，y ∈ [-1, +1]。
 * 4 个顶点 + TRIANGLE_STRIP = 2 个三角形覆盖全屏。
 * 与 dissolve-v2/renderer.ts 的 QUAD_VERTICES 布局一致。
 */
const QUAD_VERTICES = new Float32Array([
  -1, -1,   /* 左下 */
  +1, -1,   /* 右下 */
  -1, +1,   /* 左上 */
  +1, +1,   /* 右上 */
]);

/* ====================================================================== *
 * 内部辅助函数
 * ====================================================================== */

/**
 * 编译单个 GLSL shader（顶点或片元）。
 *
 * 编译失败抛出包含 GLSL 编译日志的错误——开发期可见，
 * 生产环境由调用方（createMeshAurora）捕获并走降级路径。
 *
 * @param gl     WebGL 上下文
 * @param type   gl.VERTEX_SHADER 或 gl.FRAGMENT_SHADER
 * @param source GLSL 源代码字符串
 * @returns      编译成功的 WebGLShader 对象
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
 * 链接顶点+片元着色器为一个 shader 程序。
 *
 * 链接失败抛出包含链接日志的错误。
 * 与 dissolve-v2/renderer.ts 的 linkProgram 签名一致。
 *
 * @param gl  WebGL 上下文
 * @param vs  编译好的顶点着色器
 * @param fs  编译好的片元着色器
 * @returns   链接成功的 WebGLProgram 对象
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

/* ====================================================================== *
 * 移动设备检测
 * ====================================================================== */

/**
 * 检测是否为触屏设备（用于决定是否跳过鼠标 uniform 更新）。
 *
 * 策略：navigator.maxTouchPoints > 0 表示触屏设备——
 * 这些设备没有持续的鼠标悬停位置，更新 uMouse 无意义且浪费 CPU。
 * 注意：某些桌面触屏设备也会返回 true，但跳过鼠标更新对它们也无害。
 */
function isTouchDevice(): boolean {
  return typeof navigator !== "undefined" && navigator.maxTouchPoints > 0;
}

/* ====================================================================== *
 * 工厂函数
 * ====================================================================== */

/**
 * 创建极光网格渐变渲染器。
 *
 * @param canvas  目标 canvas 元素（CSS 定位由调用方控制）
 * @returns       MeshAuroraRenderer 实例，或 null（WebGL 完全不可用——调用方走 CSS 降级）
 *
 * 初始化流程：
 *   1. 获取 WebGL 上下文（WebGL2 优先、WebGL1 回退）
 *   2. 编译链接极光 shader 程序
 *   3. 查询 attribute/uniform 位置
 *   4. 创建全屏 quad VBO 并上传顶点数据
 *   5. 设置混合模式（预乘 alpha）
 *   6. 注册上下文丢失/恢复事件处理
 *   7. 初始 canvas 设备像素钉死
 */
export function createMeshAurora(
  canvas: HTMLCanvasElement,
): MeshAuroraRenderer | null {

  /* ================================================================== *
   * 步骤 1：获取 WebGL 上下文
   * ================================================================== */

  /**
   * 上下文属性说明：
   * - alpha: true          —— canvas 需要透明（叠在页面元素之下/之上）
   * - premultipliedAlpha    —— 与 CSS 合成器预乘 alpha 模式匹配
   * - antialias: false      —— 全屏渐变不需要边缘抗锯齿，节省 GPU
   * - depth/stencil: false  —— 2D 渲染不需要深度/模板缓冲
   * - preserveDrawingBuffer —— false：每帧重绘，无需保留旧帧（性能）
   * - powerPreference       —— 'low-power'：极光持续运行，优先节能
   */
  const contextAttrs: WebGLContextAttributes = {
    alpha: true,
    premultipliedAlpha: true,
    antialias: false,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: false,
    powerPreference: "low-power",
  };

  /* WebGL2 优先，回退 WebGL1（与 dissolve-v2 策略一致） */
  const gl = (
    canvas.getContext("webgl2", contextAttrs) ??
    canvas.getContext("webgl", contextAttrs)
  ) as WebGLRenderingContext | WebGL2RenderingContext | null;

  /* WebGL 完全不可用——返回 null，调用方走 CSS 渐变降级路径 */
  if (!gl) return null;

  /* ================================================================== *
   * 步骤 2：编译链接极光 shader 程序
   * ================================================================== */

  let vertShader = compileShader(gl, gl.VERTEX_SHADER, AURORA_VERT_SRC);
  let fragShader = compileShader(gl, gl.FRAGMENT_SHADER, AURORA_FRAG_SRC);
  let program = linkProgram(gl, vertShader, fragShader);

  /* ================================================================== *
   * 步骤 3：查询 attribute / uniform 位置
   * ================================================================== */

  /** attribute 位置（顶点坐标） */
  let aPosLoc = gl.getAttribLocation(program, "aPos");

  /** uniform 位置集合（每帧或设置变化时更新对应值） */
  let uLoc = {
    uTime:       gl.getUniformLocation(program, "uTime"),
    uResolution: gl.getUniformLocation(program, "uResolution"),
    uDim:        gl.getUniformLocation(program, "uDim"),
    uMouse:      gl.getUniformLocation(program, "uMouse"),
    uColor1:     gl.getUniformLocation(program, "uColor1"),
    uColor2:     gl.getUniformLocation(program, "uColor2"),
    uColor3:     gl.getUniformLocation(program, "uColor3"),
    uColor4:     gl.getUniformLocation(program, "uColor4"),
    uColor5:     gl.getUniformLocation(program, "uColor5"),
    uCardCenter: gl.getUniformLocation(program, "uCardCenter"),
    uCardHalf:   gl.getUniformLocation(program, "uCardHalf"),
    uBtnCenter:  gl.getUniformLocation(program, "uBtnCenter"),
    uBtnHalf:    gl.getUniformLocation(program, "uBtnHalf"),
  };

  /* ================================================================== *
   * 步骤 4：创建全屏 quad VBO
   * ================================================================== */

  /** 全屏四边形顶点缓冲（STATIC_DRAW——上传一次永不修改） */
  let quadVBO = gl.createBuffer()!;
  gl.bindBuffer(gl.ARRAY_BUFFER, quadVBO);
  gl.bufferData(gl.ARRAY_BUFFER, QUAD_VERTICES, gl.STATIC_DRAW);

  /* ================================================================== *
   * 步骤 5：混合模式（预乘 alpha——与 dissolve-v2 一致）
   * ================================================================== */

  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  /* 链接后删除 shader 对象——释放驱动内存（program 保留引用） */
  gl.deleteShader(vertShader);
  gl.deleteShader(fragShader);

  /* ================================================================== *
   * 内部状态
   * ================================================================== */

  /** rAF 句柄（null = 未运行） */
  let rafId: number | null = null;

  /** 双精度起始时间戳（performance.now()） */
  let t0 = 0;

  /** 上下文是否已丢失（由事件监听器更新） */
  let contextLost = false;

  /** 是否已调用 destroy()（防止二次释放） */
  let destroyed = false;

  /** 是否为触屏设备（决定是否处理鼠标位置） */
  const touchDevice = isTouchDevice();

  /** 当前鼠标归一化坐标（默认屏幕中心——无鼠标时梯度不偏移） */
  let mouseX = 0.5;
  let mouseY = 0.5;

  /** 当前调光因子 */
  let dimValue = 0;

  /* ================================================================== *
   * 步骤 6：上下文丢失/恢复事件处理
   *
   * WebGL 上下文可能因 GPU 超时、驱动崩溃、系统休眠等原因丢失。
   * 丢失时暂停渲染，恢复时重建全部 GL 资源。
   * ================================================================== */

  /**
   * 上下文丢失处理：
   * - preventDefault() 告诉浏览器我们会自行处理恢复
   * - 标记 contextLost = true 使 rAF 循环跳过绘制
   */
  function handleContextLost(e: Event): void {
    e.preventDefault();
    contextLost = true;
    /* 暂停 rAF 循环——上下文丢失期间绘制无意义 */
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  /**
   * 上下文恢复处理：
   * 重建全部 GL 资源（shader 程序、VBO、uniform 状态），
   * 然后重新启动渲染循环。
   *
   * 注意：上下文恢复后所有 GL 对象（textures/buffers/programs）
   * 都已失效——必须全部重新创建。
   */
  function handleContextRestored(): void {
    contextLost = false;

    /* 重新编译链接 shader 程序 */
    vertShader = compileShader(gl!, gl!.VERTEX_SHADER, AURORA_VERT_SRC);
    fragShader = compileShader(gl!, gl!.FRAGMENT_SHADER, AURORA_FRAG_SRC);
    program = linkProgram(gl!, vertShader, fragShader);

    /* 重新查询 attribute / uniform 位置（新 program 的位置可能不同） */
    aPosLoc = gl!.getAttribLocation(program, "aPos");
    uLoc = {
      uTime:       gl!.getUniformLocation(program, "uTime"),
      uResolution: gl!.getUniformLocation(program, "uResolution"),
      uDim:        gl!.getUniformLocation(program, "uDim"),
      uMouse:      gl!.getUniformLocation(program, "uMouse"),
      uColor1:     gl!.getUniformLocation(program, "uColor1"),
      uColor2:     gl!.getUniformLocation(program, "uColor2"),
      uColor3:     gl!.getUniformLocation(program, "uColor3"),
      uColor4:     gl!.getUniformLocation(program, "uColor4"),
      uColor5:     gl!.getUniformLocation(program, "uColor5"),
      uCardCenter: gl!.getUniformLocation(program, "uCardCenter"),
      uCardHalf:   gl!.getUniformLocation(program, "uCardHalf"),
      uBtnCenter:  gl!.getUniformLocation(program, "uBtnCenter"),
      uBtnHalf:    gl!.getUniformLocation(program, "uBtnHalf"),
    };

    /* 重新创建 VBO 并上传顶点数据 */
    quadVBO = gl!.createBuffer()!;
    gl!.bindBuffer(gl!.ARRAY_BUFFER, quadVBO);
    gl!.bufferData(gl!.ARRAY_BUFFER, QUAD_VERTICES, gl!.STATIC_DRAW);

    /* 重新设置混合模式 */
    gl!.enable(gl!.BLEND);
    gl!.blendFunc(gl!.ONE, gl!.ONE_MINUS_SRC_ALPHA);

    /* 释放恢复用的临时 shader（program 已持有引用） */
    gl!.deleteShader(vertShader);
    gl!.deleteShader(fragShader);

    /* 重新执行 resize（更新视口和 uResolution） */
    doResize();

    /* 重置时钟并重启渲染循环（如果之前是运行状态） */
    t0 = performance.now();
    startLoop();
  }

  /* 注册上下文事件监听器 */
  canvas.addEventListener("webglcontextlost", handleContextLost);
  canvas.addEventListener("webglcontextrestored", handleContextRestored);

  /* ================================================================== *
   * 步骤 7：canvas 设备像素钉死（初始 resize）
   * ================================================================== */

  /**
   * canvas 设备像素钉死 + 视口更新。
   *
   * 与 dissolve-v2/renderer.ts 的 doResize 逻辑一致：
   *   1. 获取 CSS 布局尺寸 + devicePixelRatio
   *   2. 计算精确设备像素尺寸（Math.round 消除非整数 dpr 误差）
   *   3. 设置 canvas backing store 尺寸
   *   4. 反向钉死 CSS 宽高（消除 dpr 取整误差）
   *   5. 更新 GL 视口
   *   6. 更新 uResolution uniform（片元着色器用于宽高比修正）
   */
  function doResize(): void {
    if (contextLost || destroyed) return;

    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();

    /* 精确设备像素（Math.round 消除非整数 dpr 取整误差） */
    const wDev = Math.round(rect.width * dpr);
    const hDev = Math.round(rect.height * dpr);

    /* 避免零尺寸（canvas 隐藏或尚未布局时可能出现） */
    if (wDev === 0 || hDev === 0) return;

    /* 设置 canvas backing store 尺寸（不修改 CSS 尺寸——由 fixed inset-0 控制） */
    canvas.width = wDev;
    canvas.height = hDev;

    /* 更新 GL 视口 */
    gl!.viewport(0, 0, wDev, hDev);

    /* 更新 uResolution uniform（片元着色器用于宽高比修正） */
    gl!.useProgram(program);
    gl!.uniform2f(uLoc.uResolution, wDev, hDev);
  }

  /* 执行初始 resize */
  doResize();

  /* ================================================================== *
   * rAF 渲染循环
   * ================================================================== */

  /**
   * 单帧渲染函数。
   *
   * 每帧仅执行：
   *   1. 更新 uTime uniform（双精度时钟，毫秒→秒）
   *   2. 清除帧缓冲
   *   3. 绑定 VBO + 设置 attribute 指针
   *   4. 单次 drawArrays(TRIANGLE_STRIP, 0, 4)
   *
   * 设计极简——极光是持续背景效果，每帧 GPU 开销必须极低。
   */
  function renderFrame(now: number): void {
    if (contextLost || destroyed) return;

    /* 双精度时钟：从起始时间戳计算秒数 */
    const uTime = (now - t0) / 1000.0;

    /* 使用极光 shader 程序 */
    gl!.useProgram(program);

    /* 更新时间 uniform（每帧唯一变化的值） */
    gl!.uniform1f(uLoc.uTime, uTime);

    /* 清除帧缓冲（透明背景） */
    gl!.clearColor(0, 0, 0, 0);
    gl!.clear(gl!.COLOR_BUFFER_BIT);

    /* 绑定全屏 quad VBO */
    gl!.bindBuffer(gl!.ARRAY_BUFFER, quadVBO);

    /* 设置顶点属性指针：aPos = vec2，步长 0（紧密排列），偏移 0 */
    gl!.enableVertexAttribArray(aPosLoc);
    gl!.vertexAttribPointer(aPosLoc, 2, gl!.FLOAT, false, 0, 0);

    /* 绘制全屏四边形（2 个三角形 = 4 个顶点的 triangle strip） */
    gl!.drawArrays(gl!.TRIANGLE_STRIP, 0, 4);

    /* 关闭 vertex attrib array（良好实践——防止状态泄漏到其他绘制） */
    gl!.disableVertexAttribArray(aPosLoc);

    /* 请求下一帧 */
    rafId = requestAnimationFrame(renderFrame);
  }

  /**
   * 启动 rAF 循环的内部辅助函数。
   * 防止重复启动（检查 rafId 是否已存在）。
   */
  function startLoop(): void {
    if (rafId !== null || contextLost || destroyed) return;
    rafId = requestAnimationFrame(renderFrame);
  }

  /* ================================================================== *
   * 返回渲染器对象
   * ================================================================== */

  return {
    /* ---------------------------------------------------------------- *
     * setColors：设置极光 5 色
     * ---------------------------------------------------------------- */
    setColors(colors: [number, number, number][]): void {
      if (contextLost || destroyed) return;

      gl!.useProgram(program);

      /* 逐一设置 5 个颜色 uniform（RGB 归一化 0-1） */
      /* 使用 uniform location 数组索引避免重复代码 */
      const colorLocs = [
        uLoc.uColor1, uLoc.uColor2, uLoc.uColor3,
        uLoc.uColor4, uLoc.uColor5,
      ];
      for (let i = 0; i < 5 && i < colors.length; i++) {
        const [r, g, b] = colors[i];
        gl!.uniform3f(colorLocs[i], r, g, b);
      }
    },

    /* ---------------------------------------------------------------- *
     * setDim：设置焦点模式调光因子
     * ---------------------------------------------------------------- */
    setDim(dim: number): void {
      dimValue = dim;
      if (contextLost || destroyed) return;

      gl!.useProgram(program);
      gl!.uniform1f(uLoc.uDim, dim);
    },

    /* ---------------------------------------------------------------- *
     * setMouse：设置鼠标归一化位置
     * ---------------------------------------------------------------- */
    setMouse(x: number, y: number): void {
      /* 触屏设备跳过鼠标更新——没有持续悬停位置，更新无意义 */
      if (touchDevice) return;

      mouseX = x;
      mouseY = y;
      if (contextLost || destroyed) return;

      gl!.useProgram(program);
      gl!.uniform2f(uLoc.uMouse, x, y);
    },

    /* ---------------------------------------------------------------- *
     * setDOMRects：将 DOM 像素坐标换算为 3D 坐标，更新 SDF 位置 uniform
     *
     * 换算公式（针孔相机模型）：
     *   screenCoord = (pixel - viewport/2) / viewportHeight
     *   3D坐标 = screenCoord * cameraZ / fov = screenCoord * 4.5 / 1.2 = screenCoord * 3.75
     * Y 轴翻转（屏幕 Y 向下，3D Y 向上）
     * ---------------------------------------------------------------- */
    setDOMRects(
      cardRect: { x: number; y: number; w: number; h: number },
      btnRect: { x: number; y: number; w: number; h: number },
    ): void {
      if (contextLost || destroyed) return;

      const vw = canvas.clientWidth;
      const vh = canvas.clientHeight;
      const scale = 3.75; /* cameraZ / fov = 4.5 / 1.2 */

      /* 像素→3D 坐标换算 */
      const cardCx = ((cardRect.x + cardRect.w / 2) - vw / 2) / vh * scale;
      const cardCy = -((cardRect.y + cardRect.h / 2) - vh / 2) / vh * scale;
      const cardHw = (cardRect.w / 2) / vh * scale;
      const cardHh = (cardRect.h / 2) / vh * scale;

      const btnCx = ((btnRect.x + btnRect.w / 2) - vw / 2) / vh * scale;
      const btnCy = -((btnRect.y + btnRect.h / 2) - vh / 2) / vh * scale;
      const btnHw = (btnRect.w / 2) / vh * scale;
      const btnHh = (btnRect.h / 2) / vh * scale;

      gl!.useProgram(program);
      gl!.uniform2f(uLoc.uCardCenter, cardCx, cardCy);
      gl!.uniform2f(uLoc.uCardHalf, cardHw, cardHh);
      gl!.uniform2f(uLoc.uBtnCenter, btnCx, btnCy);
      gl!.uniform2f(uLoc.uBtnHalf, btnHw, btnHh);
    },

    /* ---------------------------------------------------------------- *
     * start：启动 rAF 渲染循环
     * ---------------------------------------------------------------- */
    start(): void {
      if (destroyed) return;

      /* 初始化双精度时钟起点 */
      t0 = performance.now();

      /* 上传初始 uniform 值（确保首帧状态正确） */
      if (!contextLost) {
        gl!.useProgram(program);
        gl!.uniform1f(uLoc.uDim, dimValue);
        gl!.uniform2f(uLoc.uMouse, mouseX, mouseY);
      }

      startLoop();
    },

    /* ---------------------------------------------------------------- *
     * pause：暂停渲染循环（保留 GL 资源）
     * ---------------------------------------------------------------- */
    pause(): void {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    },

    /* ---------------------------------------------------------------- *
     * resize：处理 canvas 尺寸变化
     * ---------------------------------------------------------------- */
    resize: doResize,

    /* ---------------------------------------------------------------- *
     * destroy：释放全部 GL 资源
     * ---------------------------------------------------------------- */
    destroy(): void {
      if (destroyed) return;
      destroyed = true;

      /* 停止渲染循环 */
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }

      /* 移除上下文事件监听器 */
      canvas.removeEventListener("webglcontextlost", handleContextLost);
      canvas.removeEventListener("webglcontextrestored", handleContextRestored);

      /* 释放 GL 资源（上下文丢失时 GL 对象已自动失效，但仍需清理引用） */
      if (!contextLost) {
        gl!.deleteBuffer(quadVBO);
        gl!.deleteProgram(program);
      }
    },

    /* ---------------------------------------------------------------- *
     * isContextLost：只读属性——上下文是否已丢失
     * ---------------------------------------------------------------- */
    get isContextLost(): boolean {
      return contextLost;
    },
  };
}
