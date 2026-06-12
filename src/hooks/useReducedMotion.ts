"use client";
/**
 * prefers-reduced-motion 响应式订阅 hook。
 *
 * 实现基于 useSyncExternalStore（React 18+ 推荐的外部存储订阅方式），
 * 订阅 matchMedia('(prefers-reduced-motion: reduce)') 的变化事件。
 *
 * SSR 安全：getServerSnapshot 返回 false（服务器渲染时无 matchMedia，
 * 默认不启用 reduced-motion——客户端 hydration 后会立即同步真实值）。
 *
 * 用途：引擎根据此值决定是否跳过粒子动画、走 1.2s 淡出降级路径（§7.5）。
 */
import { useSyncExternalStore } from "react";

/** 媒体查询字符串——抽为常量避免每次渲染重复创建 */
const QUERY = "(prefers-reduced-motion: reduce)";

/**
 * 返回当前 prefers-reduced-motion 状态：
 *   - true  = 用户偏好减少动效（系统无障碍设置开启）
 *   - false = 正常动效
 */
export function useReducedMotion(): boolean {
  return useSyncExternalStore(
    /* subscribe：监听 matchMedia 变化 */
    (cb) => {
      const mql = window.matchMedia(QUERY);
      mql.addEventListener("change", cb);
      return () => mql.removeEventListener("change", cb);
    },
    /* getSnapshot：客户端取当前值 */
    () => window.matchMedia(QUERY).matches,
    /* getServerSnapshot：SSR 安全回退——服务器侧无法判断，默认 false */
    () => false,
  );
}
