export const MAX_CLI_PROMPT_LENGTH = 512;

export const FORBIDDEN_CURSOR_FLAGS = ["--force", "-f", "--yolo", "--sandbox"] as const;

export interface BuildCursorArgvOptions {
  modelId?: string;
  chatId?: string;
  allowAddDir?: boolean;
  extraDirs?: readonly string[];
  tmpContextPath: string;
  extraArgs?: readonly string[];
}

const SAFE_IDENTIFIER_TOKEN_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

function hasIllegalControlChars(value: string): boolean {
  return value.includes("\0") || value.includes("\n") || value.includes("\r");
}

function normalizedFlag(token: string): string {
  return token.trim().toLowerCase();
}

function isForbiddenFlagToken(token: string): boolean {
  const flag = normalizedFlag(token);
  if (
    flag === "--force" ||
    flag === "-f" ||
    flag === "--yolo" ||
    flag === "--sandbox" ||
    flag === "--mode" ||
    flag === "--add-dir"
  ) {
    return true;
  }
  if (
    flag.startsWith("--force=") ||
    flag.startsWith("--yolo=") ||
    flag.startsWith("--sandbox=") ||
    flag.startsWith("--mode=") ||
    flag.startsWith("--add-dir=")
  ) {
    return true;
  }
  return false;
}

/**
 * Reject tokens that could be interpreted as flags or break a single-line argv prompt.
 */
export function assertSafeCursorToken(value: string, label: string): void {
  if (hasIllegalControlChars(value)) {
    throw new Error(`${label} contains illegal control characters`);
  }
  if (value.startsWith("-")) {
    throw new Error(`${label} must not start with "-"`);
  }
  if ((label === "modelId" || label === "chatId") && !SAFE_IDENTIFIER_TOKEN_REGEX.test(value)) {
    throw new Error(`${label} contains disallowed characters`);
  }
}

/**
 * Throw if extra CLI args include write/shell-enabling flags, a `--mode` override, or `--add-dir`.
 */
export function validateCursorExtraArgs(args: readonly string[]): void {
  for (const arg of args) {
    if (hasIllegalControlChars(arg)) {
      throw new Error("Cursor extra arg contains illegal control characters");
    }
    if (isForbiddenFlagToken(arg)) {
      throw new Error(`Forbidden Cursor CLI flag: ${arg}`);
    }
  }
}

/**
 * Drop forbidden Cursor CLI flags and their values from an argument list.
 */
export function stripForbiddenCursorArgs(args: readonly string[]): string[] {
  const kept: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? "";
    const flag = normalizedFlag(token);

    if (flag === "--force" || flag === "-f" || flag === "--yolo") {
      continue;
    }
    if (flag.startsWith("--force=") || flag.startsWith("--yolo=")) {
      continue;
    }
    if (flag === "--sandbox" || flag === "--mode" || flag === "--add-dir") {
      const next = args[index + 1];
      if (typeof next === "string" && !next.startsWith("-")) {
        index += 1;
      }
      continue;
    }
    if (flag.startsWith("--sandbox=") || flag.startsWith("--mode=") || flag.startsWith("--add-dir=")) {
      continue;
    }
    kept.push(token);
  }
  return kept;
}

/**
 * Validate extra args and return a shallow copy when they are safe.
 */
export function sanitizeExtraArgs(extraArgs?: readonly string[]): string[] {
  if (!extraArgs || extraArgs.length === 0) {
    return [];
  }
  validateCursorExtraArgs(extraArgs);
  return extraArgs.slice();
}

/**
 * Build the short single-line prompt that points the CLI at the temp context file.
 */
export function buildCursorPrompt(tmpContextPath: string): string {
  if (hasIllegalControlChars(tmpContextPath) || tmpContextPath.includes('"')) {
    throw new Error("tmpContextPath contains illegal characters");
  }

  const prompt = `Read the context file at ${tmpContextPath} and follow the learning mode instructions inside.`;
  if (hasIllegalControlChars(prompt)) {
    throw new Error("Cursor CLI prompt must be a single line");
  }
  if (prompt.length > MAX_CLI_PROMPT_LENGTH) {
    throw new Error(`Cursor CLI prompt exceeds ${MAX_CLI_PROMPT_LENGTH} characters`);
  }
  return prompt;
}

function assertArgvInvariants(argv: readonly string[], allowAddDir: boolean): void {
  if (argv[0] !== "--mode" || argv[1] !== "ask") {
    throw new Error("Cursor CLI argv must start with --mode ask");
  }

  const tokensToCheck = argv.slice(0, -1);
  if (!tokensToCheck.includes("--trust")) {
    throw new Error("Cursor CLI argv must include --trust for headless --print runs");
  }
  for (const token of tokensToCheck) {
    const flag = normalizedFlag(token);
    if (flag === "--force" || flag === "-f" || flag === "--yolo" || flag === "--sandbox" || flag.startsWith("--sandbox=")) {
      throw new Error(`Forbidden Cursor CLI flag leaked into argv: ${token}`);
    }
    if ((flag === "--mode" && token !== "--mode") || flag.startsWith("--mode=")) {
      throw new Error("Cursor CLI argv contains a --mode override");
    }
    if (!allowAddDir && (flag === "--add-dir" || flag.startsWith("--add-dir="))) {
      throw new Error("Cursor CLI argv must not include --add-dir unless opted in");
    }
  }

  const modeIndexes = tokensToCheck
    .map((token, index) => (normalizedFlag(token) === "--mode" || normalizedFlag(token).startsWith("--mode=") ? index : -1))
    .filter((index) => index >= 0);
  if (modeIndexes.length !== 1 || modeIndexes[0] !== 0 || argv[1] !== "ask") {
    throw new Error("Cursor CLI argv must contain exactly one --mode ask pair");
  }
}

/**
 * Build Cursor CLI argv for a read-only streaming ask run.
 */
export function buildCursorArgv(options: BuildCursorArgvOptions): string[] {
  const argv: string[] = ["--mode", "ask", "--print", "--output-format", "stream-json", "--stream-partial-output", "--trust"];

  const modelId = options.modelId?.trim();
  if (modelId) {
    assertSafeCursorToken(modelId, "modelId");
    argv.push("--model", modelId);
  }

  const chatId = options.chatId?.trim();
  if (chatId) {
    assertSafeCursorToken(chatId, "chatId");
    argv.push("--resume", chatId);
  }

  if (options.allowAddDir === true && options.extraDirs && options.extraDirs.length > 0) {
    for (const rawDir of options.extraDirs) {
      const dir = rawDir.trim();
      if (dir.length === 0) {
        continue;
      }
      assertSafeCursorToken(dir, "extraDir");
      argv.push("--add-dir", dir);
    }
  }

  if (options.extraArgs && options.extraArgs.length > 0) {
    validateCursorExtraArgs(options.extraArgs);
    argv.push(...options.extraArgs);
  }

  argv.push(buildCursorPrompt(options.tmpContextPath));
  assertArgvInvariants(argv, options.allowAddDir === true);
  return argv;
}

/**
 * Argv for Cursor CLI model discovery.
 */
export function buildCursorModelsArgv(useListFlag = false): string[] {
  return useListFlag ? ["--list-models"] : ["models"];
}

/**
 * Argv for creating a resumable Cursor CLI chat.
 */
export function buildCursorCreateChatArgv(): string[] {
  return ["create-chat"];
}
