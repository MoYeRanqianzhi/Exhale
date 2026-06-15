"use client";
/**
 * ExhaleApp —— 一吐为快核心交互壳（Premium Neumorphic + Motion + 3D Tilt 重设计）。
 *
 * 视觉层级（z-index 分层）：
 *   z-0   WebGL 极光背景（MeshAuroraBackground）
 *   z-10  新拟态卡片 + 标题/副标语/页脚（3D 倾斜 + 微浮动）
 *   z-20  粒子覆盖层 canvas（消散动画）
 *   z-30  安慰语 toast（AnimatePresence 弹簧动画）
 *
 * 状态机（alpha.1 子集）：
 *   idle（输入中）-> releasing（消散动画中）-> idle（回到输入态）
 *
 * 聚焦模式（§8 交互 #2）：
 *   textarea 聚焦时：极光 dimmed、标题/副标语/页脚弹簧过渡至 opacity 0.15
 *   textarea 失焦时：弹簧回弹至 opacity 1
 *
 * 入场动画（Motion Spring 驱动）：
 *   各元素使用 motion 组件的 spring 弹簧动画，通过 delay 参数实现 stagger 入场。
 *   完全取代旧版 CSS animation-delay 方案。
 *
 * 3D 倾斜效果（use3DTilt）：
 *   卡片容器设置 perspective: 800px，鼠标悬停时卡片跟随视角倾斜，
 *   内部元素通过 translateZ 分层实现视差深度效果。
 *
 * 隐私红线（§9 第三层）：
 *   - textarea: spellCheck=false, autoComplete="off", autoCorrect="off"
 *   - writingsuggestions="false"（非标准但必要：Edge AI 写作建议会上传文本）
 *   - maxLength=2000（裁决 §14-11 文本上限）
 *
 * 无障碍（§10）：
 *   - aria-hidden canvas 覆盖层（纯视觉，SR 不可见）
 *   - aria-live="polite" sr-only 播报区域（释放结果对 SR 用户同样"被听见"）
 *   - sr-only label 关联 textarea
 */
import { useRef, useState, useCallback } from "react";
import { motion, AnimatePresence } from "motion/react";
import { zhCN as t } from "@/i18n/messages/zh-CN";
import { useDissolveEffect } from "@/hooks/useDissolveEffect";
import { useReducedMotion } from "@/hooks/useReducedMotion";
import { MeshAuroraBackground } from "@/components/MeshAuroraBackground";
import { use3DTilt } from "@/hooks/use3DTilt";

/** 页面阶段：idle（输入中）| releasing（消散动画中） */
type Phase = "idle" | "releasing";

/** 安慰语池——释放完成后随机抽取一条显示 */
const AFTERGLOW_POOL = [t.afterglow1, t.afterglow2, t.afterglow3, t.afterglow4, t.afterglow5];

/**
 * 弹簧预设——柔和入场（stiffness 170 / damping 26）。
 * 所有入场动画共用此配置，确保节奏一致。
 */
const SPRING_GENTLE = { type: "spring" as const, stiffness: 170, damping: 26 };

/**
 * 弹簧预设——按钮弹力（stiffness 400 / damping 17）。
 * 高刚度低阻尼 = 快速响应 + 轻微回弹，适合按压反馈。
 */
const SPRING_BOUNCY = { type: "spring" as const, stiffness: 400, damping: 17 };

/**
 * 弹簧预设——Toast 弹入（stiffness 300 / damping 25）。
 * 介于柔和与弹力之间，兼顾通知的即时感与视觉舒适度。
 */
const SPRING_TOAST = { type: "spring" as const, stiffness: 300, damping: 25 };

export function ExhaleApp() {
  /* ══════════════════════════════════════════════
   * Hooks 区
   * ══════════════════════════════════════════════ */

  /** reduced-motion 偏好：决定是否跳过粒子动画走淡出降级（§7.5） */
  const reducedMotion = useReducedMotion();

  /** 消散效果 hook：canvas ref + 释放管线 + 加速透传 */
  const { canvasRef, release, accelerate } = useDissolveEffect(reducedMotion);

  /** textarea 元素引用 */
  const taRef = useRef<HTMLTextAreaElement | null>(null);

  /** 3D 倾斜效果的透视容器引用 */
  const cardContainerRef = useRef<HTMLDivElement>(null);

  /** 3D 倾斜角度（弹簧插值后的 rotateX / rotateY） */
  const tilt = use3DTilt(cardContainerRef, { maxDegrees: 6 });

  /** 当前页面阶段 */
  const [phase, setPhase] = useState<Phase>("idle");

  /** 安慰语 toast 内容（空字符串 = 隐藏） */
  const [comfort, setComfort] = useState("");

  /**
   * 聚焦模式标志（§8 交互 #2）：
   * textarea 聚焦时为 true——极光 dimmed、周围元素淡出至 0.15
   */
  const [isFocused, setIsFocused] = useState(false);

  /* ══════════════════════════════════════════════
   * 回调函数
   * ══════════════════════════════════════════════ */

  /**
   * 释放按钮回调——完整的释放管线：
   *   1) 空值守卫 + 状态守卫（仅 idle 时可触发）
   *   2) setPhase("releasing") -> blur 收键盘 -> readOnly 锁输入
   *   3) await release(ta)（消散动画）
   *   4) ta.value = ""（真正的"释放"：数据从未离开内存 §4.1[6]）
   *   5) readOnly 还原 -> 随机安慰语 -> 回到 idle
   */
  const onRelease = useCallback(async () => {
    const ta = taRef.current;
    /* 空值守卫：textarea 不存在、非 idle 状态、或输入为空时不响应 */
    if (!ta || phase !== "idle" || !ta.value.trim()) return;

    setPhase("releasing");
    ta.blur();                       /* 收起移动端键盘，让用户看到全屏动画（§3） */
    ta.readOnly = true;              /* 释放期间锁定输入（防止动画中继续打字） */

    await release(ta);               /* 消散动画（完成后镜像已清理、textarea 已重新可见） */

    /*
     * 真正的"释放"：清空 textarea.value。
     * 数据从未离开内存——不保存、不发送、不写 localStorage。
     * 这是产品核心承诺的代码级兑现（§4.1[6]）。
     */
    ta.value = "";
    ta.readOnly = false;             /* 还原可编辑状态 */

    /* 随机安慰语 toast：3s 后自动消失 */
    setComfort(AFTERGLOW_POOL[Math.floor(Math.random() * AFTERGLOW_POOL.length)]);
    setPhase("idle");                /* 直接回到输入态，不跳转 afterglow 页 */
    ta.focus();                      /* 自动聚焦，用户可立即再次输入 */
    setTimeout(() => setComfort(""), 3000);
  }, [phase, release]);

  /**
   * textarea 聚焦处理——进入聚焦模式（§8 交互 #2）。
   * 极光 dimmed + 标题/副标语/页脚淡出至 0.15。
   */
  const handleFocus = useCallback(() => setIsFocused(true), []);

  /**
   * textarea 失焦处理——退出聚焦模式。
   * 一切恢复原状。
   */
  const handleBlur = useCallback(() => setIsFocused(false), []);

  /* ══════════════════════════════════════════════
   * JSX 渲染
   * ══════════════════════════════════════════════ */
  return (
    <div className="relative mx-auto flex min-h-dvh max-w-2xl flex-col items-center justify-center gap-6 p-6">
      {/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
       * 层 0：WebGL 极光背景（z-0，最底层）
       * dimmed prop 绑定聚焦模式——聚焦时极光减速降饱和（§8 交互 #1）
       * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */}
      <MeshAuroraBackground dimmed={isFocused} />

      {/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
       * 层 20：粒子覆盖层 canvas（z-20）
       * 全屏 fixed、默认不挡交互（pointer-events: none）。
       * 对屏幕阅读器隐藏（aria-hidden，§10）。
       * releasing 期间允许"轻点加速"（pointerEvents: auto + onClick accelerate）。
       * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */}
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 z-20 h-dvh w-screen"
        onClick={phase === "releasing" ? accelerate : undefined}
        style={phase === "releasing" ? { pointerEvents: "auto" } : undefined}
      />

      {/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
       * 标题（motion.h1，z-10）
       * 弹簧入场：y:16 -> 0, scale:0.95 -> 1, opacity:0 -> 1。
       * 聚焦模式下 opacity 弹簧过渡至 0.15（深度沉浸）。
       * 渐变文字效果：三色渐变 + gradient-shift 缓慢位移。
       * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */}
      <motion.h1
        className="relative z-10 text-center text-5xl font-black leading-tight tracking-tight"
        initial={{ opacity: 0, y: 16, scale: 0.95 }}
        animate={{
          opacity: isFocused ? 0.15 : 1,
          y: 0,
          scale: 1,
        }}
        transition={{ ...SPRING_GENTLE, delay: 0 }}
        style={{
          /* 三色渐变文字（accent -> 薰衣草 -> 深粉） */
          backgroundImage:
            "linear-gradient(135deg, var(--color-accent), var(--color-aurora-3), var(--color-accent-deep))",
          backgroundSize: "200% 200%",
          WebkitBackgroundClip: "text",
          WebkitTextFillColor: "transparent",
          backgroundClip: "text",
          /* gradient-shift 动画：6s 周期渐变位移，模拟极光流动 */
          animation: "gradient-shift 6s ease-in-out infinite",
        }}
      >
        {t.headline}
      </motion.h1>

      {/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
       * 副标语（motion.p，z-10）
       * 弹簧入场 delay 0.08s，聚焦模式淡出至 0.15。
       * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */}
      <motion.p
        className="relative z-10 text-center text-lg font-medium tracking-[0.05em] text-(--color-ink-2)"
        initial={{ opacity: 0, y: 16, scale: 0.95 }}
        animate={{
          opacity: isFocused ? 0.15 : 1,
          y: 0,
          scale: 1,
        }}
        transition={{ ...SPRING_GENTLE, delay: 0.08 }}
      >
        {t.tagline}
      </motion.p>

      {/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
       * 3D 倾斜卡片区域（z-10）
       *
       * 外层 div 设置 perspective: 800px 提供 3D 透视空间。
       * 内层 motion.div 是新拟态卡片：
       *   - rotateX/rotateY 由 use3DTilt 弹簧驱动
       *   - transformStyle: preserve-3d 启用子元素深度分层
       *   - releasing 时禁用 gentle-float 避免叠加抖动
       *   - 内部元素通过 translateZ 实现视差层次
       * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */}
      <div
        ref={cardContainerRef}
        style={{ perspective: "800px", perspectiveOrigin: "center" }}
      >
        <motion.div
          className={`relative z-10 flex w-full flex-col items-center gap-5 rounded-[28px] p-8${
            phase !== "releasing" ? " animate-gentle-float" : ""
          }`}
          style={{
            /* 3D 倾斜变换（由 use3DTilt 弹簧值驱动） */
            transform: `rotateX(${tilt.rotateX}deg) rotateY(${tilt.rotateY}deg)`,
            transformStyle: "preserve-3d",
            /* 全透明容器——视觉形体完全由 WebGL 着色器的圆角矩形 SDF 负责 */
            background: "transparent",
          }}
          initial={{ opacity: 0, y: 20, scale: 0.95 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={{ ...SPRING_GENTLE, delay: 0.15 }}
        >
          {/* sr-only label：屏幕阅读器用户看到的 textarea 标签（§10） */}
          <label htmlFor="exhale-input" className="sr-only">{t.placeholder}</label>

          {/* ── textarea：新拟态凹陷输入框 ──
           * neu-input 样式：内嵌双向阴影模拟凹槽。
           * focus 时内发光（accent-pulse glow），聚焦态视觉反馈。
           * translateZ(10px) 提供视差深度——悬浮在卡片表面之上。
           * 全部隐私属性保留：spellCheck / autoComplete / autoCorrect / writingsuggestions。
           */}
          <textarea
            id="exhale-input"
            ref={taRef}
            rows={6}
            maxLength={2000}                    /* 文本上限（裁决 §14-11） */
            placeholder={t.placeholder}
            onFocus={handleFocus}               /* 进入聚焦模式（§8 交互 #2） */
            onBlur={handleBlur}                 /* 退出聚焦模式 */
            /* ── 隐私红线四件套（§9 第三层）：浏览器侧通道全部关闭 ── */
            spellCheck={false}
            autoComplete="off"
            autoCorrect="off"
            {...({ writingsuggestions: "false" } as Record<string, string>)}
            className="w-full resize-none rounded-[20px] bg-transparent p-4 text-(--color-ink) outline-none transition-shadow duration-(--dur-fast) placeholder:text-(--color-ink-2)/60"
            style={{
              /* 视差深度：textarea 浮出卡片表面 10px */
              transform: "translateZ(10px)",
            }}
          />

          {/* ── 释放按钮（motion.button）──
           * 胶囊形 + 墨描边 + accent 底色。
           * 新拟态凸起阴影 + hover 膨胀 + tap 凹陷。
           * translateZ(20px) 提供最大视差——按钮悬浮在最前面。
           * whileHover: scale 1.04 + 外发光 + 内发光脉冲。
           * whileTap: scale 0.94 + 内嵌凹陷阴影（按压反馈）。
           */}
          <motion.button
            type="button"
            onClick={onRelease}
            disabled={phase === "releasing"}
            className="relative overflow-hidden rounded-(--radius-pill) border-2 border-(--color-ink) bg-(--color-accent) px-8 py-3 font-bold text-(--color-ink) disabled:cursor-not-allowed disabled:opacity-60"
            style={{
              /* 视差深度：按钮浮出卡片表面 20px（最前层） */
              transform: "translateZ(20px)",
              /* 新拟态凸起投影 */
              boxShadow:
                "4px 4px 10px var(--shadow-neu-dark), -4px -4px 10px var(--shadow-neu-light)",
            }}
            whileHover={{
              scale: 1.04,
              boxShadow:
                "6px 6px 16px var(--shadow-neu-dark), -6px -6px 16px var(--shadow-neu-light), inset 0 0 20px var(--glow-accent-pulse)",
            }}
            whileTap={{
              scale: 0.94,
              boxShadow:
                "inset 4px 4px 8px var(--shadow-neu-inset-dark), inset -4px -4px 8px var(--shadow-neu-inset-light)",
            }}
            transition={SPRING_BOUNCY}
          >
            {t.releaseButton}
          </motion.button>

          {/* 隐私承诺一行——卡片内底部，translateZ(5px) 轻微视差 */}
          <p
            className="text-center text-sm text-(--color-ink-2)"
            style={{ transform: "translateZ(5px)" }}
          >
            {t.privacyLine}
          </p>
        </motion.div>
      </div>

      {/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
       * 层 30：安慰语 toast（z-30，最顶层）
       * AnimatePresence 驱动进出场弹簧动画。
       * 释放完成后浮现，3s 后自动消失。
       * fixed 定位、水平居中、顶部偏移。
       * 毛玻璃样式内联设置（toast 不嵌套在玻璃卡片内）。
       * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */}
      <AnimatePresence>
        {comfort && (
          <motion.div
            key="comfort-toast"
            className="fixed left-1/2 top-8 z-30 -translate-x-1/2 rounded-(--radius-card) px-6 py-3 text-lg text-(--color-ink) shadow-lg"
            initial={{ opacity: 0, y: -12, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -12, scale: 0.95 }}
            transition={SPRING_TOAST}
            style={{
              /* 毛玻璃效果（独立于卡片，内联设置） */
              WebkitBackdropFilter: "blur(16px) saturate(160%)",
              backdropFilter: "blur(16px) saturate(160%)",
              background: "rgba(255, 255, 255, 0.80)",
              border: "1px solid rgba(255, 255, 255, 0.65)",
            }}
          >
            {comfort}
          </motion.div>
        )}
      </AnimatePresence>

      {/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
       * 屏幕阅读器播报区域（§10）
       * 视觉隐藏（sr-only），aria-live="polite"。
       * 安慰语出现时播报"你的烦恼已随风而散"——释放结果对 SR 用户同样"被听见"。
       * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */}
      <div aria-live="polite" className="sr-only">
        {comfort ? t.srReleased : ""}
      </div>

      {/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
       * 页脚：隐私标识（motion.footer，z-10）
       * 聚焦模式下弹簧过渡至 opacity 0.15。
       * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */}
      <motion.footer
        className="fixed bottom-4 z-10 text-xs text-(--color-ink-2)"
        animate={{ opacity: isFocused ? 0.15 : 1 }}
        transition={SPRING_GENTLE}
      >
        {t.footer}
      </motion.footer>
    </div>
  );
}
