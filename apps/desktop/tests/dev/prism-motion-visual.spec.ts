import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  HABITAT_LIGHT,
  HABITAT_PALETTE,
  HABITAT_SPRITES,
  type HabitatMode,
} from "../../src/features/prism/prism-habitat";
import {
  createNamedThread,
  openNewThread,
  scrollTimelineAwayFromBottom,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
} from "../helpers/electron-app";

/*
 * Prism 动效目视验收：真实 pi 循环 + 慢速流式的脚本模型，按时间点截图。
 * 只在本地手动运行：PRISM_VISUAL_OUT=/tmp/prism-visual pnpm exec playwright test ...
 */

const OUT = process.env.PRISM_VISUAL_OUT ?? "/tmp/prism-visual";
const LONG_TEXT =
  "Prism motion check. This reply streams slowly so the composer aura, the ink fade-in and the pets have time to show.\n\n" +
  "- First bullet arrives a bit later\n- Second bullet follows\n\n```ts\nconst answer = 42;\nconsole.log(answer);\n```\n\nDone streaming now.";

async function startSlowServer() {
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString()));
    request.on("end", () => {
      const payload = JSON.parse(body) as { messages?: { role: string; content: unknown }[] };
      const last = JSON.stringify(payload.messages?.at(-1)?.content ?? "");
      if (last.includes("FAIL")) {
        response.writeHead(400, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "scripted failure" } }));
        return;
      }
      const tools = JSON.stringify(payload).includes('"tools"');
      const text = !tools
        ? "Title"
        : last.includes("LONG")
          ? Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1} of a long reply.`).join("\n\n")
          : LONG_TEXT;
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (delta: unknown, finish: string | null) =>
        response.write(
          `data: ${JSON.stringify({ id: "s", object: "chat.completion.chunk", model: "scripted", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
        );
      const pieces = tools ? (text.match(/.{1,6}/gs) ?? []) : [text];
      const delayMs = Number(process.env.PRISM_VISUAL_DELAY_MS ?? 90);
      let index = 0;
      const tick = () => {
        if (index < pieces.length) {
          send({ role: "assistant", content: pieces[index++] }, null);
          setTimeout(tick, delayMs);
          return;
        }
        send({}, "stop");
        response.end("data: [DONE]\n\n");
      };
      tick();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function shot(window: Page, name: string, selector = ".composer") {
  await mkdir(OUT, { recursive: true });
  const target = window.locator(selector).last();
  const box = await target.boundingBox();
  if (!box) throw new Error(`no box for ${selector}`);
  await window.screenshot({
    path: join(OUT, `${name}.png`),
    clip: {
      x: 0,
      y: Math.max(0, box.y - 70),
      width: box.x + box.width + 40,
      height: box.height + 110,
    },
  });
}

async function launchPrism() {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("prism-visual");
  const server = await startSlowServer();
  await seedAgentDir(agentDir, {
    withOpenAiAuth: false,
    withDefaultModel: false,
    enabledModels: ["scripted-test/scripted"],
  });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "scripted-test",
      defaultModel: "scripted",
      enabledModels: ["scripted-test/scripted"],
    }),
  );
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "scripted-test": {
          baseUrl: server.baseUrl,
          api: "openai-completions",
          apiKey: "unused",
          models: [{ id: "scripted" }],
        },
      },
    }),
  );
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspace],
    scrubProviderEnv: true,
    testMode: "background",
  });
  const window = await harness.firstWindow();
  await window.setViewportSize({ width: 1280, height: 820 });
  await window.evaluate(async (mode) => {
    // 回调在渲染进程执行，globalThis 才是页面的 window。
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
  return {
    window,
    close: async () => {
      await harness.close();
      await server.close();
    },
  };
}

test("prism one-shot motions: liftoff, queued, lens, sonar", async () => {
  test.setTimeout(180_000);
  const { window, close } = await launchPrism();
  const report: Record<string, unknown> = {};
  try {
    await openNewThread(window);
    await window.getByLabel("New thread prompt").fill("Show me the prism motion");
    const ringSeen = window.evaluate(async () => {
      const end = performance.now() + 4000;
      while (performance.now() < end) {
        const ring = document.querySelector(".prism-liftoff-ring");
        const surface = document.querySelector('[data-testid="composer-surface"]');
        if (ring || surface?.getAnimations().length) {
          return {
            ring: Boolean(ring),
            surfaceAnimations: surface?.getAnimations().length ?? 0,
          };
        }
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      return null;
    });
    await window.getByRole("button", { name: "Start thread" }).click();
    await window.waitForTimeout(90);
    await shot(window, "10-liftoff", '[data-testid="composer-surface"]');
    report.liftoff = await ringSeen;
    await expect(window.locator("[data-prism-liftoff]")).toHaveCount(1, { timeout: 15_000 });
    report.bubbleAnimation = await window
      .locator("[data-prism-liftoff] .timeline-item__bubble")
      .evaluate((element) => getComputedStyle(element).animationName);

    const composer = window.getByTestId("composer");
    report.phaseBeforeQueue = await window.locator(".prism-glow").last().getAttribute("data-phase");
    await composer.fill("Queued follow-up");
    await composer.press("Enter");
    await window.waitForTimeout(300);
    report.queuedCount = await window.locator(".queued-composer-message").count();
    await shot(window, "11a-after-enter", ".main, .composer");
    const queued = window.locator(".queued-composer-message").first();
    if (await queued.isVisible({ timeout: 3000 }).catch(() => false)) {
      report.queuedAnimation = await queued.evaluate(
        (element) => getComputedStyle(element).animationName,
      );
      await shot(window, "11-queued");
    } else {
      report.queuedAnimation = "queue not shown";
    }
    await expect(window.getByTestId("transcript")).toContainText("Done streaming now.", {
      timeout: 60_000,
    });
    await expect(window.locator(".prism-glow").last()).toHaveAttribute("data-phase", "idle", {
      timeout: 60_000,
    });

    await window.locator(".model-selector__badge").first().click();
    const dropdown = window.locator(".model-selector__dropdown").first();
    await expect(dropdown).toBeVisible();
    await window.waitForTimeout(60);
    report.lens = await dropdown.evaluate((element) => ({
      name: getComputedStyle(element).animationName,
      origin: (element as HTMLElement).style.transformOrigin,
    }));
    await shot(window, "12-lens");
    await window.keyboard.press("Escape");

    await composer.fill("Send a LONG answer");
    await composer.press("Enter");
    await expect(window.getByTestId("transcript")).toContainText("Paragraph 40", {
      timeout: 30_000,
    });
    await expect(window.locator(".prism-glow").last()).toHaveAttribute("data-phase", "idle", {
      timeout: 30_000,
    });
    await scrollTimelineAwayFromBottom(window, 900);
    await window.getByTestId("timeline-scroll-to-bottom").click();
    await expect(window.locator(".timeline__virtual-row[data-prism-sonar]")).toHaveCount(1, {
      timeout: 2000,
    });
    await window.waitForTimeout(120);
    await shot(window, "13-sonar", ".timeline-pane");
    report.sonar = true;
  } finally {
    await mkdir(OUT, { recursive: true });
    await writeFile(join(OUT, "one-shot.json"), JSON.stringify(report, null, 2));
    await close();
  }
});

test("prism habitat props contact sheet", async () => {
  test.setTimeout(120_000);
  const { window, close } = await launchPrism();
  try {
    await createNamedThread(window, "Habitat sheet");
    const modes = Object.keys(HABITAT_SPRITES) as HabitatMode[];
    const sheet = modes.map((mode) => ({
      mode,
      light: HABITAT_LIGHT[mode] ?? null,
      svg: spriteSvg(HABITAT_SPRITES[mode]),
    }));
    await window.evaluate((items) => {
      const root = document.createElement("div");
      root.id = "habitat-sheet";
      root.style.cssText =
        "position:fixed;left:0;top:0;z-index:99999;display:flex;gap:6px;padding:30px 20px 10px;background:#15161d;";
      for (const item of items) {
        const cell = document.createElement("div");
        cell.style.cssText = "position:relative;width:96px;height:96px;";
        const pets = document.createElement("div");
        pets.className = "prism-pets";
        pets.dataset.mood = "idle";
        pets.style.cssText = "position:absolute;top:76px;right:36px;";
        const button = document.createElement("button");
        button.className = "prism-pet prism-pet--habitat";
        button.dataset.habitatMode = item.mode;
        if (item.light) button.dataset.habitatLight = item.light;
        button.style.cssText = "bottom:0;";
        const body = document.createElement("span");
        body.className = "prism-pet__body";
        body.innerHTML = item.svg;
        button.append(body);
        pets.append(button);
        cell.append(pets);
        const label = document.createElement("div");
        label.textContent = item.mode;
        label.style.cssText =
          "position:absolute;bottom:0;left:0;right:0;text-align:center;font:11px sans-serif;color:#9aa;";
        cell.append(label);
        root.append(cell);
      }
      document.body.append(root);
    }, sheet);
    await window.waitForTimeout(600);
    await mkdir(OUT, { recursive: true });
    await writeFile(
      join(OUT, "sheet-boxes.json"),
      JSON.stringify(
        await window.evaluate(() =>
          [...document.querySelectorAll("#habitat-sheet .prism-pet")].map((el) => {
            const r = el.getBoundingClientRect();
            const cs = getComputedStyle(el.parentElement!);
            return [
              Math.round(r.left),
              Math.round(r.top),
              Math.round(r.height),
              cs.top,
              cs.position,
            ];
          }),
        ),
      ),
    );
    await window.screenshot({
      path: join(OUT, "30-habitat-sheet.png"),
      clip: { x: 0, y: 60, width: 1060, height: 90 },
    });
  } finally {
    await close();
  }
});

function spriteSvg(rows: readonly string[]): string {
  const px = 3;
  const rects = rows.flatMap((row, y) =>
    [...row].flatMap((char, x) =>
      HABITAT_PALETTE[char]
        ? [`<rect x="${x}" y="${y}" width="1.02" height="1.02" fill="${HABITAT_PALETTE[char]}"/>`]
        : [],
    ),
  );
  return `<svg style="display:block;width:${8 * px}px;height:${rows.length * px}px" viewBox="0 0 8 ${rows.length}" shape-rendering="crispEdges">${rects.join("")}</svg>`;
}

test("prism sidebar motions: glide, run done", async () => {
  test.setTimeout(180_000);
  const { window, close } = await launchPrism();
  const report: Record<string, unknown> = {};
  try {
    await createNamedThread(window, "Alpha thread");
    await createNamedThread(window, "Bravo thread");
    await createNamedThread(window, "Charlie thread");
    await window.waitForTimeout(400);
    const glideSeen = window.evaluate(async () => {
      const end = performance.now() + 3000;
      while (performance.now() < end) {
        const row = document.querySelector<HTMLElement>(".session-row[data-prism-glide]");
        if (row) {
          return {
            from: row.style.getPropertyValue("--prism-glide-from"),
            before: getComputedStyle(row, "::before").animationName,
          };
        }
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      return null;
    });
    await window.locator(".session-row", { hasText: "Alpha thread" }).click();
    await window.waitForTimeout(80);
    await shot(window, "20-glide", ".sidebar");
    report.glide = await glideSeen;
    report.hop = await window.locator(".prism-pets").last().getAttribute("data-hop");
    await window.waitForTimeout(200);
    await shot(window, "22-hop-dive");
    await window.waitForTimeout(250);
    await shot(window, "23-hop-pop");
    await window.waitForTimeout(900);
    await shot(window, "24-settled");

    const doneSeen = window.evaluate(async () => {
      const end = performance.now() + 30_000;
      while (performance.now() < end) {
        if (document.querySelector(".session-row[data-prism-run-done]")) return true;
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      return false;
    });
    const composer = window.getByTestId("composer");
    await composer.fill("Show me the prism motion");
    await composer.press("Enter");
    report.runDone = await doneSeen;
    await shot(window, "21-run-done", ".sidebar");
  } finally {
    await mkdir(OUT, { recursive: true });
    await writeFile(join(OUT, "sidebar.json"), JSON.stringify(report, null, 2));
    await close();
  }
});

test("prism motion visual walkthrough", async () => {
  test.setTimeout(180_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("prism-visual");
  const server = await startSlowServer();
  await seedAgentDir(agentDir, {
    withOpenAiAuth: false,
    withDefaultModel: false,
    enabledModels: ["scripted-test/scripted"],
  });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "scripted-test",
      defaultModel: "scripted",
      enabledModels: ["scripted-test/scripted"],
    }),
  );
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "scripted-test": {
          baseUrl: server.baseUrl,
          api: "openai-completions",
          apiKey: "unused",
          models: [{ id: "scripted" }],
        },
      },
    }),
  );
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspace],
    scrubProviderEnv: true,
    testMode: "background",
  });
  const phases: string[] = [];
  try {
    const window = await harness.firstWindow();
    await window.setViewportSize({ width: 1280, height: 820 });
    await window.evaluate(async (mode) => {
      // 回调在渲染进程执行，globalThis 才是页面的 window。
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
    await createNamedThread(window, "Prism visual");
    await window.waitForTimeout(600);
    await shot(window, "01-idle");

    const recordPhases = window.evaluate(async () => {
      const seen: string[] = [];
      const end = performance.now() + 20_000;
      while (performance.now() < end) {
        const phase = document.querySelector(".prism-glow")?.getAttribute("data-phase") ?? "none";
        if (seen.at(-1) !== phase) seen.push(phase);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return seen;
    });
    const composer = window.getByTestId("composer");
    await composer.fill("Show me the prism motion");
    await composer.press("Enter");
    await window.waitForTimeout(250);
    await shot(window, "02-start");
    await window.waitForTimeout(1600);
    await shot(window, "03-running");
    await shot(window, "03b-stream", ".timeline-pane");
    const ink = await window.evaluate(async () => {
      const samples: { names: string[]; ranges: number; streaming: boolean; tip: string }[] = [];
      for (let index = 0; index < 8; index += 1) {
        const names = [...CSS.highlights.keys()];
        const ranges = names.reduce((sum, name) => sum + (CSS.highlights.get(name)?.size ?? 0), 0);
        const article = document.querySelector("[data-prism-streaming]");
        const tip = article
          ? getComputedStyle(
              article.querySelector(".message__content > :last-child") ?? article,
              "::after",
            ).animationName
          : "none";
        samples.push({ names, ranges, streaming: Boolean(article), tip });
        await new Promise((resolve) => setTimeout(resolve, 70));
      }
      return samples;
    });
    await mkdir(OUT, { recursive: true });
    await writeFile(join(OUT, "ink.json"), JSON.stringify(ink, null, 2));
    await expect(window.getByTestId("transcript")).toContainText("Done streaming now.", {
      timeout: 60_000,
    });
    await window.waitForTimeout(120);
    await shot(window, "04-complete");
    await window.waitForTimeout(2000);
    await shot(window, "05-settled");
    // 边框彗星：把动画停在 8 个相位上逐帧截图，供外部脚本沿整圈周长检查亮度台阶。
    const composerBox = await window.locator(".composer__surface").last().boundingBox();
    // 彗星必须真的在走：两次读到的 dashoffset 不能相同（关键帧两端单位不一致时会静止）。
    const cometOffsets = await window.evaluate(async () => {
      const rect = document.querySelectorAll(".prism-border__comet")[5] as SVGRectElement;
      const first = getComputedStyle(rect).strokeDashoffset;
      await new Promise((resolve) => setTimeout(resolve, 700));
      return [first, getComputedStyle(rect).strokeDashoffset];
    });
    expect(cometOffsets[0]).not.toBe(cometOffsets[1]);
    const cometPeriodMs = 9000;
    for (let step = 0; step < 8; step += 1) {
      await window.evaluate(
        ({ at }) => {
          for (const animation of document.getAnimations()) {
            if ((animation as CSSAnimation).animationName === "prism-comet") {
              animation.pause();
              animation.currentTime = at;
            }
          }
        },
        { at: (cometPeriodMs / 8) * step },
      );
      await window.waitForTimeout(80);
      await window.screenshot({
        path: join(OUT, `border-${step}.png`),
        clip: {
          x: composerBox!.x - 8,
          y: composerBox!.y - 8,
          width: composerBox!.width + 16,
          height: composerBox!.height + 16,
        },
      });
    }
    await window.evaluate(() => {
      for (const animation of document.getAnimations()) {
        if ((animation as CSSAnimation).animationName === "prism-comet") animation.play();
      }
    });
    const habitatBefore = await window
      .locator(".prism-pet--habitat")
      .last()
      .getAttribute("data-habitat-mode");
    await window.locator(".prism-pet--habitat").last().click();
    const habitatAfter = await window
      .locator(".prism-pet--habitat")
      .last()
      .getAttribute("data-habitat-mode");
    await writeFile(
      join(OUT, "habitat-click.json"),
      JSON.stringify({ habitatBefore, habitatAfter, composerBox }),
    );
    // 停稳后常驻的动画清单：用来确认一次性动效都已收尾，没有遗留的循环。
    const idleAnimations = await window.evaluate(() =>
      document
        .getAnimations()
        .filter((animation) => animation.effect?.getTiming().iterations === Infinity)
        .map((animation) => (animation as CSSAnimation).animationName ?? "waapi"),
    );
    await writeFile(join(OUT, "idle-animations.json"), JSON.stringify(idleAnimations, null, 2));

    await composer.fill("Please FAIL now");
    await composer.press("Enter");
    await expect
      .poll(() => window.locator(".prism-glow").last().getAttribute("data-phase"), {
        timeout: 15_000,
      })
      .toBe("error");
    await window.waitForTimeout(150);
    await shot(window, "06-error");
    phases.push(...(await recordPhases));
    await writeFile(join(OUT, "phases.json"), JSON.stringify(phases));
  } finally {
    await harness.close();
    await server.close();
  }
});
