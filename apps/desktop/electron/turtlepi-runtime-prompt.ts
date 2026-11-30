import os from "node:os";
import path from "node:path";

export interface TurtlePiRuntimePromptOptions {
  readonly appName: string;
  readonly userDataDir: string;
  readonly sourceDir: string;
  readonly isDev: boolean;
}

// 打包后 app.getAppPath() 指向 app.asar，无法反推源码目录，因此按约定位置兜底，可用 TURTLEPI_SOURCE_DIR 覆盖。
export const DEFAULT_TURTLEPI_SOURCE_DIR = path.join(os.homedir(), "personal", "pi-gui");

export function buildTurtlePiRuntimePrompt(options: TurtlePiRuntimePromptOptions): string {
  const mode = options.isDev ? "dev (electron-vite)" : "packaged (~/Applications/TurtlePi.app)";
  return [
    "<turtlepi_runtime>",
    `You are running inside ${options.appName}, a locally built personal fork of pi-gui (Uni1TurtleKnight/pi-gui, upstream minghinmatthewlam/pi-gui).`,
    `Runtime mode: ${mode}. User data directory: ${options.userDataDir}.`,
    `Local source repository: ${options.sourceDir}.`,
    "Both this desktop GUI and Pi's capabilities are modifiable and extensible locally:",
    `- Desktop GUI (Electron main/preload, React 19 UI, CSS themes/effects, shortcuts, panels): ${options.sourceDir}/apps/desktop/ (electron/ and src/).`,
    `- Pi integration & extensibility: SDK driver (${options.sourceDir}/packages/pi-sdk-driver/), desktop extension views via @pi-gui/extension-ui (${options.sourceDir}/packages/extension-ui/), built-in desktop extensions (${options.sourceDir}/apps/desktop/electron/), and user Pi extensions/skills (~/.pi/agent/).`,
    `- Local dev: cd ${options.sourceDir} && ./node_modules/.bin/pnpm dev`,
    `- Local package: cd ${options.sourceDir} && ./node_modules/.bin/pnpm run package:turtlepi (add -- --install after quitting ${options.appName} to replace ~/Applications/${options.appName}.app).`,
    "When the user asks to customize the GUI, add visual effects/panels/shortcuts, or extend Pi's tools and workflows, treat this app as modifiable: prefer a Pi extension or desktop view when sufficient, or edit the local source repository directly when native GUI or runtime changes are needed.",
    "</turtlepi_runtime>",
  ].join("\n");
}
