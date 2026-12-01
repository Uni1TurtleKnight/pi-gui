import { useEffect, type RefObject } from "react";
import { flashAttribute, isPrismThemeActive } from "./prism-motion";

/*
 * 侧栏动效：选中高亮从旧行滑到新行，运行中的会话结束时左侧色条收尾。
 * 只监听侧栏里 class 和运行状态属性的变化，不改动侧栏组件的渲染逻辑。
 */

const ACTIVE_CLASS = "session-row--active";
const MAX_GLIDE_PX = 640;

function isRow(node: Node): node is HTMLElement {
  return node instanceof HTMLElement && node.classList.contains("session-row");
}

export function usePrismSidebarMotion(sidebarRef: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const sidebar = sidebarRef.current;
    if (!sidebar || typeof MutationObserver === "undefined") return undefined;
    // 兜底的旧行：选中行是新挂载的（没有 class 变化）时，下一次切换从它滑出。
    let lastActive: HTMLElement | null = sidebar.querySelector(`.${ACTIVE_CLASS}`);

    const observer = new MutationObserver((records) => {
      if (!isPrismThemeActive()) {
        lastActive = sidebar.querySelector(`.${ACTIVE_CLASS}`);
        return;
      }
      // 同一批变化里，摘掉选中样式的是旧行，加上的是新行；旧行位置在 React 提交后仍然有效。
      let lost: HTMLElement | null = null;
      let gained: HTMLElement | null = null;
      for (const record of records) {
        const row = record.target;
        if (!isRow(row)) continue;
        if (record.attributeName === "data-sidebar-indicator") {
          const finished =
            record.oldValue === "running" && row.dataset.sidebarIndicator !== "running";
          if (finished) flashAttribute(row, "data-prism-run-done", 760);
          continue;
        }
        const wasActive = record.oldValue?.split(/\s+/).includes(ACTIVE_CLASS) ?? false;
        const isActive = row.classList.contains(ACTIVE_CLASS);
        if (wasActive && !isActive) lost = row;
        if (!wasActive && isActive) gained = row;
      }
      if (gained) {
        glide(lost ?? lastActive, gained);
        lastActive = gained;
      }
    });
    observer.observe(sidebar, {
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "data-sidebar-indicator"],
      attributeOldValue: true,
    });
    return () => observer.disconnect();
  }, [sidebarRef]);
}

function glide(from: HTMLElement | null, to: HTMLElement): void {
  if (!from?.isConnected || from === to) return;
  const dy = from.getBoundingClientRect().top - to.getBoundingClientRect().top;
  if (Math.abs(dy) < 2 || Math.abs(dy) > MAX_GLIDE_PX) return;
  to.style.setProperty("--prism-glide-from", `${Math.round(dy)}px`);
  flashAttribute(to, "data-prism-glide", 420);
}
