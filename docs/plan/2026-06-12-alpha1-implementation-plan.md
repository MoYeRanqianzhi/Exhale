# 「一吐为快」0.1.0-alpha.1 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 搭起 Next.js 16 静态导出骨架 + 设计令牌，实现"文字→灰烬随风消散"引擎原型（含镜像层光栅化与滚动交接验证），单语言（zh-CN）可玩。

**Architecture:** 特效引擎是零 React 依赖的命令式模块（`src/effects/`），数学层（噪声/风场/积分/时长/采样）全部 vitest 单测；WebGL 渲染与 DOM 光栅化经页面手动验收清单验证。React 只做 UI 壳，接缝仅在 `src/hooks/`。

**Tech Stack:** Next.js 16（`output:'export'`）· React 19 · TypeScript · Tailwind CSS v4 · 自研 WebGL2 粒子引擎（无 three/pixi/GSAP）· vitest

**约束（来自设计文档，违反即缺陷）：**
- 规格唯一口径：`docs/plan/2026-06-12-tech-route.md`（§14 共 19 条裁决不得推翻）+ `docs/plan/2026-06-12-style-constraints.md`
- 每个文件/函数/关键行都要有人类与 LLM 可读的详细中文注释（CLAUDE.md 开源原则）
- 隐私红线：textarea 必须 `spellcheck=false autocomplete=off autocorrect=off`，html `translate="no"`；不引入任何会发请求的依赖
- 本计划范围 = alpha.1。蓄力交互/极光/毛玻璃完整风格→alpha.2；i18n 7 语言/音效/性能分级→beta.1；CSP postbuild 与隐私 CI→rc.1

---

## File Structure（本计划建立的全部文件）

```
package.json / next.config.ts / tsconfig.json / postcss.config.mjs / vitest.config.ts / .gitignore
src/app/layout.tsx          根布局：lang、translate="no"、引入全局样式
src/app/page.tsx            zh-CN 单语言页（服务器组件，SEO 可见文案）
src/styles/tokens.css       全部设计令牌（@theme）
src/styles/globals.css      Tailwind 入口 + 基础样式
src/effects/engine/noise.ts          种子化 3D simplex 噪声
src/effects/engine/windField.ts      curl 粗网格风场 + 双线性采样
src/effects/engine/particles.ts      SoA 粒子池 + 半隐式欧拉积分 + 槽位复用
src/effects/engine/glRenderer.ts     WebGL 点精灵渲染器
src/effects/dissolve/timing.ts       时长闭式模型（§4.3）
src/effects/dissolve/sampling.ts     像素采样/抽稀
src/effects/dissolve/mirror.ts       textarea 镜像层
src/effects/dissolve/rasterize.ts    镜像光栅化（行几何/分块）
src/effects/index.ts                 引擎门面 createDissolveEngine
src/hooks/useReducedMotion.ts
src/hooks/useDissolveEffect.ts       React↔引擎桥
src/components/ExhaleApp.tsx         客户端壳：状态机子集 + 输入 + 按钮 + 覆盖层
src/i18n/messages/zh-CN.ts           单语言文案
tests/effects/*.test.ts              对应单测
```

---

### Task 1: Next.js 静态导出脚手架

**Files:**
- Create: `package.json`, `next.config.ts`, `tsconfig.json`, `.gitignore`, `src/app/layout.tsx`, `src/app/page.tsx`, `src/styles/globals.css`

- [ ] **Step 1: 写 package.json**（版本对齐技术路线 §1，npm 会解析到各自最新 patch）

```json
{
  "name": "exhale",
  "version": "0.1.0-alpha.1",
  "private": true,
  "scripts": {
    "dev": "next dev",
    "build": "next build",
    "test": "vitest run",
    "test:watch": "vitest"
  },
  "dependencies": {
    "next": "^16.2.9",
    "react": "^19.2.7",
    "react-dom": "^19.2.7"
  },
  "devDependencies": {
    "@tailwindcss/postcss": "^4.3.0",
    "@types/node": "^22",
    "@types/react": "^19",
    "@types/react-dom": "^19",
    "tailwindcss": "^4.3.0",
    "typescript": "^6.0.3",
    "vitest": "^3"
  }
}
```

- [ ] **Step 2: 写 next.config.ts**

```ts
import type { NextConfig } from "next";

/**
 * Next.js 配置 —— 本站是纯静态站点（隐私铁律：无服务器接收任何数据）。
 * output:'export'  : 构建产出纯静态 out/，可部署到任何静态托管（裁决 §14-18）
 * images.unoptimized: 静态导出不支持图片优化服务，必须关闭
 */
const nextConfig: NextConfig = {
  output: "export",
  images: { unoptimized: true },
};

export default nextConfig;
```

- [ ] **Step 3: 写 tsconfig.json**

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "lib": ["dom", "dom.iterable", "esnext"],
    "allowJs": false,
    "skipLibCheck": true,
    "strict": true,
    "noEmit": true,
    "esModuleInterop": true,
    "module": "esnext",
    "moduleResolution": "bundler",
    "resolveJsonModule": true,
    "isolatedModules": true,
    "jsx": "preserve",
    "incremental": true,
    "plugins": [{ "name": "next" }],
    "paths": { "@/*": ["./src/*"] }
  },
  "include": ["next-env.d.ts", "**/*.ts", "**/*.tsx", ".next/types/**/*.ts"],
  "exclude": ["node_modules", "out"]
}
```

- [ ] **Step 4: 写 .gitignore**

```
node_modules/
.next/
out/
*.tsbuildinfo
next-env.d.ts
```

- [ ] **Step 5: 写根布局 src/app/layout.tsx**

```tsx
import type { Metadata } from "next";
import "@/styles/globals.css";

/**
 * 站点级元数据（alpha.1 仅 zh-CN；beta.1 时迁入 [locale] 的 generateMetadata）。
 * 文案语气遵循风格约束 §9：温柔、不说教。
 */
export const metadata: Metadata = {
  title: "一吐为快 Exhale — 倾诉烦恼，让它随风而去",
  description:
    "写下让你不痛快的事，看着它像灰烬一样随风消散。不保存、不发送、开源可查。",
};

/**
 * 根布局。
 * lang="zh-CN"      : alpha.1 固定简中（beta.1 起随 locale 路由变化）
 * translate="no"    : 隐私红线（裁决相关 §9）——整页翻译功能会把 DOM 文本
 *                     （含释放中的镜像层全文）上传给翻译服务，必须全局禁用
 */
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN" translate="no">
      <body>{children}</body>
    </html>
  );
}
```

- [ ] **Step 6: 写占位首页 src/app/page.tsx**

```tsx
/**
 * 首页（服务器组件，产出纯静态 HTML 利于 SEO）。
 * alpha.1 先放标语占位，Task 12 接入交互组件 ExhaleApp。
 */
export default function HomePage() {
  return (
    <main>
      <h1>倾诉烦恼，一吐为快</h1>
      <p>Type it. Release it.</p>
    </main>
  );
}
```

- [ ] **Step 7: 写最小 src/styles/globals.css**（Tailwind 接入放 Task 2，这里先保证构建通过）

```css
/* 全局样式入口。Task 2 将引入 Tailwind v4 与设计令牌。 */
:root { color-scheme: light dark; }
body { margin: 0; }
```

- [ ] **Step 8: 安装依赖并验证静态导出**

Run: `npm install && npm run build`
Expected: 构建成功，`out/index.html` 存在且包含「倾诉烦恼，一吐为快」。
验证命令：`grep -l "一吐为快" out/index.html`（PowerShell: `Select-String -Path out/index.html -Pattern "一吐为快" -Quiet`）

- [ ] **Step 9: Commit**

```bash
git add -A
git commit -m "feat: Next.js 16 静态导出脚手架（output:'export'，translate=no 隐私属性）"
```

---

### Task 2: 设计令牌（Tailwind v4 @theme）

**Files:**
- Create: `postcss.config.mjs`, `src/styles/tokens.css`
- Modify: `src/styles/globals.css`

- [ ] **Step 1: 写 postcss.config.mjs**

```js
/** Tailwind v4 经 PostCSS 插件接入 Next.js（v4 无 JS 配置文件，配置全在 CSS @theme）。 */
export default { plugins: { "@tailwindcss/postcss": {} } };
```

- [ ] **Step 2: 写 src/styles/tokens.css**（色值/曲线/时长全部来自风格约束 §1/§7，禁止偏离）

```css
/**
 * 设计令牌 —— 全站唯一色彩/动效事实源（风格约束 §1、§7.3）。
 * 引擎经 getComputedStyle 读取 --fx-* 三个变量（FxTheme 契约，技术路线 §3）。
 * 注意：消散时长【没有】CSS 令牌，唯一由技术路线 §6 的 durationCap 函数定义。
 */
@theme {
  /* ── 亮色基准色 ── */
  --color-bg: #FBF7FF;          /* 背景基底：暖白微紫 */
  --color-ink: #2B2640;         /* 主文字：深靛墨（非纯黑，反模式 §10-4） */
  --color-ink-2: #5C5577;       /* 次级文字 */
  --color-accent: #FF6B9A;      /* 主操作色：珊瑚粉（按钮必须配墨字+墨描边） */
  --color-accent-deep: #D9437A; /* 细图标/细线条用深粉（对白 4.17:1） */
  --color-star: #FFD166;        /* 强调黄 */

  /* ── 极光五色组（低-中饱和粉彩，永不直接承载文字） ── */
  --color-aurora-1: #A8E6CF;    /* 薄荷 */
  --color-aurora-2: #9AD0F5;    /* 天空蓝 */
  --color-aurora-3: #C3B5F7;    /* 薰衣草 */
  --color-aurora-4: #FFC4DD;    /* 樱花粉 */
  --color-aurora-5: #FFE3C8;    /* 蜜桃橙 */

  /* ── 粒子特效令牌（FxTheme 契约：ember/ash/glow 三件套） ── */
  --color-fx-ember: #FFB37A;    /* 灰烬中段：低饱和暖金橙（禁火红） */
  --color-fx-ash: #D9D7E0;      /* 灰烬末段：带蓝调暖灰白 */
  --color-fx-glow: #FFD9A8;     /* 辉光 pass 颜色（仅高端档启用） */

  /* ── 缓动曲线（禁止 linear/默认 ease 用于 UI 位移，§7.3） ── */
  --ease-out-soft: cubic-bezier(0.16, 1, 0.3, 1);
  --ease-out-bounce-slight: cubic-bezier(0.34, 1.56, 0.64, 1);
  --ease-in-soft: cubic-bezier(0.55, 0, 1, 0.45);

  /* ── 时长令牌 ── */
  --dur-micro: 140ms;
  --dur-fast: 240ms;
  --dur-base: 320ms;
  --dur-entrance: 520ms;

  /* ── 圆角令牌（只许用令牌值，§5-7） ── */
  --radius-card: 24px;
  --radius-pill: 999px;
  --radius-small: 12px;
}

/* 暗色模式（"夜空极光"重设计，非反色——风格约束 §1.2） */
@media (prefers-color-scheme: dark) {
  :root {
    --color-bg: #181530;
    --color-ink: #F4F1FF;
    --color-ink-2: #B8B2D9;
    --color-accent: #5EEAD4;       /* 暗色按钮配深墨字 #14122B */
    --color-aurora-1: #2EE6A8;
    --color-aurora-2: #4FC3F7;
    --color-aurora-3: #9D7BFF;
    --color-aurora-4: #FF8FB3;
    --color-fx-ember: #FFC592;
    --color-fx-ash: #8F8AAD;
    --color-fx-glow: #FFB37A;
  }
}
```

- [ ] **Step 3: 改写 src/styles/globals.css**

```css
/* Tailwind v4 入口：先令牌后框架，令牌即 CSS 变量、与 Tailwind 同源。 */
@import "./tokens.css";
@import "tailwindcss";

:root { color-scheme: light dark; }

body {
  margin: 0;
  background: var(--color-bg);
  color: var(--color-ink);
  /* 字体方案（Klee 家族）beta.1 落地；先给可读的系统栈 */
  font-family: system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
}
```

- [ ] **Step 4: 验证构建与令牌存在**

Run: `npm run build`
Expected: 成功；`out/_next/static/css/` 下的 css 文件包含 `--color-fx-ember`。

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat: 设计令牌落地（@theme 亮暗双主题 + FxTheme 三件套 + 动效令牌）"
```

---

### Task 3: vitest 测试基建

**Files:**
- Create: `vitest.config.ts`, `tests/smoke.test.ts`

- [ ] **Step 1: 写 vitest.config.ts**

```ts
import { defineConfig } from "vitest/config";
import path from "node:path";

/**
 * 引擎数学层（噪声/风场/积分/时长/采样）是纯函数，node 环境即可测，
 * 不需要 jsdom/canvas——这是把数学层与 DOM/WebGL 层分离的直接收益。
 */
export default defineConfig({
  test: { environment: "node", include: ["tests/**/*.test.ts"] },
  resolve: { alias: { "@": path.resolve(__dirname, "src") } },
});
```

- [ ] **Step 2: 写冒烟测试 tests/smoke.test.ts**

```ts
import { describe, it, expect } from "vitest";

describe("测试基建冒烟", () => {
  it("vitest 可运行", () => { expect(1 + 1).toBe(2); });
});
```

- [ ] **Step 3: 运行**

Run: `npm test`
Expected: `1 passed`

- [ ] **Step 4: Commit**

```bash
git add -A
git commit -m "chore: vitest 测试基建（node 环境，引擎数学层单测用）"
```

---

### Task 4: 种子化 3D simplex 噪声

**Files:**
- Create: `src/effects/engine/noise.ts`
- Test: `tests/effects/noise.test.ts`

- [ ] **Step 1: 写失败测试**

```ts
import { describe, it, expect } from "vitest";
import { createNoise3D } from "@/effects/engine/noise";

describe("createNoise3D（种子化 3D simplex）", () => {
  it("同种子 → 完全确定性（可复现是引擎调参与单测的前提）", () => {
    const a = createNoise3D(42), b = createNoise3D(42);
    for (let i = 0; i < 100; i++) {
      const x = i * 0.137, y = i * 0.291, z = i * 0.053;
      expect(a(x, y, z)).toBe(b(x, y, z));
    }
  });
  it("不同种子 → 场不同", () => {
    const a = createNoise3D(1), b = createNoise3D(2);
    let diff = 0;
    for (let i = 0; i < 50; i++) if (a(i * 0.1, 0, 0) !== b(i * 0.1, 0, 0)) diff++;
    expect(diff).toBeGreaterThan(40);
  });
  it("值域落在 [-1, 1] 且确实变化", () => {
    const n = createNoise3D(7);
    let min = Infinity, max = -Infinity;
    for (let i = 0; i < 5000; i++) {
      const v = n(i * 0.0917, i * 0.0531, i * 0.013);
      min = Math.min(min, v); max = Math.max(max, v);
      expect(v).toBeGreaterThanOrEqual(-1);
      expect(v).toBeLessThanOrEqual(1);
    }
    expect(max - min).toBeGreaterThan(0.5); // 不是常数场
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npm test -- tests/effects/noise.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 src/effects/engine/noise.ts**

```ts
/**
 * 种子化 3D simplex 噪声（Stefan Gustavson 公有领域算法的 TS 移植）。
 * 为什么自带实现而不引 npm 包：裁决 §14（引擎零运行时依赖，利于隐私审计）；
 * simplex 专利 US6867776 已于 2022 年过期，无法律风险。
 * 用途：风场标量势 ψ(x·s, y·s, t·τ)（第三维是时间，使风场缓慢演化）。
 */

/** mulberry32 —— 极小的种子化 PRNG，仅用于洗牌置换表（非密码学用途）。 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** simplex 的 12 个梯度向量（立方体棱中点方向，保证各向均匀）。 */
const GRAD3 = new Float32Array([
  1, 1, 0, -1, 1, 0, 1, -1, 0, -1, -1, 0,
  1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, -1,
  0, 1, 1, 0, -1, 1, 0, 1, -1, 0, -1, -1,
]);

const F3 = 1 / 3;   // 3D simplex 偏斜常数
const G3 = 1 / 6;   // 3D simplex 反偏斜常数

/** 创建一个种子化的 3D simplex 噪声函数，返回值 ∈ [-1, 1]。 */
export function createNoise3D(seed: number): (x: number, y: number, z: number) => number {
  // 用种子洗出 0..255 的置换表（Fisher-Yates），再翻倍避免取模。
  const rand = mulberry32(seed);
  const p = new Uint8Array(256);
  for (let i = 0; i < 256; i++) p[i] = i;
  for (let i = 255; i > 0; i--) {
    const j = (rand() * (i + 1)) | 0;
    const t = p[i]; p[i] = p[j]; p[j] = t;
  }
  const perm = new Uint8Array(512);
  const permMod12 = new Uint8Array(512);
  for (let i = 0; i < 512; i++) {
    perm[i] = p[i & 255];
    permMod12[i] = perm[i] % 12;
  }

  return (xin: number, yin: number, zin: number): number => {
    // 1) 把输入坐标偏斜到 simplex 网格，找到所在单元
    const s = (xin + yin + zin) * F3;
    const i = Math.floor(xin + s), j = Math.floor(yin + s), k = Math.floor(zin + s);
    const t = (i + j + k) * G3;
    // 2) 单元原点反偏斜回原空间，得到相对偏移 x0/y0/z0
    const x0 = xin - (i - t), y0 = yin - (j - t), z0 = zin - (k - t);
    // 3) 判断落在四面体的哪一个（决定第二、三个顶点的偏移次序）
    let i1, j1, k1, i2, j2, k2;
    if (x0 >= y0) {
      if (y0 >= z0)      { i1 = 1; j1 = 0; k1 = 0; i2 = 1; j2 = 1; k2 = 0; }
      else if (x0 >= z0) { i1 = 1; j1 = 0; k1 = 0; i2 = 1; j2 = 0; k2 = 1; }
      else               { i1 = 0; j1 = 0; k1 = 1; i2 = 1; j2 = 0; k2 = 1; }
    } else {
      if (y0 < z0)       { i1 = 0; j1 = 0; k1 = 1; i2 = 0; j2 = 1; k2 = 1; }
      else if (x0 < z0)  { i1 = 0; j1 = 1; k1 = 0; i2 = 0; j2 = 1; k2 = 1; }
      else               { i1 = 0; j1 = 1; k1 = 0; i2 = 1; j2 = 1; k2 = 0; }
    }
    // 4) 四个顶点的相对坐标
    const x1 = x0 - i1 + G3,     y1 = y0 - j1 + G3,     z1 = z0 - k1 + G3;
    const x2 = x0 - i2 + 2 * G3, y2 = y0 - j2 + 2 * G3, z2 = z0 - k2 + 2 * G3;
    const x3 = x0 - 1 + 3 * G3,  y3 = y0 - 1 + 3 * G3,  z3 = z0 - 1 + 3 * G3;
    // 5) 每个顶点：径向衰减核 × 梯度点积，累加
    const ii = i & 255, jj = j & 255, kk = k & 255;
    let n = 0;
    let t0 = 0.6 - x0 * x0 - y0 * y0 - z0 * z0;
    if (t0 > 0) {
      const gi = permMod12[ii + perm[jj + perm[kk]]] * 3;
      t0 *= t0;
      n += t0 * t0 * (GRAD3[gi] * x0 + GRAD3[gi + 1] * y0 + GRAD3[gi + 2] * z0);
    }
    let t1 = 0.6 - x1 * x1 - y1 * y1 - z1 * z1;
    if (t1 > 0) {
      const gi = permMod12[ii + i1 + perm[jj + j1 + perm[kk + k1]]] * 3;
      t1 *= t1;
      n += t1 * t1 * (GRAD3[gi] * x1 + GRAD3[gi + 1] * y1 + GRAD3[gi + 2] * z1);
    }
    let t2 = 0.6 - x2 * x2 - y2 * y2 - z2 * z2;
    if (t2 > 0) {
      const gi = permMod12[ii + i2 + perm[jj + j2 + perm[kk + k2]]] * 3;
      t2 *= t2;
      n += t2 * t2 * (GRAD3[gi] * x2 + GRAD3[gi + 1] * y2 + GRAD3[gi + 2] * z2);
    }
    let t3 = 0.6 - x3 * x3 - y3 * y3 - z3 * z3;
    if (t3 > 0) {
      const gi = permMod12[ii + 1 + perm[jj + 1 + perm[kk + 1]]] * 3;
      t3 *= t3;
      n += t3 * t3 * (GRAD3[gi] * x3 + GRAD3[gi + 1] * y3 + GRAD3[gi + 2] * z3);
    }
    // 32 是经验缩放因子，把输出压进 [-1, 1]
    return 32 * n;
  };
}
```

- [ ] **Step 4: 运行确认通过**

Run: `npm test -- tests/effects/noise.test.ts`
Expected: 3 passed

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(engine): 种子化 3D simplex 噪声（自带实现，零依赖，全测）"
```

---

### Task 5: curl 粗网格风场

**Files:**
- Create: `src/effects/engine/windField.ts`
- Test: `tests/effects/windField.test.ts`

- [ ] **Step 1: 写失败测试**

```ts
import { describe, it, expect } from "vitest";
import { createNoise3D } from "@/effects/engine/noise";
import { evalCurl, buildCurlGrid, sampleCurl } from "@/effects/engine/windField";

const noise = createNoise3D(42);
const PARAMS = { baseFreq: 0.003, octaves: 3, eps: 2, time: 1.5, timeScale: 0.2 };

describe("curl 风场", () => {
  it("连续场散度 ≈ 0（curl 构造的数学正确性：div(∂ψ/∂y, -∂ψ/∂x) ≡ 0）", () => {
    // 用细步长 h 对 evalCurl 本身做数值散度，应接近 0（仅余差分误差）
    const h = 0.5;
    for (let i = 0; i < 20; i++) {
      const x = 100 + i * 37.3, y = 80 + i * 21.7;
      const vxp = evalCurl(noise, x + h, y, PARAMS), vxm = evalCurl(noise, x - h, y, PARAMS);
      const vyp = evalCurl(noise, x, y + h, PARAMS), vym = evalCurl(noise, x, y - h, PARAMS);
      const div = (vxp.vx - vxm.vx) / (2 * h) + (vyp.vy - vym.vy) / (2 * h);
      // 场量级 ~1，散度应小两个数量级以上
      expect(Math.abs(div)).toBeLessThan(0.02);
    }
  });

  it("双线性采样在网格点上 = 直接求值（插值正确性）", () => {
    const grid = buildCurlGrid(noise, { x0: 0, y0: 0, width: 480, height: 240, cellSize: 24, ...PARAMS });
    const out = { vx: 0, vy: 0 };
    // 取网格点 (3, 2) → 世界坐标 (72, 48)
    sampleCurl(grid, 72, 48, out);
    const direct = evalCurl(noise, 72, 48, PARAMS);
    expect(out.vx).toBeCloseTo(direct.vx, 5);
    expect(out.vy).toBeCloseTo(direct.vy, 5);
  });

  it("网格构建耗时与粒子数解耦（2400 点 ×3 八度 < 5ms，CI 宽松上限）", () => {
    const t0 = performance.now();
    buildCurlGrid(noise, { x0: 0, y0: 0, width: 1440, height: 960, cellSize: 24, ...PARAMS });
    expect(performance.now() - t0).toBeLessThan(5);
  });

  it("越界采样安全钳制（粒子飘出包围盒不崩溃）", () => {
    const grid = buildCurlGrid(noise, { x0: 0, y0: 0, width: 100, height: 100, cellSize: 24, ...PARAMS });
    const out = { vx: 0, vy: 0 };
    expect(() => sampleCurl(grid, -50, 9999, out)).not.toThrow();
    expect(Number.isFinite(out.vx)).toBe(true);
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npm test -- tests/effects/windField.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 src/effects/engine/windField.ts**

```ts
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
```

- [ ] **Step 4: 运行确认通过**

Run: `npm test -- tests/effects/windField.test.ts`
Expected: 4 passed

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(engine): curl 粗网格风场（div≈0 数值验证 + 双线性插值 + 耗时断言）"
```

---

### Task 6: SoA 粒子池 + 半隐式欧拉积分 + 槽位复用

**Files:**
- Create: `src/effects/engine/particles.ts`
- Test: `tests/effects/particles.test.ts`

- [ ] **Step 1: 写失败测试**

```ts
import { describe, it, expect } from "vitest";
import { ParticlePool, type StepParams } from "@/effects/engine/particles";

/** 无风测试参数：只验证积分器本身（风场为 0 场）。 */
const CALM: StepParams = {
  windX: 0, windY: 0, curlStrength: 0,
  sampleWind: (_x, _y, out) => { out.vx = 0; out.vy = 0; },
  buoyancy: 0, buoyancyDecay: 1, gravity: 0, drag: 2,
};

function makePending(n: number, delayStep = 0.1, life = 1) {
  // 生成 n 个待激活粒子：位置原点、零初速、delay 递增
  return Array.from({ length: n }, (_, i) => ({
    x: 0, y: 0, delay: i * delayStep, life, size: 4, r: 43, g: 38, b: 64,
  }));
}

describe("ParticlePool", () => {
  it("指数阻力：无外力时速度按 e^(-c·dt) 衰减（积分器正确性）", () => {
    const pool = new ParticlePool(4);
    pool.enqueue([{ x: 0, y: 0, delay: 0, life: 100, size: 4, r: 0, g: 0, b: 0 }]);
    pool.step(0.001, CALM);                 // 激活
    pool.setVelocityForTest(0, 100, 0);     // 注入初速 vx=100
    pool.step(0.5, { ...CALM, drag: 2 });   // 0.5s 后
    // v = 100·e^(-2·0.5) = 100·e^-1 ≈ 36.79
    expect(pool.velX[0]).toBeCloseTo(100 * Math.exp(-1), 1);
  });

  it("dt 钳制 ≤33ms：切后台回来传入巨大 dt 不会让粒子瞬移", () => {
    const pool = new ParticlePool(4);
    pool.enqueue([{ x: 0, y: 0, delay: 0, life: 100, size: 4, r: 0, g: 0, b: 0 }]);
    pool.step(0.001, CALM);
    pool.setVelocityForTest(0, 100, 0);
    pool.step(5.0, CALM); // 传入 5 秒 —— 应按 0.033s 处理
    expect(pool.posX[0]).toBeLessThan(100 * 0.034);
  });

  it("槽位复用：预算 10、粒子 30，全部都活过且并发 ≤10", () => {
    const pool = new ParticlePool(10);
    pool.enqueue(makePending(30, 0.05, 0.2)); // 寿命短于错峰间隔总长，槽位会轮转
    let activatedTotal = 0, maxConcurrent = 0;
    for (let t = 0; t < 400; t++) {
      const r = pool.step(0.016, CALM);
      activatedTotal = r.activatedTotal;
      maxConcurrent = Math.max(maxConcurrent, r.alive);
    }
    expect(activatedTotal).toBe(30);   // 30 个全部激活过（无丢失）
    expect(maxConcurrent).toBeLessThanOrEqual(10);
    expect(pool.step(0.016, CALM).alive).toBe(0); // 最终全部死亡
  });

  it("浮力随年龄衰减 + 重力：粒子先升后落（灰烬叙事）", () => {
    const pool = new ParticlePool(2);
    pool.enqueue([{ x: 0, y: 0, delay: 0, life: 10, size: 4, r: 0, g: 0, b: 0 }]);
    const p: StepParams = { ...CALM, buoyancy: 80, buoyancyDecay: 1.0, gravity: 14, drag: 1.5 };
    let minY = 0;
    let yAt3s = 0;
    for (let t = 0; t < 188; t++) { pool.step(0.016, p); minY = Math.min(minY, pool.posY[0]); }
    yAt3s = pool.posY[0];
    expect(minY).toBeLessThan(0);      // 上升过（y 向下为正，负 = 向上）
    expect(yAt3s).toBeGreaterThan(minY); // 后期回落
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npm test -- tests/effects/particles.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 src/effects/engine/particles.ts**

```ts
/**
 * SoA 粒子池 —— 引擎热路径核心。
 *
 * 设计决策（技术路线 §4.3 / §5 / §14-15）：
 * - SoA（Structure of Arrays）布局：posX/posY/velX… 各自连续 Float32Array，
 *   缓存友好且可整段 bufferSubData 上传 GPU。
 * - 预算语义 = 并发活跃峰值：池容量固定为预算 N；待激活粒子排队（pending），
 *   死亡槽位回收给后续波次 ——"燃烧前沿"下总量可远大于并发。
 * - 积分：半隐式（辛）欧拉 + 指数阻力 v·e^(−c·dt)，任意 dt 无条件稳定；
 *   dt 必须钳 ≤33ms（切后台回来 rAF 的 dt 可达数秒，未钳会全员瞬移）。
 */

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
  sampleWind: (x: number, y: number, out: { vx: number; vy: number }) => void;
  buoyancy: number;                  // 浮力 g_b（px/s²，向上）
  buoyancyDecay: number;             // 浮力衰减时间常数 τ_T（秒）
  gravity: number;                   // 重力（px/s²，向下）
  drag: number;                      // 阻力系数 c_d（s⁻¹）
}

const MAX_DT = 0.033; // dt 钳制上限（秒）—— 技术路线 §4.3 红线

export class ParticlePool {
  readonly capacity: number;
  // SoA 数据（public 只读访问供渲染器/测试使用；写入只经 step/enqueue）
  readonly posX: Float32Array; readonly posY: Float32Array;
  readonly velX: Float32Array; readonly velY: Float32Array;
  readonly age: Float32Array;  readonly life: Float32Array;
  readonly size: Float32Array; readonly color: Float32Array; // rgb 归一化，3 元/粒
  readonly seed: Float32Array; // 每粒子随机数（湍流强度抖动 ±30% 等）
  private readonly slotAlive: Uint8Array;

  private pending: PendingParticle[] = []; // 按 delay 升序的待激活队列
  private pendingHead = 0;                 // 队首指针（避免 shift 的 O(n)）
  private elapsed = 0;                     // 本次消散的累计时间
  private aliveCount = 0;
  private activatedTotal = 0;
  private readonly freeSlots: number[] = [];
  private readonly scratch = { vx: 0, vy: 0 }; // 采样复用对象（热路径零 GC）

  constructor(capacity: number) {
    this.capacity = capacity;
    this.posX = new Float32Array(capacity); this.posY = new Float32Array(capacity);
    this.velX = new Float32Array(capacity); this.velY = new Float32Array(capacity);
    this.age = new Float32Array(capacity);  this.life = new Float32Array(capacity);
    this.size = new Float32Array(capacity); this.color = new Float32Array(capacity * 3);
    this.seed = new Float32Array(capacity);
    this.slotAlive = new Uint8Array(capacity);
    for (let i = capacity - 1; i >= 0; i--) this.freeSlots.push(i);
  }

  /** 入队一批待激活粒子（采样完成后一次性调用；内部按 delay 排序）。 */
  enqueue(batch: PendingParticle[]): void {
    this.pending = batch.slice().sort((a, b) => a.delay - b.delay);
    this.pendingHead = 0;
    this.elapsed = 0;
    this.activatedTotal = 0;
  }

  /** 测试钩子：直接注入速度（生产代码不得调用）。 */
  setVelocityForTest(slot: number, vx: number, vy: number): void {
    this.velX[slot] = vx; this.velY[slot] = vy;
  }

  /** 加速收尾（用户轻点）：压缩所有剩余 delay 与 life。 */
  accelerate(factor = 0.4): void {
    for (let i = this.pendingHead; i < this.pending.length; i++) {
      this.pending[i].delay = this.elapsed + (this.pending[i].delay - this.elapsed) * factor;
      this.pending[i].life *= factor;
    }
    for (let s = 0; s < this.capacity; s++) {
      if (this.slotAlive[s]) this.life[s] = this.age[s] + (this.life[s] - this.age[s]) * factor;
    }
  }

  /**
   * 推进一帧。返回 { alive, activatedTotal } 供引擎判断结束与测试断言。
   * 顺序：1) 时钟推进 → 2) 死亡回收 → 3) 激活到期粒子 → 4) 物理积分。
   */
  step(rawDt: number, p: StepParams): { alive: number; activatedTotal: number } {
    const dt = Math.min(Math.max(rawDt, 0), MAX_DT);
    this.elapsed += dt;

    // 2) 死亡回收：age ≥ life 的槽位释放（u≥1 渲染端 alpha 已为 0）
    for (let s = 0; s < this.capacity; s++) {
      if (this.slotAlive[s] && this.age[s] >= this.life[s]) {
        this.slotAlive[s] = 0; this.aliveCount--; this.freeSlots.push(s);
      }
    }

    // 3) 激活：delay 到期且有空槽（无空槽则顺延到下一帧——轻微延迟可接受）
    while (
      this.pendingHead < this.pending.length &&
      this.pending[this.pendingHead].delay <= this.elapsed &&
      this.freeSlots.length > 0
    ) {
      const d = this.pending[this.pendingHead++];
      const s = this.freeSlots.pop()!;
      this.posX[s] = d.x; this.posY[s] = d.y;
      this.velX[s] = 0; this.velY[s] = 0;
      this.age[s] = 0; this.life[s] = d.life;
      this.size[s] = d.size;
      this.color[s * 3] = d.r / 255; this.color[s * 3 + 1] = d.g / 255; this.color[s * 3 + 2] = d.b / 255;
      this.seed[s] = (s * 2654435761 % 1000) / 1000; // 确定性伪随机种子
      this.slotAlive[s] = 1; this.aliveCount++; this.activatedTotal++;
    }

    // 4) 物理积分（半隐式欧拉 + 指数阻力，技术路线 §4.3）
    const dragMul = Math.exp(-p.drag * dt);
    for (let s = 0; s < this.capacity; s++) {
      if (!this.slotAlive[s]) continue;
      this.age[s] += dt;
      // 湍流（每粒子 ±30% 强度抖动，避免群体同步感）
      p.sampleWind(this.posX[s], this.posY[s], this.scratch);
      const kc = p.curlStrength * (0.7 + 0.6 * this.seed[s]);
      // 浮力随"冷却"指数衰减；重力恒定 → 先升后落
      const buoy = -p.buoyancy * Math.exp(-this.age[s] / p.buoyancyDecay);
      const ax = p.windX + this.scratch.vx * kc - this.velX[s];
      const ay = p.windY + this.scratch.vy * kc + buoy + p.gravity - this.velY[s];
      // 注：风/湍流作为"目标速度"项以 (v_target − v) 形式进入（速度型力，§4.3 表）
      this.velX[s] += ax * dt;
      this.velY[s] += ay * dt;
      this.velX[s] *= dragMul; this.velY[s] *= dragMul;
      this.posX[s] += this.velX[s] * dt;
      this.posY[s] += this.velY[s] * dt;
    }

    return { alive: this.aliveCount, activatedTotal: this.activatedTotal };
  }

  /** 是否完全结束（无存活也无待激活）→ 引擎据此停 rAF（省电 §5）。 */
  isFinished(): boolean {
    return this.aliveCount === 0 && this.pendingHead >= this.pending.length;
  }
}
```

- [ ] **Step 4: 运行确认通过**

Run: `npm test -- tests/effects/particles.test.ts`
Expected: 4 passed

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(engine): SoA 粒子池（半隐式欧拉+指数阻力+dt钳制+槽位复用，全测）"
```

---

### Task 7: 时长闭式模型

**Files:**
- Create: `src/effects/dissolve/timing.ts`
- Test: `tests/effects/timing.test.ts`

- [ ] **Step 1: 写失败测试**

```ts
import { describe, it, expect } from "vitest";
import { durationCap, deriveTiming, dNorm, makeDelayLife } from "@/effects/dissolve/timing";

describe("时长闭式模型（技术路线 §4.3 / §14-16）", () => {
  it("durationCap：50字≈4.15s、2000字钳到10s、下限4s", () => {
    expect(durationCap(0)).toBe(4);
    expect(durationCap(50)).toBeCloseTo(4.15, 5);
    expect(durationCap(2000)).toBe(10);
    expect(durationCap(99999)).toBe(10);
  });

  it("恒等式：任意 T_total ∈ [4,10]，T_sweep + 0.3 + L_max = T_total", () => {
    for (const t of [4, 5.5, 7, 8.8, 10]) {
      const { Lmax, Tsweep } = deriveTiming(t);
      expect(Tsweep + 0.3 + Lmax).toBeCloseTo(t, 6);
      expect(Lmax).toBeGreaterThanOrEqual(2.0);
      expect(Lmax).toBeLessThanOrEqual(4.5);
      expect(Tsweep).toBeGreaterThan(0);
    }
  });

  it("【单测必须断言】最后一粒粒子消亡时刻 ≤ durationCap（全参数空间抽查）", () => {
    // 用确定性伪随机抽查 1000 组：delay + life ≤ T_total 恒成立
    let s = 1;
    const rand = () => (s = (s * 16807) % 2147483647) / 2147483647;
    for (const chars of [1, 50, 300, 2000]) {
      const T = durationCap(chars);
      const { Lmax, Tsweep } = deriveTiming(T);
      for (let i = 0; i < 1000; i++) {
        const { delay, life } = makeDelayLife(rand(), Tsweep, Lmax, rand, rand);
        expect(delay + life).toBeLessThanOrEqual(T + 1e-9);
      }
    }
  });

  it("d_norm 按实际内容归一化到 [0,1]（单行文本 y 恒 0 也正确）", () => {
    // 内容包围盒：单行（maxScore 仅由 x 贡献）
    expect(dNorm(0, 0, 0.4)).toBe(0);
    expect(dNorm(1, 0, 0.4)).toBeCloseTo(1, 6);   // 行尾 = 1
    // 多行：maxScore = 0.4·1 + 1.4·1 = 1.8
    expect(dNorm(1, 1, 1.8)).toBeCloseTo(1, 6);
    expect(dNorm(0.5, 0.5, 1.8)).toBeCloseTo(0.5, 6);
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npm test -- tests/effects/timing.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 src/effects/dissolve/timing.ts**

```ts
/**
 * 消散时长闭式模型 —— 技术路线 §4.3 / 裁决 §14-16 的唯一实现。
 *
 *   T_total = durationCap = clamp(4s + 字数×3ms, 4s, 10s)
 *   L_max   = clamp(0.45·T_total, 2.0s, 4.5s)
 *   T_sweep = T_total − 0.3s − L_max        ← 恒等式
 *   delay   = d_norm·T_sweep + rand·0.3s
 *   life    = (0.55 + 0.45·rand)·L_max
 *
 * 恒等式保证：max(delay) + max(life) = T_sweep + 0.3 + L_max = T_total，
 * 即最后一粒粒子消亡时刻永不超过 durationCap（本文件单测必须断言）。
 * 注意：消散时长【没有】CSS 令牌，此处即唯一事实源。
 */

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

/** 总时长（秒）：随文本长度增长，4s 起步、10s 封顶。 */
export function durationCap(chars: number): number {
  return clamp(4 + chars * 0.003, 4, 10);
}

/** 由总时长反解寿命上限与扫掠时长（恒等式收口三参数）。 */
export function deriveTiming(Ttotal: number): { Lmax: number; Tsweep: number } {
  const Lmax = clamp(0.45 * Ttotal, 2.0, 4.5);
  const Tsweep = Ttotal - 0.3 - Lmax;
  return { Lmax, Tsweep };
}

/**
 * 燃烧前沿评分归一化：d_norm = (0.4·x + 1.4·y) / maxScore ∈ [0,1]。
 * maxScore 是【实际内容】包围盒右下角的评分（调用方传入）——按内容归一化，
 * 单行文本（y 恒 0）也能得到满范围 [0,1] 的扫掠。y 权重大于 x：风按行扫过书页。
 */
export function dNorm(xNorm: number, yNorm: number, maxScore: number): number {
  if (maxScore <= 0) return 0; // 单字符等退化情况：无扫掠，立即激活
  return (0.4 * xNorm + 1.4 * yNorm) / maxScore;
}

/** 组合出每粒子的 delay 与 life（rand* 为 [0,1) 随机源，注入便于测试）。 */
export function makeDelayLife(
  dnorm: number, Tsweep: number, Lmax: number,
  randDelay: () => number, randLife: () => number,
): { delay: number; life: number } {
  return {
    delay: dnorm * Tsweep + randDelay() * 0.3,
    life: (0.55 + 0.45 * randLife()) * Lmax,
  };
}
```

- [ ] **Step 4: 运行确认通过**

Run: `npm test -- tests/effects/timing.test.ts`
Expected: 4 passed

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(dissolve): 时长闭式模型（恒等式单测断言最后粒子消亡≤durationCap）"
```

---

### Task 8: 像素采样与抽稀

**Files:**
- Create: `src/effects/dissolve/sampling.ts`
- Test: `tests/effects/sampling.test.ts`

- [ ] **Step 1: 写失败测试**

```ts
import { describe, it, expect } from "vitest";
import { sampleInkPixels } from "@/effects/dissolve/sampling";

/** 构造合成"像素数据"：w×h 全透明，中央 50×50 不透明方块（alpha=255）。 */
function makeSquare(w = 100, h = 100, boxX = 25, boxY = 25, boxSize = 50) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = boxY; y < boxY + boxSize; y++)
    for (let x = boxX; x < boxX + boxSize; x++) {
      const i = (y * w + x) * 4;
      data[i] = 200; data[i + 1] = 100; data[i + 2] = 50; data[i + 3] = 255;
    }
  return { data, width: w, height: h };
}

const seeded = () => { let s = 7; return () => (s = (s * 16807) % 2147483647) / 2147483647; };

describe("sampleInkPixels", () => {
  it("alpha 阈值：低于 96 的像素不发射粒子", () => {
    const img = makeSquare();
    // 把方块 alpha 改为 80（低于阈值）
    for (let i = 3; i < img.data.length; i += 4) if (img.data[i] === 255) img.data[i] = 80;
    const out = sampleInkPixels(img, { stride: 2, budget: 99999, random: seeded() });
    expect(out.count).toBe(0);
  });

  it("步长 k=2 时数量 ≈ 墨水面积/4（±10%），位置都在方块内（含 ±k/2 抖动）", () => {
    const img = makeSquare();
    const out = sampleInkPixels(img, { stride: 2, budget: 99999, random: seeded() });
    expect(out.count).toBeGreaterThan(50 * 50 / 4 * 0.9);
    expect(out.count).toBeLessThan(50 * 50 / 4 * 1.1);
    for (let i = 0; i < out.count; i++) {
      expect(out.x[i]).toBeGreaterThanOrEqual(24); expect(out.x[i]).toBeLessThan(76);
      expect(out.y[i]).toBeGreaterThanOrEqual(24); expect(out.y[i]).toBeLessThan(76);
    }
  });

  it("抽稀：预算 100 时产出 ≤100 且 ≥80（概率抽稀的合理波动范围）", () => {
    const img = makeSquare();
    const out = sampleInkPixels(img, { stride: 2, budget: 100, random: seeded() });
    expect(out.count).toBeLessThanOrEqual(100);
    expect(out.count).toBeGreaterThanOrEqual(80);
  });

  it("逐像素提取 RGB 作为基色（emoji 保色裁决 §14-10）", () => {
    const img = makeSquare();
    const out = sampleInkPixels(img, { stride: 4, budget: 99999, random: seeded() });
    expect(out.r[0]).toBe(200); expect(out.g[0]).toBe(100); expect(out.b[0]).toBe(50);
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npm test -- tests/effects/sampling.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 src/effects/dissolve/sampling.ts**

```ts
/**
 * 像素采样器 —— 把光栅化位图变成粒子种子（技术路线 §4.1 步骤[3]）。
 *
 * 关键参数（裁决口径，§6 参数表）：
 * - alpha 阈值 96：>128 会丢 CJK 细笔画的抗锯齿边缘，<64 会产生幽灵粒子
 * - 抽稀 = 均匀概率（budget/估算数）而非加大步长——抽稀让整段文字均匀变稀，
 *   加大 k 会让细笔画整段消失
 * - 位置加 ±k/2 抖动去网格感
 * - 逐像素读 RGB 作基色（彩色 emoji 保色，§14-10）
 *
 * 输入是 {data,width,height} 纯数据结构（而非 ImageData 类型）——
 * 让本模块在 node 环境可测，不依赖 canvas。
 */

export interface PixelSource { data: Uint8ClampedArray; width: number; height: number }

export interface SampleResult {
  count: number;
  x: Float32Array; y: Float32Array;          // 位图内坐标（px，含抖动）
  r: Uint8Array; g: Uint8Array; b: Uint8Array; // 基色
}

const ALPHA_THRESHOLD = 96;

export function sampleInkPixels(
  img: PixelSource,
  opts: { stride: number; budget: number; random: () => number },
): SampleResult {
  const { data, width, height } = img;
  const k = opts.stride;

  // 第一遍：数墨水像素（决定抽稀概率）。两遍扫描比先收集再丢弃省内存。
  let inkCount = 0;
  for (let y = 0; y < height; y += k)
    for (let x = 0; x < width; x += k)
      if (data[(y * width + x) * 4 + 3] > ALPHA_THRESHOLD) inkCount++;

  const keepP = Math.min(1, opts.budget / Math.max(inkCount, 1));
  const cap = Math.min(inkCount, opts.budget + Math.ceil(inkCount * 0.05) + 16); // 概率波动余量
  const out: SampleResult = {
    count: 0,
    x: new Float32Array(cap), y: new Float32Array(cap),
    r: new Uint8Array(cap), g: new Uint8Array(cap), b: new Uint8Array(cap),
  };

  // 第二遍：发射（均匀抽稀 + 抖动 + 取色）
  for (let y = 0; y < height; y += k) {
    for (let x = 0; x < width; x += k) {
      const i = (y * width + x) * 4;
      if (data[i + 3] <= ALPHA_THRESHOLD) continue;
      if (keepP < 1 && opts.random() >= keepP) continue;
      if (out.count >= cap) return out; // 预算+余量已满，提前返回
      const n = out.count++;
      out.x[n] = x + (opts.random() - 0.5) * k;
      out.y[n] = y + (opts.random() - 0.5) * k;
      out.r[n] = data[i]; out.g[n] = data[i + 1]; out.b[n] = data[i + 2];
    }
  }
  return out;
}
```

- [ ] **Step 4: 运行确认通过**

Run: `npm test -- tests/effects/sampling.test.ts`
Expected: 4 passed

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(dissolve): 像素采样器（阈值96/均匀抽稀/抖动/RGB基色，合成数据全测）"
```

---

### Task 9: WebGL 点精灵渲染器

**Files:**
- Create: `src/effects/engine/glRenderer.ts`

> WebGL 上下文无法在 node 单测中创建；本模块以"shader 编译失败即抛错 + Task 13
> 手动验收清单"验证。代码必须完整、注释详尽。

- [ ] **Step 1: 实现 src/effects/engine/glRenderer.ts**

```ts
/**
 * WebGL 点精灵渲染器 —— 一次 drawArrays(gl.POINTS) 画全部粒子。
 *
 * 设计（技术路线 §4 推荐管线）：
 * - WebGL2 优先，WebGL1 自动回退（shader 写成 GLSL ES 1.0 兼容语法）
 * - 预乘 alpha 普通混合 blendFunc(ONE, ONE_MINUS_SRC_ALPHA)
 *   —— 禁纯加色：白色主题下加色粒子会不可见（风险清单 §4.1-6）
 * - 每帧动态上传：pos(2) + u(1)；静态（spawn 时一次）：size(1) + color(3)
 * - 颜色 ramp 在 shader 内做：基色 →(u:0~0.2)→ ember →(0.2~0.55)→ ash → 透明
 * - alpha 曲线 α(u) = 1 − smoothstep(0.45, 1, u)；尺寸 s(u) = s₀(1+0.4u)(1−u²)
 */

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

export interface FxTheme { ember: [number, number, number]; ash: [number, number, number]; glow: [number, number, number] }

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

/** 创建渲染器；WebGL 完全不可用时返回 null（调用方走 Canvas2D 兜底或淡出降级）。 */
export function createGlRenderer(canvas: HTMLCanvasElement, capacity: number): GlRenderer | null {
  const attrs: WebGLContextAttributes = {
    alpha: true, premultipliedAlpha: true, antialias: false,
    depth: false, stencil: false, powerPreference: "high-performance",
  };
  const gl = (canvas.getContext("webgl2", attrs) ?? canvas.getContext("webgl", attrs)) as
    | WebGLRenderingContext | WebGL2RenderingContext | null;
  if (!gl) return null;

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

  // 混合：预乘 alpha 普通混合（禁加色）
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  // 顶点缓冲：动态（pos+u 交错会导致两次写入；分两个 buffer 更直接）
  const posBuf = gl.createBuffer()!;   // 2 float/粒，DYNAMIC_DRAW
  const uBuf = gl.createBuffer()!;     // 1 float/粒，DYNAMIC_DRAW
  const sizeBuf = gl.createBuffer()!;  // 1 float/粒，STATIC_DRAW
  const colorBuf = gl.createBuffer()!; // 3 float/粒，STATIC_DRAW
  gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
  gl.bufferData(gl.ARRAY_BUFFER, capacity * 2 * 4, gl.DYNAMIC_DRAW);
  gl.bindBuffer(gl.ARRAY_BUFFER, uBuf);
  gl.bufferData(gl.ARRAY_BUFFER, capacity * 4, gl.DYNAMIC_DRAW);
  gl.bindBuffer(gl.ARRAY_BUFFER, sizeBuf);
  gl.bufferData(gl.ARRAY_BUFFER, capacity * 4, gl.STATIC_DRAW);
  gl.bindBuffer(gl.ARRAY_BUFFER, colorBuf);
  gl.bufferData(gl.ARRAY_BUFFER, capacity * 3 * 4, gl.STATIC_DRAW);

  const locPos = gl.getAttribLocation(prog, "aPos");
  const locU = gl.getAttribLocation(prog, "aU");
  const locSize = gl.getAttribLocation(prog, "aSize");
  const locColor = gl.getAttribLocation(prog, "aColor");
  const locViewport = gl.getUniformLocation(prog, "uViewport");
  const locDpr = gl.getUniformLocation(prog, "uDpr");
  const locEmber = gl.getUniformLocation(prog, "uEmber");
  const locAsh = gl.getUniformLocation(prog, "uAsh");

  function bindAttr(buf: WebGLBuffer, loc: number, comps: number) {
    gl!.bindBuffer(gl!.ARRAY_BUFFER, buf);
    gl!.enableVertexAttribArray(loc);
    gl!.vertexAttribPointer(loc, comps, gl!.FLOAT, false, 0, 0);
  }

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
  resize();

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
```

- [ ] **Step 2: 类型检查**

Run: `npx tsc --noEmit`
Expected: 无错误

- [ ] **Step 3: Commit**

```bash
git add -A
git commit -m "feat(engine): WebGL 点精灵渲染器（WebGL2/1 回退、预乘alpha、shader内 ramp）"
```

---

### Task 10: 镜像层与光栅化

**Files:**
- Create: `src/effects/dissolve/mirror.ts`, `src/effects/dissolve/rasterize.ts`

> DOM/canvas 模块，node 不可测；正确性由 Task 13 验收清单守护
> （滚动交接无跳变、滚动条折行一致、长文本分块——技术路线 §4.2 强制清单）。

- [ ] **Step 1: 实现 src/effects/dissolve/mirror.ts**

```ts
/**
 * textarea 镜像层 —— 光栅化几何的关键决策（技术路线 §4.2）。
 *
 * 为什么需要镜像：textarea 的值不是 DOM 文本节点，Range.getClientRects()
 * 无法作用于它；必须用一个复刻其全部排版样式的 div 来取行几何。
 *
 * 两个经典翻车点（规格强制，§4.2）：
 * 1) 宽度必须取 textarea.clientWidth（已扣除滚动条），并复刻 overflow-y——
 *    否则滚动条出现后折行位置整体错位（Windows/Android 经典滚动条 ~15px）；
 * 2) 交接瞬间必须同步 mirror.scrollTop = textarea.scrollTop，
 *    行几何统一在"内容坐标系"计算、渲染时再减 scrollTop 映射到视口。
 */

/** 需要逐一复刻的排版样式属性（少复刻一个都可能导致折行不一致）。 */
const MIRROR_STYLE_PROPS = [
  "fontFamily", "fontSize", "fontWeight", "fontStyle", "fontVariant",
  "letterSpacing", "wordSpacing", "lineHeight", "textTransform", "textIndent",
  "whiteSpace", "wordBreak", "overflowWrap", "tabSize", "direction",
  "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
  "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
  "boxSizing",
] as const;

export interface Mirror {
  el: HTMLDivElement;
  /** 释放交接时调用：填入文本并同步滚动位置。 */
  takeOver(text: string, scrollTop: number): void;
  dispose(): void;
}

export function createMirror(textarea: HTMLTextAreaElement): Mirror {
  const cs = getComputedStyle(textarea);
  const el = document.createElement("div");
  el.setAttribute("aria-hidden", "true");   // 纯视觉层，屏幕阅读器不可见
  el.setAttribute("translate", "no");       // 隐私红线：防整页翻译上传释放中的全文（§9 第三层）

  for (const p of MIRROR_STYLE_PROPS) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (el.style as any)[p] = cs[p as keyof CSSStyleDeclaration] as string;
  }
  const rect = textarea.getBoundingClientRect();
  Object.assign(el.style, {
    position: "fixed",
    left: `${rect.left}px`,
    top: `${rect.top}px`,
    // 关键①：clientWidth 已扣滚动条；border 在 clientWidth 之外需另加
    width: `${textarea.clientWidth}px`,
    height: `${textarea.clientHeight}px`,
    overflowY: "hidden",          // 镜像不显示滚动条，但滚动位置经 scrollTop 同步
    margin: "0",
    background: "transparent",
    color: cs.color,
    pointerEvents: "none",
    zIndex: "10",
    visibility: "hidden",         // takeOver 之前不可见
  } satisfies Partial<CSSStyleDeclaration>);

  document.body.appendChild(el);

  return {
    el,
    takeOver(text, scrollTop) {
      el.textContent = text;       // textContent（非 innerHTML）—— 输入永远当纯文本
      el.style.visibility = "visible";
      el.scrollTop = scrollTop;    // 关键②：滚动同步，交接帧画面无跳变
    },
    dispose() { el.remove(); },
  };
}
```

- [ ] **Step 2: 实现 src/effects/dissolve/rasterize.ts**

```ts
/**
 * 镜像光栅化 —— 把镜像层文字画进离屏 canvas 并产出行几何（技术路线 §4.1-2/§4.2）。
 *
 * 步骤：
 * 1) Intl.Segmenter 按字素簇切分（ZWJ emoji/肤色修饰符安全）；
 * 2) 逐字素 Range.getBoundingClientRect() 取几何（视口坐标→内容坐标 = +scrollTop）；
 * 3) 按 rect.top 分行，行内取首字素 rect 为行锚点；
 * 4) 行分块进离屏 canvas（单块 ≤4096px 物理高，兼容 iOS 15–17 canvas 上限），
 *    canvas font 串从 getComputedStyle 拼装（与 CSS 字体链逐字一致——
 *    子集外字符的回退字形在 DOM 与 canvas 间自动一致，§4.2）；
 * 5) fillText 逐行绘制（textBaseline='top'，锚点用字素 rect.top——rect 来自
 *    实际字形盒，对齐精度由 alpha 验收清单守护）；
 * 6) getImageData 一次 → 立即 canvas.width=0 释放（iOS canvas 内存池）。
 */

export interface RasterBlock {
  /** 位图像素（node 可测的纯数据结构，喂给 sampling.ts）。 */
  pixels: { data: Uint8ClampedArray; width: number; height: number };
  /** 块原点（内容坐标系 CSS px）。 */
  originX: number; originY: number;
  /** 位图 px → CSS px 的缩放（= dpr）。 */
  scale: number;
}

export interface RasterResult {
  blocks: RasterBlock[];
  /** 内容包围盒（内容坐标系），用于 d_norm 归一化与风场网格范围。 */
  contentWidth: number; contentHeight: number;
}

/** 行记录：一行文字 + 其内容坐标锚点。 */
interface LineRec { text: string; x: number; yTop: number; height: number }

const MAX_BLOCK_PHYSICAL = 4096; // iOS 15–17 canvas 单边上限（§6）

export function rasterizeMirror(mirror: HTMLDivElement, dprIn: number): RasterResult {
  const dpr = Math.min(Math.max(dprIn, 1), 2); // dpr 钳 ≤2（§6）
  const cs = getComputedStyle(mirror);
  const mirrorRect = mirror.getBoundingClientRect();
  const scrollTop = mirror.scrollTop;
  const textNode = mirror.firstChild as Text | null;
  if (!textNode || !textNode.textContent) {
    return { blocks: [], contentWidth: 0, contentHeight: 0 };
  }
  const text = textNode.textContent;

  // 1) 字素簇切分（Intl.Segmenter 基线内全支持；保险回退 Array.from 码点切分）
  const segments: { seg: string; index: number }[] = [];
  if (typeof Intl !== "undefined" && "Segmenter" in Intl) {
    const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    for (const s of segmenter.segment(text)) segments.push({ seg: s.segment, index: s.index });
  } else {
    let idx = 0;
    for (const ch of text) { segments.push({ seg: ch, index: idx }); idx += ch.length; }
  }

  // 2)+3) 逐字素取 rect → 按 top 分行（内容坐标 = 视口rect − mirror原点 + scrollTop）
  const range = document.createRange();
  const lines: LineRec[] = [];
  let cur: LineRec | null = null;
  let maxRight = 0, maxBottom = 0;
  for (const { seg, index } of segments) {
    if (seg === "\n") { cur = null; continue; }       // 显式换行：强制开新行
    range.setStart(textNode, index);
    range.setEnd(textNode, index + seg.length);
    const r = range.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;     // 折行处的空 rect 跳过
    const yTop = r.top - mirrorRect.top + scrollTop;   // → 内容坐标
    const x = r.left - mirrorRect.left;
    // 新行判定：与当前行 top 差超过半行高（处理折行与显式换行）
    if (!cur || Math.abs(yTop - cur.yTop) > r.height * 0.5) {
      cur = { text: seg, x, yTop, height: r.height };
      lines.push(cur);
    } else {
      cur.text += seg;
    }
    maxRight = Math.max(maxRight, x + r.width);
    maxBottom = Math.max(maxBottom, yTop + r.height);
  }
  range.detach();

  // 4)+5)+6) 行分块光栅化
  const font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`; // 与 CSS 逐字一致
  const blockCssH = Math.floor(MAX_BLOCK_PHYSICAL / dpr);
  const width = Math.ceil(maxRight);
  const blocks: RasterBlock[] = [];
  let li = 0;
  while (li < lines.length) {
    const blockTop = lines[li].yTop;
    // 收集落入本块高度内的整行（行不跨块）
    let lj = li;
    while (lj < lines.length && lines[lj].yTop + lines[lj].height - blockTop <= blockCssH) lj++;
    const blockLines = lines.slice(li, lj);
    li = lj;
    const blockH = Math.ceil(
      blockLines[blockLines.length - 1].yTop + blockLines[blockLines.length - 1].height - blockTop,
    );
    const canvas = document.createElement("canvas");
    canvas.width = Math.min(Math.ceil(width * dpr), MAX_BLOCK_PHYSICAL);
    canvas.height = Math.ceil(blockH * dpr);
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    ctx.scale(dpr, dpr);
    ctx.font = font;
    ctx.textBaseline = "top";
    ctx.fillStyle = "#000"; // 颜色不重要：采样读 RGB 时文字色由调用方传入的实际渲染色决定
    ctx.fillStyle = cs.color;
    for (const ln of blockLines) ctx.fillText(ln.text, ln.x, ln.yTop - blockTop);
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    canvas.width = canvas.height = 0; // 立即释放（iOS canvas 内存池，§4.1-3）
    blocks.push({
      pixels: { data: imageData.data, width: imageData.width, height: imageData.height },
      originX: 0, originY: blockTop, scale: dpr,
    });
  }

  return { blocks, contentWidth: maxRight, contentHeight: maxBottom };
}
```

- [ ] **Step 3: 类型检查**

Run: `npx tsc --noEmit`
Expected: 无错误

- [ ] **Step 4: Commit**

```bash
git add -A
git commit -m "feat(dissolve): 镜像层（clientWidth/scrollTop 规格）+ 字素级行几何光栅化（4096 分块）"
```

---

### Task 11: 引擎门面 createDissolveEngine

**Files:**
- Create: `src/effects/index.ts`
- Test: `tests/effects/facade.test.ts`（仅测纯逻辑部分：FxTheme 解析）

- [ ] **Step 1: 写失败测试**

```ts
import { describe, it, expect } from "vitest";
import { parseCssColor } from "@/effects/index";

describe("parseCssColor（FxTheme 从 CSS 变量读取的解析器）", () => {
  it("解析 #RRGGBB", () => {
    expect(parseCssColor("#FFB37A")).toEqual([255 / 255, 179 / 255, 122 / 255]);
  });
  it("解析 rgb(r, g, b)（getComputedStyle 的标准返回格式）", () => {
    expect(parseCssColor("rgb(255, 179, 122)")).toEqual([1, 179 / 255, 122 / 255]);
  });
  it("无法解析时回退暖灰（绝不抛错——主题解析失败不能毁掉释放仪式）", () => {
    expect(parseCssColor("hotpink-nonsense")).toEqual([0.85, 0.84, 0.88]);
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npm test -- tests/effects/facade.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 src/effects/index.ts**

```ts
/**
 * 引擎门面 —— React 世界与引擎世界的唯一接缝（技术路线 §3 API 契约）。
 * 本文件不 import React；React 侧只通过 hooks/useDissolveEffect 调用这里。
 */
import { createNoise3D } from "./engine/noise";
import { buildCurlGrid, sampleCurl, type CurlGrid } from "./engine/windField";
import { ParticlePool, type PendingParticle, type StepParams } from "./engine/particles";
import { createGlRenderer, type GlRenderer, type FxTheme } from "./engine/glRenderer";
import { sampleInkPixels } from "./dissolve/sampling";
import { durationCap, deriveTiming, dNorm, makeDelayLife } from "./dissolve/timing";
import type { RasterResult } from "./dissolve/rasterize";

/** 解析 CSS 颜色（#hex 或 rgb()），失败回退暖灰——主题坏了也不能毁掉仪式。 */
export function parseCssColor(s: string): [number, number, number] {
  const hex = s.trim().match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }
  const rgb = s.trim().match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/);
  if (rgb) return [+rgb[1] / 255, +rgb[2] / 255, +rgb[3] / 255];
  return [0.85, 0.84, 0.88];
}

/** 从文档根读取 FxTheme（风格约束 §1.3 的 --fx-* 三件套契约）。 */
export function readFxTheme(): FxTheme {
  const cs = getComputedStyle(document.documentElement);
  return {
    ember: parseCssColor(cs.getPropertyValue("--color-fx-ember") || "#FFB37A"),
    ash: parseCssColor(cs.getPropertyValue("--color-fx-ash") || "#D9D7E0"),
    glow: parseCssColor(cs.getPropertyValue("--color-fx-glow") || "#FFD9A8"),
  };
}

export interface DissolveSpec {
  raster: RasterResult;            // 镜像光栅化结果（DOM 侧产出）
  /** 镜像层在视口中的位置（内容坐标 → 视口坐标的偏移）。 */
  viewportOffsetX: number; viewportOffsetY: number; scrollTop: number;
  charCount: number;               // 用于 durationCap
  theme: FxTheme;
  /** 燃烧前沿推进到某行时回调（React 侧据此把该行 DOM 转 transparent，逐行交接 §14-15）。 */
  onFrontier?: (contentY: number) => void;
  onComplete: () => void;
}

export interface DissolveHandle { accelerate(): void; dispose(): void }

export interface DissolveEngine {
  prewarm(): void;
  dissolve(spec: DissolveSpec): DissolveHandle;
  pause(): void; resume(): void; destroy(): void;
}

/** 物理常量（技术路线 §4.3 表；alpha.1 取中值，调参在 alpha.2 打磨）。 */
const PHYSICS = {
  windX: 60, windY: -15,         // 基础风：向右上缓飘（"释然"叙事）
  curlStrength: 100,             // 湍流 k_c
  buoyancy: 60, buoyancyDecay: 1.1, // 热灰上升，~1.1s 冷却
  gravity: 14, drag: 2,          // 微沉降 + Stokes 阻力
};

export function createDissolveEngine(
  canvas: HTMLCanvasElement,
  opts: { budget: number; reducedMotion: boolean },
): DissolveEngine {
  const noise = createNoise3D(20260612);
  let renderer: GlRenderer | null = null;
  let pool: ParticlePool | null = null;
  let raf = 0;
  let paused = false;
  let lastT = 0;
  let simTime = 0;
  // 渲染用打包数组（pos 交错 ×2、u ×1），容量 = 预算
  let packedPos: Float32Array;
  let packedU: Float32Array;
  let packedSize: Float32Array;
  let packedColor: Float32Array;

  function ensureRenderer(): boolean {
    if (renderer && !renderer.isContextLost()) return true;
    try {
      renderer?.destroy();
      renderer = createGlRenderer(canvas, opts.budget);
    } catch { renderer = null; }
    return renderer !== null;
  }

  return {
    /** 空闲预热：编译 shader、分配 buffer——首次点击释放零卡顿（§4.1 步骤[0]）。 */
    prewarm() {
      ensureRenderer();
      pool = new ParticlePool(opts.budget);
      packedPos = new Float32Array(opts.budget * 2);
      packedU = new Float32Array(opts.budget);
      packedSize = new Float32Array(opts.budget);
      packedColor = new Float32Array(opts.budget * 3);
    },

    dissolve(spec) {
      // reduced-motion：无粒子，1.2s 淡出由 React 侧 CSS 承担，引擎只负责回调节拍（§7.5）
      if (opts.reducedMotion || !ensureRenderer() || !pool) {
        const t = setTimeout(spec.onComplete, 1200);
        return { accelerate: () => {}, dispose: () => clearTimeout(t) };
      }
      const rend = renderer!;
      rend.setTheme(spec.theme);
      rend.resize();

      // ── 采样 + 时长模型：把光栅块变成带 delay/life 的待激活粒子 ──
      const T = durationCap(spec.charCount);
      const { Lmax, Tsweep } = deriveTiming(T);
      const cw = Math.max(spec.raster.contentWidth, 1);
      const ch = Math.max(spec.raster.contentHeight, 1);
      const maxScore = 0.4 * 1 + 1.4 * (ch > spec.raster.blocks[0]?.pixels.height ? 1 : ch / ch); // 多行=1.8 路径下方统一计算
      const maxScoreActual = 0.4 + 1.4 * (ch > 0 ? 1 : 0); // 内容右下角评分（x_norm=1, y_norm=1）
      void maxScore;
      const rand = Math.random;
      const pendings: PendingParticle[] = [];
      // 并发预算 → 总量预算换算（§5：N_total ≈ N_concurrent×(T_sweep+L_avg)/L_avg）
      const Lavg = 0.775 * Lmax;
      const totalBudget = Math.floor(opts.budget * (Tsweep + Lavg) / Lavg);
      for (const block of spec.raster.blocks) {
        const sampled = sampleInkPixels(block.pixels, {
          stride: 3, // alpha.1 固定 k=3（普通桌面档）；性能分级在 beta.1
          budget: Math.max(1, Math.floor(totalBudget * (block.pixels.height / (ch * block.scale)))),
          random: rand,
        });
        for (let i = 0; i < sampled.count; i++) {
          // 位图坐标 → 内容坐标 → d_norm
          const cx = block.originX + sampled.x[i] / block.scale;
          const cy = block.originY + sampled.y[i] / block.scale;
          const dn = dNorm(cx / cw, cy / ch, maxScoreActual);
          const { delay, life } = makeDelayLife(dn, Tsweep, Lmax, rand, rand);
          pendings.push({
            // 内容坐标 → 视口坐标：减 scrollTop 加镜像偏移（§4.1 步骤[4]）
            x: spec.viewportOffsetX + cx,
            y: spec.viewportOffsetY + (cy - spec.scrollTop),
            delay, life,
            size: 3 * 1.4, // s₀ ≈ k×dpr 略大盖住采样间隙；dpr 缩放在 shader 内
            r: sampled.r[i], g: sampled.g[i], b: sampled.b[i],
          });
        }
      }
      pool.enqueue(pendings);
      // 静态属性打包上传（spawn 槽位动态变化，alpha.1 简化：每帧与动态一起重传 size/color
      // 的活跃段——见循环内 repack；容量级 bufferSubData 带宽在预算内）

      // ── rAF 循环 ──
      simTime = 0; lastT = performance.now();
      let frontierY = 0;
      const stepParams: StepParams = {
        ...PHYSICS,
        sampleWind: (() => {
          let grid: CurlGrid | null = null;
          let gridT = -1;
          return (x: number, y: number, out: { vx: number; vy: number }) => {
            // 网格每帧重建一次（时间驱动），覆盖视口包围盒（§14-14）
            if (gridT !== simTime) {
              grid = buildCurlGrid(noise, {
                x0: 0, y0: 0,
                width: canvas.clientWidth || 1, height: canvas.clientHeight || 1,
                cellSize: 24, baseFreq: 0.003, octaves: 3, eps: 2,
                time: simTime, timeScale: 0.2,
              });
              gridT = simTime;
            }
            sampleCurl(grid!, x, y, out);
          };
        })(),
      };

      const loop = (now: number) => {
        if (paused) { lastT = now; raf = requestAnimationFrame(loop); return; }
        const dt = (now - lastT) / 1000; lastT = now;
        simTime += Math.min(dt, 0.033);
        const r = pool!.step(dt, stepParams);

        // 燃烧前沿回调（内容坐标）：frontier = (elapsed/Tsweep)·contentHeight 近似
        const newFrontier = Math.min(1, Tsweep > 0 ? simTime / Tsweep : 1) * ch;
        if (newFrontier > frontierY + 4) { frontierY = newFrontier; spec.onFrontier?.(frontierY); }

        // 打包活跃粒子 → 上传 → 绘制
        let n = 0;
        const p = pool!;
        for (let s = 0; s < p.capacity; s++) {
          if (p.age[s] <= 0 || p.age[s] >= p.life[s]) continue; // 未激活/已死亡不渲染（u<0 规格）
          packedPos[n * 2] = p.posX[s]; packedPos[n * 2 + 1] = p.posY[s];
          packedU[n] = Math.min(p.age[s] / p.life[s], 1);
          packedSize[n] = p.size[s];
          packedColor[n * 3] = p.color[s * 3]; packedColor[n * 3 + 1] = p.color[s * 3 + 1]; packedColor[n * 3 + 2] = p.color[s * 3 + 2];
          n++;
        }
        rend.uploadStatic(packedSize, packedColor, n);
        rend.draw(packedPos, packedU, n);

        if (rend.isContextLost() || pool!.isFinished()) {
          // 上下文丢失 → 直接完成（释放不可逆，§3 转移守卫）；正常结束同路径
          cancelAnimationFrame(raf); raf = 0;
          spec.onComplete();
          return;
        }
        void r;
        raf = requestAnimationFrame(loop);
      };
      raf = requestAnimationFrame(loop);

      return {
        accelerate() { pool?.accelerate(0.4); },
        dispose() { if (raf) { cancelAnimationFrame(raf); raf = 0; } },
      };
    },

    pause() { paused = true; },
    resume() { paused = false; },
    destroy() {
      if (raf) cancelAnimationFrame(raf);
      renderer?.destroy(); renderer = null;
    },
  };
}
```

- [ ] **Step 4: 运行测试 + 类型检查**

Run: `npm test -- tests/effects/facade.test.ts && npx tsc --noEmit`
Expected: 3 passed；tsc 无错误

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(effects): 引擎门面（采样→时长→粒子→渲染装配、燃烧前沿回调、reduced-motion 路径）"
```

---

### Task 12: React 桥 + 单语言页面

**Files:**
- Create: `src/hooks/useReducedMotion.ts`, `src/hooks/useDissolveEffect.ts`, `src/i18n/messages/zh-CN.ts`, `src/components/ExhaleApp.tsx`
- Modify: `src/app/page.tsx`

- [ ] **Step 1: 写 src/hooks/useReducedMotion.ts**

```ts
"use client";
import { useSyncExternalStore } from "react";

/** prefers-reduced-motion 订阅（SSR 安全：服务器渲染时返回 false）。 */
const QUERY = "(prefers-reduced-motion: reduce)";
export function useReducedMotion(): boolean {
  return useSyncExternalStore(
    (cb) => {
      const mql = window.matchMedia(QUERY);
      mql.addEventListener("change", cb);
      return () => mql.removeEventListener("change", cb);
    },
    () => window.matchMedia(QUERY).matches,
    () => false,
  );
}
```

- [ ] **Step 2: 写 src/hooks/useDissolveEffect.ts**

```ts
"use client";
/**
 * React ↔ 引擎桥 —— React 世界唯一允许触碰引擎的地方（技术路线 §2）。
 * 职责：持有覆盖层 canvas ref、空闲预热、组织"镜像交接 → 光栅化 → dissolve"时序。
 */
import { useEffect, useRef, useCallback } from "react";
import { createDissolveEngine, readFxTheme, type DissolveEngine, type DissolveHandle } from "@/effects/index";
import { createMirror } from "@/effects/dissolve/mirror";
import { rasterizeMirror } from "@/effects/dissolve/rasterize";

export function useDissolveEffect(reducedMotion: boolean) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<DissolveEngine | null>(null);
  const handleRef = useRef<DissolveHandle | null>(null);

  useEffect(() => {
    if (!canvasRef.current) return;
    const engine = createDissolveEngine(canvasRef.current, {
      budget: 20000, // alpha.1 固定普通桌面档；运行时分级在 beta.1（§5）
      reducedMotion,
    });
    engineRef.current = engine;
    // 空闲预热（idle() 封装：rIC 全部稳定版 Safari 默认不可用，禁止裸调——§12）
    const idleId = setTimeout(() => engine.prewarm(), 200);
    // 切后台暂停（省电 §5）
    const onVis = () => (document.hidden ? engine.pause() : engine.resume());
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearTimeout(idleId);
      document.removeEventListener("visibilitychange", onVis);
      engine.destroy();
      engineRef.current = null;
    };
  }, [reducedMotion]);

  /** 释放：完整执行交接管线。返回 Promise 在动画完成时 resolve。 */
  const release = useCallback((textarea: HTMLTextAreaElement): Promise<void> => {
    return new Promise((resolve) => {
      const engine = engineRef.current;
      const text = textarea.value;
      if (!engine || !text) { resolve(); return; }

      // 1) 等字体就绪（textarea 已用该字体渲染过，此为零成本保险 §4.1[1]）
      void document.fonts.ready.then(() => {
        // 2) 镜像交接：克隆样式 → 填文本 → 同步 scrollTop（§4.2）
        const mirror = createMirror(textarea);
        mirror.takeOver(text, textarea.scrollTop);
        textarea.style.visibility = "hidden"; // 视觉交接：镜像层接管显示

        // 3) 光栅化（dpr 钳制在 rasterize 内部）
        const raster = rasterizeMirror(mirror.el, window.devicePixelRatio || 1);
        const rect = mirror.el.getBoundingClientRect();

        // 4) 启动消散；onFrontier 用 CSS mask 自上而下隐藏镜像层文字（逐行交接的
        //    alpha.1 近似实现：linear-gradient mask 随前沿推进——视觉等效，零重排）
        handleRef.current = engine.dissolve({
          raster,
          viewportOffsetX: rect.left,
          viewportOffsetY: rect.top,
          scrollTop: mirror.el.scrollTop,
          charCount: [...text].length,
          theme: readFxTheme(),
          onFrontier(contentY) {
            const pct = Math.min(100, (contentY / Math.max(raster.contentHeight, 1)) * 100);
            // 前沿以上的文字已化为粒子 → 镜像层用渐变 mask 隐去（软过渡 8%）
            mirror.el.style.maskImage =
              `linear-gradient(to bottom, transparent ${pct}%, black ${Math.min(100, pct + 8)}%)`;
            mirror.el.style.webkitMaskImage = mirror.el.style.maskImage;
          },
          onComplete() {
            mirror.dispose();
            textarea.style.visibility = "";
            handleRef.current = null;
            resolve();
          },
        });
      });
    });
  }, []);

  const accelerate = useCallback(() => handleRef.current?.accelerate(), []);

  return { canvasRef, release, accelerate };
}
```

- [ ] **Step 3: 写 src/i18n/messages/zh-CN.ts**

```ts
/**
 * 简中文案（基准语言；MsgKey 类型以本文件 keyof 派生——beta.1 接入其余 6 语言）。
 * 语气准则见风格约束 §9：像深夜陪你坐着的朋友，不命令、不说教。
 */
export const zhCN = {
  headline: "倾诉烦恼，一吐为快",
  tagline: "Type it. Release it.",
  placeholder: "今天有什么不痛快？写在这里，没人看得见。",
  releaseButton: "随风而去",
  privacyLine: "这些字不会被保存，也不会被发送——它们只属于你和风。",
  afterglow1: "风把它带走了。",
  afterglow2: "它已经不在这里了。你还在，这就很好。",
  afterglow3: "你刚刚放下了一件很重的东西。",
  afterglow4: "今天也辛苦了。",
  afterglow5: "烦恼是真的，你撑到现在也是真的。",
  again: "再说一件 →",
  srReleased: "你的烦恼已随风而散。",
  footer: "不保存 · 不发送 · 开源可查",
} as const;

export type MsgKey = keyof typeof zhCN;
```

- [ ] **Step 4: 写 src/components/ExhaleApp.tsx**

```tsx
"use client";
/**
 * 交互壳（'use client' 边界）—— 状态机 alpha.1 子集：
 * idle/typing → releasing → afterglow → reset（蓄力 charging 在 alpha.2 接入，
 * alpha.1 用"快速路径"：点击即释放——状态机骨架按七态留位，§3）。
 */
import { useRef, useState, useCallback } from "react";
import { zhCN as t } from "@/i18n/messages/zh-CN";
import { useDissolveEffect } from "@/hooks/useDissolveEffect";
import { useReducedMotion } from "@/hooks/useReducedMotion";

type Phase = "idle" | "releasing" | "afterglow";

const AFTERGLOW_POOL = [t.afterglow1, t.afterglow2, t.afterglow3, t.afterglow4, t.afterglow5];

export function ExhaleApp() {
  const reducedMotion = useReducedMotion();
  const { canvasRef, release, accelerate } = useDissolveEffect(reducedMotion);
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [comfort, setComfort] = useState("");

  const onRelease = useCallback(async () => {
    const ta = taRef.current;
    if (!ta || phase !== "idle" || !ta.value.trim()) return;
    setPhase("releasing");
    ta.blur();                       // 收起移动端键盘，让用户看到全屏动画（§3）
    ta.readOnly = true;              // 释放期间锁定输入
    await release(ta);               // 消散动画（完成后镜像已清理）
    ta.value = "";                  // ★ 真正的"释放"：数据从未离开内存（§4.1[6]）
    ta.readOnly = false;
    setComfort(AFTERGLOW_POOL[Math.floor(Math.random() * AFTERGLOW_POOL.length)]);
    setPhase("afterglow");
  }, [phase, release]);

  const onAgain = useCallback(() => {
    setPhase("idle");
    taRef.current?.focus();
  }, []);

  return (
    <div className="mx-auto flex min-h-dvh max-w-2xl flex-col items-center justify-center gap-6 p-6">
      <h1 className="text-3xl font-bold">{t.headline}</h1>
      <p className="text-(--color-ink-2)">{t.tagline}</p>

      {/* 粒子覆盖层：全屏 fixed、不挡交互、对屏幕阅读器隐藏（§10） */}
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 h-dvh w-screen"
        /* releasing 期间允许"轻点加速"（消散开始 2s 后语义在 alpha.2 细化） */
        onClick={phase === "releasing" ? accelerate : undefined}
        style={phase === "releasing" ? { pointerEvents: "auto" } : undefined}
      />

      {phase !== "afterglow" && (
        <>
          <label htmlFor="exhale-input" className="sr-only">{t.placeholder}</label>
          <textarea
            id="exhale-input"
            ref={taRef}
            rows={6}
            maxLength={2000}                    /* 文本上限（裁决 §14-11） */
            placeholder={t.placeholder}
            /* ── 隐私红线四件套（§9 第三层）：浏览器侧通道全部关闭 ── */
            spellCheck={false}
            autoComplete="off"
            autoCorrect="off"
            // @ts-expect-error 非标准但必要：Edge AI 写作建议会上传文本
            writingsuggestions="false"
            className="w-full rounded-(--radius-card) border-2 border-(--color-ink)
                       bg-white/70 p-4 text-(--color-ink) outline-none
                       focus:ring-4 focus:ring-(--color-accent)/30 dark:bg-white/10"
          />
          <button
            type="button"
            onClick={onRelease}
            disabled={phase === "releasing"}
            className="rounded-(--radius-pill) border-2 border-(--color-ink)
                       bg-(--color-accent) px-8 py-3 font-bold text-(--color-ink)
                       transition-transform duration-(--dur-fast) active:scale-95"
          >
            {t.releaseButton}
          </button>
          <p className="text-sm text-(--color-ink-2)">{t.privacyLine}</p>
        </>
      )}

      {phase === "afterglow" && (
        <div className="flex flex-col items-center gap-4">
          <p className="text-xl">{comfort}</p>
          <button type="button" onClick={onAgain}
            className="text-(--color-ink-2) underline-offset-4 hover:underline">
            {t.again}
          </button>
        </div>
      )}

      {/* 屏幕阅读器播报（视觉隐藏；§10）——释放结果对 SR 用户同样"被听见" */}
      <div aria-live="polite" className="sr-only">
        {phase === "afterglow" ? t.srReleased : ""}
      </div>

      <footer className="fixed bottom-3 text-xs text-(--color-ink-2)">{t.footer}</footer>
    </div>
  );
}
```

- [ ] **Step 5: 改写 src/app/page.tsx**

```tsx
import { ExhaleApp } from "@/components/ExhaleApp";

/** 首页：服务器组件产出静态 HTML（标语对 SEO 可见），交互在 ExhaleApp 客户端边界内。 */
export default function HomePage() {
  return <ExhaleApp />;
}
```

- [ ] **Step 6: 构建 + 全量测试**

Run: `npm run build && npm test`
Expected: 构建成功；全部测试通过

- [ ] **Step 7: Commit**

```bash
git add -A
git commit -m "feat: 单语言可玩页面（React桥/隐私属性四件套/aria-live/2000字上限）"
```

---

### Task 13: 手动验收清单 + 打 tag

**Files:** 无新增（验收 + 修复回合）

- [ ] **Step 1: 启动 dev 并逐项执行验收清单**

Run: `npm run dev`，浏览器开 `http://localhost:3000`，逐项核验：

| # | 验收项（来源：技术路线 §4.2 验证清单 + §13） | 通过标准 |
|---|---|---|
| 1 | 短文本（一行字）点击释放 | 粒子从文字精确位置升起，向右上飘散，4–6s 内温柔结束，出现安慰语 |
| 2 | 交接帧对齐 | 释放瞬间无"文字跳动/重影"——粒子首帧与原文字形重合（±2px） |
| 3 | **滚动状态交接**：输入 30 行文字、滚到中部再释放 | 交接帧画面无跳变；可见行的粒子位置正确 |
| 4 | **滚动条折行**：Windows 上输入触发滚动条后 | 镜像层折行与 textarea 完全一致（无整段错位） |
| 5 | 长文本（≥1000 字）释放 | 燃烧前沿自上而下扫过，总时长 ≤10s，无卡死 |
| 6 | emoji（含 ZWJ 组合 👨‍👩‍👧‍👦）释放 | 不出现乱码粒子；彩色 emoji 粒子带原色 |
| 7 | `prefers-reduced-motion: reduce`（DevTools 模拟） | 无粒子，~1.2s 淡出后直接安慰语 |
| 8 | 切后台再切回（释放中） | 动画暂停/恢复，无瞬移爆炸 |
| 9 | 暗色模式（DevTools 模拟） | 粒子在深底上可见（ember/ash 用暗色值） |
| 10 | CPU 4× throttle + 释放 300 字 | 动画仍流畅推进（粗检；正式帧率验收在 rc.1） |
| 11 | DevTools Network 面板全程观察 | 页面加载完成后输入/释放全程**零网络请求** |
| 12 | DevTools Application 面板 | localStorage/sessionStorage 无任何键（alpha.1 尚未引入偏好） |

- [ ] **Step 2: 发现的问题逐个修复**（每修一个 commit 一次，message 格式 `fix(scope): 描述`）

- [ ] **Step 3: 更新 docs/TODO.md 与 docs/MEMORY.md**（记录 alpha.1 完成、遗留问题、调参笔记）

- [ ] **Step 4: 打 tag**

```bash
git add -A
git commit -m "docs: alpha.1 验收记录与遗留事项"
git tag v0.1.0-alpha.1 -m "消散引擎原型可玩：像素采样+curl风场+WebGL点精灵，单语言"
```

---

## Self-Review 记录

- **规格覆盖**：alpha.1 里程碑三件套（脚手架/令牌/引擎原型+单语言）全部有任务；§4.2 滚动验证清单 → Task 13 #3/#4；§14-10 emoji 保色 → Task 8 测试 + Task 13 #6；§14-16 恒等式 → Task 7 单测；u<0 不渲染 → Task 11 打包循环；§14-14 粗网格 → Task 5。
- **占位符扫描**：无 TBD；所有代码块完整可落盘。
- **类型一致性**：`PendingParticle`/`StepParams`（Task 6）与门面（Task 11）字段一致；`RasterBlock.pixels` 与 `PixelSource`（Task 8）结构兼容；`FxTheme` 在 Task 9 定义、Task 11 `readFxTheme` 返回同型。
- **已知简化（alpha.1 范围内合理，alpha.2 偿还）**：逐行交接用渐变 mask 近似（视觉等效）；性能档位固定 20k；蓄力交互未做（快速路径直接释放）；辉光 pass 未做。
