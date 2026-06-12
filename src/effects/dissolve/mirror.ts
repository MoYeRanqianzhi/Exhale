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
