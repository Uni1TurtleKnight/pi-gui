import type { TimelineTranscriptItem } from "../../../contracts/timeline-types";

/** 总管没有需要汇报的事时整条回复写这个标记，界面不画。 */
export const STEWARD_SILENT_MARKER = "[静默]";

/**
 * 总管线程只给你看两样东西：你说的话和总管写给你的汇报。
 * 它调了哪些工具、和子线程怎么来回、后台事件原文都藏起来；完整记录仍在会话文件和账本流水里。
 */
export function stewardVisibleTimeline(
  items: readonly TimelineTranscriptItem[],
  options: { readonly running?: boolean } = {},
): readonly TimelineTranscriptItem[] {
  const last = items.at(-1);
  return items.filter((item) => {
    if (item.kind === "tool" || item.kind === "activity") return false;
    if (item.kind !== "message") return true;
    const text = item.text.trim();
    if (item.role === "assistant") {
      if (text === STEWARD_SILENT_MARKER) return false;
      // 正在流式输出的最后一条若还只是 "[静默]" 的开头，先不画，避免闪一下；其余回复照常显示。
      const streaming = options.running === true && item === last;
      return !(streaming && text.length > 0 && STEWARD_SILENT_MARKER.startsWith(text));
    }
    // 事件走 display:false 的隐藏消息，本来就不在这里；你自己的话一律照原样显示。
    return true;
  });
}
