"use client";
/**
 * ExhaleApp —— 一吐为快核心交互壳（视觉增强集成版）。
 *
 * 视觉层级（z-index 分层）：
 *   z-0   极光背景（AuroraBackground）
 *   z-10  毛玻璃卡片 + 标题/副标题/页脚
 *   z-20  粒子覆盖层 canvas
 *   z-30  安慰语 toast
 *
 * 状态机（alpha.1 子集）：
 *   idle（输入中）-> releasing（消散动画中）-> idle（回到输入态）
 *
 * 聚焦模式（§8 交互 #2）：
 *   textarea 聚焦时：极光 dimmed、标题/副标题/页脚淡出至 opacity 0.2
 *   textarea 失焦时：一切恢复
 *
 * 入场动画（§7.4）：
 *   各元素使用 animate-entrance-up 类 + 递增 animation-delay 实现 stagger 入场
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
import { zhCN as t } from "@/i18n/messages/zh-CN";
import { useDissolveEffect } from "@/hooks/useDissolveEffect";
import { useReducedMotion } from "@/hooks/useReducedMotion";
import { AuroraBackground } from "@/components/AuroraBackground";

/** 页面阶段：idle（输入中）| releasing（消散动画中） */
type Phase = "idle" | "releasing";

/** 安慰语池——释放完成后随机抽取一条显示 */
const AFTERGLOW_POOL = [t.afterglow1, t.afterglow2, t.afterglow3, t.afterglow4, t.afterglow5];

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

  /** 当前页面阶段 */
  const [phase, setPhase] = useState<Phase>("idle");

  /** 安慰语 toast 内容（空字符串 = 隐藏） */
  const [comfort, setComfort] = useState("");

  /**
   * 聚焦模式标志（§8 交互 #2）：
   * textarea 聚焦时为 true——极光 dimmed、周围元素淡出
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
    ta.blur();                       // 收起移动端键盘，让用户看到全屏动画（§3）
    ta.readOnly = true;              // 释放期间锁定输入（防止动画中继续打字）

    await release(ta);               // 消散动画（完成后镜像已清理、textarea 已重新可见）

    /*
     * 真正的"释放"：清空 textarea.value。
     * 数据从未离开内存——不保存、不发送、不写 localStorage。
     * 这是产品核心承诺的代码级兑现（§4.1[6]）。
     */
    ta.value = "";
    ta.readOnly = false;             // 还原可编辑状态

    /* 随机安慰语 toast：3s 后自动消失 */
    setComfort(AFTERGLOW_POOL[Math.floor(Math.random() * AFTERGLOW_POOL.length)]);
    setPhase("idle");                // 直接回到输入态，不跳转 afterglow 页
    ta.focus();                      // 自动聚焦，用户可立即再次输入
    setTimeout(() => setComfort(""), 3000);
  }, [phase, release]);

  /**
   * textarea 聚焦处理——进入聚焦模式（§8 交互 #2）。
   * 极光 dimmed + 标题/副标题/页脚淡出。
   */
  const handleFocus = useCallback(() => setIsFocused(true), []);

  /**
   * textarea 失焦处理——退出聚焦模式。
   * 一切恢复原状。
   */
  const handleBlur = useCallback(() => setIsFocused(false), []);

  /* ══════════════════════════════════════════════
   * 聚焦模式下各元素的透明度样式。
   * 使用 CSS transition 平滑过渡（transition-opacity duration-(--dur-base)）。
   * 聚焦时淡出至 0.2，失焦时恢复至 1（§8 交互 #2）。
   * ══════════════════════════════════════════════ */
  const focusFadeStyle = {
    opacity: isFocused ? 0.2 : 1,
    transition: "opacity var(--dur-base) ease",
  };

  /* ══════════════════════════════════════════════
   * JSX 渲染
   * ══════════════════════════════════════════════ */
  return (
    <div className="relative mx-auto flex min-h-dvh max-w-2xl flex-col items-center justify-center gap-6 p-6">
      {/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
       * 层 0：极光流动背景（z-0，最底层）
       * dimmed prop 绑定聚焦模式——聚焦时极光减速降饱和（§8 交互 #1）
       * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */}
      <AuroraBackground dimmed={isFocused} />

      {/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
       * 层 20：粒子覆盖层 canvas（z-20）
       * 全屏 fixed、默认不挡交互（pointer-events: none）。
       * 对屏幕阅读器隐藏（aria-hidden，§10）。
       * releasing 期间允许"轻点加速"（pointerEvents: auto + onClick accelerate）——
       * 消散开始 2s 后的语义在 alpha.2 细化。
       * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */}
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 z-20 h-dvh w-screen"
        onClick={phase === "releasing" ? accelerate : undefined}
        style={phase === "releasing" ? { pointerEvents: "auto" } : undefined}
      />

      {/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
       * 标语区（z-10，玻璃卡片之上、canvas 之下）
       * 聚焦模式下淡出至 opacity 0.2（§8 交互 #2）
       * 入场动画 stagger：headline delay 0ms, tagline delay 60ms
       * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */}
      <h1
        className="animate-entrance-up relative z-10 text-center text-5xl font-black leading-tight tracking-tight text-(--color-ink)"
        style={{
          ...focusFadeStyle,
          /* 赛璐璐感文字描边（§5.2）：paint-order 让描边渲染在填充之下，不侵蚀字形 */
          WebkitTextStroke: "2px var(--color-bg)",
          paintOrder: "stroke fill",
          /* 柔和文字阴影增加层次感 */
          textShadow: "0 2px 8px rgba(43, 38, 64, 0.10)",
          /* 入场 stagger delay 0ms（基准） */
          animationDelay: "0ms",
        }}
      >
        {t.headline}
      </h1>

      {/* 英文副标语——柔和次级色，入场 delay 60ms */}
      <p
        className="animate-entrance-up relative z-10 text-center text-lg text-(--color-ink-2)"
        style={{
          ...focusFadeStyle,
          animationDelay: "60ms",
        }}
      >
        {t.tagline}
      </p>

      {/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
       * 毛玻璃卡片（z-10，§3 强调浮层）
       * 包裹 textarea + 释放按钮 + 隐私行
       * 入场 delay 120ms
       * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */}
      <div
        className="animate-entrance-up glass-card-strong relative z-10 flex w-full flex-col items-center gap-5 p-6"
        style={{ animationDelay: "120ms" }}
      >
        {/* sr-only label：屏幕阅读器用户看到的 textarea 标签（§10） */}
        <label htmlFor="exhale-input" className="sr-only">{t.placeholder}</label>

        {/* ── textarea：玻璃卡片内的输入区域 ── */}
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
          className="w-full resize-none rounded-(--radius-small) bg-white/30
                     p-4 text-(--color-ink) outline-none
                     transition-shadow duration-(--dur-fast)
                     focus:ring-2 focus:ring-(--color-accent)/40
                     dark:bg-white/10"
        />

        {/* ── 释放按钮（§5、§8）──
         * 胶囊形 + 墨描边 + accent 底色。
         * relative overflow-hidden：为将来的 sheen 伪元素效果预留。
         * hover: scale-[1.04] + cute 缓动。
         * active: scale-[0.94]（按压反馈 §7.2）。
         * disabled: 释放中半透明 + 禁止光标。
         */}
        <button
          type="button"
          onClick={onRelease}
          disabled={phase === "releasing"}
          className="relative overflow-hidden rounded-(--radius-pill)
                     border-2 border-(--color-ink) bg-(--color-accent)
                     px-8 py-3 font-bold text-(--color-ink)
                     transition-transform duration-(--dur-fast)
                     hover:scale-[1.04] active:scale-[0.94]
                     disabled:cursor-not-allowed disabled:opacity-60"
          style={{
            /* 按钮按压/hover 使用 cute 弹性缓动（§7.2） */
            transitionTimingFunction: "var(--ease-out-bounce-slight)",
          }}
        >
          {t.releaseButton}
        </button>

        {/* 隐私承诺一行——卡片内底部 */}
        <p className="text-center text-sm text-(--color-ink-2)">{t.privacyLine}</p>
      </div>

      {/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
       * 层 30：安慰语 toast（z-30，最顶层）
       * 释放完成后浮现，3s 后自动消失。
       * fixed 定位、水平居中、顶部偏移。
       * 使用毛玻璃样式 + animate-fade-in 入场动画。
       * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */}
      {comfort && (
        <div
          className="fixed left-1/2 top-8 z-30 -translate-x-1/2
                     animate-fade-in rounded-(--radius-card)
                     px-6 py-3 text-lg text-(--color-ink)
                     shadow-lg"
          style={{
            /* 内联毛玻璃样式（toast 不嵌套在玻璃卡片内，独立设置） */
            WebkitBackdropFilter: "blur(16px) saturate(160%)",
            backdropFilter: "blur(16px) saturate(160%)",
            background: "rgba(255, 255, 255, 0.80)",
            border: "1px solid rgba(255, 255, 255, 0.65)",
          }}
        >
          {comfort}
        </div>
      )}

      {/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
       * 屏幕阅读器播报区域（§10）
       * 视觉隐藏（sr-only），aria-live="polite"。
       * 安慰语出现时播报"你的烦恼已随风而散"——释放结果对 SR 用户同样"被听见"。
       * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */}
      <div aria-live="polite" className="sr-only">
        {comfort ? t.srReleased : ""}
      </div>

      {/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
       * 页脚：隐私标识（z-10）
       * 聚焦模式下淡出至 opacity 0.2（§8 交互 #2）
       * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */}
      <footer
        className="fixed bottom-4 z-10 text-xs text-(--color-ink-2)"
        style={focusFadeStyle}
      >
        {t.footer}
      </footer>
    </div>
  );
}
