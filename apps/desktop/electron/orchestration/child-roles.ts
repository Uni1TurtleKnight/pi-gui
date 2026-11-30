import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SessionModelSelection } from "@pi-gui/session-driver";

export const childRolesFileName = "child-roles.json";

export const childThreadThinkingLevels = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
] as const;

export type ChildThreadThinkingLevel = (typeof childThreadThinkingLevels)[number];

export interface ChildRolePreset {
  /** `provider/modelId`, as listed in pi's `enabledModels`. */
  readonly model?: string;
  readonly thinking?: ChildThreadThinkingLevel;
  readonly description?: string;
}

export type ChildRolePresets = Readonly<Record<string, ChildRolePreset>>;

export interface ChildThreadModelRequest {
  readonly role?: string;
  readonly model?: string;
  readonly thinking?: string;
}

export interface ResolvedChildThreadModel {
  readonly role?: string;
  readonly initialModel?: SessionModelSelection;
  readonly initialThinkingLevel?: ChildThreadThinkingLevel;
}

/** Mirrors pi's agent dir resolution so the roles file sits next to `settings.json`. */
export function childRolesPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PI_CODING_AGENT_DIR?.trim();
  const agentDir = override
    ? override.startsWith("~")
      ? join(homedir(), override.slice(1))
      : override
    : join(homedir(), ".pi", "agent");
  return join(agentDir, childRolesFileName);
}

/**
 * Reads the roles file on every call so edits apply to the next child thread
 * without restarting the app. A missing file means no roles, not an error.
 */
export function loadChildRolePresets(path: string = childRolesPath()): ChildRolePresets {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON in ${path}: ${(error as Error).message}`);
  }
  return parseChildRolePresets(parsed, path);
}

export function parseChildRolePresets(value: unknown, source: string): ChildRolePresets {
  if (!isRecord(value)) {
    throw new Error(`${source} must be a JSON object keyed by role name.`);
  }
  const presets: Record<string, ChildRolePreset> = {};
  for (const [name, entry] of Object.entries(value)) {
    if (!isRecord(entry)) {
      throw new Error(`Role "${name}" in ${source} must be an object.`);
    }
    const model = optionalString(entry.model);
    const thinking = optionalString(entry.thinking);
    const description = optionalString(entry.description);
    if (model) {
      parseModelSelection(model);
    }
    presets[name] = {
      ...(model ? { model } : {}),
      ...(thinking ? { thinking: parseThinkingLevel(thinking) } : {}),
      ...(description ? { description } : {}),
    };
  }
  return presets;
}

/**
 * Explicit `model` / `thinking` win over the role preset, which wins over the
 * workspace default. Unknown roles fail loudly so a typo never silently runs on
 * the default model.
 */
export function resolveChildThreadModel(
  request: ChildThreadModelRequest,
  loadPresets: () => ChildRolePresets = loadChildRolePresets,
): ResolvedChildThreadModel {
  const roleName = optionalString(request.role);
  let preset: ChildRolePreset | undefined;
  if (roleName) {
    const presets = loadPresets();
    preset = presets[roleName];
    if (!preset) {
      const known = Object.keys(presets);
      throw new Error(
        `Unknown child role "${roleName}". ` +
          (known.length
            ? `Available roles: ${known.join(", ")}.`
            : `No roles are defined in ${childRolesPath()}.`),
      );
    }
  }
  const model = optionalString(request.model) ?? preset?.model;
  const thinking = optionalString(request.thinking) ?? preset?.thinking;
  return {
    ...(roleName ? { role: roleName } : {}),
    ...(model ? { initialModel: parseModelSelection(model) } : {}),
    ...(thinking ? { initialThinkingLevel: parseThinkingLevel(thinking) } : {}),
  };
}

/** Splits at the first `/`; model ids such as OpenRouter's may contain more slashes. */
export function parseModelSelection(value: string): SessionModelSelection {
  const trimmed = value.trim();
  const slash = trimmed.indexOf("/");
  const provider = slash > 0 ? trimmed.slice(0, slash).trim() : "";
  const modelId = slash > 0 ? trimmed.slice(slash + 1).trim() : "";
  if (!provider || !modelId) {
    throw new Error(`Model "${value}" must be written as provider/modelId.`);
  }
  return { provider, modelId };
}

export function formatModelSelection(selection: SessionModelSelection): string {
  return `${selection.provider}/${selection.modelId}`;
}

export function parseThinkingLevel(value: string): ChildThreadThinkingLevel {
  const level = value.trim().toLowerCase();
  if (!(childThreadThinkingLevels as readonly string[]).includes(level)) {
    throw new Error(
      `Thinking level "${value}" must be one of ${childThreadThinkingLevels.join(", ")}.`,
    );
  }
  return level as ChildThreadThinkingLevel;
}

/** One line per role for the tool description; never throws so a bad file cannot drop the tool. */
export function describeChildRoles(
  loadPresets: () => ChildRolePresets = loadChildRolePresets,
): string {
  let presets: ChildRolePresets;
  try {
    presets = loadPresets();
  } catch {
    return "";
  }
  return Object.entries(presets)
    .map(([name, preset]) => {
      const settings = [preset.model, preset.thinking].filter(Boolean).join(", ");
      return `- ${name}${settings ? ` (${settings})` : ""}${preset.description ? `: ${preset.description}` : ""}`;
    })
    .join("\n");
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
