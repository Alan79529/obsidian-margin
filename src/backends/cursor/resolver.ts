import { existsSync as fsExistsSync, readdirSync as fsReaddirSync, readFileSync as fsReadFileSync, statSync } from "node:fs";
import path from "node:path";

export const CURSOR_VERSION_DIR_REGEX = /^\d{4}\.\d{1,2}\.\d{1,2}(-\d{2}-\d{2}-\d{2})?-[a-f0-9]+$/;

const TIMESTAMPED_VERSION_DIR_REGEX =
  /^\d{4}\.\d{1,2}\.\d{1,2}-(\d{2})-(\d{2})-(\d{2})-[a-f0-9]+$/;

const QUOTED_CMD_INVOKE_REGEX = /"([^"]*(?:cursor-)?agent\.cmd)"/gi;
const UNQUOTED_CMD_INVOKE_REGEX = /(?:^|[\s=])((?:[A-Za-z]:)?[^\s"]*(?:cursor-)?agent\.cmd)/gi;

export interface ParsedCursorVersion {
  dateKey: number;
  timeKey: number;
  name: string;
}

export type CursorLaunchResolution =
  | {
      kind: "direct";
      command: string;
      prefixArgs: [string];
      rootDir: string;
      version?: string;
    }
  | {
      kind: "fallback";
      command: string;
      prefixArgs: [];
    };

export interface CursorResolverDeps {
  existsSync?: (p: string) => boolean;
  readdirSync?: (p: string) => string[];
  readFileSync?: (p: string, enc: "utf8") => string;
  isDirectory?: (p: string) => boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export interface ResolveCursorLaunchOptions {
  cursorAgentRoot?: string;
  cliPath?: string;
  deps?: CursorResolverDeps;
}

interface ResolvedDeps {
  existsSync: (p: string) => boolean;
  readdirSync: (p: string) => string[];
  readFileSync: (p: string, enc: "utf8") => string;
  isDirectory: (p: string) => boolean;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
}

function defaultIsDirectory(targetPath: string): boolean {
  try {
    return statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function resolveDeps(deps?: CursorResolverDeps): ResolvedDeps {
  return {
    existsSync: deps?.existsSync ?? fsExistsSync,
    readdirSync: deps?.readdirSync ?? ((targetPath: string) => fsReaddirSync(targetPath)),
    readFileSync: deps?.readFileSync ?? ((targetPath: string, enc: "utf8") => fsReadFileSync(targetPath, enc)),
    isDirectory: deps?.isDirectory ?? defaultIsDirectory,
    env: deps?.env ?? process.env,
    platform: deps?.platform ?? process.platform,
  };
}

function pathFor(platform: NodeJS.Platform): path.PlatformPath {
  return platform === "win32" ? path.win32 : path.posix;
}

function trimToUndefined(value: string | undefined): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readEnvPath(env: NodeJS.ProcessEnv): string {
  return env.PATH ?? env.Path ?? env.path ?? "";
}

function splitPathEnv(pathValue: string, platform: NodeJS.Platform): string[] {
  const separator = platform === "win32" ? ";" : ":";
  return pathValue
    .split(separator)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter((entry) => entry.length > 0);
}

function normalizeRootKey(root: string, platform: NodeJS.Platform): string {
  const normalized = pathFor(platform).normalize(root);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

function pushUniqueRoot(
  roots: string[],
  seen: Set<string>,
  root: string,
  platform: NodeJS.Platform,
): void {
  const trimmed = root.trim();
  if (trimmed.length === 0) {
    return;
  }
  const key = normalizeRootKey(trimmed, platform);
  if (seen.has(key)) {
    return;
  }
  seen.add(key);
  roots.push(pathFor(platform).normalize(trimmed));
}

/**
 * Parse a Cursor CLI version directory name using the launcher regex and date key.
 */
export function parseCursorVersionDir(name: string): ParsedCursorVersion | null {
  if (!CURSOR_VERSION_DIR_REGEX.test(name)) {
    return null;
  }

  const datePart = name.split("-")[0] ?? "";
  const parts = datePart.split(".");
  if (parts.length !== 3) {
    return null;
  }

  const year = parts[0] ?? "";
  const month = (parts[1] ?? "").padStart(2, "0");
  const day = (parts[2] ?? "").padStart(2, "0");
  const dateKey = Number.parseInt(`${year}${month}${day}`, 10);
  if (!Number.isFinite(dateKey)) {
    return null;
  }

  const timestampMatch = TIMESTAMPED_VERSION_DIR_REGEX.exec(name);
  const timeKey = timestampMatch
    ? Number.parseInt(`${timestampMatch[1]}${timestampMatch[2]}${timestampMatch[3]}`, 10)
    : -1;

  return { dateKey, timeKey, name };
}

/**
 * Sort parsed Cursor version directories newest-first.
 */
export function compareCursorVersionsDesc(a: ParsedCursorVersion, b: ParsedCursorVersion): number {
  if (a.dateKey !== b.dateKey) {
    return b.dateKey - a.dateKey;
  }
  if (a.timeKey !== b.timeKey) {
    return b.timeKey - a.timeKey;
  }
  return b.name.localeCompare(a.name);
}

function extractCmdInvocations(cmdText: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();

  const push = (raw: string): void => {
    const cleaned = raw.trim().replace(/^"(.*)"$/, "$1");
    if (cleaned.length === 0) {
      return;
    }
    const key = cleaned.toLowerCase();
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    found.push(cleaned);
  };

  for (const match of cmdText.matchAll(QUOTED_CMD_INVOKE_REGEX)) {
    if (match[1]) {
      push(match[1]);
    }
  }
  for (const match of cmdText.matchAll(UNQUOTED_CMD_INVOKE_REGEX)) {
    if (match[1]) {
      push(match[1]);
    }
  }

  return found;
}

function resolveHopTarget(
  wrapperPath: string,
  invokedPath: string,
  platformPath: path.PlatformPath,
): string {
  const wrapperDir = platformPath.dirname(wrapperPath);
  const expanded = invokedPath.replace(/^%~dp0/i, () => `${wrapperDir}${platformPath.sep}`);
  if (platformPath.isAbsolute(expanded)) {
    return platformPath.normalize(expanded);
  }
  return platformPath.normalize(platformPath.join(wrapperDir, expanded));
}

function samePath(left: string, right: string, platform: NodeJS.Platform): boolean {
  return normalizeRootKey(left, platform) === normalizeRootKey(right, platform);
}

function canonicalizeCandidateRoot(root: string, platformPath: path.PlatformPath): string {
  const versionName = platformPath.basename(root);
  const versionsDir = platformPath.dirname(root);
  if (
    CURSOR_VERSION_DIR_REGEX.test(versionName) &&
    platformPath.basename(versionsDir).toLowerCase() === "versions"
  ) {
    return platformPath.dirname(versionsDir);
  }
  return root;
}

function discoverPathRoots(deps: ResolvedDeps, platformPath: path.PlatformPath): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  const cmdNames =
    deps.platform === "win32" ? ["cursor-agent.cmd", "agent.cmd"] : ["cursor-agent.cmd", "agent.cmd", "cursor-agent", "agent"];

  for (const dir of splitPathEnv(readEnvPath(deps.env), deps.platform)) {
    for (const cmdName of cmdNames) {
      const wrapperPath = platformPath.join(dir, cmdName);
      if (!deps.existsSync(wrapperPath)) {
        continue;
      }

      let hopParent: string | undefined;
      if (cmdName.endsWith(".cmd")) {
        try {
          const cmdText = deps.readFileSync(wrapperPath, "utf8");
          for (const invoked of extractCmdInvocations(cmdText)) {
            const targetPath = resolveHopTarget(wrapperPath, invoked, platformPath);
            if (samePath(targetPath, wrapperPath, deps.platform)) {
              continue;
            }
            hopParent = platformPath.dirname(targetPath);
            break;
          }
        } catch {
          hopParent = undefined;
        }
      }

      if (hopParent) {
        pushUniqueRoot(roots, seen, canonicalizeCandidateRoot(hopParent, platformPath), deps.platform);
      }
      pushUniqueRoot(
        roots,
        seen,
        canonicalizeCandidateRoot(platformPath.dirname(wrapperPath), platformPath),
        deps.platform,
      );
    }
  }

  return roots;
}

function collectCandidateRoots(
  options: ResolveCursorLaunchOptions,
  deps: ResolvedDeps,
  platformPath: path.PlatformPath,
): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();

  const explicitRoot = trimToUndefined(options.cursorAgentRoot);
  if (explicitRoot) {
    pushUniqueRoot(roots, seen, explicitRoot, deps.platform);
  }

  for (const discovered of discoverPathRoots(deps, platformPath)) {
    pushUniqueRoot(roots, seen, discovered, deps.platform);
  }

  const localAppData = trimToUndefined(deps.env.LOCALAPPDATA);
  if (localAppData) {
    pushUniqueRoot(roots, seen, platformPath.join(localAppData, "cursor-agent"), deps.platform);
  }

  return roots;
}

function tryDirectPair(
  root: string,
  deps: ResolvedDeps,
  platformPath: path.PlatformPath,
): CursorLaunchResolution | null {
  const nodeExe = platformPath.join(root, "node.exe");
  const indexJs = platformPath.join(root, "index.js");
  if (deps.existsSync(nodeExe) && deps.existsSync(indexJs)) {
    return {
      kind: "direct",
      command: nodeExe,
      prefixArgs: [indexJs],
      rootDir: root,
    };
  }
  return null;
}

function tryVersionedPair(
  root: string,
  deps: ResolvedDeps,
  platformPath: path.PlatformPath,
): CursorLaunchResolution | null {
  const versionsDir = platformPath.join(root, "versions");
  if (!deps.existsSync(versionsDir) || !deps.isDirectory(versionsDir)) {
    return null;
  }

  let names: string[];
  try {
    names = deps.readdirSync(versionsDir);
  } catch {
    return null;
  }

  const parsed = names
    .map((name) => parseCursorVersionDir(name))
    .filter((entry): entry is ParsedCursorVersion => entry !== null)
    .filter((entry) => deps.isDirectory(platformPath.join(versionsDir, entry.name)))
    .sort(compareCursorVersionsDesc);

  for (const version of parsed) {
    const versionDir = platformPath.join(versionsDir, version.name);
    const nodeExe = platformPath.join(versionDir, "node.exe");
    const indexJs = platformPath.join(versionDir, "index.js");
    if (deps.existsSync(nodeExe) && deps.existsSync(indexJs)) {
      return {
        kind: "direct",
        command: nodeExe,
        prefixArgs: [indexJs],
        rootDir: root,
        version: version.name,
      };
    }
  }

  return null;
}

function pathHasCommand(commandName: string, deps: ResolvedDeps, platformPath: path.PlatformPath): boolean {
  for (const dir of splitPathEnv(readEnvPath(deps.env), deps.platform)) {
    if (deps.existsSync(platformPath.join(dir, commandName))) {
      return true;
    }
  }
  return false;
}

function resolveFallbackCommand(
  options: ResolveCursorLaunchOptions,
  deps: ResolvedDeps,
  platformPath: path.PlatformPath,
): string {
  const cliPath = trimToUndefined(options.cliPath);
  if (cliPath) {
    return cliPath;
  }
  if (pathHasCommand("agent.exe", deps, platformPath) || pathHasCommand("agent", deps, platformPath)) {
    return "agent";
  }
  if (pathHasCommand("agent.cmd", deps, platformPath)) {
    return "agent.cmd";
  }
  return "agent";
}

/**
 * Resolve a direct `node.exe` + `index.js` launch, or fall back to the CLI wrapper.
 */
export function resolveCursorLaunch(options: ResolveCursorLaunchOptions = {}): CursorLaunchResolution {
  const deps = resolveDeps(options.deps);
  const platformPath = pathFor(deps.platform);

  for (const root of collectCandidateRoots(options, deps, platformPath)) {
    const scriptDir = tryDirectPair(root, deps, platformPath);
    if (scriptDir) {
      return scriptDir;
    }
    const versioned = tryVersionedPair(root, deps, platformPath);
    if (versioned) {
      return versioned;
    }
  }

  return {
    kind: "fallback",
    command: resolveFallbackCommand(options, deps, platformPath),
    prefixArgs: [],
  };
}
