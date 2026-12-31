import path from "node:path";

export const DEFAULT_NO_PROXY = "127.0.0.1,localhost,::1";

export interface BuildCursorEnvOptions {
  useSystemProxy?: boolean;
  isDirectLaunch?: boolean;
  platform?: NodeJS.Platform;
}

function isBlank(value: string | undefined): boolean {
  return typeof value !== "string" || value.trim().length === 0;
}

/**
 * Build a child-process environment for Cursor CLI with proxy isolation and compile cache.
 */
export function buildCursorEnv(
  baseEnv: NodeJS.ProcessEnv,
  options: BuildCursorEnvOptions = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const platform = options.platform ?? process.platform;

  if (options.useSystemProxy === true) {
    env.CURSOR_USE_PROXY = "1";
    if (isBlank(env.NO_PROXY)) {
      env.NO_PROXY = DEFAULT_NO_PROXY;
    }
  } else {
    delete env.HTTP_PROXY;
    delete env.HTTPS_PROXY;
    delete env.ALL_PROXY;
    delete env.http_proxy;
    delete env.https_proxy;
    delete env.all_proxy;
    delete env.CURSOR_USE_PROXY;
    env.NO_PROXY = DEFAULT_NO_PROXY;
    env.no_proxy = DEFAULT_NO_PROXY;
  }

  if (options.isDirectLaunch === true) {
    if (isBlank(env.NODE_COMPILE_CACHE) && !isBlank(env.LOCALAPPDATA)) {
      const pathApi = platform === "win32" ? path.win32 : path;
      env.NODE_COMPILE_CACHE = pathApi.join(env.LOCALAPPDATA as string, "cursor-compile-cache");
    }
  }

  return env;
}
