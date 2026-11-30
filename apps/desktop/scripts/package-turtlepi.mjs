import { execFileSync } from "node:child_process";
import { existsSync, renameSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptDir, "..");
const repoDir = path.resolve(desktopDir, "..", "..");
const outputDir = path.join(desktopDir, "release-turtlepi");
const builtApp = path.join(outputDir, "mac-arm64", "TurtlePi.app");
const installedApp = path.join(os.homedir(), "Applications", "TurtlePi.app");
const electronDist = path.join(repoDir, "node_modules", "electron", "dist");
const localBinDir = path.join(repoDir, "node_modules", ".bin");
const pnpmBin = existsSync(path.join(localBinDir, "pnpm"))
  ? path.join(localBinDir, "pnpm")
  : "pnpm";
const shouldInstall = process.argv.includes("--install");

const env = {
  ...process.env,
  PATH: `${localBinDir}${path.delimiter}${process.env.PATH ?? ""}`,
  CSC_IDENTITY_AUTO_DISCOVERY: "false",
};

function run(cmd, args, cwd = desktopDir) {
  execFileSync(cmd, args, { cwd, env, stdio: "inherit" });
}

function isTurtlePiRunning() {
  const output = execFileSync("ps", ["-axo", "comm="], { encoding: "utf8" });
  return output.includes("/TurtlePi.app/Contents/");
}

run(pnpmBin, ["run", "build"]);
run(pnpmBin, [
  "exec",
  "electron-builder",
  "--mac",
  "--dir",
  "--arm64",
  "--publish",
  "never",
  "-c.productName=TurtlePi",
  "-c.appId=local.pi-gui.addtochat",
  "-c.mac.identity=-",
  "-c.mac.notarize=false",
  `-c.directories.output=${outputDir}`,
  `-c.electronDist=${electronDist}`,
]);

run("codesign", ["--verify", "--deep", "--strict", builtApp]);
console.log(`Built and verified: ${builtApp}`);

if (!shouldInstall) {
  process.exit(0);
}

if (isTurtlePiRunning()) {
  console.error("TurtlePi.app is currently running. Quit TurtlePi before running with --install.");
  process.exit(1);
}

const backupApp = `${installedApp}.bak-${Date.now()}`;
const hadInstalled = existsSync(installedApp);
if (hadInstalled) {
  renameSync(installedApp, backupApp);
}

try {
  renameSync(builtApp, installedApp);
  run("codesign", ["--verify", "--deep", "--strict", installedApp]);
  if (hadInstalled) {
    rmSync(backupApp, { recursive: true, force: true });
  }
  console.log(`Installed: ${installedApp}`);
} catch (error) {
  if (!existsSync(installedApp) && hadInstalled && existsSync(backupApp)) {
    renameSync(backupApp, installedApp);
  }
  throw error;
}
