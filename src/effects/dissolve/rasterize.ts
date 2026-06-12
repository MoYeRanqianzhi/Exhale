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
  /**
   * 行几何（内容坐标系）—— 门面 createDissolveEngine 按行索引计算燃烧前沿 y_norm。
   * 只导出几何信息（yTop / height），不泄漏 text 字段（隐私红线）。
   * 修正案 A：单行文本用像素 y/contentHeight 会让行内字形高度主导 delay，
   * 改为按行索引归一化才符合"风按行扫过书页"的语义。
   */
  lines: { yTop: number; height: number }[];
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
    return { blocks: [], contentWidth: 0, contentHeight: 0, lines: [] };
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
  // 注：textarea 宽度受页面布局限制（max-w-2xl ≈ 672px），
  // 乘 dpr=2 = 1344px 远低于 4096 上限（§6 文档背书）。
  const blocks: RasterBlock[] = [];
  let li = 0;
  while (li < lines.length) {
    const blockTop = lines[li].yTop;
    // 收集落入本块高度内的整行（行不跨块）
    let lj = li;
    while (lj < lines.length && lines[lj].yTop + lines[lj].height - blockTop <= blockCssH) lj++;
    // 死循环护栏：若单行高度 > blockCssH（极端大字号），lj 不前进会死循环。
    // 强制收入该行——块高超限风险好过死循环。正常字号下不会触发。
    if (lj === li) lj = li + 1;
    const blockLines = lines.slice(li, lj);
    li = lj;
    const blockH = Math.ceil(
      blockLines[blockLines.length - 1].yTop + blockLines[blockLines.length - 1].height - blockTop,
    );
    const canvas = document.createElement("canvas");
    canvas.width = Math.min(Math.ceil(width * dpr), MAX_BLOCK_PHYSICAL);
    canvas.height = Math.ceil(blockH * dpr);
    /*
     * Fix 2 防御（iOS canvas 内存池压力）：
     * getContext("2d") 在极端内存压力下可能返回 null（iOS Safari 已知行为，
     * 尤其在短时间创建多个大 canvas 后）。
     * 返回 null 时跳过该块——引擎空 blocks 路径已被证明安全
     * （isFinished 首帧 true → onComplete 立即触发）。
     * 用 canvas.width=0 释放已分配的 canvas 内存。
     */
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) {
      canvas.width = canvas.height = 0; /* 释放 canvas 内存 */
      continue; /* 跳过该块，返回已收集的 blocks（可能为空——引擎安全处理空 blocks） */
    }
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

  return {
    blocks,
    contentWidth: maxRight,
    contentHeight: maxBottom,
    /**
     * 行几何导出（修正案 A）：内部 LineRec 直接映射，仅保留几何字段。
     * 门面据此按行索引而非像素 y 计算 d_norm，确保单行文本纯横向扫掠。
     */
    lines: lines.map(ln => ({ yTop: ln.yTop, height: ln.height })),
  };
}
