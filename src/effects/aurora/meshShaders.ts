/**
 * 极光 + 3D 有机流体 —— GLSL 着色器源代码（顶点 + 片元）。
 *
 * 本文件导出两个 GLSL 字符串常量：
 *   - AURORA_VERT_SRC：全屏四边形顶点着色器
 *   - AURORA_FRAG_SRC：极光渐变 + SDF 射线行进 3D metaball 片元着色器
 *
 * 3D 渲染方案：SDF 射线行进（Signed Distance Field Ray Marching）
 *   - 5 个 metaball 用 smooth minimum 融合，形成有机流体造型
 *   - 每个球体沿 Lissajous 曲线做非线性运动（弹簧缓动 + 呼吸缩放）
 *   - Phong 光照 + Fresnel 边缘辉光 + 半透明玻璃材质
 *   - 极光渐变作为环境色反射到流体表面
 *   - 鼠标位置微妙地吸引流体（交互反馈）
 *
 * 性能预算：
 *   - 全屏 quad（2 三角形）+ 每像素最多 80 步射线行进
 *   - 5 个 metaball SDF 评估 × 80 步 ≈ 400 SDF/像素
 *   - 1080p ≈ 800M SDF/帧——桌面 GPU 轻松；移动端靠 early-exit 控制
 *
 * WebGL 兼容性：GLSL ES 1.0（无 bitwise、无 textureGrad）
 */

/* ====================================================================== *
 * 顶点着色器 —— 全屏四边形（不变）
 * ====================================================================== */

export const AURORA_VERT_SRC = /* glsl */ `
/* 顶点坐标（NDC 四角，由 CPU 端 VBO 提供） */
attribute vec2 aPos;

/* 传递给片元着色器的纹理坐标（屏幕空间：左上 (0,0)，右下 (1,1)） */
varying vec2 vUV;

void main() {
  vUV = vec2(aPos.x * 0.5 + 0.5, 1.0 - (aPos.y * 0.5 + 0.5));
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

/* ====================================================================== *
 * 片元着色器 —— 极光渐变 + 3D Metaball 射线行进
 *
 * 渲染管线：
 *   1. 极光背景：mod-289 值噪声 FBM + 5 色渐变（作为"天空"）
 *   2. 3D 场景：5 个 metaball SDF smooth-union → 射线行进
 *   3. 光照：Phong 漫反射 + 镜面高光 + Fresnel 边缘光
 *   4. 合成：半透明流体 alpha-over 极光背景
 *   5. 调光：uDim 控制焦点模式渐暗
 * ====================================================================== */

export const AURORA_FRAG_SRC = /* glsl */ `
precision mediump float;

/* ---- 从顶点着色器接收的纹理坐标 ---- */
varying vec2 vUV;

/* ---- Uniforms ---- */
uniform float uTime;        /* 时间（秒） */
uniform vec2  uResolution;  /* 画布设备像素分辨率 */
uniform float uDim;         /* 调光：0=正常, 1=全暗 */
uniform vec2  uMouse;       /* 鼠标归一化坐标 (0-1) */

/* 极光五色 */
uniform vec3 uColor1;       /* 薄荷绿 */
uniform vec3 uColor2;       /* 天空蓝 */
uniform vec3 uColor3;       /* 薰衣草 */
uniform vec3 uColor4;       /* 樱花粉 */
uniform vec3 uColor5;       /* 蜜桃橙 */


/* ══════════════════════════════════════════════════════════════════════
 * §A  mod-289 值噪声（与 dissolve-v2 同源的哈希）
 * ══════════════════════════════════════════════════════════════════════ */

float mod289f(float x) { return x - floor(x / 289.0) * 289.0; }
vec2  mod289v2(vec2  x) { return x - floor(x / 289.0) * 289.0; }
float permute1(float x) { return mod289f(((x * 34.0) + 10.0) * x); }

/* 简化版 2D 值噪声（标量输出，无梯度） */
float valueNoise(vec2 p) {
  vec2 i = mod289v2(floor(p));
  vec2 f = fract(p);
  float py0 = permute1(i.y);
  float py1 = permute1(i.y + 1.0);
  float h00 = permute1(py0 + i.x) / 144.5 - 1.0;
  float h10 = permute1(py0 + i.x + 1.0) / 144.5 - 1.0;
  float h01 = permute1(py1 + i.x) / 144.5 - 1.0;
  float h11 = permute1(py1 + i.x + 1.0) / 144.5 - 1.0;
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  return mix(mix(h00, h10, u.x), mix(h01, h11, u.x), u.y);
}

/* 3 层 FBM（极光背景 + 流体颜色采样共用） */
float fbm3(vec2 st, float time) {
  float v = 0.0;
  v += 0.5  * valueNoise(st * 0.5 + vec2(time * 0.06, time * 0.04));
  v += 0.35 * valueNoise(st * 1.0 + vec2(-time * 0.04, time * 0.07));
  v += 0.15 * valueNoise(st * 2.0 + vec2(time * 0.09, -time * 0.05));
  return v;
}


/* ══════════════════════════════════════════════════════════════════════
 * §B  极光背景渐变（5 色加权混合）
 * ══════════════════════════════════════════════════════════════════════ */

vec3 auroraGradient(vec2 uv, float time) {
  float aspect = uResolution.x / uResolution.y;
  vec2 st = vec2(uv.x * aspect, uv.y) + (uMouse - 0.5) * 0.3;

  float n1 = fbm3(st, time);
  float n2 = fbm3(st + vec2(5.2, 1.3), time * 0.8);
  float dist = length(uv - 0.5) * 2.0;

  float w1 = smoothstep(-0.1, 0.4, n1 * 0.6 + (1.0 - uv.x) * 0.3 + (1.0 - uv.y) * 0.2 - 0.2);
  float w2 = smoothstep(-0.1, 0.4, n2 * 0.6 + uv.x * 0.3 + (1.0 - uv.y) * 0.2 - 0.2);
  float w3 = smoothstep(-0.1, 0.4, n1 * 0.5 + n2 * 0.3 + (1.0 - dist) * 0.3 - 0.15);
  float w4 = smoothstep(-0.1, 0.4, -n1 * 0.5 + (1.0 - uv.x) * 0.3 + uv.y * 0.3 - 0.2);
  float w5 = smoothstep(-0.1, 0.4, -n2 * 0.5 + uv.x * 0.3 + uv.y * 0.3 - 0.2);
  float wSum = w1 + w2 + w3 + w4 + w5 + 0.0001;

  return (uColor1*w1 + uColor2*w2 + uColor3*w3 + uColor4*w4 + uColor5*w5) / wSum;
}


/* ══════════════════════════════════════════════════════════════════════
 * §C  SDF 基本体 + Metaball 融合
 * ══════════════════════════════════════════════════════════════════════ */

/* 球体 SDF：p 到球心的距离减去半径 */
float sdSphere(vec3 p, float r) {
  return length(p) - r;
}

/*
 * 圆角矩形 SDF（3D 版）——中央容器的形体。
 *
 * b = 半尺寸（不含圆角），r = 圆角半径。
 * Apple 风格的大圆角：r 占短边 30-40% 时产生"连续曲率"视觉。
 *
 * @param p  采样点（已平移到矩形中心为原点）
 * @param b  半尺寸 vec3(halfWidth, halfHeight, halfDepth)
 * @param r  圆角半径
 */
float sdRoundBox(vec3 p, vec3 b, float r) {
  vec3 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0) - r;
}

/*
 * 胶囊 SDF——按钮的液态形体。
 * 沿 X 轴延伸 h 长度，两端半径 r 的半球封口。
 */
float sdCapsule(vec3 p, float h, float r) {
  p.x = p.x - clamp(p.x, -h, h);
  return length(p) - r;
}

/*
 * 光滑最小值（Smooth Minimum）——metaball 融合的灵魂。
 *
 * 两个 SDF 场在 k 范围内平滑过渡（而非硬取 min），
 * 产生有机的"融合/分离"效果。k 越大融合越柔和。
 *
 * 公式：polynomial smooth min（Inigo Quilez 经典方案）
 *   h = clamp(0.5 + 0.5*(b-a)/k, 0, 1)
 *   result = mix(b, a, h) - k*h*(1-h)
 */
float smin(float a, float b, float k) {
  float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);
  return mix(b, a, h) - k * h * (1.0 - h);
}


/* ══════════════════════════════════════════════════════════════════════
 * §D  非线性运动——Lissajous 曲线 + 弹簧缓动
 *
 * 每个 metaball 沿独立的 Lissajous 曲线运动：
 *   - 各轴频率比用无理数（黄金比例 1.618）错开，避免周期性重复
 *   - smoothstep 缓动在极值点产生"停顿-滑行"的非线性节奏
 *   - 呼吸缩放：半径随时间做正弦波动（生命感）
 *   - 鼠标吸引：流体微微偏向光标方向
 * ══════════════════════════════════════════════════════════════════════ */

/* 非线性缓动函数：在 0 和 1 附近减速，中间加速 */
float easeInOut(float t) {
  return smoothstep(0.0, 1.0, t);
}

/*
 * 计算第 id 个 metaball 的世界坐标位置。
 *
 * @param id    球体编号（0-4）
 * @param t     时间（秒）
 * @param mouse 鼠标偏移（-0.5 到 0.5）
 */
vec3 ballPosition(float id, float t, vec2 mouse) {
  /* 黄金比例相位偏移——每个球的运动轨迹完全独立 */
  float phase = id * 1.618;
  /* 速度差异：不同球体的运动节奏不同（整体慢速——治愈系氛围） */
  float speed = 0.10 + id * 0.025;

  /* Lissajous 参数——各轴频率比为无理数，永不重复 */
  float tx = t * speed + phase;
  float ty = t * speed * 0.618 + phase * 2.3;
  float tz = t * speed * 0.382 + phase * 3.7;

  /*
   * 非线性节奏：对 sin 的输入施加缓动。
   * fract 取周期内位置 → easeInOut 扭曲时间 → 重映射到角度
   * 效果：球体在极值点短暂停顿，然后流畅滑向下一个位置
   */
  float ex = easeInOut(fract(tx * 0.15)) * 6.283185;
  float ey = easeInOut(fract(ty * 0.12)) * 6.283185;
  float ez = easeInOut(fract(tz * 0.10)) * 6.283185;

  /* Lissajous 曲线（分散到更大范围，配合更多更小的流体） */
  float x = sin(ex) * 2.8;
  float y = cos(ey) * 1.8;
  float z = sin(ez) * 1.2;

  /* 鼠标吸引：流体微微偏向光标方向（交互感） */
  x += mouse.x * 0.3;
  y -= mouse.y * 0.25;

  return vec3(x, y, z);
}

/*
 * 第 id 个 metaball 的呼吸半径。
 * 基础半径 + 正弦呼吸波动，各球相位不同。
 */
float ballRadius(float id, float t) {
  /* 小体积流体（0.18-0.30），数量多但每个都小巧玲珑 */
  float base = 0.18 + id * 0.013;
  float breathe = sin(t * 0.4 + id * 2.1) * 0.04;
  return base + breathe;
}


/* ══════════════════════════════════════════════════════════════════════
 * §E  场景 SDF——10 个小型 metaball smooth-union
 * ══════════════════════════════════════════════════════════════════════ */

/*
 * 场景距离场：10 个 metaball 用 smin 融合。
 *
 * 融合系数 k=0.4：小体积流体用较小的融合半径，
 * 保持各球体的个体轮廓同时在相邻处产生有机过渡。
 */
/*
 * 中央容器的微振位置。
 * 锚定在画面中心 (0,0,0)，仅做极微幅的呼吸式浮动（±0.015 单位）。
 * 与流体球的大幅 Lissajous 运动形成"稳定锚+漂浮粒子"的对比。
 */
vec3 cardPosition(float t) {
  return vec3(
    sin(t * 0.15) * 0.015,             /* 水平微颤 */
    cos(t * 0.12) * 0.02,              /* 垂直微浮 */
    sin(t * 0.08) * 0.01               /* 前后微呼吸 */
  );
}

float sceneSDF(vec3 p, float t, vec2 mouse) {
  float d = 1e10;
  float k = 0.4; /* 流体球融合系数 */

  /* ── 中央圆角矩形容器 ──
   * 半尺寸 (1.25, 0.85, 0.06)：宽扁的面板形体。
   * 圆角 0.28：Apple 风格连续曲率大圆角（占短边 ~33%）。
   * 用较大的 smin k=0.5 让流体触碰容器时产生柔和融合波纹。
   */
  vec3 cardPos = cardPosition(t);
  d = sdRoundBox(p - cardPos, vec3(2.2, 0.42, 0.05), 0.22);

  /* ── 按钮胶囊——容器下方，紧凑饱满 ── */
  vec3 btnPos = cardPos + vec3(0.0, -0.72, 0.0);
  btnPos.y += sin(t * 0.2) * 0.01;
  d = smin(d, sdCapsule(p - btnPos, 0.22, 0.13), 0.25);

  /* ── 10 个流体球——用稍大的 k=0.5 融入容器 ── */
  d = smin(d, sdSphere(p - ballPosition(0.0, t, mouse), ballRadius(0.0, t)), 0.5);
  d = smin(d, sdSphere(p - ballPosition(1.0, t, mouse), ballRadius(1.0, t)), 0.5);
  d = smin(d, sdSphere(p - ballPosition(2.0, t, mouse), ballRadius(2.0, t)), 0.5);
  d = smin(d, sdSphere(p - ballPosition(3.0, t, mouse), ballRadius(3.0, t)), 0.5);
  d = smin(d, sdSphere(p - ballPosition(4.0, t, mouse), ballRadius(4.0, t)), 0.5);
  d = smin(d, sdSphere(p - ballPosition(5.0, t, mouse), ballRadius(5.0, t)), 0.5);
  d = smin(d, sdSphere(p - ballPosition(6.0, t, mouse), ballRadius(6.0, t)), 0.5);
  d = smin(d, sdSphere(p - ballPosition(7.0, t, mouse), ballRadius(7.0, t)), 0.5);
  d = smin(d, sdSphere(p - ballPosition(8.0, t, mouse), ballRadius(8.0, t)), 0.5);
  d = smin(d, sdSphere(p - ballPosition(9.0, t, mouse), ballRadius(9.0, t)), 0.5);
  return d;
}


/* ══════════════════════════════════════════════════════════════════════
 * §F  射线行进 + 法线 + 光照
 * ══════════════════════════════════════════════════════════════════════ */

/*
 * SDF 法线：用中央差分从距离场梯度计算。
 *
 * 在 p 点沿 ±x, ±y, ±z 微小偏移，采样距离场差值，
 * 归一化后即为表面法线方向。
 */
vec3 calcNormal(vec3 p, float t, vec2 mouse) {
  vec2 e = vec2(0.002, 0.0);
  return normalize(vec3(
    sceneSDF(p + e.xyy, t, mouse) - sceneSDF(p - e.xyy, t, mouse),
    sceneSDF(p + e.yxy, t, mouse) - sceneSDF(p - e.yxy, t, mouse),
    sceneSDF(p + e.yyx, t, mouse) - sceneSDF(p - e.yyx, t, mouse)
  ));
}

/*
 * 射线行进（Ray Marching）核心循环。
 *
 * 从相机原点 ro 沿方向 rd 逐步前进，每步前进距离 = 当前点到场景的最近距离。
 * 当距离小于阈值（0.002）时判定为"命中表面"。
 *
 * @return 命中距离 t（>0 表示命中），-1.0 表示未命中（射线飞出场景）
 */
float rayMarch(vec3 ro, vec3 rd, float t_time, vec2 mouse) {
  float t = 0.0;
  /* 最多 80 步——精度与性能的平衡 */
  for (int i = 0; i < 80; i++) {
    vec3 p = ro + rd * t;
    float d = sceneSDF(p, t_time, mouse);
    /* 命中表面（距离足够小） */
    if (d < 0.002) return t;
    /* 前进距离 = SDF 值（sphere tracing 保证不穿透） */
    t += d;
    /* 超出远平面——终止（避免浪费计算） */
    if (t > 25.0) break;
  }
  return -1.0;
}

/*
 * 软阴影（Soft Shadow）。
 *
 * 从表面点向光源方向做射线行进，
 * 记录路径上最接近其他表面的距离，用于估算半影宽度。
 * 结果 ∈ [0, 1]：0=完全遮挡，1=完全照亮。
 *
 * k 参数控制阴影柔和度——越大越硬。
 */
float softShadow(vec3 ro, vec3 rd, float mint, float maxt, float k, float t_time, vec2 mouse) {
  float res = 1.0;
  float t = mint;
  for (int i = 0; i < 32; i++) {
    float h = sceneSDF(ro + rd * t, t_time, mouse);
    /* 记录最小 h/t 比值——越小阴影越深 */
    res = min(res, k * h / t);
    t += clamp(h, 0.02, 0.2);
    if (t > maxt) break;
  }
  return clamp(res, 0.0, 1.0);
}

/*
 * 环境遮蔽（Ambient Occlusion）近似。
 *
 * 沿法线方向取 5 个采样点，比较期望距离和实际 SDF 值。
 * 差值越大说明该方向上有几何体遮挡→AO 越深。
 */
float calcAO(vec3 pos, vec3 nor, float t_time, vec2 mouse) {
  float occ = 0.0;
  float sca = 1.0;
  for (int i = 0; i < 5; i++) {
    float h = 0.01 + 0.12 * float(i) / 4.0;
    float d = sceneSDF(pos + h * nor, t_time, mouse);
    occ += (h - d) * sca;
    sca *= 0.95;
  }
  return clamp(1.0 - 3.0 * occ, 0.0, 1.0);
}


/* ══════════════════════════════════════════════════════════════════════
 * §G  主函数——合成背景 + 3D 流体
 * ══════════════════════════════════════════════════════════════════════ */

void main() {
  /* ---- 屏幕 UV 和宽高比修正 ---- */
  vec2 uv = vUV;
  float aspect = uResolution.x / uResolution.y;

  /* 鼠标偏移（用于流体吸引和背景偏移） */
  vec2 mouse = uMouse - 0.5;

  /* ---- 第一层：极光背景渐变 ---- */
  vec3 bgColor = auroraGradient(uv, uTime);

  /* ---- 第二层：3D Metaball 射线行进 ---- */

  /*
   * 相机设置（简单针孔模型）：
   *   - ro: 相机位置，在 z=-4.5 处向正 z 方向看
   *   - rd: 射线方向，由像素坐标 + 焦距 fov 决定
   *   - fov: 焦距 1.2 ≈ 45° 视角（不太鱼眼，不太望远）
   */
  float fov = 1.2;
  vec2 screenCoord = (gl_FragCoord.xy - 0.5 * uResolution) / uResolution.y;
  vec3 ro = vec3(0.0, 0.0, -4.5);
  vec3 rd = normalize(vec3(screenCoord, fov));

  /* 射线行进——寻找流体表面 */
  float hitDist = rayMarch(ro, rd, uTime, mouse);

  if (hitDist > 0.0) {
    /* ---- 命中流体表面 ---- */
    vec3 hitPos = ro + rd * hitDist;
    vec3 normal = calcNormal(hitPos, uTime, mouse);

    /* 光源方向（从右上方照射）*/
    vec3 lightDir = normalize(vec3(0.6, 0.8, -0.5));

    /* Phong 漫反射 */
    float diffuse = max(dot(normal, lightDir), 0.0);

    /* Phong 镜面高光（指数 64 = 较锐利的高光点） */
    vec3 halfVec = normalize(lightDir - rd);
    float specular = pow(max(dot(normal, halfVec), 0.0), 64.0);

    /*
     * Fresnel 效应（Schlick 近似）：
     * 视线与表面越接近平行 → 反射率越高 → 边缘辉光。
     * 这是流体半透明感的关键——边缘亮，中心透。
     */
    float fresnel = pow(1.0 - max(dot(normal, -rd), 0.0), 3.0);

    /* 软阴影 */
    float shadow = softShadow(hitPos + normal * 0.01, lightDir, 0.02, 5.0, 16.0, uTime, mouse);

    /* 环境遮蔽 */
    float ao = calcAO(hitPos, normal, uTime, mouse);

    /*
     * 颜料混合着色（Paint Mixing）：
     *
     * 每个 metaball 是一团独立颜色的"颜料"。
     * 在命中点重新计算各球的距离，用距离反比作为权重，
     * 加权混合各球颜色——融合区域自然产生颜料混色效果。
     * 就像多种彩色颜料流体搅拌在一起。
     */

    /*
     * 透明泡泡材质——无自身颜色，纯靠光影定义形体。
     *
     * 核心：Fresnel 边缘高光 + 镜面反射 + 折射扭曲背景。
     * 中心几乎完全透明（能看穿到极光背景），
     * 边缘因 Fresnel 效应凝聚出白色轮廓光。
     * 像肥皂泡/玻璃球一样只靠光影存在。
     */

    /* ---- 折射：扭曲背景 UV 模拟透镜效果 ---- */
    vec2 refractUV = uv + normal.xy * 0.04;
    vec3 refractedBg = auroraGradient(refractUV, uTime);

    /*
     * 判断命中点是否在按钮胶囊区域——
     * 按钮区域使用粉色半透明液态材质（而非纯透明泡泡）。
     * 通过检测命中点到按钮胶囊的距离判定。
     */
    vec3 btnCenter = cardPosition(uTime) + vec3(0.0, -0.72, 0.0);
    btnCenter.y += sin(uTime * 0.2) * 0.01;
    float btnDist = sdCapsule(hitPos - btnCenter, 0.22, 0.13);
    /* btnDist < 0.15 说明在按钮区域内或极近——使用粉色材质 */
    float btnMix = smoothstep(0.15, 0.0, btnDist);

    /* 按钮粉色——直接用高饱和硬编码粉，不依赖淡粉彩令牌 */
    vec3 btnTint = vec3(1.0, 0.42, 0.60);

    /* ---- 合成光影（区分按钮 vs 泡泡） ---- */
    vec3 litColor;
    float alpha;

    if (btnMix > 0.01) {
      /* ── 按钮区域：粉色半透明液态 ── */
      vec3 btnLit = btnTint * (0.5 + 0.4 * diffuse * shadow) * ao
                  + specular * vec3(1.0) * 0.5 * shadow
                  + fresnel * btnTint * 0.4
                  + fresnel * vec3(1.0) * 0.15;
      /* 纯泡泡部分 */
      vec3 bubbleLit = refractedBg * ao * 0.95
                     + specular * vec3(1.0) * 0.7 * shadow
                     + fresnel * vec3(1.0) * 0.55
                     + fresnel * bgColor * 0.15
                     + pow(fresnel, 3.0) * vec3(1.0) * 0.25;
      /* 按钮/泡泡混合 */
      litColor = mix(bubbleLit, btnLit, btnMix);
      float btnAlpha = 0.70 + fresnel * 0.25;
      float bubbleAlpha = 0.06 + fresnel * 0.5 + specular * 0.3;
      alpha = mix(bubbleAlpha, btnAlpha, btnMix);
    } else {
      /* ── 非按钮区域：纯透明泡泡 ── */
      litColor = refractedBg * ao * 0.95
               + specular * vec3(1.0) * 0.7 * shadow
               + fresnel * vec3(1.0) * 0.55
               + fresnel * bgColor * 0.15
               + pow(fresnel, 3.0) * vec3(1.0) * 0.25;
      alpha = 0.06 + fresnel * 0.5 + specular * 0.3;
    }

    bgColor = mix(bgColor, litColor, alpha);
  }

  /* ---- 调光（焦点模式） ---- */
  bgColor *= (1.0 - uDim * 0.65);

  /* ---- 预乘 alpha 输出 ---- */
  gl_FragColor = vec4(bgColor, 1.0);
}
`;
