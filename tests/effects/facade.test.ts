/**
 * 引擎门面单测 —— 仅测纯逻辑部分：parseCssColor（FxTheme 从 CSS 变量读取的解析器）。
 *
 * 门面的 DOM/WebGL 依赖部分（dissolve 流程、rAF 循环等）由手动验收清单覆盖，
 * 不在 vitest 内自动化——避免引入 jsdom canvas 桩的脆弱性。
 */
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
