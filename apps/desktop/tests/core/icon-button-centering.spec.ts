import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  waitForWorkspaceByPath,
} from "../helpers/electron-app";
import { appendMessagesToSessionFile, sessionFilePathFromCatalog } from "../helpers/session-file";

// 只统计纯图标按钮：图标中心与按钮边框盒中心偏差超过 0.5px 即视为没居中。
const offCenterIconButtons = () => {
  const out: string[] = [];
  for (const button of Array.from(document.querySelectorAll("button, [role=button]"))) {
    const svgs = button.querySelectorAll("svg");
    if (svgs.length !== 1) continue;
    if ((button.textContent ?? "").trim().length > 0) continue;
    const b = button.getBoundingClientRect();
    const s = svgs[0].getBoundingClientRect();
    if (b.width === 0 || b.height === 0) continue;
    const style = getComputedStyle(button);
    if (style.visibility === "hidden" || Number(style.opacity) === 0) continue;
    const dx = s.x + s.width / 2 - (b.x + b.width / 2);
    const dy = s.y + s.height / 2 - (b.y + b.height / 2);
    if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
      out.push(
        `${button.className || button.getAttribute("aria-label")} | btn ${b.width.toFixed(0)}x${b.height.toFixed(0)} pad ${style.padding} | svg ${s.width.toFixed(0)} | dx ${dx.toFixed(1)} dy ${dy.toFixed(1)}`,
      );
    }
  }
  return out;
};

test("icon-only buttons keep their icons centered", async () => {
  test.setTimeout(90_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("icon-centering-workspace");
  const first = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });
  let workspaceId = "";
  let sessionId = "";
  try {
    const window = await first.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);
    await createNamedThread(window, "Icon centering thread");
    const state = await getDesktopState(window);
    workspaceId = state.selectedWorkspaceId;
    sessionId = state.selectedSessionId;
  } finally {
    await first.close();
  }
  const file = await sessionFilePathFromCatalog(userDataDir, { workspaceId, sessionId });
  await appendMessagesToSessionFile(file, [
    { role: "user", text: "hello" },
    { role: "assistant", text: "```bash\necho hi\n```" },
  ]);
  const second = await launchDesktop(userDataDir, { testMode: "background" });
  try {
    const window = await second.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);
    await expect(window.locator(".message__code-block")).toBeVisible();
    expect(await window.evaluate(offCenterIconButtons)).toEqual([]);

    // 线程行和代码块的按钮只在悬停时出现，分别悬停后再量。
    await window.locator(".session-row").first().hover();
    await expect(window.locator(".session-row__pin-action").first()).toBeVisible();
    expect(await window.evaluate(offCenterIconButtons)).toEqual([]);

    await window.locator(".message__code-block").first().hover();
    await expect(window.getByTestId("code-block-copy")).toBeVisible();
    expect(await window.evaluate(offCenterIconButtons)).toEqual([]);
  } finally {
    await second.close();
  }
});
