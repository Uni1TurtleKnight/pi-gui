import type { DisplayTimelineItem, TimelineToolCall } from "../../../contracts/timeline-types";
import { toolOutputImages } from "./tool-output-images";

export function groupCompletedTools(
  items: readonly DisplayTimelineItem[],
  expanded: ReadonlySet<string>,
): readonly DisplayTimelineItem[] {
  const rows: DisplayTimelineItem[] = [];
  let run: TimelineToolCall[] = [];
  function flush() {
    const first = run[0];
    if (!first) return;
    if (run.length === 1) {
      rows.push(first);
    } else {
      const id = `tool-group:${first.id}`;
      const counts = new Map<string, number>();
      for (const { toolName } of run) counts.set(toolName, (counts.get(toolName) ?? 0) + 1);
      rows.push({
        kind: "tool-group",
        id,
        count: run.length,
        breakdown: [...counts].map(([name, count]) => `${name} × ${count}`).join(", "),
        expanded: expanded.has(id),
      });
      if (expanded.has(id)) for (const item of run) rows.push(item);
    }
    run = [];
  }
  for (const item of items) {
    // Image results are visible even when their call details are collapsed.
    if (
      item.kind === "tool" &&
      item.status === "success" &&
      !toolOutputImages(item.output).length
    ) {
      run.push(item);
    } else {
      flush();
      rows.push(item);
    }
  }
  flush();
  return rows;
}
