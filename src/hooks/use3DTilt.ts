"use client";
/**
 * 3D 卡片倾斜效果 hook。
 *
 * 追踪鼠标在容器上的位置，通过弹簧物理动画返回平滑的 CSS 3D 透视旋转值。
 * 用于卡片悬停时的立体倾斜交互效果，提升界面的层次感与趣味性。
 *
 * 功能特性：
 *   - 鼠标移动时计算归一化坐标并映射为旋转角度
 *   - 使用 motion 的 useSpring 实现弹簧物理平滑过渡
 *   - 鼠标离开时自动弹回零位
 *   - 移动端（触屏设备）自动禁用，避免无意义的触摸事件监听
 *   - 尊重 prefers-reduced-motion 无障碍偏好，减少动效时返回零值
 *   - 组件卸载时自动清理事件监听器
 */
import { useEffect, useState, useRef, useCallback } from "react";
import { useSpring, useMotionValue } from "motion/react";
import { useReducedMotion } from "@/hooks/useReducedMotion";

/* ─── 类型定义 ─── */

/** 倾斜旋转值（CSS transform 的 rotateX / rotateY 角度） */
export interface TiltValues {
  /** X 轴旋转角度（度），范围 [-maxDeg, +maxDeg] */
  rotateX: number;
  /** Y 轴旋转角度（度），范围 [-maxDeg, +maxDeg] */
  rotateY: number;
}

/** hook 配置选项 */
interface Use3DTiltOptions {
  /** 最大倾斜角度（度），默认 6 */
  maxDegrees?: number;
  /** 是否禁用倾斜效果 */
  disabled?: boolean;
}

/* ─── 弹簧配置 ─── */

/** 弹簧物理参数——中等刚度 + 低阻尼 = 灵动但不过冲的手感 */
const SPRING_CONFIG = { stiffness: 150, damping: 15, mass: 0.5 } as const;

/* ─── 工具函数 ─── */

/**
 * 将数值钳制在 [-1, 1] 范围内。
 * 防止鼠标在容器边缘外（快速移动时可能出现）产生超限旋转。
 */
function clamp(value: number): number {
  return Math.max(-1, Math.min(1, value));
}

/**
 * 检测当前设备是否为触屏设备。
 * 使用 navigator.maxTouchPoints 判断——比 'ontouchstart' in window 更可靠。
 */
function isTouchDevice(): boolean {
  return typeof navigator !== "undefined" && navigator.maxTouchPoints > 0;
}

/* ─── Hook 主体 ─── */

/**
 * 3D 卡片倾斜效果 hook。
 *
 * @param ref      - 需要监听鼠标事件的容器元素 ref
 * @param options  - 可选配置（最大角度、是否禁用）
 * @returns 当前的 rotateX / rotateY 旋转角度值（弹簧插值后）
 *
 * 用法示例：
 * ```tsx
 * const cardRef = useRef<HTMLDivElement>(null);
 * const { rotateX, rotateY } = use3DTilt(cardRef, { maxDegrees: 8 });
 *
 * <div
 *   ref={cardRef}
 *   style={{
 *     transform: `perspective(800px) rotateX(${rotateX}deg) rotateY(${rotateY}deg)`,
 *   }}
 * />
 * ```
 */
export function use3DTilt(
  ref: React.RefObject<HTMLDivElement | null>,
  options?: Use3DTiltOptions,
): TiltValues {
  /** 解构配置，设置默认值 */
  const maxDeg = options?.maxDegrees ?? 6;
  const disabled = options?.disabled ?? false;

  /** 读取系统级减少动效偏好 */
  const reducedMotion = useReducedMotion();

  /** 挂载时检测是否为触屏设备（只检测一次，避免桌面+触屏混合设备的状态翻转） */
  const isTouchRef = useRef(false);
  useEffect(() => {
    isTouchRef.current = isTouchDevice();
  }, []);

  /** 总开关：禁用 / 减少动效 / 触屏 → 不启用倾斜 */
  const shouldDisable = disabled || reducedMotion || isTouchRef.current;

  /* ─── 弹簧动画值 ─── */

  /** 目标旋转值（鼠标计算后 set，useSpring 自动插值） */
  const targetX = useMotionValue(0);
  const targetY = useMotionValue(0);

  /** 弹簧插值后的旋转值 */
  const springX = useSpring(targetX, SPRING_CONFIG);
  const springY = useSpring(targetY, SPRING_CONFIG);

  /** React 状态——从弹簧 MotionValue 同步到渲染 */
  const [rotateX, setRotateX] = useState(0);
  const [rotateY, setRotateY] = useState(0);

  /* ─── 订阅弹簧值变化，同步到 React 状态 ─── */
  useEffect(() => {
    /** 订阅 springX 的值变化，更新 rotateX 状态 */
    const unsubX = springX.on("change", (v) => setRotateX(v));
    /** 订阅 springY 的值变化，更新 rotateY 状态 */
    const unsubY = springY.on("change", (v) => setRotateY(v));

    /** 卸载时取消订阅 */
    return () => {
      unsubX();
      unsubY();
    };
  }, [springX, springY]);

  /* ─── 鼠标事件处理 ─── */

  /**
   * 鼠标移动事件处理：计算归一化坐标并映射为旋转角度。
   *
   * 坐标系：
   *   - nx = (mouseX - centerX) / (width/2)，范围 [-1, 1]
   *   - ny = (mouseY - centerY) / (height/2)，范围 [-1, 1]
   *
   * 旋转映射：
   *   - rotateY = nx * maxDeg  （鼠标向右 → 卡片右转）
   *   - rotateX = -ny * maxDeg （鼠标向下 → 卡片上仰，Y 轴反转）
   */
  const handleMouseMove = useCallback(
    (e: MouseEvent) => {
      const el = ref.current;
      if (!el) return;

      /** 获取容器的屏幕坐标和尺寸 */
      const rect = el.getBoundingClientRect();
      /** 容器中心点 */
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;

      /** 归一化鼠标坐标（相对于容器中心，范围 [-1, 1]） */
      const nx = clamp((e.clientX - centerX) / (rect.width / 2));
      const ny = clamp((e.clientY - centerY) / (rect.height / 2));

      /** 设置目标旋转值（弹簧自动插值） */
      targetX.set(-ny * maxDeg);
      targetY.set(nx * maxDeg);
    },
    [ref, maxDeg, targetX, targetY],
  );

  /**
   * 鼠标离开事件处理：弹回零位。
   * 通过设置目标值为 0，弹簧动画会自然地将旋转值回弹。
   */
  const handleMouseLeave = useCallback(() => {
    targetX.set(0);
    targetY.set(0);
  }, [targetX, targetY]);

  /* ─── 事件监听器绑定 / 清理 ─── */
  useEffect(() => {
    const el = ref.current;

    /** 禁用状态或无元素：不绑定监听，确保目标值为零 */
    if (!el || shouldDisable) {
      targetX.set(0);
      targetY.set(0);
      return;
    }

    /** 绑定鼠标事件监听 */
    el.addEventListener("mousemove", handleMouseMove);
    el.addEventListener("mouseleave", handleMouseLeave);

    /** 卸载时移除事件监听器，防止内存泄漏 */
    return () => {
      el.removeEventListener("mousemove", handleMouseMove);
      el.removeEventListener("mouseleave", handleMouseLeave);
    };
  }, [ref, shouldDisable, handleMouseMove, handleMouseLeave, targetX, targetY]);

  /** 禁用时始终返回零值（双重保险：即使弹簧未归零也保证输出为零） */
  if (shouldDisable) {
    return { rotateX: 0, rotateY: 0 };
  }

  return { rotateX, rotateY };
}
