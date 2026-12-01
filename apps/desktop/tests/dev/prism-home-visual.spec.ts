import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  openNewThread,
  seedAgentDir,
} from "../helpers/electron-app";

/*
 * Prism 首页目视验收：用量柱状图、模型下拉框展开方向、选完模型后输入框聚焦。
 * 只在本地手动运行：PRISM_VISUAL_OUT=/tmp/prism-home pnpm exec playwright test ...
 */

const OUT = process.env.PRISM_VISUAL_OUT ?? "/tmp/prism-home";
const MODELS = [
  "alpha-large",
  "alpha-fast",
  "beta-sonnet",
  "gamma-astra",
  "delta-neon",
  "delta-carbon",
  "epsilon-sol",
  "zeta-mini",
  "eta-pro",
  "theta-lite",
  "iota-max",
  "kappa-flash",
];

/** 生成最近 7 天的会话用量，覆盖空白天、单模型天和多模型堆叠天。 */
async function seedUsage(agentDir: string) {
  const dir = join(agentDir, "sessions", "--seed--");
  await mkdir(dir, { recursive: true });
  const lines: string[] = [];
  const plan: [number, string, number][] = [
    [6, "alpha-large", 2_000_000],
    [4, "beta-sonnet", 6_000_000],
    [3, "gamma-astra", 4_000_000],
    [1, "alpha-large", 110_000_000],
    [1, "alpha-fast", 150_000_000],
    [1, "gamma-astra", 12_000_000],
    [1, "delta-neon", 20_000_000],
    [1, "epsilon-sol", 8_000_000],
    [0, "alpha-large", 230_000_000],
    [0, "beta-sonnet", 45_000_000],
    [0, "gamma-astra", 10_000_000],
    [0, "epsilon-sol", 6_000_000],
  ];
  for (const [daysAgo, model, tokens] of plan) {
    const time = Date.now() - daysAgo * 86_400_000;
    lines.push(
      JSON.stringify({
        type: "message",
        timestamp: new Date(time).toISOString(),
        message: {
          role: "assistant",
          provider: "scripted-test",
          model,
          timestamp: time,
          usage: { input: tokens * 0.05, output: tokens * 0.01, cacheRead: tokens * 0.94 },
        },
      }),
    );
  }
  await writeFile(join(dir, "seed.jsonl"), `${lines.join("\n")}\n`);
}

test("prism home: usage chart and model picker", async () => {
  test.setTimeout(120_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("prism-home");
  const enabled = MODELS.map((id) => `scripted-test/${id}`);
  await seedAgentDir(agentDir, {
    withOpenAiAuth: false,
    withDefaultModel: false,
    enabledModels: enabled,
  });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "scripted-test",
      defaultModel: MODELS[0],
      defaultThinkingLevel: "high",
      enabledModels: enabled,
    }),
  );
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "scripted-test": {
          baseUrl: "http://127.0.0.1:9/v1",
          api: "openai-completions",
          apiKey: "unused",
          models: MODELS.map((id) => ({ id, reasoning: true })),
        },
      },
    }),
  );
  await seedUsage(agentDir);
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspace],
    scrubProviderEnv: true,
    testMode: "background",
  });
  const report: Record<string, unknown> = {};
  try {
    const window = await harness.firstWindow();
    await window.setViewportSize({
      width: 1280,
      height: Number(process.env.PRISM_VISUAL_HEIGHT ?? 820),
    });
    await window.evaluate(async (mode) => {
      const app = (
        globalThis as unknown as {
          piApp: {
            setThemePresetId: (id: string) => Promise<unknown>;
            setThemeMode: (mode: string) => Promise<unknown>;
          };
        }
      ).piApp;
      await app.setThemePresetId("prism");
      await app.setThemeMode(mode);
    }, process.env.PRISM_VISUAL_MODE ?? "dark");
    await mkdir(OUT, { recursive: true });
    await openNewThread(window);
    await expect(window.locator(".prism-usage__chart svg")).toBeVisible({ timeout: 15_000 });
    await window.waitForTimeout(400);
    await window.screenshot({ path: join(OUT, "01-home.png") });
    await window.locator(".prism-usage__bar").nth(5).hover();
    await window.waitForTimeout(250);
    await window.locator(".prism-usage").screenshot({ path: join(OUT, "02-chart-hover.png") });

    const modelBadge = window.locator(".new-thread__composer .model-selector__badge").first();
    await modelBadge.click();
    const dropdown = window.locator(".model-selector__dropdown");
    await expect(dropdown).toBeVisible();
    await window.waitForTimeout(300);
    const box = await dropdown.boundingBox();
    report.dropdown = box;
    report.viewport = window.viewportSize();
    report.dropdownBelow = await dropdown.evaluate((el) =>
      el.classList.contains("model-selector__dropdown--below"),
    );
    report.dropdownHasSlider = (await dropdown.locator(".prism-reasoning").count()) > 0;
    report.canvasScroll = await window.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>(".canvas, .new-thread")].map((el) => ({
        cls: el.className,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      })),
    );
    await window.screenshot({ path: join(OUT, "03-model-dropdown.png") });

    await dropdown.getByRole("button", { name: /beta-sonnet/ }).click();
    await window.waitForTimeout(200);
    report.focusAfterModel = await window.evaluate(
      () => document.activeElement?.getAttribute("data-testid") ?? document.activeElement?.tagName,
    );
    await window.keyboard.type("typed right away");
    report.promptValue = await window.getByTestId("new-thread-composer").inputValue();

    const thinkingBadge = window.locator(".new-thread__composer .model-selector__badge").nth(1);
    await thinkingBadge.click();
    await window.waitForTimeout(300);
    await window.screenshot({ path: join(OUT, "04-thinking-dropdown.png") });
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await harness.close();
  }
});
