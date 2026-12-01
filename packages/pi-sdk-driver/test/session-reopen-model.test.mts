import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type AgentSessionRuntime } from "@earendil-works/pi-coding-agent";
import { PiSdkDriver } from "../dist/pi-sdk-driver.js";
import { createAgentSessionRuntimeWithNpmFallback } from "../dist/npm-package-fallback.js";
import { deriveSessionConfig, lastModelChoice } from "../dist/session-supervisor-utils.js";

/**
 * Reopening a session must keep the model the user chose.
 *
 * Pi restores a session's model only when the provider already counts as configured. A provider
 * whose credentials are looked up asynchronously (an extension's login check) does not yet at that
 * moment, so pi swaps in another provider's model. That reply is persisted, and from then on pi
 * reads the replying model as the session's model: one fallback made the swap permanent.
 *
 * Nothing here sends a request; every key is a canary.
 */

const CHOSEN = { provider: "async-auth", modelId: "chosen-model" };
const FALLBACK_PROVIDER = "fallback-key";

/** A provider whose login lookup resolves asynchronously, like a CLI-login extension. */
const ASYNC_AUTH_EXTENSION = `import { createProvider } from "@earendil-works/pi-ai/compat";

export default function asyncAuthExtension(pi) {
  pi.registerProvider(
    createProvider({
      id: ${JSON.stringify(CHOSEN.provider)},
      name: "Async auth",
      baseUrl: "http://127.0.0.1:9/async-auth",
      auth: {
        apiKey: {
          name: "Async login",
          resolve: async () => {
            // Slower than building the session, which is when pi checks whether the provider is configured.
            await new Promise((resolve) => setTimeout(resolve, 1000));
            return { auth: { apiKey: "CANARY_DO_NOT_USE" }, source: "test login" };
          },
        },
      },
      api: { stream: () => { throw new Error("not used"); }, streamSimple: () => { throw new Error("not used"); } },
      models: [
        {
          id: ${JSON.stringify(CHOSEN.modelId)},
          name: "Chosen",
          api: ${JSON.stringify(CHOSEN.provider)},
          provider: ${JSON.stringify(CHOSEN.provider)},
          baseUrl: "http://127.0.0.1:9/async-auth",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128000,
          maxTokens: 16384,
        },
      ],
    }),
  );
}
`;

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pi-gui-reopen-model-"));
  const agentDir = join(root, "agent");
  await mkdir(agentDir, { recursive: true });
  // The fallback provider has a stored key, so it is configured from the first instant.
  await writeFile(
    join(agentDir, "auth.json"),
    JSON.stringify({ [FALLBACK_PROVIDER]: { type: "api_key", key: "CANARY_FALLBACK" } }),
  );
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        [FALLBACK_PROVIDER]: {
          baseUrl: "http://127.0.0.1:9/fallback",
          api: "openai-completions",
          apiKey: "CANARY_FALLBACK",
          models: [{ id: "fallback-model" }],
        },
      },
    }),
  );
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: [] }));
  // Session files go under the agent dir; without this they land in the real ~/.pi/agent.
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });
  const workspacePath = join(root, "workspace");
  await mkdir(join(workspacePath, ".pi", "extensions"), { recursive: true });
  await writeFile(join(workspacePath, ".pi", "extensions", "async-auth.ts"), ASYNC_AUTH_EXTENSION);

  const created: AgentSessionRuntime[] = [];
  const driver = new PiSdkDriver({
    agentDir,
    catalogFilePath: join(root, "catalogs.json"),
    createAgentSessionRuntimeImpl: async (options) => {
      const runtime = await createAgentSessionRuntimeWithNpmFallback(options);
      created.push(runtime);
      return runtime;
    },
  });
  const { workspace } = await driver.syncWorkspace(workspacePath);
  const liveModel = () => {
    const model = created.at(-1)?.session.model;
    return model ? { provider: model.provider, modelId: model.id } : undefined;
  };
  const sessionFile = () => {
    const file = created.at(-1)?.session.sessionFile;
    assert.ok(file, "the session must be persisted to a file");
    return file;
  };
  return { driver, workspace, workspacePath, liveModel, sessionFile };
}

/** Append a finished exchange answered by `answeredBy`, so the session counts as having history. */
function appendExchange(file: string, answeredBy: { provider: string; modelId: string }): void {
  const manager = SessionManager.open(file);
  manager.appendMessage({
    role: "user",
    content: [{ type: "text", text: "hello" }],
    timestamp: Date.now(),
  });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "hi" }],
    api: "openai-completions",
    provider: answeredBy.provider,
    model: answeredBy.modelId,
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
  });
}

await test("reopening a session keeps its chosen model while the provider's login is still resolving", async (t) => {
  const { driver, workspace, liveModel, sessionFile } = await setup(t);
  await driver.runtimeSupervisor.getRuntimeSnapshot(workspace);
  const snapshot = await driver.createSession(workspace, { initialModel: CHOSEN });
  assert.deepEqual(liveModel(), CHOSEN);
  const file = sessionFile();
  await driver.closeSession(snapshot.ref);
  appendExchange(file, CHOSEN);

  const reopened = await driver.openSession(snapshot.ref);
  assert.deepEqual(liveModel(), CHOSEN, "pi must not swap the chosen model for a fallback");
  assert.equal(reopened.config?.provider, CHOSEN.provider);
  assert.equal(reopened.config?.modelId, CHOSEN.modelId);
  await driver.closeSession(snapshot.ref);
});

await test("a reply from another model does not replace the chosen model", async (t) => {
  const { driver, workspace, liveModel, sessionFile } = await setup(t);
  await driver.runtimeSupervisor.getRuntimeSnapshot(workspace);
  const snapshot = await driver.createSession(workspace, { initialModel: CHOSEN });
  const file = sessionFile();
  await driver.closeSession(snapshot.ref);

  // The damage an earlier fallback left behind: the session's last reply names another model,
  // while the last model the user chose is still the async-auth one.
  appendExchange(file, { provider: FALLBACK_PROVIDER, modelId: "fallback-model" });

  const reopened = await driver.openSession(snapshot.ref);
  assert.deepEqual(liveModel(), CHOSEN, "the next reopen must go back to the chosen model");
  assert.equal(reopened.config?.provider, CHOSEN.provider);
  assert.equal(reopened.config?.modelId, CHOSEN.modelId);
  await driver.closeSession(snapshot.ref);
});

await test("lastModelChoice reads the latest model_change and ignores replies", () => {
  assert.equal(lastModelChoice([]), undefined);
  assert.equal(lastModelChoice([{ type: "message" }]), undefined);
  assert.deepEqual(
    lastModelChoice([
      { type: "model_change", provider: "a", modelId: "one" },
      { type: "message" },
      { type: "model_change", provider: "b", modelId: "two" },
      { type: "message" },
    ]),
    { provider: "b", modelId: "two" },
  );
});

await test("session config prefers the chosen model over the model that last replied", () => {
  const context = {
    thinkingLevel: "high",
    model: { provider: "replied", modelId: "last" },
  };
  assert.deepEqual(
    deriveSessionConfig({
      buildSessionContext: () => context,
      getBranch: () => [{ type: "model_change", provider: "chosen", modelId: "pick" }],
    }),
    { provider: "chosen", modelId: "pick", thinkingLevel: "high" },
  );
  // Sessions without any explicit choice keep pi's own answer.
  assert.deepEqual(
    deriveSessionConfig({ buildSessionContext: () => context, getBranch: () => [] }),
    {
      provider: "replied",
      modelId: "last",
      thinkingLevel: "high",
    },
  );
});
