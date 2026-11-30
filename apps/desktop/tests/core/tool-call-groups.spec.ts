import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  emitTestSessionEvent,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  waitForTimelineLayout,
  waitForWorkspaceByPath,
} from "../helpers/electron-app";

test("folds consecutive completed tools without hiding running or failed calls", async () => {
  const workspace = await makeWorkspace("grouped-tools");
  const harness = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: [workspace],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await waitForWorkspaceByPath(window, workspace);
    await createNamedThread(window, "Grouped calls");
    const state = await getDesktopState(window);
    if (!state.selectedWorkspaceId || !state.selectedSessionId)
      throw new Error("No selected thread");
    const sessionRef = {
      workspaceId: state.selectedWorkspaceId,
      sessionId: state.selectedSessionId,
    };
    // Inject deterministic status transitions; all disclosure interactions go through the renderer.
    for (let n = 0; n < 9; n++) {
      const base = { sessionRef, callId: `group-call-${n}`, timestamp: new Date().toISOString() };
      await emitTestSessionEvent(harness, {
        ...base,
        type: "toolStarted",
        toolName: n < 2 ? "bash" : "codemode",
        input: { command: `echo command-${n}` },
      });
      if (n < 8)
        await emitTestSessionEvent(harness, {
          ...base,
          type: "toolFinished",
          success: n !== 7,
          output: `result-${n}`,
        });
    }
    const header = window.getByRole("button", { name: /7.*bash × 2, codemode × 5/ });
    await expect(header).toHaveAttribute("aria-expanded", "false");
    await expect(window.locator(".timeline-tool--running")).toBeVisible();
    await expect(window.locator(".timeline-tool--error")).toBeVisible();
    const successes = window.locator(".timeline-tool--success");
    await expect(successes).toHaveCount(0);
    await waitForTimelineLayout(window);
    await header.click();
    await expect(successes).toHaveCount(7);
    await waitForTimelineLayout(window);
    await successes.first().locator(".timeline-tool__header").click();
    await expect(successes.first().locator("pre")).toContainText("result-0");
    await waitForTimelineLayout(window);
    await header.click();
    await expect(successes).toHaveCount(0);
  } finally {
    await harness.close();
  }
});
