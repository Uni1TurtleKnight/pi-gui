import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PiCreateAgentSessionOptions } from "../dist/npm-package-fallback.js";
import { createAgentSessionRuntimeWithNpmFallback } from "../dist/npm-package-fallback.js";
import { PiSdkDriver } from "../dist/pi-sdk-driver.js";

async function createDirs(): Promise<{ agentDir: string; workspacePath: string }> {
  const root = await mkdtemp(join(tmpdir(), "pi-gui-append-prompt-"));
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
        "append-test": {
          baseUrl: "http://127.0.0.1:9/never-contact",
          apiKey: "LOCAL_TEST_CANARY",
          api: "openai-completions",
          models: [{ id: "scripted", contextWindow: 8192, maxTokens: 1024 }],
        },
      },
    }),
  );
  await writeFile(join(agentDir, "APPEND_SYSTEM.md"), "USER_APPEND_MARKER");
  return { agentDir, workspacePath };
}

await test("appendSystemPrompt appends after discovered APPEND_SYSTEM.md without replacing it", async (t) => {
  const { agentDir, workspacePath } = await createDirs();
  let observedSystemPrompt = "";
  const driver = new PiSdkDriver({
    agentDir,
    catalogFilePath: join(agentDir, "catalogs.json"),
    appendSystemPrompt: ["<turtlepi_runtime>TURTLEPI_MARKER</turtlepi_runtime>"],
    createAgentSessionRuntimeImpl: async (options?: PiCreateAgentSessionOptions) => {
      const runtime = await createAgentSessionRuntimeWithNpmFallback(options);
      observedSystemPrompt = runtime.session.systemPrompt;
      return runtime;
    },
  });

  const { ref } = await driver.createSession(
    { workspaceId: "append-prompt-ws", path: workspacePath },
    { initialModel: { provider: "append-test", modelId: "scripted" } },
  );
  t.after(() => driver.closeSession(ref));

  assert.match(observedSystemPrompt, /USER_APPEND_MARKER/);
  assert.match(observedSystemPrompt, /<turtlepi_runtime>TURTLEPI_MARKER<\/turtlepi_runtime>/);
  assert.ok(
    observedSystemPrompt.indexOf("USER_APPEND_MARKER") <
      observedSystemPrompt.indexOf("TURTLEPI_MARKER"),
    "driver appendSystemPrompt should come after discovered APPEND_SYSTEM.md",
  );
});
