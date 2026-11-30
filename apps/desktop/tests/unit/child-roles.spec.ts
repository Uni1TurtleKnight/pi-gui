import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  childRolesPath,
  describeChildRoles,
  loadChildRolePresets,
  parseModelSelection,
  resolveChildThreadModel,
  type ChildRolePresets,
} from "../../electron/orchestration/child-roles";
import {
  createChildThreadRequestFromParams,
  createChildThreadRequestFromToolOutput,
  createOrchestrationRuntimeTools,
  type CreateChildThreadInput,
  type OrchestrationRuntimeBridge,
} from "../../electron/orchestration/orchestration-runtime";

const presets: ChildRolePresets = {
  planner: { model: "claude-cli/claude-opus-5-5", thinking: "high", description: "plans" },
  coder: { model: "openai-codex/gpt-6.2-astra" },
};
const loadPresets = () => presets;

test("no role, model or thinking keeps the default model", () => {
  expect(resolveChildThreadModel({}, loadPresets)).toEqual({});
});

test("a role applies its preset model and thinking level", () => {
  expect(resolveChildThreadModel({ role: "planner" }, loadPresets)).toEqual({
    role: "planner",
    initialModel: { provider: "claude-cli", modelId: "claude-opus-5-5" },
    initialThinkingLevel: "high",
  });
});

test("explicit model and thinking override the role preset", () => {
  expect(
    resolveChildThreadModel(
      { role: "planner", model: "openai-codex/gpt-6-sol", thinking: "Low" },
      loadPresets,
    ),
  ).toEqual({
    role: "planner",
    initialModel: { provider: "openai-codex", modelId: "gpt-6-sol" },
    initialThinkingLevel: "low",
  });
});

test("a role without thinking leaves the default thinking level", () => {
  expect(resolveChildThreadModel({ role: "coder" }, loadPresets)).toEqual({
    role: "coder",
    initialModel: { provider: "openai-codex", modelId: "gpt-6.2-astra" },
  });
});

test("unknown roles, malformed models and bad thinking levels fail loudly", () => {
  expect(() => resolveChildThreadModel({ role: "nope" }, loadPresets)).toThrow(
    /Available roles: planner, coder/,
  );
  expect(() => resolveChildThreadModel({ model: "gpt-6-sol" }, loadPresets)).toThrow(
    /provider\/modelId/,
  );
  expect(() => resolveChildThreadModel({ thinking: "max" }, loadPresets)).toThrow(/xhigh/);
});

test("model ids keep slashes after the provider", () => {
  expect(parseModelSelection("openrouter/anthropic/claude")).toEqual({
    provider: "openrouter",
    modelId: "anthropic/claude",
  });
});

test("roles file: missing means none, invalid entries are rejected", async () => {
  const dir = await mkdtemp(join(tmpdir(), "child-roles-"));
  expect(loadChildRolePresets(join(dir, "missing.json"))).toEqual({});

  const valid = join(dir, "valid.json");
  await writeFile(valid, JSON.stringify(presets));
  expect(loadChildRolePresets(valid)).toEqual(presets);

  const badThinking = join(dir, "bad-thinking.json");
  await writeFile(badThinking, JSON.stringify({ x: { thinking: "max" } }));
  expect(() => loadChildRolePresets(badThinking)).toThrow(/Thinking level/);

  const badJson = join(dir, "bad.json");
  await writeFile(badJson, "{");
  expect(() => loadChildRolePresets(badJson)).toThrow(/Invalid JSON/);
  expect(describeChildRoles(() => loadChildRolePresets(badJson))).toBe("");
});

test("roles file follows PI_CODING_AGENT_DIR", () => {
  expect(childRolesPath({ PI_CODING_AGENT_DIR: "/tmp/agent" })).toBe("/tmp/agent/child-roles.json");
});

test("tool params and replayed tool output carry role, model and thinking", () => {
  expect(createChildThreadRequestFromParams({ prompt: "  " })).toBeUndefined();
  expect(
    createChildThreadRequestFromParams({ prompt: " do it ", role: "coder", thinking: " " }),
  ).toEqual({ prompt: "do it", role: "coder" });
  expect(
    createChildThreadRequestFromToolOutput({
      details: {
        action: "pi_gui_create_child_thread",
        prompt: "do it",
        model: "openai-codex/gpt-6-sol",
        thinking: "high",
      },
    }),
  ).toEqual({ prompt: "do it", model: "openai-codex/gpt-6-sol", thinking: "high" });
});

test("create_child_thread forwards role, model and thinking to the bridge", async () => {
  let received: CreateChildThreadInput | undefined;
  const bridge = {
    createChildThread: async (_ctx: unknown, input: CreateChildThreadInput) => {
      received = input;
      return {
        content: [],
        details: { action: "pi_gui_create_child_thread", prompt: input.prompt },
      };
    },
  } as unknown as OrchestrationRuntimeBridge;
  const tool = createOrchestrationRuntimeTools(bridge).find(
    (entry) => entry.name === "create_child_thread",
  )!;
  expect(Object.keys((tool.parameters as { properties: object }).properties)).toEqual([
    "prompt",
    "role",
    "model",
    "thinking",
  ]);
  await tool.execute(
    "call-1",
    { prompt: "audit", role: "auditor", model: "openai-codex/gpt-6.1-terra", thinking: "xhigh" },
    undefined,
    undefined,
    {} as never,
  );
  expect(received).toEqual({
    prompt: "audit",
    role: "auditor",
    model: "openai-codex/gpt-6.1-terra",
    thinking: "xhigh",
    toolCallId: "call-1",
  });
});
