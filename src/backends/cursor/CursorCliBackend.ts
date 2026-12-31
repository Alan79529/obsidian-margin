import { execFile, spawn as nodeSpawn, type SpawnOptions } from "node:child_process";
import { buildContextDocument } from "../../core/modes";
import { redactSecrets } from "../../core/redaction";
import type {
  BackendCapabilities,
  TutorBackend,
  TutorErrorCode,
  TutorModel,
  TutorRequest,
  TutorRunHandle,
  TutorStreamEvent,
} from "../../core/types";
import {
  buildCursorArgv,
  buildCursorCreateChatArgv,
  buildCursorModelsArgv,
} from "./argv";
import { buildCursorEnv } from "./env";
import { parseCursorModels, sanitizeCursorCliText } from "./modelsParser";
import { CursorNdjsonParser, mapCursorErrorCode } from "./ndjsonParser";
import { resolveCursorLaunch, type CursorLaunchResolution } from "./resolver";
import {
  deleteTmpContextFile,
  getLectioTmpDir,
  writeTmpContextFile,
} from "./tmpContext";

const MAX_STDERR_BYTES = 16 * 1024;
const MAX_SHORT_STDOUT_BYTES = 256 * 1024;
const DEFAULT_KILL_GRACE_MS = 250;
const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
const SAFE_CHAT_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
// Reject cmd.exe command separators, redirection, grouping, quotes, and variable expansion tokens
// when launching a Windows `.cmd`/`.bat` fallback wrapper through `cmd.exe /d /s /c`.
const UNSAFE_WINDOWS_CMD_CHARS = /[\r\n\0"&|<>^%!()`;]/;

export interface CursorCliSpawnLike {
  pid?: number;
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  killed?: boolean;
  exitCode?: number | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
}

export interface CursorCliBackendConfig {
  vaultRoot: string;
  tmpDir?: string;
  cursorAgentRoot?: string;
  cliPath?: string;
  useSystemProxy?: boolean;
  allowAddDir?: boolean;
  extraSecrets?: () => readonly string[];
  cwd?: string;
  killGraceMs?: number;
  commandTimeoutMs?: number;
}

export interface CursorCliBackendDeps {
  spawn?: (command: string, args: readonly string[], options: SpawnOptions) => CursorCliSpawnLike;
  runTaskkill?: (pid: number) => Promise<void>;
  resolveLaunch?: typeof resolveCursorLaunch;
  writeTmpContext?: typeof writeTmpContextFile;
  deleteTmpContext?: typeof deleteTmpContextFile;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  onDebug?: (typeName: string) => void;
}

interface CommandCaptureResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error?: NodeJS.ErrnoException;
}

interface AbortBridge {
  aborted: boolean;
  onAbort(listener: () => void | Promise<void>): () => void;
}

interface SpawnInvocation {
  command: string;
  args: string[];
  options: SpawnOptions;
}

function createAbortBridge(): { bridge: AbortBridge; trigger(): Promise<void> } {
  let aborted = false;
  let triggerPromise: Promise<void> | undefined;
  const listeners = new Set<() => void | Promise<void>>();
  return {
    bridge: {
      get aborted(): boolean {
        return aborted;
      },
      onAbort(listener: () => void | Promise<void>): () => void {
        if (aborted) {
          void Promise.resolve(listener());
          return () => {};
        }
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    trigger(): Promise<void> {
      if (triggerPromise) {
        return triggerPromise;
      }
      aborted = true;
      const pending = Array.from(listeners).map((listener) =>
        Promise.resolve()
          .then(() => listener())
          .catch(() => {
            // Best-effort abort listener cleanup.
          }),
      );
      listeners.clear();
      triggerPromise = Promise.all(pending).then(() => undefined);
      return triggerPromise;
    },
  };
}

class AsyncEventQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;
  private readonly onReturn: () => Promise<void>;

  constructor(onReturn: () => Promise<void>) {
    this.onReturn = onReturn;
  }

  push(item: T): void {
    if (this.closed) {
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
      return;
    }
    this.items.push(item);
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter?.({ value: undefined as never, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.items.length > 0) {
          return Promise.resolve({ value: this.items.shift() as T, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as never, done: true });
        }
        return new Promise((resolve) => {
          this.waiters.push(resolve);
        });
      },
      return: async (): Promise<IteratorResult<T>> => {
        this.close();
        await this.onReturn();
        return { value: undefined as never, done: true };
      },
    };
  }
}

/**
 * Default Windows process-tree terminator for Cursor CLI fallback/orphan cleanup.
 */
export function defaultRunTaskkill(pid: number): Promise<void> {
  return new Promise((resolve) => {
    execFile(
      "taskkill",
      ["/PID", String(pid), "/T", "/F"],
      { windowsHide: true },
      () => {
        resolve();
      },
    );
  });
}

function fallbackNeedsWindowsCmd(command: string, platform: NodeJS.Platform): boolean {
  if (platform !== "win32") {
    return false;
  }
  const lower = command.trim().toLowerCase();
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
    return true;
  }
  return !lower.endsWith(".exe");
}

function quoteSafeWindowsCmdToken(token: string, label: string): string {
  if (UNSAFE_WINDOWS_CMD_CHARS.test(token)) {
    throw new Error(
      `Unsafe Windows shell metacharacter in Cursor CLI ${label} on fallback wrapper path`,
    );
  }
  return `"${token}"`;
}

/**
 * Build a safe `cmd.exe /d /s /c` verbatim invocation for Windows `.cmd` fallback wrappers
 * without using `shell: true`, rejecting any shell metacharacters that could escape `--mode ask`.
 */
export function buildSafeWindowsFallbackCommandLine(
  command: string,
  args: readonly string[],
): string {
  const quotedCommand = quoteSafeWindowsCmdToken(command, "command");
  const quotedArgs = args.map((arg, index) => quoteSafeWindowsCmdToken(arg, `arg[${index}]`));
  return `"${[quotedCommand, ...quotedArgs].join(" ")}"`;
}

function appendBounded(current: string, chunk: string, maxBytes: number): string {
  if (current.length >= maxBytes) {
    return current;
  }
  const remaining = maxBytes - current.length;
  return current + chunk.slice(0, remaining);
}

function isEnoentError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

function buildFriendlySpawnError(
  error: unknown,
  extraSecrets: readonly string[] | undefined,
): { code: TutorErrorCode; message: string } {
  if (isEnoentError(error)) {
    return {
      code: "cli-missing",
      message: "Cursor CLI executable was not found. Verify installation or set the CLI path in Settings.",
    };
  }
  const raw = error instanceof Error ? error.message : String(error);
  return {
    code: mapCursorErrorCode(raw) === "protocol" ? "unknown" : mapCursorErrorCode(raw),
    message: redactSecrets(`Cursor CLI failed to start: ${raw}`, extraSecrets),
  };
}

/**
 * Local Cursor CLI backend implementing the vendor-neutral `TutorBackend` contract.
 */
export class CursorCliBackend implements TutorBackend {
  readonly id = "cursor-cli";
  readonly displayName = "Cursor CLI";
  readonly capabilities: BackendCapabilities = {
    streaming: true,
    reasoning: true,
    sessionResume: true,
    modelDiscovery: true,
    localProcess: true,
    addDir: true,
  };

  private readonly config: CursorCliBackendConfig;
  private readonly spawnFn: (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => CursorCliSpawnLike;
  private readonly runTaskkill: (pid: number) => Promise<void>;
  private readonly resolveLaunchFn: typeof resolveCursorLaunch;
  private readonly writeTmpContextFn: typeof writeTmpContextFile;
  private readonly deleteTmpContextFn: typeof deleteTmpContextFile;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly onDebug: ((typeName: string) => void) | undefined;

  constructor(config: CursorCliBackendConfig, deps: CursorCliBackendDeps = {}) {
    this.config = config;
    this.spawnFn =
      deps.spawn ??
      ((command, args, options) => nodeSpawn(command, args, options) as CursorCliSpawnLike);
    this.runTaskkill = deps.runTaskkill ?? defaultRunTaskkill;
    this.resolveLaunchFn = deps.resolveLaunch ?? resolveCursorLaunch;
    this.writeTmpContextFn = deps.writeTmpContext ?? writeTmpContextFile;
    this.deleteTmpContextFn = deps.deleteTmpContext ?? deleteTmpContextFile;
    this.baseEnv = deps.env ?? process.env;
    this.platform = deps.platform ?? process.platform;
    this.onDebug = deps.onDebug;
  }

  private getExtraSecrets(): readonly string[] | undefined {
    return this.config.extraSecrets?.();
  }

  private getTmpDir(): string {
    return this.config.tmpDir ?? getLectioTmpDir(this.config.vaultRoot);
  }

  private resolveLaunch(): CursorLaunchResolution {
    return this.resolveLaunchFn({
      cursorAgentRoot: this.config.cursorAgentRoot,
      cliPath: this.config.cliPath,
      deps: {
        env: this.baseEnv,
        platform: this.platform,
      },
    });
  }

  private buildSpawnInvocation(
    launch: CursorLaunchResolution,
    argv: readonly string[],
  ): SpawnInvocation {
    const env = buildCursorEnv(this.baseEnv, {
      useSystemProxy: this.config.useSystemProxy === true,
      isDirectLaunch: launch.kind === "direct",
      platform: this.platform,
    });
    const baseOptions: SpawnOptions = {
      cwd: this.config.cwd ?? this.config.vaultRoot,
      env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    };

    if (launch.kind === "fallback" && fallbackNeedsWindowsCmd(launch.command, this.platform)) {
      const cmdExe = this.baseEnv.ComSpec?.trim() || "cmd.exe";
      const commandLine = buildSafeWindowsFallbackCommandLine(launch.command, [
        ...launch.prefixArgs,
        ...argv,
      ]);
      return {
        command: cmdExe,
        args: ["/d", "/s", "/c", commandLine],
        options: {
          ...baseOptions,
          windowsVerbatimArguments: true,
        },
      };
    }

    return {
      command: launch.command,
      args: [...launch.prefixArgs, ...argv],
      options: baseOptions,
    };
  }

  private async killProcess(
    child: CursorCliSpawnLike,
    launch: CursorLaunchResolution,
    exited: () => boolean,
  ): Promise<void> {
    if (exited()) {
      return;
    }

    const pid = child.pid;
    if (this.platform === "win32" && launch.kind === "fallback" && typeof pid === "number") {
      await this.runTaskkill(pid);
      try {
        child.kill();
      } catch {
        // Ignore kill error after taskkill.
      }
      return;
    }

    try {
      child.kill(this.platform === "win32" ? undefined : "SIGTERM");
    } catch {
      // Ignore already-dead child error.
    }

    if (this.platform === "win32" && typeof pid === "number" && !exited()) {
      const graceMs = this.config.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
      if (graceMs > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, graceMs);
          if (typeof timer === "object" && "unref" in timer) {
            timer.unref();
          }
        });
      }
      if (!exited()) {
        await this.runTaskkill(pid);
      }
    }
  }

  private runShortCommand(
    launch: CursorLaunchResolution,
    argv: readonly string[],
    abortBridge?: AbortBridge,
  ): Promise<CommandCaptureResult> {
    if (abortBridge?.aborted) {
      return Promise.resolve({ exitCode: null, stdout: "", stderr: "" });
    }

    return new Promise<CommandCaptureResult>((resolve) => {
      let stdout = "";
      let stderr = "";
      let finished = false;
      let child: CursorCliSpawnLike;

      const finish = (result: CommandCaptureResult): void => {
        if (finished) {
          return;
        }
        finished = true;
        clearTimeout(timeoutHandle);
        unsubscribeAbort();
        resolve(result);
      };

      const timeoutMs = this.config.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
      const timeoutHandle = setTimeout(() => {
        void this.killProcess(child, launch, () => finished).finally(() => {
          finish({
            exitCode: null,
            stdout,
            stderr: appendBounded(stderr, "Command timed out", MAX_STDERR_BYTES),
          });
        });
      }, timeoutMs);
      if (typeof timeoutHandle === "object" && "unref" in timeoutHandle) {
        timeoutHandle.unref();
      }

      let unsubscribeAbort = (): void => {};

      try {
        const invocation = this.buildSpawnInvocation(launch, argv);
        child = this.spawnFn(invocation.command, invocation.args, invocation.options);
      } catch (error) {
        clearTimeout(timeoutHandle);
        resolve({
          exitCode: null,
          stdout: "",
          stderr: "",
          error: error as NodeJS.ErrnoException,
        });
        return;
      }

      if (abortBridge) {
        unsubscribeAbort = abortBridge.onAbort(async () => {
          await this.killProcess(child, launch, () => finished);
          finish({ exitCode: null, stdout, stderr });
        });
      }

      child.stdout?.on("data", (chunk: Buffer | string) => {
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        stdout = appendBounded(stdout, text, MAX_SHORT_STDOUT_BYTES);
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        stderr = appendBounded(stderr, text, MAX_STDERR_BYTES);
      });
      child.on("error", (error) => {
        finish({
          exitCode: null,
          stdout,
          stderr,
          error: error as NodeJS.ErrnoException,
        });
      });
      child.on("close", (code) => {
        finish({ exitCode: code, stdout, stderr });
      });
    });
  }

  async listModels(): Promise<TutorModel[]> {
    const launch = this.resolveLaunch();
    const extraSecrets = this.getExtraSecrets();

    const primary = await this.runShortCommand(launch, buildCursorModelsArgv(false));
    if (!primary.error && primary.exitCode === 0) {
      const parsed = parseCursorModels(primary.stdout, this.id);
      if (parsed.length > 0) {
        return parsed;
      }
    }

    const fallback = await this.runShortCommand(launch, buildCursorModelsArgv(true));
    if (!fallback.error && fallback.exitCode === 0) {
      const parsed = parseCursorModels(fallback.stdout, this.id);
      if (parsed.length > 0) {
        return parsed;
      }
    }

    const reason =
      fallback.error?.message ||
      fallback.stderr.trim() ||
      primary.error?.message ||
      primary.stderr.trim() ||
      "Unable to discover models from Cursor CLI";
    throw new Error(redactSecrets(reason, extraSecrets));
  }

  async createChat(
    abortBridge?: AbortBridge,
    resolvedLaunch?: CursorLaunchResolution,
  ): Promise<string | undefined> {
    if (abortBridge?.aborted) {
      return undefined;
    }
    const launch = resolvedLaunch ?? this.resolveLaunch();
    const result = await this.runShortCommand(launch, buildCursorCreateChatArgv(), abortBridge);
    if (result.error || result.exitCode !== 0 || abortBridge?.aborted) {
      return undefined;
    }

    const cleaned = sanitizeCursorCliText(result.stdout);
    const firstLine = cleaned
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);

    if (!firstLine || !SAFE_CHAT_ID_REGEX.test(firstLine)) {
      return undefined;
    }
    return firstLine;
  }

  async start(request: TutorRequest): Promise<TutorRunHandle> {
    const launch = this.resolveLaunch();
    const extraSecrets = this.getExtraSecrets();
    const tmpDir = this.getTmpDir();
    const contextDoc = buildContextDocument(request, extraSecrets);
    const tmpContextPath = await this.writeTmpContextFn(
      tmpDir,
      request.runId,
      contextDoc,
      extraSecrets,
    );

    const parser = new CursorNdjsonParser({
      extraSecrets,
      onDebug: this.onDebug,
    });

    const { bridge: abortBridge, trigger: triggerAbortBridge } = createAbortBridge();
    let aborted = false;
    let terminated = false;
    let activeChild: CursorCliSpawnLike | undefined;
    let childExited = false;
    let cleanupPromise: Promise<void> | undefined;
    let terminateChildPromise: Promise<void> | undefined;
    let abortPromise: Promise<void> | undefined;

    const cleanupTmp = (): Promise<void> => {
      if (!cleanupPromise) {
        cleanupPromise = this.deleteTmpContextFn(tmpContextPath).catch(() => {
          // Best-effort cleanup; avoid unhandled rejections on teardown.
        });
      }
      return cleanupPromise;
    };

    const terminateActiveChild = (): Promise<void> => {
      if (!activeChild || childExited) {
        return Promise.resolve();
      }
      if (!terminateChildPromise) {
        const child = activeChild;
        terminateChildPromise = this.killProcess(child, launch, () => childExited).catch(() => {
          // Best-effort process teardown.
        });
      }
      return terminateChildPromise;
    };

    const emitEvent = (event: TutorStreamEvent): void => {
      if (aborted || terminated) {
        return;
      }
      queue.push(event);
      if (event.type === "done" || event.type === "error") {
        terminated = true;
        const teardown =
          event.type === "error"
            ? Promise.all([terminateActiveChild(), cleanupTmp()])
            : cleanupTmp();
        void teardown.finally(() => {
          queue.close();
        });
      }
    };

    const abortRun = (): Promise<void> => {
      if (abortPromise) {
        return abortPromise;
      }
      aborted = true;
      terminated = true;
      parser.cancel();
      queue.close();

      abortPromise = (async () => {
        await triggerAbortBridge();
        await terminateActiveChild();
        await cleanupTmp();
      })();
      return abortPromise;
    };

    const queue = new AsyncEventQueue<TutorStreamEvent>(() => abortRun());

    const runExecution = async (): Promise<void> => {
      try {
        let resolvedChatId = request.sessionId?.trim() || undefined;
        if (!resolvedChatId) {
          resolvedChatId = await this.createChat(abortBridge, launch);
        }

        if (aborted) {
          return;
        }

        const argv = buildCursorArgv({
          modelId: request.modelId,
          chatId: resolvedChatId,
          allowAddDir: this.config.allowAddDir === true,
          extraDirs: request.extraDirs,
          tmpContextPath,
        });

        await new Promise<void>((resolve) => {
          let settled = false;
          let stderr = "";

          const finish = (): void => {
            if (settled) {
              return;
            }
            settled = true;
            childExited = true;
            resolve();
          };

          let child: CursorCliSpawnLike;
          try {
            const invocation = this.buildSpawnInvocation(launch, argv);
            child = this.spawnFn(invocation.command, invocation.args, invocation.options);
          } catch (error) {
            const mapped = buildFriendlySpawnError(error, extraSecrets);
            emitEvent({ type: "error", code: mapped.code, message: mapped.message });
            finish();
            return;
          }

          activeChild = child;

          if (aborted) {
            void terminateActiveChild().finally(finish);
            return;
          }

          child.stdout?.on("data", (chunk: Buffer | string) => {
            if (aborted || terminated) {
              return;
            }
            const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
            for (const event of parser.feed(text)) {
              emitEvent(event);
            }
          });

          child.stderr?.on("data", (chunk: Buffer | string) => {
            const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
            stderr = appendBounded(stderr, text, MAX_STDERR_BYTES);
          });

          child.on("error", (error) => {
            if (!aborted && !terminated) {
              const mapped = buildFriendlySpawnError(error, extraSecrets);
              emitEvent({ type: "error", code: mapped.code, message: mapped.message });
            }
            finish();
          });

          child.on("close", (code) => {
            childExited = true;
            if (!aborted && !terminated) {
              for (const event of parser.flush()) {
                emitEvent(event);
              }
            }

            if (!aborted && !terminated) {
              if (code === 0) {
                const finalSessionId = parser.getSessionId() ?? resolvedChatId;
                emitEvent(
                  finalSessionId
                    ? { type: "done", sessionId: finalSessionId }
                    : { type: "done" },
                );
              } else {
                const trimmedStderr = stderr.trim();
                const errorCode =
                  trimmedStderr.length > 0 ? mapCursorErrorCode(trimmedStderr) : "unknown";
                const rawMessage =
                  trimmedStderr.length > 0
                    ? trimmedStderr
                    : `Cursor CLI exited with code ${String(code ?? "unknown")}`;
                emitEvent({
                  type: "error",
                  code: errorCode,
                  message: redactSecrets(rawMessage, extraSecrets),
                });
              }
            }

            finish();
          });
        });
      } catch (error) {
        if (!aborted && !terminated) {
          const raw = error instanceof Error ? error.message : String(error);
          emitEvent({
            type: "error",
            code: "unknown",
            message: redactSecrets(raw, extraSecrets),
          });
        }
      } finally {
        await cleanupTmp();
        queue.close();
      }
    };

    void runExecution();

    return {
      runId: request.runId,
      events: queue,
      abort: abortRun,
    };
  }
}
