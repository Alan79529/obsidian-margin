import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_TARGET_DIR = "D:\\notes\\learning\\.obsidian\\plugins\\lectio";
const ARTIFACTS = ["main.js", "manifest.json", "styles.css"];

function resolveTargetDir() {
  const override = process.env.LECTIO_VAULT_PLUGIN_DIR;
  if (override === undefined) {
    return DEFAULT_TARGET_DIR;
  }
  const trimmed = override.trim();
  if (!trimmed) {
    console.error("ERROR: LECTIO_VAULT_PLUGIN_DIR is set but empty.");
    process.exit(1);
  }
  return path.resolve(trimmed);
}

function main() {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const targetDir = resolveTargetDir();

  const missing = ARTIFACTS.filter((file) => !existsSync(path.join(repoRoot, file)));
  if (missing.length > 0) {
    if (missing.includes("main.js")) {
      console.error("ERROR: main.js has not been built yet. Run `npm run build` first.");
    }
    console.error(`ERROR: Missing required plugin artifact(s): ${missing.join(", ")}`);
    process.exit(1);
  }

  mkdirSync(targetDir, { recursive: true });
  for (const file of ARTIFACTS) {
    copyFileSync(path.join(repoRoot, file), path.join(targetDir, file));
  }

  console.log(`deploy:local copied [${ARTIFACTS.join(", ")}] -> ${targetDir}`);
}

main();
