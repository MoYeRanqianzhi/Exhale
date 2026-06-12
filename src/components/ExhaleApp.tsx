"use client";
/**
 * 交互壳（'use client' 边界）—— 状态机 alpha.1 子集：
 * idle/typing -> releasing -> afterglow -> reset
 *
 * 蓄力 charging 在 alpha.2 接入；alpha.1 用"快速路径"：点击即释放。
 * 状态机骨架按七态留位（§3），当前只实现三态子集。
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

/** 页面阶段：idle（输入中）| releasing（消散动画中）| afterglow（安慰语展示） */
type Phase = "idle" | "releasing" | "afterglow";

/** 安慰语池——释放完成后随机抽取一条显示 */
const AFTERGLOW_POOL = [t.afterglow1, t.afterglow2, t.afterglow3, t.afterglow4, t.afterglow5];

export function ExhaleApp() {
  /* ── hooks ── */
  const reducedMotion = useReducedMotion();
  const { canvasRef, release, accelerate } = useDissolveEffect(reducedMotion);
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [comfort, setComfort] = useState("");

  /**
   * 释放按钮回调——完整的释放管线：
   *   1) 空值守卫 + 状态守卫（仅 idle 时可触发）
   *   2) setPhase("releasing") -> blur 收键盘 -> readOnly 锁输入
   *   3) await release(ta)（消散动画）
   *   4) ta.value = ""（真正的"释放"：数据从未离开内存 §4.1[6]）
   *   5) readOnly 还原 -> 随机安慰语 -> afterglow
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
     * ★ 真正的"释放"：清空 textarea.value。
     * 数据从未离开内存——不保存、不发送、不写 localStorage。
     * 这是产品核心承诺的代码级兑现（§4.1[6]）。
     */
    ta.value = "";
    ta.readOnly = false;             // 还原可编辑状态

    /* 随机抽取一条安慰语 */
    setComfort(AFTERGLOW_POOL[Math.floor(Math.random() * AFTERGLOW_POOL.length)]);
    setPhase("afterglow");
  }, [phase, release]);

  /** "再说一件"回调——回到 idle 状态，自动聚焦 textarea */
  const onAgain = useCallback(() => {
    setPhase("idle");
    taRef.current?.focus();
  }, []);

  return (
    <div className="mx-auto flex min-h-dvh max-w-2xl flex-col items-center justify-center gap-6 p-6">
      {/* ── 标语 ── */}
      <h1 className="text-3xl font-bold">{t.headline}</h1>
      <p className="text-(--color-ink-2)">{t.tagline}</p>

      {/*
       * ── 粒子覆盖层 canvas ──
       * 全屏 fixed、默认不挡交互（pointer-events: none）。
       * 对屏幕阅读器隐藏（aria-hidden，§10）。
       * releasing 期间允许"轻点加速"（pointerEvents: auto + onClick accelerate）——
       * 消散开始 2s 后的语义在 alpha.2 细化。
       */}
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 h-dvh w-screen"
        onClick={phase === "releasing" ? accelerate : undefined}
        style={phase === "releasing" ? { pointerEvents: "auto" } : undefined}
      />

      {/* ── idle / releasing 阶段：输入区 + 释放按钮 + 隐私行 ── */}
      {phase !== "afterglow" && (
        <>
          {/* sr-only label：屏幕阅读器用户看到的 textarea 标签（§10） */}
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
            /*
             * writingsuggestions="false"：非标准属性，用于禁用 Edge AI 写作建议。
             * Edge 的 AI 写作建议会将文本上传到微软服务器分析，违反隐私红线。
             * React 19 类型可能已支持小写未知属性——若 @ts-expect-error 报
             * "unused" 错误，换用展开方案：{...({ writingsuggestions: "false" } as Record<string, string>)}
             */
            {...({ writingsuggestions: "false" } as Record<string, string>)}
            className="w-full resize-none rounded-(--radius-card) border-2 border-(--color-ink)
                       bg-white/70 p-4 text-(--color-ink) outline-none
                       focus:ring-4 focus:ring-(--color-accent)/30 dark:bg-white/10"
          />
          {/* 释放按钮：胶囊形 + 墨描边 + accent 底色 + 按压缩放（§5-7） */}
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
          {/* 隐私承诺一行 */}
          <p className="text-sm text-(--color-ink-2)">{t.privacyLine}</p>
        </>
      )}

      {/* ── afterglow 阶段：安慰语 + "再说一件"按钮 ── */}
      {phase === "afterglow" && (
        <div className="flex flex-col items-center gap-4">
          <p className="text-xl">{comfort}</p>
          <button type="button" onClick={onAgain}
            className="text-(--color-ink-2) underline-offset-4 hover:underline">
            {t.again}
          </button>
        </div>
      )}

      {/*
       * ── 屏幕阅读器播报区域（§10）──
       * 视觉隐藏（sr-only），aria-live="polite" 使 SR 在 afterglow 阶段
       * 自动播报"你的烦恼已随风而散"——释放结果对 SR 用户同样"被听见"。
       */}
      <div aria-live="polite" className="sr-only">
        {phase === "afterglow" ? t.srReleased : ""}
      </div>

      {/* ── 页脚：隐私标识 ── */}
      <footer className="fixed bottom-3 text-xs text-(--color-ink-2)">{t.footer}</footer>
    </div>
  );
}
