/**
 * 引擎门面 —— React 世界与引擎世界的唯一接缝。
 *
 * v2：全部实现搬入 dissolve-v2/engine.ts（闭式解析位移场架构），
 * 本文件仅做 re-export 保持 hooks 导入路径不变。
 */

/* 函数导出 */
export {
  parseCssColor,
  readFxTheme,
  createDissolveEngine,
} from "./dissolve-v2/engine";

/* 类型导出 */
export type {
  FxTheme,
  DissolveSpec,
  DissolveHandle,
  DissolveEngine,
} from "./dissolve-v2/engine";
