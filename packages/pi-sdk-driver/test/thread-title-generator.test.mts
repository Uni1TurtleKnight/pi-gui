import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { PiSdkDriver } from "../dist/pi-sdk-driver.js";

function createStaticStream(text: string) {
  return (model: { api: string; provider: string; id: string }) => {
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
    queueMicrotask(() => {
      stream.push({ type: "start", partial: { ...message, content: [] } });
      stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
      stream.push({ type: "done", reason: "stop", message });
    });
    return stream;
  };
}

async function createTitleTestEnv() {
  const root = await mkdtemp(join(tmpdir(), "pi-gui-auto-title-"));
  const agentDir = join(root, "agent");
  const workspacePath = join(root, "workspace");
  await mkdir(agentDir, { recursive: true });
  await mkdir(workspacePath, { recursive: true });
  await writeFile(join(agentDir, "auth.json"), "{}");
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: [] }));
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "no-key-provider": {
          baseUrl: "http://localhost:9/v1",
          api: "openai-completions",
          models: [{ id: "no-key-model", input: ["text"] }],
        },
      },
    }),
  );
  return {
    agentDir,
    workspace: { workspaceId: "ws-title-test", path: workspacePath },
  };
}

await test("generateThreadTitle resolves providers registered by extensions", async () => {
  const { agentDir, workspace } = await createTitleTestEnv();
  const seenPrompts: string[] = [];
  let sessionStartFired = false;

  const driver = new PiSdkDriver({
    agentDir,
    builtinExtensions: [
      {
        name: "title-ext-provider",
        displayName: "Title Ext Provider",
        factory: (pi) => {
          pi.on("session_start", () => {
            sessionStartFired = true;
          });
          pi.registerProvider("ext-cli-provider", {
            baseUrl: "http://localhost:9/v1",
            apiKey: "ext-placeholder-key",
            api: "ext-cli-api",
            models: [
              {
                id: "ext-cli-model",
                name: "Ext CLI Model",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128000,
                maxTokens: 16384,
              },
            ],
            streamSimple: (model, context) => {
              const userMessage = context.messages.find((message) => message.role === "user");
              if (userMessage) {
                if (typeof userMessage.content === "string") {
                  seenPrompts.push(userMessage.content);
                } else if (Array.isArray(userMessage.content)) {
                  const text = userMessage.content
                    .map((part) =>
                      "text" in part && typeof part.text === "string" ? part.text : "",
                    )
                    .join("");
                  seenPrompts.push(text);
                }
              }
              return createStaticStream("Fix auto title generation")(model);
            },
          });
        },
      },
    ],
  });

  const title = await driver.generateThreadTitle(workspace, {
    prompt: "修复 extension provider 会话无法自动命名的问题",
    model: { provider: "ext-cli-provider", modelId: "ext-cli-model" },
  });

  assert.equal(title, "Fix auto title generation");
  assert.equal(seenPrompts.length, 1);
  assert.match(seenPrompts[0], /修复 extension provider 会话无法自动命名的问题/);
  assert.equal(sessionStartFired, false);
});

await test("generateThreadTitle returns null without falling back when selected model is unavailable", async () => {
  const { agentDir, workspace } = await createTitleTestEnv();
  let fallbackCalled = false;

  const driver = new PiSdkDriver({
    agentDir,
    builtinExtensions: [
      {
        name: "available-provider",
        displayName: "Available Provider",
        factory: (pi) => {
          pi.registerProvider("available-provider", {
            baseUrl: "http://localhost:9/v1",
            apiKey: "available-key",
            api: "available-api",
            models: [
              {
                id: "available-model",
                name: "Available Model",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128000,
                maxTokens: 16384,
              },
            ],
            streamSimple: (model) => {
              fallbackCalled = true;
              return createStaticStream("Should not be used")(model);
            },
          });
        },
      },
    ],
  });

  const missingModelTitle = await driver.generateThreadTitle(workspace, {
    prompt: "hello",
    model: { provider: "missing-provider", modelId: "missing-model" },
  });
  const missingAuthTitle = await driver.generateThreadTitle(workspace, {
    prompt: "hello",
    model: { provider: "no-key-provider", modelId: "no-key-model" },
  });

  assert.equal(missingModelTitle, null);
  assert.equal(missingAuthTitle, null);
  assert.equal(fallbackCalled, false);
});

await test("generateThreadTitle reroutes subprocess bridge providers to lightest direct model with thinking off", async () => {
  const { agentDir, workspace } = await createTitleTestEnv();
  let bridgeCalled = false;
  const seenCalls: Array<{ provider: string; modelId: string; reasoning: unknown }> = [];

  const driver = new PiSdkDriver({
    agentDir,
    builtinExtensions: [
      {
        name: "bridge-and-direct-providers",
        displayName: "Bridge And Direct Providers",
        factory: (pi) => {
          pi.registerProvider("antigravity", {
            baseUrl: "http://localhost:9/v1",
            apiKey: "bridge-placeholder-key",
            api: "antigravity-api",
            models: [
              {
                id: "gemini-4-neon",
                name: "Gemini 4 Neon",
                reasoning: true,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128000,
                maxTokens: 16384,
              },
            ],
            streamSimple: (model) => {
              bridgeCalled = true;
              return createStaticStream("Should not spawn agy")(model);
            },
          });
          pi.registerProvider("direct-http", {
            baseUrl: "http://localhost:9/v1",
            apiKey: "direct-key",
            api: "direct-http-api",
            models: [
              {
                id: "gpt-heavy",
                name: "GPT Heavy",
                reasoning: true,
                input: ["text"],
                cost: { input: 8, output: 40, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128000,
                maxTokens: 16384,
              },
              {
                id: "gpt-6-luna",
                name: "GPT 6 Luna",
                reasoning: true,
                input: ["text"],
                cost: { input: 0.1, output: 0.5, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128000,
                maxTokens: 16384,
              },
            ],
            streamSimple: (model, _context, options) => {
              seenCalls.push({
                provider: model.provider,
                modelId: model.id,
                reasoning: options?.reasoning,
              });
              return createStaticStream("排查代理延迟")(model);
            },
          });
        },
      },
    ],
  });

  const title = await driver.generateThreadTitle(workspace, {
    prompt: "为什么发一个你好要等这么久",
    model: { provider: "antigravity", modelId: "gemini-4-neon" },
    thinkingLevel: "high",
  });

  assert.equal(title, "排查代理延迟");
  assert.equal(bridgeCalled, false);
  assert.deepEqual(seenCalls, [
    { provider: "direct-http", modelId: "gpt-6-luna", reasoning: undefined },
  ]);
});

await test("generateThreadTitle falls back locally for subprocess bridge providers when no direct model is available", async () => {
  const { agentDir, workspace } = await createTitleTestEnv();
  let bridgeCalled = false;

  const driver = new PiSdkDriver({
    agentDir,
    builtinExtensions: [
      {
        name: "bridge-only-provider",
        displayName: "Bridge Only Provider",
        factory: (pi) => {
          pi.registerProvider("antigravity", {
            baseUrl: "http://localhost:9/v1",
            apiKey: "bridge-placeholder-key",
            api: "antigravity-api",
            models: [
              {
                id: "gemini-4-neon",
                name: "Gemini 4 Neon",
                reasoning: true,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128000,
                maxTokens: 16384,
              },
            ],
            streamSimple: (model) => {
              bridgeCalled = true;
              return createStaticStream("Should not run")(model);
            },
          });
        },
      },
    ],
  });

  const title = await driver.generateThreadTitle(workspace, {
    prompt: "# 排查代理延迟\n第二行详细日志",
    model: { provider: "antigravity", modelId: "gemini-4-neon" },
    thinkingLevel: "high",
  });

  assert.equal(bridgeCalled, false);
  assert.equal(title, "排查代理延迟");
});

await test("generateThreadTitle disables thinking even when direct model receives high thinkingLevel", async () => {
  const { agentDir, workspace } = await createTitleTestEnv();
  const seenReasoning: unknown[] = [];

  const driver = new PiSdkDriver({
    agentDir,
    builtinExtensions: [
      {
        name: "direct-reasoning-provider",
        displayName: "Direct Reasoning Provider",
        factory: (pi) => {
          pi.registerProvider("direct-reasoning", {
            baseUrl: "http://localhost:9/v1",
            apiKey: "direct-key",
            api: "direct-reasoning-api",
            models: [
              {
                id: "reasoning-model",
                name: "Reasoning Model",
                reasoning: true,
                input: ["text"],
                cost: { input: 1, output: 5, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128000,
                maxTokens: 16384,
              },
            ],
            streamSimple: (model, _context, options) => {
              seenReasoning.push(options?.reasoning);
              return createStaticStream("Fast title")(model);
            },
          });
        },
      },
    ],
  });

  const title = await driver.generateThreadTitle(workspace, {
    prompt: "hello",
    model: { provider: "direct-reasoning", modelId: "reasoning-model" },
    thinkingLevel: "high",
  });

  assert.equal(title, "Fast title");
  assert.deepEqual(seenReasoning, [undefined]);
});
