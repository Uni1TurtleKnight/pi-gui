import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSessionRuntime } from "@earendil-works/pi-coding-agent";
import type { SessionDriverEvent } from "@pi-gui/session-driver";
import { PiSdkDriver } from "../dist/pi-sdk-driver.js";
import { createAgentSessionRuntimeWithNpmFallback } from "../dist/npm-package-fallback.js";

type StreamFunction = AgentSessionRuntime["session"]["agent"]["streamFunction"];

function reply(model: Parameters<StreamFunction>[0], text: string, gate?: Promise<void>) {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
  void (gate ?? Promise.resolve()).then(() => {
    stream.push({ type: "start", partial: { ...message, content: [] } });
    stream.push({ type: "done", reason: "stop", message });
  });
  return stream;
}

/** Real installed Pi; only the provider is scripted and no network is reachable. */
async function fixture(t: TestContext, streamFunction: StreamFunction) {
  const root = await mkdtemp(join(tmpdir(), "pi-gui-hidden-message-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "workspace");
  await mkdir(agentDir);
  await mkdir(cwd);
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });
  await writeFile(join(agentDir, "auth.json"), "{}");
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ packages: [], compaction: { enabled: false }, cacheWarming: "off" }),
  );
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "hidden-message-test": {
          baseUrl: "http://127.0.0.1:9/never-contact",
          apiKey: "LOCAL_TEST_CANARY",
          api: "openai-completions",
          models: [{ id: "scripted", input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
        },
      },
    }),
  );
  let runtime!: AgentSessionRuntime;
  const driver = new PiSdkDriver({
    agentDir,
    catalogFilePath: join(root, "catalogs.json"),
    createAgentSessionRuntimeImpl: async (options) => {
      runtime = await createAgentSessionRuntimeWithNpmFallback({ ...options, tools: [] });
      runtime.session.agent.streamFunction = streamFunction;
      return runtime;
    },
  });
  const { ref } = await driver.createSession(
    { workspaceId: "ws", path: cwd },
    { initialModel: { provider: "hidden-message-test", modelId: "scripted" } },
  );
  const events: SessionDriverEvent[] = [];
  driver.subscribe(ref, (event) => {
    events.push(event);
  });
  t.after(() => driver.closeSession(ref));
  return { driver, ref, events, session: () => runtime.session };
}

test("an idle session runs a hidden-message turn with normal run bookkeeping", async (t) => {
  let calls = 0;
  const { driver, ref, events, session } = await fixture(t, (model) => {
    calls += 1;
    return reply(model, "[静默]");
  });

  const outcome = await driver.sendHiddenMessage(ref, {
    customType: "pi-gui.steward-event",
    text: "HIDDEN_EVENT",
  });

  assert.equal(outcome, "completed", "the turn reports its own outcome");
  assert.equal(calls, 1);
  for (let i = 0; i < 50 && !events.some((event) => event.type === "runCompleted"); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const custom = session().messages.find((message) => message.role === "custom");
  assert.ok(custom, "the hidden message is in the model context");
  assert.equal((custom as { display?: boolean }).display, false);
  assert.ok(events.some((event) => event.type === "runCompleted"), "the turn completes like a send");
  const updates = events.filter((event) => event.type === "sessionUpdated");
  assert.ok(updates.some((event) => event.snapshot.status === "running"));
  // Hidden context is not something the user said, so it never becomes the thread preview.
  assert.ok(updates.every((event) => !event.snapshot.preview?.includes("HIDDEN_EVENT")));
});

test("a busy session refuses hidden messages instead of queueing them where Stop would drop them", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let calls = 0;
  const { driver, ref, session } = await fixture(t, (model) => {
    calls += 1;
    return reply(model, "OK", calls === 1 ? gate : undefined);
  });

  const userTurn = driver.sendUserMessage(ref, { text: "start" });
  while (!session().isStreaming) await new Promise((resolve) => setImmediate(resolve));

  await assert.rejects(
    driver.sendHiddenMessage(ref, { customType: "pi-gui.steward-event", text: "HIDDEN_EVENT" }),
    (error: unknown) => (error as { code?: string }).code === "SESSION_BUSY",
  );
  release();
  await userTurn;
  assert.equal(calls, 1);
  assert.equal(
    session().messages.some((message) => message.role === "custom"),
    false,
    "nothing was left in pi's own queue",
  );
});

test("Stop during a hidden-message turn reports stopped, not the previous turn's outcome", async (t) => {
  let calls = 0;
  let started!: () => void;
  const running = new Promise<void>((resolve) => (started = resolve));
  const { driver, ref } = await fixture(t, (model, _context, options) => {
    calls += 1;
    if (calls === 1) return reply(model, "first turn done");
    started();
    // Answers only once Stop aborts the request, as a real provider stream does.
    const stream = createAssistantMessageEventStream();
    const aborted = {
      role: "assistant" as const,
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "aborted" as const,
      timestamp: Date.now(),
    };
    options?.signal?.addEventListener("abort", () => {
      stream.push({ type: "start", partial: aborted });
      stream.push({ type: "error", reason: "aborted", error: aborted });
    });
    return stream;
  });
  await driver.sendUserMessage(ref, { text: "earlier turn" });

  const outcome = driver.sendHiddenMessage(ref, { customType: "pi-gui.steward-event", text: "HIDDEN_EVENT" });
  await running;
  await driver.cancelCurrentRun(ref);
  assert.equal(await outcome, "stopped");
});

test("an archived session refuses hidden messages", async (t) => {
  const { driver, ref } = await fixture(t, (model) => reply(model, "OK"));
  await driver.archiveSession(ref);
  await assert.rejects(
    driver.sendHiddenMessage(ref, { customType: "pi-gui.steward-event", text: "HIDDEN_EVENT" }),
    (error: unknown) => (error as { code?: string }).code === "SESSION_ARCHIVED",
  );
});

test("a steer between a tool call and the final answer still counts the hidden run as completed", async (t) => {
  let calls = 0;
  let steerNow!: () => void;
  const steered = new Promise<void>((resolve) => (steerNow = resolve));
  const { driver, ref, session } = await fixture(t, (model) => {
    calls += 1;
    if (calls === 1) {
      // 第一轮先调一个不存在的工具，制造 toolUse → toolResult，再在中间插入 steer。
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "missing_tool", arguments: {} }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "toolUse",
        timestamp: Date.now(),
      };
      void steered.then(() => {
        stream.push({ type: "start", partial: { ...message, content: [] } });
        stream.push({ type: "done", reason: "toolUse", message });
      });
      return stream;
    }
    return reply(model, "done after steer");
  });
  const outcome = driver.sendHiddenMessage(ref, { customType: "pi-gui.steward-event", text: "HIDDEN_EVENT #1" });
  while (!session().isStreaming) await new Promise((resolve) => setImmediate(resolve));
  await driver.sendUserMessage(ref, { text: "steer in", deliverAs: "steer" });
  steerNow();
  assert.equal(await outcome, "completed");
  const roles = session().messages.map((message) => message.role);
  assert.ok(roles.indexOf("user") > roles.indexOf("custom"), "the steer landed inside the hidden run");
});

test("a follow-up queued behind a completed hidden turn cannot change its outcome", async (t) => {
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { driver, ref, session } = await fixture(t, (model) => {
    calls += 1;
    if (calls === 1) return reply(model, "[静默]", gate);
    // 你排队的那一轮出错，和总管已经完成的那一轮无关。
    const stream = createAssistantMessageEventStream();
    const failed: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "error",
      errorMessage: "synthetic error",
      timestamp: Date.now(),
    };
    queueMicrotask(() => {
      stream.push({ type: "start", partial: failed });
      stream.push({ type: "error", reason: "error", error: failed });
    });
    return stream;
  });
  const outcome = driver.sendHiddenMessage(ref, { customType: "pi-gui.steward-event", text: "HIDDEN_EVENT #2" });
  while (!session().isStreaming) await new Promise((resolve) => setImmediate(resolve));
  await driver.sendUserMessage(ref, { text: "queued after", deliverAs: "followUp" });
  release();
  assert.equal(await outcome, "completed");
  const stops = session().messages.flatMap((message) =>
    message.role === "assistant" ? [message.stopReason] : [],
  );
  assert.deepEqual(stops, ["stop", "error"], "the follow-up ran and failed after the hidden turn");
});
