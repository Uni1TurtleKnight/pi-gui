import { expect, test } from "@playwright/test";
import type { SessionRef } from "@pi-gui/session-driver";
import { createOrchestrationOwner } from "../../electron/orchestration/app-store-orchestration";
import {
  createOrchestrationRuntimeTools,
  sendMessageToThreadFromToolOutput,
  type OrchestrationRuntimeBridge,
  type SendMessageToThreadInput,
} from "../../electron/orchestration/orchestration-runtime";

const timestamp = "2026-12-01T00:00:00.000Z";

function session(id: string, status: string) {
  return { id, title: id, status, updatedAt: timestamp, preview: "" };
}

test("send_message_to_thread forwards deliver_as and defaults to followUp", async () => {
  const received: SendMessageToThreadInput[] = [];
  const bridge = {
    sendMessageToThread: async (_ctx: unknown, input: SendMessageToThreadInput) => {
      received.push(input);
      return { content: [], details: { action: "pi_gui_send_message_to_thread", ...input } };
    },
  } as unknown as OrchestrationRuntimeBridge;
  const tool = createOrchestrationRuntimeTools(bridge).find(
    (entry) => entry.name === "send_message_to_thread",
  )!;
  expect(Object.keys((tool.parameters as { properties: object }).properties)).toEqual([
    "thread_id",
    "message",
    "deliver_as",
  ]);

  await tool.execute(
    "c1",
    { thread_id: "t", message: "stop", deliver_as: "steer" },
    undefined,
    undefined,
    {} as never,
  );
  await tool.execute("c2", { thread_id: "t", message: "later" }, undefined, undefined, {} as never);
  expect(received).toEqual([
    { threadId: "t", message: "stop", deliverAs: "steer" },
    { threadId: "t", message: "later", deliverAs: "followUp" },
  ]);

  expect(
    sendMessageToThreadFromToolOutput({
      details: {
        action: "pi_gui_send_message_to_thread",
        threadId: "t",
        message: "m",
        deliverAs: "steer",
      },
    }),
  ).toEqual({ threadId: "t", message: "m", deliverAs: "steer" });
});

function fixture() {
  const submits: { ref: SessionRef; options: unknown }[] = [];
  const backgrounds: { ref: SessionRef; options: unknown }[] = [];
  const host = {
    initialize: async () => undefined,
    orchestrationChildren: () => [],
    orchestrationState: () => ({
      workspaces: [
        {
          id: "ws",
          name: "hub",
          sessions: [session("parent", "running"), session("worker", "running")],
        },
        { id: "other", name: "other", sessions: [session("remote", "running")] },
      ],
      orchestrationChildren: [],
    }),
    submitComposerToSession: async (
      ref: SessionRef,
      _text: string,
      _a: unknown,
      options: unknown,
    ) => {
      submits.push({ ref, options });
    },
    deliverBackgroundInstruction: async (ref: SessionRef, _text: string, options: unknown) => {
      backgrounds.push({ ref, options });
      return undefined;
    },
    // A running target keeps the message queued until pi takes it.
    getQueuedComposerMessages: () => [{ id: "queued" }],
    persistUiState: async () => undefined,
  };
  return {
    owner: createOrchestrationOwner(
      host as unknown as Parameters<typeof createOrchestrationOwner>[0],
    ),
    submits,
    backgrounds,
  };
}

const parentRef = { workspaceId: "ws", sessionId: "parent" };

test("a same-project steer reaches the composer as steer and reports Steered", async () => {
  const f = fixture();
  const result = await f.owner.sendMessageToThreadToolResult(parentRef, {
    threadId: "worker",
    message: "switch method now",
    deliverAs: "steer",
  });
  expect(f.submits).toEqual([
    {
      ref: { workspaceId: "ws", sessionId: "worker" },
      options: { deliverAs: "steer", allowCommands: false },
    },
  ]);
  expect(result.details).toMatchObject({ status: "queued", deliverAs: "steer" });
  expect(result.content[0]).toMatchObject({
    text: expect.stringMatching(/^Steered message to thread worker/),
  });
});

test("a follow-up without deliver_as still queues as followUp", async () => {
  const f = fixture();
  const result = await f.owner.sendMessageToThreadToolResult(parentRef, {
    threadId: "worker",
    message: "after this turn",
  });
  expect(f.submits[0]?.options).toEqual({ deliverAs: "followUp", allowCommands: false });
  expect(result.content[0]).toMatchObject({ text: expect.stringMatching(/^Queued message/) });
});

test("a cross-project steer is delivered in the background as steer", async () => {
  const f = fixture();
  await f.owner.sendMessageToThreadToolResult(parentRef, {
    threadId: "other:remote",
    message: "stop",
    deliverAs: "steer",
  });
  expect(f.submits).toEqual([]);
  expect(f.backgrounds).toEqual([
    {
      ref: { workspaceId: "other", sessionId: "remote" },
      options: { rollbackOnError: true, deliverAs: "steer" },
    },
  ]);
});
