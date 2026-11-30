import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  SessionManager,
  SettingsManager,
  createExtensionRuntime,
  createAgentSession,
  ModelRuntime,
  type CreateAgentSessionOptions,
  type ResourceLoader,
} from "@earendil-works/pi-coding-agent";
import type { SessionModelSelection, WorkspaceRef } from "@pi-gui/session-driver";
import { messageText as sessionMessageText } from "./session-supervisor-utils.js";

export interface GenerateThreadTitleOptions {
  readonly prompt: string;
  readonly model?: SessionModelSelection;
  readonly thinkingLevel?: string;
  readonly signal?: AbortSignal;
}

interface ThreadTitleGeneratorDeps {
  readonly agentDir: string;
  readonly createModelRuntime?: () => Promise<ModelRuntime>;
}

const MAX_THREAD_TITLE_LENGTH = 36;
// CLI-bridge providers spawn a separate agent subprocess (plus MCP servers) per
// ephemeral session. Avoid cold-starting a second process just to summarize a title.
const SUBPROCESS_BRIDGE_PROVIDERS = new Set(["antigravity", "claude-cli"]);
const LIGHTWEIGHT_MODEL_ID_PATTERN = /(?:^|[-_.])(luna|mini|nano|flash|lite|haiku|small|spark)(?:$|[-_.])/i;
const THREAD_TITLE_SYSTEM_PROMPT = [
  "You generate concise UI thread titles for a coding assistant.",
  "Return only the title text.",
  "Keep it short, usually 2 to 5 words.",
  "Use the same language as the source message.",
  "Preserve ticket IDs exactly.",
  "No markdown, quotes, labels, or trailing punctuation.",
].join("\n");

export async function generateThreadTitle(
  workspace: WorkspaceRef,
  options: GenerateThreadTitleOptions,
  deps: ThreadTitleGeneratorDeps,
): Promise<string | null> {
  const prompt = options.prompt.trim();
  if (!prompt || options.signal?.aborted) {
    return null;
  }

  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false },
  });
  const resourceLoader = createThreadTitleResourceLoader();
  // Reuse the workspace's extension-registered providers when available while keeping
  // the title session itself free of extension hooks and tools.
  const modelRuntime = deps.createModelRuntime
    ? await deps.createModelRuntime()
    : await createDefaultModelRuntime(deps.agentDir);
  if (options.signal?.aborted) {
    return null;
  }

  const resolvedModel = await resolveTitleModel(modelRuntime, options.model, options.signal);
  if (options.signal?.aborted) {
    return null;
  }
  if (resolvedModel.kind === "none") {
    return null;
  }
  if (resolvedModel.kind === "local") {
    return deriveFallbackThreadTitle(prompt);
  }

  const createOptions: CreateAgentSessionOptions = {
    cwd: workspace.path,
    agentDir: deps.agentDir,
    modelRuntime,
    resourceLoader,
    settingsManager,
    sessionManager: SessionManager.inMemory(),
    tools: [],
    // Titles never need deep reasoning; AgentSession clamps "off" to the model's lowest supported level.
    thinkingLevel: "off",
    ...(resolvedModel.model ? { model: resolvedModel.model } : {}),
  };

  const { session } = await createAgentSession(createOptions);
  const handleAbort = () => {
    void session.abort().catch(() => undefined);
  };
  options.signal?.addEventListener("abort", handleAbort, { once: true });
  try {
    if (options.signal?.aborted) {
      return null;
    }
    if (!session.model) {
      return null;
    }
    const auth = await session.modelRuntime.getAuth(session.model.provider);
    if (!auth?.auth.apiKey) {
      return null;
    }

    await session.prompt(buildTitlePrompt(prompt), { source: "interactive" });
    return normalizeThreadTitle(extractLastAssistantText(session));
  } finally {
    options.signal?.removeEventListener("abort", handleAbort);
    session.dispose();
  }
}

type ResolvedTitleModel =
  | { readonly kind: "model"; readonly model?: Model<Api> }
  | { readonly kind: "local" }
  | { readonly kind: "none" };

async function resolveTitleModel(
  modelRuntime: ModelRuntime,
  requestedModel: SessionModelSelection | undefined,
  signal?: AbortSignal,
): Promise<ResolvedTitleModel> {
  if (!requestedModel || isSubprocessBridgeProvider(requestedModel.provider)) {
    const directModel = await pickLightweightDirectModel(modelRuntime, signal);
    if (directModel) {
      return { kind: "model", model: directModel };
    }
    return requestedModel ? { kind: "local" } : { kind: "model" };
  }

  const selectedModel = modelRuntime.getModel(requestedModel.provider, requestedModel.modelId);
  if (!selectedModel) {
    return { kind: "none" };
  }
  return { kind: "model", model: selectedModel };
}

function isSubprocessBridgeProvider(providerId: string): boolean {
  return SUBPROCESS_BRIDGE_PROVIDERS.has(providerId.trim().toLowerCase());
}

async function pickLightweightDirectModel(
  modelRuntime: ModelRuntime,
  signal?: AbortSignal,
): Promise<Model<Api> | null> {
  const available = await modelRuntime.getAvailable(undefined, signal ? { signal } : undefined);
  const candidates = available
    .filter(
      (model) =>
        !isSubprocessBridgeProvider(model.provider) && model.input.includes("text"),
    )
    .sort(compareLightweightTitleModel);

  const authCache = new Map<string, boolean>();
  for (const candidate of candidates) {
    if (signal?.aborted) {
      return null;
    }
    let hasAuth = authCache.get(candidate.provider);
    if (hasAuth === undefined) {
      const auth = await modelRuntime.getAuth(candidate.provider, signal ? { signal } : undefined);
      hasAuth = Boolean(auth?.auth.apiKey);
      authCache.set(candidate.provider, hasAuth);
    }
    if (hasAuth) {
      return candidate;
    }
  }
  return null;
}

function compareLightweightTitleModel(a: Model<Api>, b: Model<Api>): number {
  const aCost = modelUnitCost(a);
  const bCost = modelUnitCost(b);
  // Prefer models with explicit positive pricing (sorted cheapest first) over zero-cost
  // placeholder entries, so real lightweight API tiers beat unpriced custom stubs.
  const aHasPositiveCost = aCost > 0 ? 0 : 1;
  const bHasPositiveCost = bCost > 0 ? 0 : 1;
  if (aHasPositiveCost !== bHasPositiveCost) {
    return aHasPositiveCost - bHasPositiveCost;
  }
  if (aCost !== bCost) {
    return aCost - bCost;
  }
  const aLight = LIGHTWEIGHT_MODEL_ID_PATTERN.test(a.id) ? 0 : 1;
  const bLight = LIGHTWEIGHT_MODEL_ID_PATTERN.test(b.id) ? 0 : 1;
  if (aLight !== bLight) {
    return aLight - bLight;
  }
  if (a.reasoning !== b.reasoning) {
    return a.reasoning ? 1 : -1;
  }
  return a.id.localeCompare(b.id);
}

function modelUnitCost(model: Model<Api>): number {
  const input = Number.isFinite(model.cost.input) ? Math.max(0, model.cost.input) : 0;
  const output = Number.isFinite(model.cost.output) ? Math.max(0, model.cost.output) : 0;
  return input + output;
}

function deriveFallbackThreadTitle(prompt: string): string | null {
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) {
    return null;
  }
  return normalizeThreadTitle(firstLine.replace(/^#+\s*/, ""));
}

function createDefaultModelRuntime(agentDir: string): Promise<ModelRuntime> {
  return ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
    refreshOnCreate: false,
  }).then(async (runtime) => {
    await runtime.refresh({ allowNetwork: false });
    return runtime;
  });
}

function createThreadTitleResourceLoader(): ResourceLoader {
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => THREAD_TITLE_SYSTEM_PROMPT,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
}

function buildTitlePrompt(prompt: string): string {
  return [
    "Generate a short UI thread title for the user's first message.",
    "Return only the title.",
    "",
    "<user_message>",
    prompt,
    "</user_message>",
  ].join("\n");
}

function extractLastAssistantText(session: { messages: readonly unknown[] }): string {
  for (let index = session.messages.length - 1; index >= 0; index -= 1) {
    const message = session.messages[index];
    if (!isRecord(message) || message.role !== "assistant") {
      continue;
    }
    return sessionMessageText(message);
  }
  return "";
}

function normalizeThreadTitle(title: string): string | null {
  let normalized = title.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return null;
  }

  normalized = normalized.replace(/^title\s*:\s*/i, "").trim();
  normalized = stripWrappingQuotes(normalized);
  normalized = normalized.replace(/[.?!,:;]+$/g, "").trim();
  if (!normalized) {
    return null;
  }

  if (normalized.length > MAX_THREAD_TITLE_LENGTH) {
    normalized = `${normalized.slice(0, MAX_THREAD_TITLE_LENGTH - 3).trimEnd()}...`;
  }

  return normalized || null;
}

function stripWrappingQuotes(value: string): string {
  let current = value.trim();
  while (current.length >= 2) {
    const first = current[0];
    const last = current[current.length - 1];
    if (
      (first === '"' && last === '"') ||
      (first === "'" && last === "'") ||
      (first === "`" && last === "`")
    ) {
      current = current.slice(1, -1).trim();
      continue;
    }
    break;
  }
  return current;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
