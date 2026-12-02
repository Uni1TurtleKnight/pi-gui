import type { TimelineTranscriptItem } from "../../../contracts/timeline-types";

/** 总管没有需要汇报的事时整条回复写这个标记，界面不画。 */
export const STEWARD_SILENT_MARKER = "[静默]";

/**
 * 总管线程只给你看两样东西：你说的话和总管写给你的汇报。
 * 它调了哪些工具、和子线程怎么来回、后台事件原文都藏起来；完整记录仍在会话文件和账本流水里。
 */
export function stewardVisibleTimeline(
  items: readonly TimelineTranscriptItem[],
): readonly TimelineTranscriptItem[] {
  return items.filter((item) => {
    if (item.kind === "tool" || item.kind === "activity") return false;
    if (item.kind !== "message") return true;
    const text = item.text.trim();
    if (item.role === "assistant") {
      // 流式输出时 "[静默]" 是一个字一个字出来的，前缀也一并隐藏，避免闪一下。
      return !(text.length > 0 && STEWARD_SILENT_MARKER.startsWith(text)) && text !== STEWARD_SILENT_MARKER;
    }
    // 隐藏通道不可用时事件会退回成普通消息，同样不显示。
    if (item.role === "user") return !text.startsWith("[总管事件");
    return true;
  });
}
