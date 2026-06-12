# 「一吐为快 (Exhale)」技术路线

> 状态：**待用户审阅**　·　日期：2026-06-12　·　配套文档：[核心风格约束](./2026-06-12-style-constraints.md)
>
> 本文档定义技术栈、架构、核心特效管线与全部统一参数口径。
> §14 记录了调研、对抗性审查与用户决策共 19 处冲突的裁决，实现阶段不得重新发明与裁决相悖的方案。

---

## 1. 技术栈与依赖清单（版本于 2026-06-12 联网核实）

| 类别 | 选择 | 版本 | 说明 |
|---|---|---|---|
| 框架/构建 | **Next.js 静态导出**（`output: 'export'`，App Router） | 16.2.x | **用户裁决（§14-18）：需要 SEO**——每语言预渲染 HTML + meta/hreflang/sitemap。产物为纯静态 `out/`，无服务器运行时 |
| UI 库 | **React** + TypeScript | 19.2.x / TS 6.0.x | |
| 样式 | **Tailwind CSS v4**（`@theme` 即设计令牌）+ 少量原生 CSS keyframes | 4.3.x | 令牌=原生 CSS 变量，canvas 引擎可 `getComputedStyle` 读同一组变量 |
| UI 动效 | **motion**（`motion/react`） | 12.x | 弹簧/入退场/编排；**仅限 CSP 安全子集**（§14-13） |
| 图标 | **@phosphor-icons/react** | 2.x | tree-shake 后按用量 ~5KB 计入预算（风格约束 §6 强制全站唯一图标库） |
| 噪声 | **自带 OpenSimplex2 实现**（~150 行详注） | — | 裁决不引 simplex-noise 包，保"引擎零依赖"叙事一致；simplex 专利已过期无风险 |
| i18n | **自研轻量方案**（<80 行） | — | 零依赖、完全类型安全、最利隐私审计 |
| 状态管理 | React 内建（useState/useReducer + Context） | — | 不引 zustand |
| 消散/极光引擎 | **自研**（零运行时依赖，~400 行带详注 TS） | — | <15KB min+gz |
| 构建期工具 | cn-font-split（字体切片）、子集器 | — | 仅 devDependencies，不进运行时 |

**明确不引入**：Vite（原裁决，被用户的 SEO 需求推翻——Next.js 静态导出可预渲染每语言 HTML，
SPA 做不到，见 §14-18）、GSAP（SplitText 路线已废弃，§14-1）、three.js/pixi.js（百 KB 级，
为单一特效不划算）、react-i18next/lingui（对 <100 条文案过度设计）、zustand、
任何 analytics/error-tracking SDK；**站内不用 `next/link`**（其 prefetch 与客户端导航会
fetch RSC `.txt` 载荷，撞 `connect-src 'none'`，见 §14-19——本站每个 locale 页面完全独立，
无客户端路由需求）。

**体积预算（gzip）**：首屏 JS ≤ 150KB（Next App Router 运行时 + React ~95 + motion ~18 +
图标 ~5 + 应用含 7 语言文案与引擎 ~30）；CSS ≤ 20KB；首屏字体精确子集 ≤ 100KB；
输入区 CJK 高频切片集（目标 ≤2MB）为**空闲固定预取**、不计入首屏（§14-12）。
HTML 已预渲染（文字内容不依赖 JS），4G 网络 LCP < 1.5s 仍可达。

---

## 2. 架构总览与目录结构

核心原则：**特效引擎是框架无关的命令式模块**（`effects/` 内禁止 import React），
动画帧循环绝不触发 React 重渲染；React 只负责 UI 壳与状态机。

```
exhale/
├─ public/
│  ├─ _headers              # CSP 等安全头（构建拷入 out/，见 §9）
│  ├─ fonts/                # 子集化 woff2 全自托管（精确子集 + 高频切片集）
│  ├─ robots.txt
│  └─ favicon.svg
├─ src/
│  ├─ app/                  # Next.js App Router（全部页面静态生成）
│  │  ├─ layout.tsx         #   根布局：<html translate="no">、字体 preload、全局样式
│  │  ├─ page.tsx           #   / = zh-CN 默认页（不另设 /zh-CN，避免重复内容）
│  │  ├─ [locale]/          #   /zh-TW /en /ja /ru /de /fr（generateStaticParams 枚举）
│  │  │  ├─ layout.tsx      #     每语言 lang 属性
│  │  │  └─ page.tsx        #     generateMetadata：每语言 title/description/hreflang
│  │  └─ sitemap.ts         #   构建期生成 sitemap.xml（7 个 URL）
│  ├─ components/           # ExhaleApp（页面壳+状态机 §3，'use client'）/ EmotionInput /
│  │                        # ReleaseButton / GlassPanel / LanguageSwitcher /
│  │                        # PrivacyBadge / Afterglow
│  ├─ effects/              # ★ 自研引擎，零 React 依赖
│  │  ├─ engine/            #   rAF 循环、粒子池(SoA)、噪声、WebGL 封装
│  │  ├─ dissolve/          #   文字→灰烬管线（§4）
│  │  ├─ aurora/            #   极光控制器（v1 操纵 CSS 类/变量，§7）
│  │  └─ index.ts           #   唯一公共 API
│  ├─ hooks/                # useDissolveEffect（ref+生命周期桥接）/ useReducedMotion
│  ├─ i18n/                 # messages/{zh-CN,zh-TW,en,ja,ru,de,fr}.ts + types（§8）
│  └─ styles/               # tokens.css（@theme 设计令牌）+ globals.css（keyframes）
├─ scripts/
│  └─ csp-postbuild.mjs     # 提取内联 script 为外部文件 + 重写 HTML（§9 / §14-19）
├─ docs/                    # MEMORY.md / memory/ / plan/ / TODO.md
├─ next.config.ts           # output: 'export'、images.unoptimized 等
└─ tsconfig.json
```

页面是服务器组件（产出纯静态 HTML 利于 SEO），交互整体收进 `ExhaleApp`
（'use client' 边界）；特效引擎与 React 的接缝仍仅限 hooks/。

---

## 3. 全局状态机（七态，对齐交互旅程六阶段+呼吸仪式）

```
        ┌────────────────────────────────────────────────┐
        ▼                                                │
idle ──focus──▶ typing ──长按──▶ charging ──蓄力满+松手──▶ releasing ──粒子归零──▶ afterglow ──3~4s──▶ reset ─┘
                  ▲                │ 提前松手/指针移出（WCAG 2.5.2 指针取消）
                  └────────────────┘ （温柔取消，文字无恙）
idle/typing ──空输入长按蓄力满──▶ breathing（纯呼吸仪式）──▶ idle
```

`charging` 有两种进入模式（同一状态，参数不同）：
**长按模式**（按住 2.5–3s，呼吸引导，提前松手/移出=取消）与
**快速模式**（单击按钮或 textarea 内 Ctrl/Cmd+Enter → 0.8s 短预备自动完成，"深呼吸——"文案）。
两者蓄力满都进入 `releasing`。

| 状态 | UI | 极光 | 焦点 |
|---|---|---|---|
| `idle` | 输入框就绪、placeholder 轮换 | 正常漂移 | 桌面 autofocus，移动端不弹键盘 |
| `typing` | 专注模式：角落 UI 淡出 | `calm()`：减速降饱和 | textarea |
| `charging` | 圆环充能、呼吸引导文案、textarea 锁定 | 继续 calm | 按钮 |
| `releasing` | textarea 隐藏→镜像层+粒子接管；2s 后可轻点加速；**开始时主动 blur() 收起移动端键盘** | `hold()`：屏息暂停 | 移至结果容器（tabIndex=-1） |
| `afterglow` | 留白 1.5–2s → 安慰语 + aria-live 播报 | `swell()`：轻微亮一档后恢复 | 结果容器 |
| `reset` | 输入框浮回、清空、新 placeholder | 恢复正常 | 送回 textarea |
| `breathing` | 呼吸动画 + 专属文案 | calm | 按钮 |

转移守卫：`releasing` 期间禁止再次触发；`visibilitychange` 隐藏时引擎暂停并冻结时钟；
`webglcontextlost` 时若处于 `releasing` 则直接跳 `afterglow`（文字已清空——**释放语义不可逆，符合隐私承诺**）。

### 引擎公共 API 契约

```ts
// effects/index.ts —— React 世界与引擎世界的唯一接缝
createDissolveEngine(canvas: HTMLCanvasElement, opts: {
  tier: PerfTier;                 // 性能档位（§5 探测结果）
  reducedMotion: boolean;         // true 时走 1.2s 淡出管线，不生成粒子
}): {
  prewarm(): Promise<void>;       // 空闲时：编译 shader、预分配 buffer
  dissolve(spec: {
    cells: GlyphRaster[];         // 镜像层光栅化结果（§4.2，按行分块）
    theme: FxTheme;               // {ember, ash, glow} ← 风格约束 §1.3 的 --fx-* 三变量
    durationCap: number;          // 总时长 T_total（§6 的 durationCap 函数，4–10s）
    onPhase(p: 'sweep'|'tail'): void;
    onComplete(): void;
  }): { accelerate(): void; dispose(): void };
  pause(): void; resume(): void; destroy(): void;
}

createAuroraController(root: HTMLElement): {
  calm(): void; hold(): void; swell(): void; normal(): void; // v1 = 切换 CSS 类/变量
}
```

---

## 4. 核心特效：文字 → 灰烬随风消散

技术路线（§14-1 裁决）：**离屏 canvas 像素采样 + 自研 WebGL2 点精灵**（CPU 模拟 + GPU 渲染，
一次 drawArrays(gl.POINTS)），WebGL1 自动回退，Canvas2D ≤2.5k 粒子兜底，
reduced-motion 走无粒子淡出。容量分析：本站峰值需求 ~40k 粒子，
WebGL 点精灵路线桌面可跑 50k–200k@60fps，恰在舒适区；GPGPU/WebGPU 均为过度设计（留作 P2+）。

### 4.1 端到端管线

```
[0 预热] 空闲时（统一 idle() 封装：rIC 可用则用，否则 setTimeout ~200ms——rIC 在全部
        稳定版 Safari 默认不可用，禁止裸调）创建 GL 上下文（alpha:true,
        premultipliedAlpha:true, antialias:false）、编译 shader、按最高档预算
        预分配 Float32Array(SoA) 与 GPU buffer
[1 触发] 蓄力满+松手 → 读 textarea.value + getComputedStyle（font 简写/行高/颜色）→ 锁定输入
        → await document.fonts.ready（textarea 已用该字体渲染过，此为零成本保险）
[2 光栅化] 镜像层方案（§4.2）→ 离屏 canvas 逐行 fillText，尺寸 = 内容盒 × clamp(dpr,1,2)
[3 采样] getImageData 一次（非每帧）→ 步长 k 双层循环 → alpha>96 发射粒子
        → 位置加 ±k/2 抖动去网格感 → 逐像素读 RGB 作为粒子基色（emoji 保色，§14-10）
        → 超预算按 budget/估算数 概率均匀抽稀（保字形密度，优于加大 k）
        → 完毕立即 canvas.width=0 释放（iOS canvas 内存池）
[4 交接] **逐行渐进交接**（不是整体 color:transparent）：燃烧前沿到达某行时，该行
        DOM 文字才转 transparent、其粒子开始激活；前沿未到的行保持 DOM 渲染（清晰可读）
        ——"前 1s 字仍可辨"由 DOM 行保证，粒子不承担静态可读任务（§14-15）。
        WebGL 覆盖层全屏 fixed、pointer-events:none；粒子初始位置 =
        内容坐标系采样坐标/dpr − scrollTop + 元素视口偏移（滚动映射见 §4.2）
[5 循环] rAF；dt=clamp(now-prev,0,33ms)；燃烧前沿波次激活（delay 字段，**u<0 即未激活
        的粒子不渲染**，u 钳制 ≥0）；半隐式欧拉积分（§4.3）
        → 脏区段 bufferSubData → drawArrays(POINTS)
        → fragment shader：smoothstep 软圆盘 × 颜色 ramp(u) × alpha(u)，预乘 alpha 普通混合
        （禁纯加色——浅色主题下粒子会不可见）
[6 清理] 活跃归零 → 覆盖层淡出 → **清空 textarea.value（数据从未离开内存）** → 停 rAF
        → 保留 GL 上下文复用。注册 webglcontextlost/restored、visibilitychange 暂停
```

### 4.2 光栅化几何：镜像层方案（关键技术决策）

textarea 的值不是 DOM 文本节点，`Range.getClientRects()` 不可用——采用业界标准的
**镜像 div**：复刻 textarea 全部排版样式（font/line-height/padding/white-space:pre-wrap/
word-break/宽度），`releasing` 开始时镜像层接管显示（textarea 隐藏），对镜像 div 用
Range API 取每行几何，逐行 fillText 到离屏 canvas。

- **canvas font 串必须从 `getComputedStyle` 拼装**，与 CSS 字体链逐字一致——
  子集外字符的回退字形在 DOM 与 canvas 间自动保持一致（根除"粒子长在错的地方"）。
- **滚动几何（镜像 div 的两个经典翻车点，规格强制）**：
  ① 镜像 div 宽度取 `textarea.clientWidth`（**已扣除滚动条**，不是 offsetWidth），
  并复刻 `overflow-y`/`scrollbar-gutter` 设置——否则滚动条出现后折行位置整体错位；
  ② 交接瞬间执行 `mirror.scrollTop = textarea.scrollTop`；行几何与粒子坐标统一在
  **内容坐标系**计算，渲染时再减 scrollTop 映射到视口。
- **超长文本**：按行分块光栅化（每块 ≤ 4096² 像素预算，兼容 iOS 15–17 canvas 上限），
  燃烧前沿从首行扫到末行，镜像层随前沿缓慢自动滚动（"风读到哪里，吹散到哪里"，
  前沿位置是 elapsed time 的确定性函数，React 侧可开环驱动滚动）。
- **alpha 原型验证清单**：长文本分块光栅化；**滚动状态下交接无跳变**；
  滚动条平台（Windows/Android 经典滚动条）折行一致性。
- 字素簇安全：canvas 光栅化天然规避 ZWJ/肤色修饰符拆分问题（无需 Intl.Segmenter 拆字）。

### 4.3 物理数学模型

**风场——2D curl noise（无散度，Bridson 2007）**：取标量势 ψ(x,y,t) = 多八度 simplex，
速度场 `v = (∂ψ/∂y, −∂ψ/∂x)`。div v ≡ 0（混合偏导相等）→ 不可压缩流、无源无汇，
粒子不聚团不发散，流线天然呈烟/风回旋质感。
偏导用中心差分：`∂ψ/∂x ≈ [ψ(x+ε)−ψ(x−ε)]/2ε`，ε≈1–3px；
时变用 3D simplex `ψ(x·s, y·s, t·τ)`，s≈0.002–0.005 px⁻¹（涡旋尺度），τ≈0.1–0.3 s⁻¹；
叠 2–3 八度 `ψ = Σ 0.5^k·noise(2^k·s·p, t)`，高频八度给灰烬细碎抖动。

**成本模型（裁决：粗网格求值，与粒子数解耦，§14-14）**：逐粒子求 curl 是
每粒子每帧 4 次/八度 × 2–3 八度 = 8–12 次 simplex（40k 粒子 ≈ 480k 次/帧 ≈ 10–19ms，
**会撑爆帧预算**，禁止采用）。改为：每帧在覆盖活跃粒子包围盒的粗网格
（单元 ~24px，典型 ≤ 60×40 = 2400 点）上求 curl 场缓存，粒子做双线性插值采样
——网格 2400 点 × 12 次 ≈ 28.8k 次/帧 < 1ms，八度数随便加；粒子侧仅插值（廉价）。
§13 验收含风场求值耗时微基准断言。

**每粒子受力**（向右上飘升的"释然"叙事，方向随主题可配）：

| 力 | 公式/量级 | 语义 |
|---|---|---|
| 基础风 W | 恒定 `(60, −15)` px/s | 向右上缓飘 |
| 湍流 | `k_c·curl(p·s, t)`，k_c≈50–150（±30% 抖动） | 回旋质感 |
| 浮力 B | `(0, −g_b·e^(−age/τ_T))`，g_b≈40–80，τ_T≈0.8–1.5s | 热灰初期上升，随"冷却"停止 |
| 重力 G | `(0, +8~20)` px/s² | 烧尽的灰微微下沉，与浮力衰减构成"先升后落" |
| 阻力 | 指数形式见下 | 微粒低雷诺数，线性 Stokes 阻力即可 |

**积分——半隐式（辛）欧拉 + 指数阻力**（行业标准，任意 dt 无条件稳定）：

```
v ← (v + a·dt) · e^(−c_d·rawDt)   // a = 风 + 湍流 + 浮力 + 重力（加性力，不含阻力）
p ← p + v·dt                       // dt = clamp(rawDt, 0, 33ms)（切回标签页防瞬移）
```

**实现阶段修正（alpha.1 Task 6 裁决，文档与代码同步）**：
① 阻力的指数乘子使用**未钳制的 rawDt**——v(t)=v₀e^(−ct) 是 ODE 的解析解，
任意 dt 无条件稳定，钳制反而错；力积分/位置/age 仍用钳制 dt。
② 原"(v_target − v)·response"目标速度项**删除**（与独立阻力构成双重阻尼，
且与"无外力时纯指数衰减"的单测矛盾）；风/湍流作为**加性加速度**进入，
阻尼由指数阻力独占。注意参数语义随之变化：**终端漂移速度 ≈ W/c_d**
（如 W=(60,−15)px/s²、c_d=2 → 漂移 ≈(30,−7.5)px/s），调参时按此换算。

（Verlet 适合约束系统，对自由飘散粒子无优势，不采用。）

**时长合成模型（自洽闭式，§14-16 裁决，单测必须断言）**：

```
T_total = durationCap = clamp(4s + 字数 × 3ms, 4s, 10s)   // 50 字≈4.2s，2000 字钳到 10s
L_max   = clamp(0.45 × T_total, 2.0s, 4.5s)               // 寿命随总时长缩放
L       ∈ [0.55, 1.0] × L_max（每粒子随机）
T_sweep = T_total − 0.3s − L_max                           // 恒等式 ⇒ 最后一粒粒子
delay   = d_norm × T_sweep + rand(0, 0.3s)                 //   消亡时刻 ≤ T_total 恒成立
d_norm  = (0.4·x_norm + 1.4·y_norm) / max_over_content(0.4·x + 1.4·y)  // 按实际内容归一化到 [0,1]
```

校验：T_total=4s → L_max=2.0s、T_sweep=1.7s（短句近乎整体一起飘走，符合直觉）；
T_total=10s → L_max=4.5s、T_sweep=5.2s。消散波从左上向右下扫过（风吹过书页）。

**淡出曲线**：`u = clamp((age−delay)/L, 0, 1)`（**u<0 不渲染**，该行由 DOM 承担显示）；
alpha `α(u) = α₀·(1 − smoothstep(0.45, 1, u))`——前 45% 生命期满格，后程加速消散；
尺寸 `s(u) = s₀·(1+0.4u)·(1−u²)`——先微膨化再坍缩归零，s₀ ≈ k×dpr 略大（盖住采样间隙）；
可选余烬闪烁 `α *= 0.85+0.15·sin(13t+seed)`（仅前 25% 生命期）。

**颜色**：`c(u) = 基色 →(u:0~0.2)→ --fx-ember 暖金橙 →(0.2~0.55)→ --fx-ash 暖灰白 → 透明`，
shader 内 mix 链实现；ramp 三色从 CSS 变量读取（主题契约见风格约束 §1.3），换肤=换变量。

### 4.4 CJK 采样密度

汉字墨水覆盖率 20–30%，笔画宽 ≈ F·dpr/14~/10。步长 k ≤ 笔画宽才能保笔画连续：
F=24px、dpr=2 时 k=2 ≈ 144 粒/汉字（笔画清晰）、k=3 ≈ 64 粒、k=5 起高密字糊成团但飘散观感不损。
拉丁字母墨水量为汉字 1/3–1/2，混排无需区别对待。

---

## 5. 性能分级与自适应（三层检测）

**预算语义（裁决，§14-15）**：粒子预算 = **并发活跃粒子峰值**（渲染容量口径，与 §5
微基准的推导一致），不是单次释放总量。引擎用 SoA 槽位池按波次复用：死亡粒子槽位
回收给后续激活波次，`N_concurrent ≈ N_total × L_avg / (T_sweep + L_avg)`。
抽稀按并发口径计算（2000 字 k=3 场景：总量 128k → 并发 ≈51k → 普通桌面 20k 预算
仅需抽稀 ~2.6×，保留 ~25 粒/汉字，处于可辨边界；且逐行渐进交接下静态可读由 DOM
行承担，粒子密度只影响"消散中"的观感）。

1. **静态信号**（同步零成本）：hardwareConcurrency、deviceMemory（仅 Chromium，
   undefined 按 4GB 假设**不降档**）、dpr + `pointer:coarse`。
2. **一次性微基准**（页面空闲）：5k 隐藏粒子跑 10 帧，取中位帧时间 T，
   预算 = 5000×(8ms/T) 再 clamp 进档位；结果存 **sessionStorage**（会话级，列入隐私声明 §9）。
3. **飞行中自适应**：环形缓冲记录 60 帧；p75 > 20ms 时**不砍存活粒子**（视觉突兀），
   而是把剩余生命缩短 30%（加速消散自然减负）+ 下次释放 k+1。

省电：粒子全灭即停 rAF；`document.hidden` 暂停并冻结 age 时钟。

---

## 6. 统一参数表（唯一口径，裁决见 §14）

| 参数 | 值 |
|---|---|
| 粒子预算（**并发活跃峰值**，§5） | 高端桌面 **40k**（k=2，开辉光 pass）/ 普通桌面 **20k**（k=3）/ 高端移动 **12k**（k=4，dpr≤2）/ 低端移动 **5k**（k=5–6，dpr≤1.5，寿命-30%）/ Canvas2D 兜底 **≤2.5k** |
| 消散总时长 | `durationCap = clamp(4s + 字数×3ms, 4s, 10s)`；慢速模式 ~20s 为 P2 设置项 |
| 粒子寿命 | `L_max = clamp(0.45×T_total, 2.0, 4.5)s`，L ∈ [0.55,1]×L_max（§4.3 闭式模型） |
| 蓄力长按 | 2.5–3s；快速单击路径预备 0.8s |
| 留白 | 1.5–2s；安慰语停留 3–4s |
| reduced-motion 降级 | **1.2s** opacity+blur 淡出（全站唯一口径） |
| 文本上限 | **2000 字**（textarea maxLength；≥1800 字浮现温柔计数「风一次能带走的有限」；粘贴超限截断+提示） |
| dpr | clamp ≤ 2（低端移动 ≤1.5） |
| 离屏 canvas | 单块 ≤ 4096²（iOS 15–17 兼容），超限按行分块 |
| 采样 alpha 阈值 | 96（保抗锯齿边缘细笔画） |
| localStorage 白名单 | `exhale.locale`、`exhale.sound`（仅两键；sessionStorage：`exhale.perf` 微基准缓存） |

---

## 7. 极光背景层与 GPU 协同

**v1 极光 = 纯 CSS 光斑层**（风格约束 §4 方案 1，零 JS 零 GPU 上下文）——
与粒子引擎不存在 GPU 资源竞争；`AuroraController` 通过切换根元素 CSS 类/变量实现
`calm / hold / swell / normal` 四态（动画播放速率、饱和度、透明度由 CSS 变量驱动）。

P2 升级 WebGL mesh gradient 时的协同预案：极光与粒子**各自独立 canvas/上下文**
（生命周期不同：常驻 vs 突发）；`releasing` 期间极光层暂停渲染（情感上的"屏息"
与性能让位双赢）；同屏双 GL 仅在 afterglow 的 swell 一瞬重叠，帧预算可控。

---

## 8. i18n 与 SEO（自研轻量方案 + 每语言静态路由）

**路由即语言**（SEO 需求下推翻原"不用 URL 前缀"结论）：
`/` = zh-CN 默认页（不另设 `/zh-CN`，避免重复内容），`/zh-TW` `/en` `/ja` `/ru` `/de` `/fr`
由 `generateStaticParams` 静态生成——共 7 个预渲染 HTML，每页 `lang` 属性正确。

- 每语言一个 TS 模块：`messages/zh-CN.ts` 等，`satisfies Record<MsgKey, string>`
  以 zh-CN 为基准 keyof 派生类型——键名/参数完全类型安全。
- 当前页 locale 来自路由段（构建期确定），文案在服务器组件中直接注入 HTML
  （SEO 可见）；交互文案传入 ExhaleApp。
- **语言切换 = 原生 `<a>` 整页导航**（禁用 next/link，理由见 §1/§14-19）。
  输入框非空时切换语言 → 温柔确认（整页导航会让未释放的文字消失——
  「换语言会让这页的字先随风去，确定吗？」）。
- 首访 `/` 时客户端检测 `navigator.languages`：中文消歧 `zh-Hant/zh-TW/zh-HK/zh-MO → zh-TW`，
  `zh/zh-Hans/zh-CN/zh-SG → zh-CN`，其余取主标签，未命中回退 en——与当前页不符时
  显示**温柔的语言建议条**（不自动跳转，跳转伤 SEO 且粗暴）。
- 手动选择写 `localStorage('exhale.locale')`（白名单键）；下次访问 `/` 时建议条优先用它。

**SEO 清单**：每语言 `generateMetadata`（title/description 用治愈系文案）+
`alternates.languages`（hreflang 七语言 + x-default → `/`）+ canonical；
OG/Twitter 卡片（静态 og 图，极光+标语）；`sitemap.ts` 生成 7 URL；`robots.txt` 全允许；
语义化 HTML（h1 = 标语）。隐私红线不变：**不接任何 Search Console 验证脚本/第三方 SEO 工具**，
站点验证用 DNS 方式。

---

## 9. 隐私架构（核心卖点："不存储不发送"四层可验证）

**第一层——CSP 硬封锁**（任何人查响应头 60 秒可验证），`public/_headers`：

```
/*
  Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; manifest-src 'self'; worker-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; webrtc 'block'
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  X-Frame-Options: DENY
  Cross-Origin-Opener-Policy: same-origin
  Permissions-Policy: accelerometer=(), camera=(), geolocation=(), gyroscope=(), microphone=(), payment=(), usb=(), interest-cohort=()
/assets/*
  Cache-Control: public, max-age=31536000, immutable
/
  Cache-Control: public, max-age=0, must-revalidate
```

`connect-src 'none'` + `webrtc 'block'`（CSP3，不支持的浏览器静默忽略）：
浏览器层面封锁 fetch/XHR/WebSocket/sendBeacon/WebRTC 等**程序化网络通道**。
对外话术用这份可复核清单，**不写"技术上不可能外发"**（绝对化断言可被证伪）。

**已知残余通道及为何可接受**：① 顶层导航（window.location）CSP 管不住——但它是
用户可见的整页跳转，且开源代码可审计无此类代码；② 同源静态资源加载（字体预取、
页面资源）落入托管方日志——已通过"固定预取清单与输入无关"（§14-12）消除信息量；
③ 浏览器自带功能（云输入法、翻译、拼写检查）不受页面控制——能关的已用属性关闭
（spellcheck/translate 等，见第三层）。主动列出残余面比绝对化承诺更经得起审计。

**Next.js 静态导出的内联脚本（裁决 §14-19）**：App Router 静态导出会在 HTML 中内联
`self.__next_f.push(...)` 引导脚本，直接违反 `script-src 'self'`；静态托管无法签发
per-request nonce，App Router 也不支持覆写内部脚本（Next 官方讨论 #54152）。
裁决：**`scripts/csp-postbuild.mjs` 在构建后把全部内联 script 提取为外部 .js 文件并
重写 HTML 引用**——产物确定性、可审计、CSP 保持 `script-src 'self'` 不放宽；
备选方案为 per-build sha256 哈希清单写入 _headers（Cloudflare _headers 单行 2000 字符
上限，7 页 × 多段内联脚本的哈希极易超限，故仅为备选）。postbuild 产物的正确性由
§13 "CSP 违例数 = 0" E2E 断言守护。

JS 经 CSSOM（element.style）设置样式不受 style-src 限制。**motion 仅限 CSP 安全子集**
（§14-13）：禁用 AnimatePresence `mode="popLayout"`、view transitions、optimized appear
等会动态注入 `<style>` 的功能（同样因无 nonce 会被 style-src 'self' 静默拦截）。
（若未来引入需 fetch 的资源再放宽为 `connect-src 'self'`，并同步更新对外话术。）

**第二层——零第三方**：无 analytics/错误上报/RUM；字体全自托管；
自定义域走 Cloudflare 代理时**必须关闭** Rocket Loader / Email Obfuscation / Browser Insights。

**第三层——输入数据生命周期**：用户输入只活在 React state（内存）→
**releasing 期间的镜像 DOM 文本（≤10s，动画结束随 textarea.value 一并立即清除）** →
离屏 canvas → TypedArray → GPU，无任何序列化出口；textarea 必须设
`spellcheck="false"`（**Chrome 增强拼写检查会把文本发给 Google**）、`autocomplete="off"`、
`autocorrect="off"`、`writingsuggestions="false"`；
**html 根元素与镜像层均设 `translate="no"`**（整页翻译对 DOM 文本节点生效——
否则开了自动翻译的用户在释放瞬间，倾诉全文会被发给翻译服务；站点自带 7 语言，
机翻只会破坏体验，全局禁用无代价）；不注册 Service Worker（v1，§14-8）；
错误处理不得把 textarea 值带进任何堆栈/日志。

**第四层——开源可审计**：README/About 声明四件事：代码开源、CSP 封锁程序化网络通道可查、
本地存储 = **localStorage 两个偏好键（语言、声音）+ sessionStorage 一个性能档位缓存
（关闭标签页即消失，不含任何输入内容）**——与 §6 白名单严格一致、60 秒可复现，
依赖清单极小可人工审计。

**声音方案与 CSP 兼容（§14-5 裁决）**：音效用 **Web Audio 纯合成**
（白噪声→低通滤波+LFO 调制=风声，释放瞬间推高截止频率与增益），
零资产下载，CSP 无需开 media-src。风铃采样混合为 P2（届时再评估放宽 `media-src 'self'`）。

---

## 10. 无障碍

- **reduced-motion**：引擎 `reducedMotion` 参数走 1.2s 淡出管线；极光静止；组件级降级（不用全局 0.01ms 暴力规则）。
- **长按的等价路径**（WCAG 2.5.2 指针取消 + 操作等价）：
  指针按下后移出按钮 = 取消蓄力；键盘聚焦按钮**按住** Space/Enter = 蓄力等价（keyup 提前 = 取消）；
  textarea 内 `Ctrl/Cmd+Enter` = 快速路径（0.8s 预备）；单 Enter 保留换行；
  IME 组词期间的 Enter 是选词不触发任何提交；屏幕阅读器/switch 用户用单击快速路径即可完成全部功能（长按只是增强）。
- **焦点管理**：releasing 时焦点移至结果容器（tabIndex=-1 + focus()），reset 时送回 textarea；全站 focus-visible 可见环。
- **屏幕阅读器**：canvas 特效区 `aria-hidden="true"`；释放结果经视觉隐藏的 `aria-live="polite"` 播报本地化文案；textarea 有关联 label（视觉隐藏）；释放后原文从 DOM/state 立即清除（SR 体验与视觉一致）。
- **对比度**：正文 4.5:1 / 大字 3:1（AA）；`prefers-contrast: more` 时提高玻璃不透明度。
- 移动端软键盘：`visualViewport` resize/scroll 实时调整 + `interactive-widget=resizes-content`（Safari 不支持，visualViewport 兜底）+ dvh；releasing 开始主动 blur() 收键盘。

---

## 11. 部署（Cloudflare）

推荐 **Workers static assets**（Pages 已进维护模式，功能对齐）：

```jsonc
// wrangler.jsonc
{ "name": "exhale", "compatibility_date": "2026-06-01",
  "assets": { "directory": "./out", "not_found_handling": "404-page" } }
```

构建 `npm run build`（= `next build`，output:'export' 产出 `out/`）→
`node scripts/csp-postbuild.mjs`（内联脚本外置，§9）；Node 版本环境变量 22；
`_headers` 随 public/ 拷入 out/。每个 locale 是真实静态路径（/en → out/en/index.html），
无需 SPA 回退（404 用 Next 的 not-found 页）。
Pages 路线同样可用（构建命令/输出目录配置即可，无需 wrangler）。

---

## 12. 浏览器支持基线（统一声明）

| 平台 | 最低版本 | 依据 |
|---|---|---|
| iOS / Safari | **16.4+** | backdrop-filter（带 -webkit 前缀）、@property、dvh、OffscreenCanvas 2D 均安全 |
| Chrome / Edge | 110+ | 全特性安全 |
| Firefox | 128+ | @property Baseline |
| Android WebView | 同 Chrome 110+ | |

WebGL2 → WebGL1 → Canvas2D 三级回退链覆盖基线内 100% 设备；WebGPU 不使用（2026-06 覆盖仍 ~70-80%）。
iOS canvas 单块 ≤4096²（兼容 iOS 15–17 存量设备虽低于基线，回退链仍可工作）。
**空闲调度统一 `idle()` 工具封装**（rIC 可用则用，否则 `setTimeout(fn, ~200ms)` 回退）——
`requestIdleCallback` 在全部稳定版 Safari 默认不可用，**禁止裸调**。

---

## 13. 验收与测试

| 项 | 标准 | 方法 |
|---|---|---|
| 帧率 | 消散全程 p75 帧时 ≤ 18ms（≈55fps+），**低端安卓（4GB 千元机）为验收设备** | rAF 采样埋点（仅 dev 构建），真机矩阵：低端安卓 / 中端 iPhone / 桌面 |
| 内存 | 连续 50 次释放，JS heap 增长 < 10% | Playwright + CDP `performance.memory` 自动化 |
| 隐私 | **输入与释放全流程网络请求数 = 0**（空闲预取完成后）；全程仅同源静态 GET 且请求清单固定、与输入内容无关；CSP 头与 §9 完全一致且 **CSP 违例数 = 0**（监听 securitypolicyviolation）；localStorage 仅白名单两键、**sessionStorage 键集合锁死为 {exhale.perf}**；`spellcheck="false"` 与 `translate="no"` 属性存在 | Playwright E2E 断言（CI 必跑，防回归——这是对外承诺） |
| 体积 | §1 预算表 | CI bundle-size 检查 |
| 无障碍 | reduced-motion 降级可用、键盘全流程可达、axe 无严重违例 | Playwright + axe-core |
| 视觉 | 消散动画在 3 主题色/2 模式下不可见性检查（浅色主题粒子必须可见） | 截图对比 |
| i18n | 7 语言全键覆盖（类型系统保证）+ 母语者人工审校安慰语 | tsc + 人工 |
| SEO | 7 个预渲染 HTML 的 lang/canonical/hreflang（含 x-default）正确；sitemap 覆盖 7 URL；每语言 title/description 非空且不重复 | 构建产物断言（CI） |

引擎单测：噪声场无散度数值验证（div v ≈ 0）、积分稳定性（dt=33ms 极端值）、
采样抽稀均匀性、粒子池复用无泄漏、
**时长闭式断言（T_sweep 取最大值时最后一粒粒子消亡时刻 ≤ durationCap）**、
**风场粗网格求值耗时微基准（< 1ms/帧）**。

---

## 14. 冲突裁决记录（最终口径：调研冲突 1–11 + 对抗性审查裁决 12–17 + 用户决策 18–19）

| # | 冲突 | 裁决 | 理由 |
|---|---|---|---|
| 1 | GSAP SplitText 逐字符 vs canvas 像素粒子 | **像素粒子**；GSAP 不引入；释放时间线以交互旅程为唯一基准 | 用户需求原文即"拆分为像素+物理定律"；逐字符 DOM 动画在长文本下必卡死（5000 节点）；像素路线 emoji/字素天然安全 |
| 2 | 粒子预算 2k–8k vs 3k–60k | **效果专项调研的档位表**（§6，取保守值） | 有 WebGL 点精灵容量论证支撑；检测三层方案更完备 |
| 3 | 消散时长 2.4–4s vs 4–12s vs 20s | 基础 4–6s、钳 10s、慢速 20s 为 P2；寿命 L∈[2.5,4.5]s 重推 | 情感体验（峰终定律、<1.5s=被删除感）优先于动效令牌惯例 |
| 4 | reduced-motion 0.6s/1s/3s 四套 + 全局 0.01ms 兜底自相矛盾 | **统一 1.2s** opacity+blur；废弃全局暴力规则，组件级降级 | reduced≠无仪式：时长由文案承接；全局规则会误杀降级动画本身 |
| 5 | 风铃采样 vs CSP `connect-src 'none'`/无 media-src | **Web Audio 纯合成**，CSP 不动；采样混合 P2 | 隐私可验证性是不可妥协卖点，所有功能向它让步 |
| 6 | 繁中/日文走 Google Fonts CDN vs 全自托管 | **全自托管** + cn-font-split 切片（含 TC 与 Klee One），接受构建工作量 | 同上；字体 CDN 请求泄漏 IP/Referer |
| 7 | localStorage 键口径（仅 locale vs +sound） | 白名单两键 `exhale.locale`/`exhale.sound` + sessionStorage `exhale.perf`；对外声明同步此清单 | 声明与实现必须严格一致，"60 秒可复现" |
| 8 | "飞行模式照样工作"承诺 vs 不注册 SW | v1 无 SW；话术弱化为"**页面打开后**断网照常工作"；PWA/SW 为 P2 评估 | 无 SW 时刷新即证伪原话术；审计面优先 |
| 9 | 「谢谢」彩蛋 vs 不读取输入原则 | **删除该彩蛋**；深夜主题与空输入呼吸仪式保留 v1（已有完整规格）；**3% 纸鹤、连续第 5 件 → 移入 P2 池，规格届时补**（均不读输入内容） | 原则一旦有例外，对外叙事即不成立；写进开发文档防止后人复加；无规格的功能不得留在 v1 范围 |
| 10 | emoji 单色化 vs 彩色 | 采样时**逐像素读 RGB 作粒子基色**，ramp 从基色出发 | 颜色是静态属性只上传一次，零每帧成本；彩色 emoji 保色更治愈 |
| 11 | 文本上限 500 vs 5000 | **2000 字**（§6） | 倾诉可能很长（情感）；行分块+并发预算技术可承受（技术）；10s 时长钳制内可完成（体验） |
| 12 | CJK 字体按需切片 vs「零网络请求」承诺（**blocker**：unicode-range 按需请求泄漏输入字符区段，已知攻击类别） | **空闲固定预取高频切片集**（清单固定、与输入无关，覆盖常用字 ≈98%，目标 ≤2MB，超标降级为输入区系统字体）；验收口径改为"输入与释放全流程零请求" | 隐私可验证性 > 字体体验 > 流量成本；请求模式必须与输入内容零相关 |
| 13 | motion 部分功能注入 `<style>` vs `style-src 'self'`（静态托管无 nonce） | motion 仅限安全子集：禁 popLayout / view transitions / optimized appear；CI 断言 CSP 违例=0 | CSP 不可放宽，只能反向约束库用法 |
| 14 | curl noise 逐粒子求值成本（8–12 次/粒/帧）撑爆帧预算 | **粗网格求 curl + 粒子双线性插值**，成本与粒子数解耦 | 风场是低频场，网格插值视觉无损，<1ms/帧 |
| 15 | 一次性整体交接 + 总量抽稀 → 长文本"前 1s 字仍可辨"失守 | **逐行渐进交接**（前沿到行才转粒子，未到行保持 DOM）；预算语义=**并发活跃峰值**，槽位池按波次复用 | 静态可读交给 DOM，粒子只负责"消散中"；并发口径使抽稀率从 ~15% 提升到 ~38% |
| 16 | 燃烧前沿公式与 10s 钳制数学矛盾（字面最大 15.6s） | §4.3 闭式模型：d_norm 按内容归一化、`T_sweep = T_total − 0.3 − L_max`、`L_max = clamp(0.45×T_total, 2, 4.5)s`，恒等式保证不超 cap | 三参数互为约束必须由一个恒等式收口，单测断言 |
| 17 | i18n 动态 import 产生加载后请求 vs 离线/零请求叙事 | 7 语言文案**全部静态打包**（<10KB gzip） | 体积代价可忽略，消除一整类请求面 |
| 18 | Vite SPA vs Next.js 静态导出 | **用户裁决：Next.js 16 静态导出**（`output: 'export'`），推翻原 Vite 裁决 | **需要 SEO**：每语言预渲染 HTML + meta/hreflang/sitemap，SPA 做不到；代价（运行时 +~50KB、CSP 需 postbuild 处理、构建链更重）在 SEO 需求下可接受 |
| 19 | Next 静态导出内联 `self.__next_f` 脚本 vs `script-src 'self'`；客户端导航 fetch RSC `.txt` vs `connect-src 'none'` | postbuild **提取内联脚本为外部 .js** 并重写 HTML（备选：sha256 哈希清单，受 _headers 2000 字符/行限制）；**站内禁用 next/link**，locale 切换用原生 `<a>` 整页导航 | CSP 两条指令均不可放宽；每个 locale 页面独立、无客户端路由需求，next/link 无收益只有请求面 |

---

## 15. 里程碑（版本格式 x.x.x-alpha/beta/rc.x）

| 版本 | 内容 |
|---|---|
| `0.1.0-alpha.1` | 脚手架 + 设计令牌 + 消散引擎原型（镜像层光栅化/滚动交接验证清单 §4.2、单语言） |
| `0.1.0-alpha.2` | 完整风格落地（极光/毛玻璃/赛璐璐/图标）+ 七态状态机 + 蓄力交互 |
| `0.2.0-beta.1` | i18n 七语言 + 无障碍全链路 + 音效合成 + 性能分级 + 字体切片预取管线 |
| `0.3.0-rc.1` | 验收矩阵全绿（性能/隐私/体积 CI）+ 文档完备 |
| `1.0.0` | 发布；P2 池：WebGL 极光、慢速模式、换肤 ramp、PWA、吉祥物、3% 纸鹤彩蛋、连续第 5 件彩蛋（后两项规格届时补，见 §14-9） |
