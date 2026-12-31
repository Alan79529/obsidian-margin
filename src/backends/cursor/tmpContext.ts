import { mkdir, readdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { redactSecrets } from "../../core/redaction";

export const SAFE_RUN_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function hasNullByte(value: string): boolean {
  return value.includes("\0");
}

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

/**
 * Return the plugin `.tmp` directory under a vault root.
 */
export function getLectioTmpDir(vaultRoot: string): string {
  return path.resolve(vaultRoot, ".obsidian", "plugins", "lectio", ".tmp");
}

/**
 * Resolve a traversal-safe `.tmp/<runId>.md` path.
 */
export function resolveTmpContextPath(tmpDir: string, runId: string): string {
  if (tmpDir.trim().length === 0) {
    throw new Error("tmpDir must be a non-empty path");
  }
  if (hasNullByte(tmpDir) || hasNullByte(runId)) {
    throw new Error("tmp context path contains a null byte");
  }
  if (!SAFE_RUN_ID_REGEX.test(runId)) {
    throw new Error("runId is not a safe temp-file identifier");
  }

  const root = path.resolve(tmpDir);
  const fileName = `${runId}.md`;
  const target = path.resolve(root, fileName);
  const relative = path.relative(root, target);

  if (relative.startsWith("..") || path.isAbsolute(relative) || relative !== fileName) {
    throw new Error("tmp context path escapes the plugin .tmp directory");
  }

  return target;
}

/**
 * Write a redacted context document to `.tmp/<runId>.md` and return the absolute path.
 */
export async function writeTmpContextFile(
  tmpDir: string,
  runId: string,
  content: string,
  extraSecrets?: readonly string[],
): Promise<string> {
  const target = resolveTmpContextPath(tmpDir, runId);
  await mkdir(path.resolve(tmpDir), { recursive: true });
  await writeFile(target, redactSecrets(content, extraSecrets), "utf8");
  return target;
}

/**
 * Delete a temp context file, ignoring a missing path.
 */
export async function deleteTmpContextFile(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (error) {
    if (!isEnoent(error)) {
      throw error;
    }
  }
}

/**
 * Delete leftover `.md` files in the plugin `.tmp` directory.
 */
export async function sweepStaleTmpFiles(tmpDir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(tmpDir, { withFileTypes: true });
  } catch (error) {
    if (isEnoent(error)) {
      return [];
    }
    throw error;
  }

  const deleted: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) {
      continue;
    }
    const filePath = path.join(tmpDir, entry.name);
    try {
      await unlink(filePath);
      deleted.push(entry.name);
    } catch (error) {
      if (!isEnoent(error)) {
        throw error;
      }
    }
  }
  return deleted;
}
