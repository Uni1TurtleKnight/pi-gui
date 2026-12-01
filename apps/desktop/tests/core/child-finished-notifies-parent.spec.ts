import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  runOrchestrationRuntimeTool,
  seedAgentDir,
} from "../helpers/electron-app";
import {
  startScriptedOpenAiServer,
  type ScriptedChatRequest,
  type ScriptedReply,
} from "../helpers/scripted-openai-server";

const CHILD_PROMPT = "Do the delegated review.";
const CHILD_REPLY = "Child review finished.";
const PARENT_REPLY = "Parent picked up the child result.";

function lastUserText(request: ScriptedChatRequest): string {
  return [...request.messages].reverse().find((message) => message.role === "user")?.content ?? "";
}

function script(request: ScriptedChatRequest): ScriptedReply {
  // Title generation runs without tools.
  if (request.toolNames.length === 0) return { text: "Thread title" };
  const ask = lastUserText(request);
  if (ask.startsWith("[Child thread completed]")) return { text: PARENT_REPLY };
  if (ask.includes(CHILD_PROMPT)) return { text: CHILD_REPLY };
  return { text: "ok" };
}

test("a finished child wakes its idle parent exactly once", async () => {
  test.setTimeout(90_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspacePath = await makeWorkspace("child-finished-notify");
  const server = await startScriptedOpenAiServer(script);
  await seedAgentDir(agentDir, {
    withOpenAiAuth: false,
    withDefaultModel: false,
    enabledModels: ["scripted-test/scripted"],
  });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "scripted-test",
      defaultModel: "scripted",
      enabledModels: ["scripted-test/scripted"],
    }),
  );
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "scripted-test": {
          baseUrl: server.baseUrl,
          api: "openai-completions",
          apiKey: "unused",
          models: [{ id: "scripted" }],
        },
      },
    }),
  );
  const launch = () =>
    launchDesktop(userDataDir, {
      agentDir,
      initialWorkspaces: [workspacePath],
      scrubProviderEnv: true,
      testMode: "background",
    });
  let harness = await launch();

  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Parent thread");
    const state = await getDesktopState(window);
    const parentRef = {
      workspaceId: state.selectedWorkspaceId!,
      sessionId: state.selectedSessionId!,
    };

    const created = await runOrchestrationRuntimeTool(harness, {
      toolName: "create_child_thread",
      toolCallId: "create-child-notify",
      sessionRef: parentRef,
      params: { prompt: CHILD_PROMPT },
    });
    const childSessionId = (created.details as { childSessionId?: string }).childSessionId;
    expect(childSessionId).toBeTruthy();

    // The parent never asked again; only the app's notice can start this turn.
    const transcript = window.getByTestId("transcript");
    await expect(transcript).toContainText(PARENT_REPLY, { timeout: 30_000 });
    await expect(transcript).toContainText(`read_thread("${childSessionId}")`);

    const noticeRequests = () =>
      server.requests.filter((request) =>
        lastUserText(request).startsWith("[Child thread completed]"),
      ).length;
    expect(noticeRequests()).toBe(1);
    // Later projections and supervision ticks must not repeat the notice.
    await window.waitForTimeout(1_500);
    expect(noticeRequests()).toBe(1);

    // After a restart with an unrelated thread selected, neither the parent's nor the
    // child's transcript is loaded; opening them back and forth must not read as a
    // fresh completion and notify again.
    await createNamedThread(window, "Unrelated thread");
    await harness.close();
    harness = await launch();
    const reopened = await harness.firstWindow();
    for (const sessionId of [childSessionId!, parentRef.sessionId, childSessionId!]) {
      await reopened.evaluate(
        async (ref) => {
          await globalThis.window.piApp!.selectSession(ref);
        },
        { workspaceId: parentRef.workspaceId, sessionId },
      );
      await reopened.waitForTimeout(800);
    }
    await expect
      .poll(() => getDesktopState(reopened).then((next) => next.selectedSessionId))
      .toBe(childSessionId);
    await reopened.waitForTimeout(1_500);
    expect(noticeRequests()).toBe(1);
  } finally {
    await harness.close();
    await server.close();
  }
});
