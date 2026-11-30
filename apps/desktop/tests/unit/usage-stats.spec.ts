import { appendFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { UsageStatsCollector } from "../../electron/application/usage-stats";

function assistant(time: number, provider: string, model: string, input: number, output: number) {
  return JSON.stringify({
    type: "message",
    timestamp: new Date(time).toISOString(),
    message: {
      role: "assistant",
      provider,
      model,
      timestamp: time,
      usage: { input, output, cacheRead: 10, cacheWrite: 0 },
    },
  });
}

test("usage stats group assistant usage by local day and model, skipping empty replies", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-usage-stats-"));
  const sessionDir = join(agentDir, "sessions", "--workspace--");
  await mkdir(sessionDir, { recursive: true });
  const day1 = new Date(2026, 10, 28, 10).getTime();
  const day2 = new Date(2026, 10, 29, 23).getTime();
  const file = join(sessionDir, "a.jsonl");
  await writeFile(
    file,
    [
      JSON.stringify({ type: "session", id: "a" }),
      JSON.stringify({ type: "message", message: { role: "user", content: "hi" } }),
      assistant(day1, "claude-cli", "opus", 100, 20),
      assistant(day1 + 1000, "claude-cli", "opus", 50, 5),
      assistant(day2, "antigravity", "neon", 7, 3),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", provider: "x", model: "y", timestamp: day2, usage: {} },
      }),
    ].join("\n"),
  );

  const collector = new UsageStatsCollector(agentDir);
  const first = await collector.collect();
  expect(first.sessionCount).toBe(1);
  expect(first.models.map((model) => model.key).sort()).toEqual([
    "antigravity/neon",
    "claude-cli/opus",
  ]);
  expect(first.days).toEqual([
    {
      day: "2026-11-28",
      models: {
        "claude-cli/opus": { input: 150, output: 25, cacheRead: 20, cacheWrite: 0, replies: 2 },
      },
    },
    {
      day: "2026-11-29",
      models: {
        "antigravity/neon": { input: 7, output: 3, cacheRead: 10, cacheWrite: 0, replies: 1 },
      },
    },
  ]);

  // 文件变化后重新读取，未变化的文件走缓存。
  await appendFile(file, `\n${assistant(day2 + 1000, "antigravity", "neon", 1, 1)}`);
  const second = await collector.collect();
  expect(second.days[1]?.models["antigravity/neon"]?.replies).toBe(2);
});

test("usage stats return an empty snapshot when the sessions directory is missing", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-usage-stats-empty-"));
  const snapshot = await new UsageStatsCollector(agentDir).collect();
  expect(snapshot.days).toEqual([]);
  expect(snapshot.sessionCount).toBe(0);
});
