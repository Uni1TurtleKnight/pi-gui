import { isPrismThemeActive, prefersReducedMotion } from "./prism-motion";

/*
 * 流式回复的墨水淡入：新到的文字用 CSS 自定义高亮（CSS.highlights）分 5 档由浅到深显现。
 * 高亮只给文字上色，不插包裹节点、不触发重排；整段淡入 300ms 后撤掉，停稳的文字零开销。
 * 每次渲染只从末尾倒着找新文字所在的文本节点，不随消息变长而变慢。
 */

const STEP_COUNT = 5;
const STEP_MS = 60;
const FADE_MS = STEP_COUNT * STEP_MS;
/** 这段时间内到的文字合并成一段一起淡入，免得每个 token 一段。 */
const BATCH_MS = 52;
const MAX_SPANS = 48;
/** 刚切到一条已经很长的流式消息时，已有内容直接显示，只淡入之后新到的。 */
const FRESH_MESSAGE_MAX_CHARS = 240;

export const STREAM_INK_HIGHLIGHTS = Array.from(
  { length: STEP_COUNT },
  (_, index) => `prism-ink-${index}`,
);

interface InkSpan {
  readonly start: number;
  end: number;
  readonly bornAt: number;
}

export interface InkTarget {
  readonly id: string;
  readonly content: HTMLElement;
}

export interface InkSpanBucket {
  readonly start: number;
  readonly end: number;
  readonly step: number;
}

/** 纯函数：按年龄把每段新文字分到 0..4 档，过了淡入时长的丢掉。 */
export function bucketInkSpans(
  spans: readonly { start: number; end: number; bornAt: number }[],
  now: number,
): InkSpanBucket[] {
  const result: InkSpanBucket[] = [];
  for (const span of spans) {
    const age = now - span.bornAt;
    if (age >= FADE_MS || span.end <= span.start) continue;
    result.push({
      start: span.start,
      end: span.end,
      step: Math.max(0, Math.min(STEP_COUNT - 1, Math.floor(age / STEP_MS))),
    });
  }
  return result;
}

function supportsHighlights(): boolean {
  return typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight === "function";
}

export class StreamInk {
  private id: string | undefined;
  private content: HTMLElement | null = null;
  private length = 0;
  private spans: InkSpan[] = [];
  private timer = 0;

  /** 每次时间线提交后调用；target 为空表示当前没有在流式输出的消息。 */
  update(target: InkTarget | null): void {
    if (!target || !supportsHighlights() || !isPrismThemeActive() || prefersReducedMotion()) {
      this.reset();
      return;
    }
    const length = target.content.textContent?.length ?? 0;
    if (target.id !== this.id) {
      this.reset();
      this.id = target.id;
      this.length = length <= FRESH_MESSAGE_MAX_CHARS ? 0 : length;
    }
    this.content = target.content;
    if (length < this.length) {
      // Markdown 收尾时可能吃掉标记字符，文字整体后移，旧偏移作废。
      this.spans = [];
      this.length = length;
    } else if (length > this.length) {
      const now = performance.now();
      const last = this.spans.at(-1);
      if (last && last.end === this.length && now - last.bornAt < BATCH_MS) last.end = length;
      else this.spans.push({ start: this.length, end: length, bornAt: now });
      if (this.spans.length > MAX_SPANS) this.spans.splice(0, this.spans.length - MAX_SPANS);
      this.length = length;
    }
    this.paint();
  }

  dispose(): void {
    this.reset();
  }

  private reset(): void {
    this.id = undefined;
    this.content = null;
    this.length = 0;
    this.spans = [];
    this.stopTimer();
    if (supportsHighlights()) {
      for (const name of STREAM_INK_HIGHLIGHTS) CSS.highlights.delete(name);
    }
  }

  private stopTimer(): void {
    if (this.timer) window.clearInterval(this.timer);
    this.timer = 0;
  }

  private paint = (): void => {
    const content = this.content;
    const buckets = bucketInkSpans(this.spans, performance.now());
    this.spans = this.spans.filter((span) => buckets.some((bucket) => bucket.start === span.start));
    const ranges: Range[][] = STREAM_INK_HIGHLIGHTS.map(() => []);
    if (content?.isConnected && buckets.length > 0) {
      rangesFromEnd(content, this.length, buckets).forEach((range, index) => {
        if (range) ranges[buckets[index]!.step]!.push(range);
      });
    }
    STREAM_INK_HIGHLIGHTS.forEach((name, step) => {
      const list = ranges[step]!;
      if (list.length > 0) CSS.highlights.set(name, new Highlight(...list));
      else CSS.highlights.delete(name);
    });
    // 只有还在淡入的文字时才保持定时器，停稳就停表。
    if (buckets.length > 0 && !this.timer) this.timer = window.setInterval(this.paint, STEP_MS);
    if (buckets.length === 0) this.stopTimer();
  };
}

/**
 * 从末尾倒着遍历文本节点，为每段 [start, end) 字符偏移建 Range。
 * 新文字总在尾部，通常只需要走最后几个文本节点。
 */
function rangesFromEnd(
  root: HTMLElement,
  total: number,
  spans: readonly InkSpanBucket[],
): (Range | null)[] {
  const ranges: (Range | null)[] = spans.map(() => null);
  const ends: ({ node: Text; offset: number } | null)[] = spans.map(() => null);
  const earliest = Math.min(...spans.map((span) => span.start));
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let deepest: Node = root;
  while (deepest.lastChild) deepest = deepest.lastChild;
  walker.currentNode = deepest;
  let node: Text | null =
    deepest.nodeType === Node.TEXT_NODE
      ? (deepest as Text)
      : (walker.previousNode() as Text | null);
  let nodeEnd = total;
  while (node && nodeEnd > earliest) {
    const nodeStart = nodeEnd - node.length;
    spans.forEach((span, index) => {
      if (!ends[index] && span.end > nodeStart && span.end <= nodeEnd) {
        ends[index] = { node: node!, offset: span.end - nodeStart };
      }
      const end = ends[index];
      if (end && !ranges[index] && span.start >= nodeStart && span.start < nodeEnd) {
        const range = document.createRange();
        range.setStart(node!, span.start - nodeStart);
        range.setEnd(end.node, end.offset);
        ranges[index] = range;
      }
    });
    nodeEnd = nodeStart;
    node = walker.previousNode() as Text | null;
  }
  return ranges;
}
