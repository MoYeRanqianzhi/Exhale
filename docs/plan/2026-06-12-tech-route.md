# 「一吐为快 (Exhale)」技术路线

> 状态：**待用户审阅**　·　日期：2026-06-12　·　配套文档：[核心风格约束](./2026-06-12-style-constraints.md)
>
> 本文档定义技术栈、架构、核心特效管线与全部统一参数口径。
> §14 记录了调研阶段 10 处冲突的裁决，实现阶段不得重新发明与裁决相悖的方案。

---

## 1. 技术栈与依赖清单（版本于 2026-06-12 联网核实）

| 类别 | 选择 | 版本 | 说明 |
|---|---|---|---|
| 构建 | **Vite**（Rolldown 打包器） | 8.0.x | 需 Node 20.19+ / 22.12+ |
| 框架 | **React** + TypeScript | 19.2.x / TS 6.0.x | `@vitejs/plugin-react` 6.x |
| 样式 | **Tailwind CSS v4**（`@theme` 即设计令牌）+ 少量原生 CSS keyframes | 4.3.x | 令牌=原生 CSS 变量，canvas 引擎可 `getComputedStyle` 读同一组变量 |
| UI 动效 | **motion**（`motion/react`） | 12.x | 弹簧/入退场/编排 |
| 噪声 | **simplex-noise** | ~2KB | 或自带 OpenSimplex2 实现（专利已过期，无风险） |
| i18n | **自研轻量方案**（<80 行） | — | 零依赖、完全类型安全、最利隐私审计 |
| 状态管理 | React 内建（useState/useReducer + Context） | — | 不引 zustand |
| 消散/极光引擎 | **自研**（零依赖，~400 行带详注 TS） | — | <15KB min+gz |

**明确不引入**：Next.js（纯客户端单页站用不上 SSR/RSC，CLAUDE.md 中 Vite/Next 矛盾以 Vite 裁决，需更新 CLAUDE.md）、
GSAP（SplitText 路线已废弃，§14-1）、three.js/pixi.js（百 KB 级，为单一特效不划算）、
react-i18next/lingui（对 <100 条文案过度设计）、zustand、任何 analytics/error-tracking SDK。

**体积预算（gzip）**：首屏 JS ≤ 90KB（React ~45 + motion ~18 + 应用 ~25）；CSS ≤ 20KB；
首屏字体精确子集 ≤ 100KB；输入区 CJK 切片按需加载不计入首屏。4G 网络 LCP < 1.5s。

---

## 2. 架构总览与目录结构

核心原则：**特效引擎是框架无关的命令式模块**（`effects/` 内禁止 import React），
动画帧循环绝不触发 React 重渲染；React 只负责 UI 壳与状态机。

```
exhale/
├─ public/
│  ├─ _headers              # CSP 等安全头（构建拷入 dist，见 §9）
│  └─ favicon.svg
├─ src/
│  ├─ main.tsx              # 入口：挂载 App、初始化 locale
│  ├─ app/App.tsx           # 页面壳 + 全局状态机（§3）
│  ├─ components/           # EmotionInput / ReleaseButton / GlassPanel /
│  │                        # LanguageSwitcher / PrivacyBadge / Afterglow
│  ├─ effects/              # ★ 自研引擎，零 React 依赖
│  │  ├─ engine/            #   rAF 循环、粒子池(SoA)、噪声、WebGL 封装
│  │  ├─ dissolve/          #   文字→灰烬管线（§4）
│  │  ├─ aurora/            #   极光控制器（v1 操纵 CSS 类/变量，§7）
│  │  └─ index.ts           #   唯一公共 API
│  ├─ hooks/                # useDissolveEffect（ref+生命周期桥接）/ useReducedMotion
│  ├─ i18n/                 # messages/{zh-CN,zh-TW,en,ja,ru,de,fr}.ts + Context（§8）
│  ├─ styles/               # tokens.css（@theme 设计令牌）+ globals.css（keyframes）
│  └─ assets/fonts/         # 子集化 woff2 全自托管
├─ docs/                    # MEMORY.md / memory/ / plan/ / TODO.md
├─ index.html / vite.config.ts / tsconfig.json
```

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
    theme: FxTheme;               // 从 CSS 变量读取的 {ember, ash, glow}
    durationCap: number;          // 总时长钳制（§6 参数表）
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
[0 预热] 空闲时创建 GL 上下文（alpha:true, premultipliedAlpha:true, antialias:false）、
        编译 shader、按最高档预算预分配 Float32Array(SoA) 与 GPU buffer
[1 触发] 蓄力满+松手 → 读 textarea.value + getComputedStyle（font 简写/行高/颜色）→ 锁定输入
        → await document.fonts.ready（textarea 已用该字体渲染过，此为零成本保险）
[2 光栅化] 镜像层方案（§4.2）→ 离屏 canvas 逐行 fillText，尺寸 = 内容盒 × clamp(dpr,1,2)
[3 采样] getImageData 一次（非每帧）→ 步长 k 双层循环 → alpha>96 发射粒子
        → 位置加 ±k/2 抖动去网格感 → 逐像素读 RGB 作为粒子基色（emoji 保色，§14-10）
        → 超预算按 budget/估算数 概率均匀抽稀（保字形密度，优于加大 k）
        → 完毕立即 canvas.width=0 释放（iOS canvas 内存池）
[4 交接] DOM 文字 color:transparent（保布局占位）→ 显示全屏 fixed、pointer-events:none
        的 WebGL 覆盖层，粒子初始位置精确对齐原文字（采样坐标/dpr + 元素页面偏移）
[5 循环] rAF；dt=clamp(now-prev,0,33ms)；燃烧前沿波次激活（delay 字段）；半隐式欧拉积分（§4.3）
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
- **超长文本**：按行分块光栅化（每块 ≤ 4096² 像素预算，兼容 iOS 15–17 canvas 上限），
  燃烧前沿从首行扫到末行，镜像层随前沿缓慢自动滚动（"风读到哪里，吹散到哪里"）。
  此点需在 alpha 阶段做原型验证。
- 字素簇安全：canvas 光栅化天然规避 ZWJ/肤色修饰符拆分问题（无需 Intl.Segmenter 拆字）。

### 4.3 物理数学模型

**风场——2D curl noise（无散度，Bridson 2007）**：取标量势 ψ(x,y,t) = 多八度 simplex，
速度场 `v = (∂ψ/∂y, −∂ψ/∂x)`。div v ≡ 0（混合偏导相等）→ 不可压缩流、无源无汇，
粒子不聚团不发散，流线天然呈烟/风回旋质感。
偏导用中心差分：`∂ψ/∂x ≈ [ψ(x+ε)−ψ(x−ε)]/2ε`，ε≈1–3px；
时变用 3D simplex `ψ(x·s, y·s, t·τ)`，s≈0.002–0.005 px⁻¹（涡旋尺度），τ≈0.1–0.3 s⁻¹；
叠 2–3 八度 `ψ = Σ 0.5^k·noise(2^k·s·p, t)`，高频八度给灰烬细碎抖动。
成本：每粒子每帧 4 次 simplex 求值（40k 粒子约 2–5ms，预算内）。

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
v ← v + a·dt
v ← v·e^(−c_d·dt)        // c_d ≈ 1–3 s⁻¹；指数形式在大 dt 下不会翻号爆炸
p ← p + v·dt             // dt 必须 clamp ≤ 33ms（切回标签页防瞬移）
```

（Verlet 适合约束系统，对自由飘散粒子无优势，不采用。）

**生命周期与淡出**：每粒子 `life L ∈ [2.5, 4.5]s` 随机（按 §6 统一时长口径），
`u = (age−delay)/L`；
alpha `α(u) = α₀·(1 − smoothstep(0.45, 1, u))`——前 45% 生命期满格（"字还在"），后程加速消散；
尺寸 `s(u) = s₀·(1+0.4u)·(1−u²)`——先微膨化再坍缩归零，s₀ ≈ k×dpr 略大（盖住采样间隙）；
可选余烬闪烁 `α *= 0.85+0.15·sin(13t+seed)`（仅前 25% 生命期）。

**燃烧前沿（长文本统一系统，不分批）**：
`delay = (x_norm×0.4 + y_norm×1.4)×T_sweep + rand(0~0.3s)`——
消散波从左上向右下扫过（风吹过书页），无接缝且摊平每帧激活数。

**颜色**：`c(u) = 基色 →(u:0~0.2)→ --fx-ember 暖金橙 →(0.2~0.55)→ --fx-ash 暖灰白 → 透明`，
shader 内 mix 链实现；ramp 三色从 CSS 变量读取（主题契约见风格约束 §1.3），换肤=换变量。

### 4.4 CJK 采样密度

汉字墨水覆盖率 20–30%，笔画宽 ≈ F·dpr/14~/10。步长 k ≤ 笔画宽才能保笔画连续：
F=24px、dpr=2 时 k=2 ≈ 144 粒/汉字（笔画清晰）、k=3 ≈ 64 粒、k=5 起高密字糊成团但飘散观感不损。
拉丁字母墨水量为汉字 1/3–1/2，混排无需区别对待。

---

## 5. 性能分级与自适应（三层检测）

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
| 粒子预算 | 高端桌面 **40k**（k=2，开辉光 pass）/ 普通桌面 **20k**（k=3）/ 高端移动 **12k**（k=4，dpr≤2）/ 低端移动 **5k**（k=5–6，dpr≤1.5，寿命-30%）/ Canvas2D 兜底 **≤2.5k** |
| 消散总时长 | 短文本（≤50 字）≈ **4–6s**；随长度增长（T_sweep 1.5→6s）；**钳制 10s**；慢速模式 ~20s 为 P2 设置项 |
| 粒子寿命 | L ∈ [2.5, 4.5]s |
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

## 8. i18n（自研轻量方案，<80 行）

- 每语言一个 TS 模块：`messages/zh-CN.ts` 等，`satisfies Record<MsgKey, string>`
  以 zh-CN 为基准 keyof 派生类型——键名/参数完全类型安全。
- `import('./messages/' + locale)` 动态导入按语言代码分割（走 script-src，不受 connect-src 限制）。
- 检测：遍历 `navigator.languages` 匹配；中文消歧 `zh-Hant/zh-TW/zh-HK/zh-MO → zh-TW`，
  `zh/zh-Hans/zh-CN/zh-SG → zh-CN`；其余取主标签；未命中回退 en。
- 手动切换写 `localStorage('exhale.locale')`（白名单键），优先于 navigator。
- 切换时同步 `document.documentElement.lang`（屏幕阅读器发音正确性）。
- 不用 URL 路径前缀（无 SEO 需求，不引路由）。

---

## 9. 隐私架构（核心卖点："不存储不发送"四层可验证）

**第一层——CSP 硬封锁**（任何人查响应头 60 秒可验证），`public/_headers`：

```
/*
  Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; manifest-src 'self'; worker-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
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

`connect-src 'none'`：浏览器层面禁止一切 fetch/XHR/WebSocket/sendBeacon——
**技术上不可能外发数据**。Vite 产物无内联 script，无需 'unsafe-inline'；
JS 经 CSSOM 设置样式不受 style-src 限制（motion 兼容）。
（若未来引入需 fetch 的资源再放宽为 `connect-src 'self'`，并同步更新对外话术。）

**第二层——零第三方**：无 analytics/错误上报/RUM；字体全自托管；
自定义域走 Cloudflare 代理时**必须关闭** Rocket Loader / Email Obfuscation / Browser Insights。

**第三层——输入数据生命周期**：用户输入只活在 React state（内存）→ 离屏 canvas →
TypedArray → GPU，无任何序列化出口；释放后立即清空；textarea 必须设
`spellcheck="false"`（**Chrome 增强拼写检查会把文本发给 Google**）、`autocomplete="off"`、
`autocorrect="off"`、`writingsuggestions="false"`；不注册 Service Worker（v1，§14-8）；
错误处理不得把 textarea 值带进任何堆栈/日志。

**第四层——开源可审计**：README/About 声明四件事：代码开源、CSP 禁网可查、
本地存储仅两个偏好键、依赖清单极小可人工审计。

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
  "assets": { "directory": "./dist", "not_found_handling": "single-page-application" } }
```

构建 `npm run build` → `dist/`；Node 版本环境变量 22；`_headers` 随 public/ 拷入。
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

---

## 13. 验收与测试

| 项 | 标准 | 方法 |
|---|---|---|
| 帧率 | 消散全程 p75 帧时 ≤ 18ms（≈55fps+），**低端安卓（4GB 千元机）为验收设备** | rAF 采样埋点（仅 dev 构建），真机矩阵：低端安卓 / 中端 iPhone / 桌面 |
| 内存 | 连续 50 次释放，JS heap 增长 < 10% | Playwright + CDP `performance.memory` 自动化 |
| 隐私 | 页面加载完成后**网络请求数 = 0**；CSP 头与 §9 完全一致；localStorage 仅白名单两键 | Playwright E2E 断言（CI 必跑，防回归——这是对外承诺） |
| 体积 | §1 预算表 | CI bundle-size 检查 |
| 无障碍 | reduced-motion 降级可用、键盘全流程可达、axe 无严重违例 | Playwright + axe-core |
| 视觉 | 消散动画在 3 主题色/2 模式下不可见性检查（浅色主题粒子必须可见） | 截图对比 |
| i18n | 7 语言全键覆盖（类型系统保证）+ 母语者人工审校安慰语 | tsc + 人工 |

引擎单测：噪声场无散度数值验证（div v ≈ 0）、积分稳定性（dt=33ms 极端值）、
采样抽稀均匀性、粒子池复用无泄漏。

---

## 14. 冲突裁决记录（调研阶段 10 处矛盾的最终口径）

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
| 9 | 「谢谢」彩蛋 vs 不读取输入原则 | **删除该彩蛋**；保留深夜主题/空输入呼吸仪式/3% 纸鹤/连续第 5 件（均不读输入内容） | 原则一旦有例外，对外叙事即不成立；写进开发文档防止后人复加 |
| 10 | emoji 单色化 vs 彩色 | 采样时**逐像素读 RGB 作粒子基色**，ramp 从基色出发 | 颜色是静态属性只上传一次，零每帧成本；彩色 emoji 保色更治愈 |
| + | 文本上限 500 vs 5000 | **2000 字**（§6） | 倾诉可能很长（情感）；行分块+抽稀技术可承受（技术）；10s 时长钳制内可完成（体验) |

---

## 15. 里程碑（版本格式 x.x.x-alpha/beta/rc.x）

| 版本 | 内容 |
|---|---|
| `0.1.0-alpha.1` | 脚手架 + 设计令牌 + 消散引擎原型（镜像层光栅化验证、单语言） |
| `0.1.0-alpha.2` | 完整风格落地（极光/毛玻璃/赛璐璐/图标）+ 七态状态机 + 蓄力交互 |
| `0.2.0-beta.1` | i18n 七语言 + 无障碍全链路 + 音效合成 + 性能分级 |
| `0.3.0-rc.1` | 验收矩阵全绿（性能/隐私/体积 CI）+ 文档完备 |
| `1.0.0` | 发布；P2 池：WebGL 极光、慢速模式、换肤 ramp、PWA、吉祥物 |
