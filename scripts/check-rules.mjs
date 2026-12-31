import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ALLOWED_CSS_VAR_PREFIXES = [
  "--background-",
  "--text-",
  "--interactive-",
  "--font-",
  "--radius-",
  "--size-",
  "--shadow-",
  "--border-",
  "--divider-",
  "--icon-",
  "--code-",
  "--link-",
  "--mono-",
  "--tag-",
  "--callout-",
  "--input-",
  "--nav-",
  "--tab-",
  "--modal-",
  "--prompt-",
  "--color-",
  "--heading-",
  "--h1-",
  "--h2-",
  "--h3-",
  "--h4-",
  "--h5-",
  "--h6-",
  "--checkbox-",
  "--list-",
  "--blockquote-",
  "--table-",
  "--hr-",
  "--scrollbar-",
];

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs"]);

const TRACKED_DENYLIST = [
  { pattern: /(^|\/)_cursor_/, reason: "temporary _cursor_* file" },
  { pattern: /(^|\/)\.tmp(\/|$)/, reason: "temporary .tmp/ directory file" },
  { pattern: /(^|\/)data\.json$/, reason: "Obsidian local data.json" },
  { pattern: /(^|\/)node_modules(\/|$)/, reason: "node_modules/" },
  { pattern: /(^|\/)\.env(\.(?!example$).+)?$/, reason: ".env secret file" },
  { pattern: /(^|\/)main\.js$/, reason: "build artifact main.js" },
  { pattern: /(^|\/)coverage(\/|$)/, reason: "coverage artifact" },
  { pattern: /(^|\/)dist(\/|$)/, reason: "dist artifact" },
];

const SECRET_PATTERNS = [
  { pattern: /\bsk-[A-Za-z0-9]{20,}/, label: "API key-like sk-* token" },
  { pattern: /\bBearer\s+[A-Za-z0-9._-]{20,}/, label: "Bearer token" },
];

const MAX_FIXTURE_BYTES = 512 * 1024;
const MAX_TRACKED_SCAN_BYTES = 2 * 1024 * 1024;
const ALLOWED_FIXTURE_EXTENSIONS = new Set([".ndjson", ".jsonl", ".sse", ".txt", ".json"]);
const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".pdf",
  ".zip",
  ".woff",
  ".woff2",
]);
const REQUIRED_CI_ORDER = [
  "npm run typecheck",
  "npm run lint",
  "npm run test",
  "npm run build",
];

/**
 * Remove CSS block comments.
 */
export function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

/**
 * Remove JS/TS line and block comments while leaving string literals (and URLs inside them) intact.
 */
export function stripCodeComments(code) {
  let out = "";
  let i = 0;
  let quote = null;

  while (i < code.length) {
    const ch = code[i];
    const next = code[i + 1];

    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < code.length) {
        out += code[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < code.length && code[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < code.length && !(code[i] === "*" && code[i + 1] === "/")) {
        if (code[i] === "\n") {
          out += "\n";
        }
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Validate manifest.json invariants.
 */
export function checkManifestData(manifest) {
  const errors = [];
  if (!manifest || typeof manifest !== "object") {
    return ["manifest.json: expected a JSON object"];
  }
  if (manifest.id !== "lectio") {
    errors.push(`manifest.json: id must be "lectio", got ${JSON.stringify(manifest.id)}`);
  }
  if (manifest.name !== "Lectio") {
    errors.push(`manifest.json: name must be "Lectio", got ${JSON.stringify(manifest.name)}`);
  }
  if (manifest.isDesktopOnly !== true) {
    errors.push("manifest.json: isDesktopOnly must be true");
  }
  for (const field of ["version", "minAppVersion", "description", "author"]) {
    if (typeof manifest[field] !== "string" || manifest[field].trim() === "") {
      errors.push(`manifest.json: ${field} must be a non-empty string`);
    }
  }
  if (manifest.authorUrl !== "https://github.com/Alan79529/obsidian-margin") {
    errors.push(
      `manifest.json: authorUrl must be "https://github.com/Alan79529/obsidian-margin", got ${JSON.stringify(manifest.authorUrl)}`,
    );
  }
  return errors;
}

/**
 * Validate versions.json matches manifest.json.
 */
export function checkVersionsData(versions, manifest) {
  if (!versions || typeof versions !== "object") {
    return ["versions.json: expected a JSON object"];
  }
  if (!manifest || typeof manifest.version !== "string") {
    return ["versions.json: cannot check without valid manifest.version"];
  }
  if (versions[manifest.version] !== manifest.minAppVersion) {
    return [
      `versions.json: expected "${manifest.version}": "${manifest.minAppVersion}", got ${JSON.stringify(versions[manifest.version])}`,
    ];
  }
  return [];
}

/**
 * Enforce Obsidian CSS-variable-only styling rules on styles.css content.
 */
export function checkStylesContent(css) {
  const errors = [];
  const cleaned = stripCssComments(css);

  const hexMatches = cleaned.match(/#[0-9a-fA-F]{3,8}\b/g);
  if (hexMatches) {
    errors.push(`styles.css: hardcoded hex color(s) forbidden: ${Array.from(new Set(hexMatches)).join(", ")}`);
  }

  const funcMatches = cleaned.match(/\b(?:rgba?|hsla?)\s*\(/gi);
  if (funcMatches) {
    errors.push(
      `styles.css: hardcoded color function(s) forbidden: ${Array.from(new Set(funcMatches)).join(", ")}`,
    );
  }

  const varRegex = /var\(\s*(--[a-zA-Z0-9_-]+)/g;
  const disallowedVars = new Set();
  for (const match of cleaned.matchAll(varRegex)) {
    const varName = match[1];
    if (!ALLOWED_CSS_VAR_PREFIXES.some((prefix) => varName.startsWith(prefix))) {
      disallowedVars.add(varName);
    }
  }
  if (disallowedVars.size > 0) {
    errors.push(
      `styles.css: disallowed non-Obsidian CSS variable(s): ${Array.from(disallowedVars).join(", ")}`,
    );
  }

  return errors;
}

/**
 * Scan raw text content (including comments) for secret-like tokens.
 */
export function checkSecretsInContent(filePath, rawContent) {
  const errors = [];
  for (const { pattern, label } of SECRET_PATTERNS) {
    if (pattern.test(rawContent)) {
      errors.push(`${filePath}: possible hardcoded secret (${label})`);
    }
  }
  return errors;
}

/**
 * Scan source code under src/ for Kora coupling, telemetry, secrets, and auto-download-exec patterns.
 */
export function checkSourceContent(filePath, content) {
  const errors = [];
  const cleaned = stripCodeComments(content);

  if (/\bkora\b/i.test(cleaned)) {
    errors.push(`${filePath}: forbidden Kora reference in v0.1 source`);
  }

  const telemetryMatch = cleaned.match(
    /\b(posthog|sentry|mixpanel|amplitude|gtag|analytics|telemetry|sendBeacon|google-analytics|segment\.io)\b/i,
  );
  if (telemetryMatch) {
    errors.push(`${filePath}: forbidden telemetry/analytics token "${telemetryMatch[1]}"`);
  }

  errors.push(...checkSecretsInContent(filePath, content));

  const downloadExecPatterns = [
    /\b(Invoke-WebRequest|iwr|bitsadmin)\b/i,
    /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash)\b/i,
  ];
  for (const pattern of downloadExecPatterns) {
    if (pattern.test(cleaned)) {
      errors.push(`${filePath}: forbidden download-and-execute pattern matched ${pattern}`);
    }
  }

  return errors;
}

/**
 * Ensure README.md and README_zh-CN.md disclose network access and opt-in vault-external --add-dir read-only access.
 */
export function checkReadmeContent(readmeEn, readmeZh) {
  const errors = [];

  if (!readmeEn.includes("--add-dir")) {
    errors.push("README.md: missing --add-dir disclosure");
  }
  if (!/vault-external|outside the vault/i.test(readmeEn)) {
    errors.push("README.md: missing vault-external disclosure");
  }
  if (!/read-only/i.test(readmeEn)) {
    errors.push("README.md: missing read-only disclosure");
  }
  if (!/network/i.test(readmeEn)) {
    errors.push("README.md: missing network access disclosure");
  }

  if (!readmeZh.includes("--add-dir")) {
    errors.push("README_zh-CN.md: missing --add-dir disclosure");
  }
  if (!readmeZh.includes("仓库外")) {
    errors.push("README_zh-CN.md: missing 仓库外 disclosure");
  }
  if (!readmeZh.includes("只读")) {
    errors.push("README_zh-CN.md: missing 只读 disclosure");
  }
  if (!readmeZh.includes("网络")) {
    errors.push("README_zh-CN.md: missing 网络 disclosure");
  }

  return errors;
}

/**
 * Reject forbidden tracked files (temp specs, artifacts, secrets, node_modules).
 */
export function checkTrackedFileList(files) {
  const errors = [];
  for (const rawFile of files) {
    const file = rawFile.replace(/\\/g, "/").trim();
    if (!file) continue;
    for (const { pattern, reason } of TRACKED_DENYLIST) {
      if (pattern.test(file)) {
        errors.push(`git ls-files: forbidden tracked file "${file}" (${reason})`);
        break;
      }
    }
  }
  return errors;
}

/**
 * Verify CI workflow never invokes deploy:local and runs required gates in order.
 */
export function checkCiWorkflowContent(yaml) {
  const errors = [];
  const activeLines = yaml
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .map((line) => {
      const commentIdx = line.indexOf(" #");
      return commentIdx >= 0 ? line.slice(0, commentIdx) : line;
    });
  const activeText = activeLines.join("\n");

  if (activeText.includes("deploy:local") || activeText.includes("deploy-local.mjs")) {
    errors.push(".github/workflows/ci.yml: CI must never invoke deploy:local");
  }

  if (/\bcontinue-on-error\s*:\s*true\b/i.test(activeText)) {
    errors.push(".github/workflows/ci.yml: continue-on-error: true is forbidden");
  }
  if (/\bif\s*:\s*false\b/i.test(activeText)) {
    errors.push(".github/workflows/ci.yml: if: false step skipping is forbidden");
  }

  let prevIndex = -1;
  for (const gate of REQUIRED_CI_ORDER) {
    const idx = activeText.indexOf(gate);
    if (idx === -1) {
      errors.push(`.github/workflows/ci.yml: missing gate "${gate}"`);
    } else if (idx < prevIndex) {
      errors.push(`.github/workflows/ci.yml: gate "${gate}" is out of required order`);
    } else {
      prevIndex = idx;
    }
    const matchingLine = activeLines.find((line) => line.includes(gate));
    if (matchingLine && /\|\|\s*true\b/.test(matchingLine)) {
      errors.push(`.github/workflows/ci.yml: gate "${gate}" must not swallow failures with || true`);
    }
  }

  return errors;
}

function listFilesRecursive(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(fullPath));
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results;
}

/**
 * Verify Replay Fixtures directory contains no vault dumps, env files, oversized files, or secrets.
 */
export function checkFixturesDir(rootDir) {
  const fixturesDir = path.join(rootDir, "tests", "fixtures");
  if (!existsSync(fixturesDir)) {
    return [];
  }

  const errors = [];
  for (const fullPath of listFilesRecursive(fixturesDir)) {
    const rel = path.relative(rootDir, fullPath).replace(/\\/g, "/");
    const base = path.basename(fullPath);
    if (base === "data.json" || base === ".env" || base.startsWith(".env.")) {
      errors.push(`${rel}: forbidden fixture file`);
      continue;
    }
    const ext = path.extname(fullPath).toLowerCase();
    if (!ALLOWED_FIXTURE_EXTENSIONS.has(ext)) {
      errors.push(`${rel}: disallowed fixture extension "${ext || "(none)"}"`);
      continue;
    }
    const size = statSync(fullPath).size;
    if (size > MAX_FIXTURE_BYTES) {
      errors.push(`${rel}: fixture exceeds ${MAX_FIXTURE_BYTES} bytes (${size})`);
      continue;
    }
    const text = readFileSync(fullPath, "utf8");
    errors.push(...checkSecretsInContent(rel, text));
  }
  return errors;
}

function readJsonIfExists(filePath, label, errors) {
  if (!existsSync(filePath)) {
    errors.push(`${label}: missing file`);
    return null;
  }
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch (err) {
    errors.push(`${label}: invalid JSON (${err instanceof Error ? err.message : String(err)})`);
    return null;
  }
}

/**
 * Run all repository rule checks.
 */
export function runAllChecks(rootDir, options = {}) {
  const errors = [];

  const manifest = readJsonIfExists(path.join(rootDir, "manifest.json"), "manifest.json", errors);
  if (manifest !== null) {
    errors.push(...checkManifestData(manifest));
  }

  const versions = readJsonIfExists(path.join(rootDir, "versions.json"), "versions.json", errors);
  if (versions !== null && manifest !== null) {
    errors.push(...checkVersionsData(versions, manifest));
  }

  const stylesPath = path.join(rootDir, "styles.css");
  if (!existsSync(stylesPath)) {
    errors.push("styles.css: missing file");
  } else {
    errors.push(...checkStylesContent(readFileSync(stylesPath, "utf8")));
  }

  const srcDir = path.join(rootDir, "src");
  if (existsSync(srcDir)) {
    for (const fullPath of listFilesRecursive(srcDir)) {
      if (!SOURCE_EXTENSIONS.has(path.extname(fullPath))) continue;
      const rel = path.relative(rootDir, fullPath).replace(/\\/g, "/");
      errors.push(...checkSourceContent(rel, readFileSync(fullPath, "utf8")));
    }
  }

  const readmeEnPath = path.join(rootDir, "README.md");
  const readmeZhPath = path.join(rootDir, "README_zh-CN.md");
  if (!existsSync(readmeEnPath)) {
    errors.push("README.md: missing file");
  }
  if (!existsSync(readmeZhPath)) {
    errors.push("README_zh-CN.md: missing file");
  }
  if (existsSync(readmeEnPath) && existsSync(readmeZhPath)) {
    errors.push(
      ...checkReadmeContent(readFileSync(readmeEnPath, "utf8"), readFileSync(readmeZhPath, "utf8")),
    );
  }

  let trackedFiles = options.trackedFiles;
  if (!trackedFiles) {
    try {
      const output = execFileSync("git", ["ls-files"], { cwd: rootDir, encoding: "utf8" });
      trackedFiles = output.split(/\r?\n/).filter(Boolean);
    } catch (err) {
      errors.push(
        `git ls-files: failed (${err instanceof Error ? err.message : String(err)})`,
      );
      trackedFiles = [];
    }
  }
  errors.push(...checkTrackedFileList(trackedFiles));

  for (const rawFile of trackedFiles) {
    const rel = rawFile.replace(/\\/g, "/").trim();
    if (!rel) continue;
    const ext = path.extname(rel).toLowerCase();
    if (BINARY_EXTENSIONS.has(ext)) continue;
    const fullPath = path.join(rootDir, rel);
    if (!existsSync(fullPath)) continue;
    const stat = statSync(fullPath);
    if (!stat.isFile() || stat.size > MAX_TRACKED_SCAN_BYTES) continue;
    const text = readFileSync(fullPath, "utf8");
    errors.push(...checkSecretsInContent(rel, text));
  }

  const ciPath = path.join(rootDir, ".github", "workflows", "ci.yml");
  if (!existsSync(ciPath)) {
    errors.push(".github/workflows/ci.yml: missing file");
  } else {
    errors.push(...checkCiWorkflowContent(readFileSync(ciPath, "utf8")));
  }

  errors.push(...checkFixturesDir(rootDir));

  const uniqueErrors = Array.from(new Set(errors));
  return { ok: uniqueErrors.length === 0, errors: uniqueErrors };
}

function main() {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const result = runAllChecks(rootDir);
  if (!result.ok) {
    for (const error of result.errors) {
      console.error(`ERROR: ${error}`);
    }
    process.exit(1);
  }
  console.log("check-rules: OK");
}

const isDirectExecution =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  main();
}
