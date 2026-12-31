import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  checkCiWorkflowContent,
  checkFixturesDir,
  checkManifestData,
  checkReadmeContent,
  checkSecretsInContent,
  checkSourceContent,
  checkStylesContent,
  checkTrackedFileList,
  checkVersionsData,
  runAllChecks,
  // @ts-expect-error -- untyped ESM rule-lint script
} from "../scripts/check-rules.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("Lectio scaffold invariants", () => {
  it("passes manifest.json and versions.json identity checks", () => {
    const manifest = JSON.parse(
      readFileSync(path.join(repoRoot, "manifest.json"), "utf8"),
    ) as Record<string, unknown>;
    const versions = JSON.parse(
      readFileSync(path.join(repoRoot, "versions.json"), "utf8"),
    ) as Record<string, string>;

    expect(manifest.id).toBe("lectio");
    expect(manifest.name).toBe("Lectio");
    expect(manifest.isDesktopOnly).toBe(true);
    expect(manifest.authorUrl).toBe("https://github.com/Alan79529/obsidian-margin");
    expect(versions[String(manifest.version)]).toBe(manifest.minAppVersion);
    expect(checkManifestData(manifest)).toEqual([]);
  });

  it("passes all repository rule checks", () => {
    const result = runAllChecks(repoRoot) as { ok: boolean; errors: string[] };
    expect(result).toEqual({ ok: true, errors: [] });
  });
});

describe("check-rules negative and positive cases", () => {
  it("rejects hardcoded colors and non-Obsidian CSS variables", () => {
    expect(checkStylesContent(".a { color: #fff; }").length).toBeGreaterThan(0);
    expect(checkStylesContent(".a { color: #112233; }").length).toBeGreaterThan(0);
    expect(checkStylesContent(".a { color: rgb(0, 0, 0); }").length).toBeGreaterThan(0);
    expect(checkStylesContent(".a { color: hsl(120, 100%, 50%); }").length).toBeGreaterThan(0);
    expect(checkStylesContent(".a { color: var(--custom-unknown); }").length).toBeGreaterThan(0);
    expect(
      checkStylesContent(
        "/* #ffffff rgb(1,2,3) */ .a { color: var(--text-normal); background: var(--background-primary); }",
      ),
    ).toEqual([]);
  });

  it("rejects Kora coupling, telemetry, secrets, and download-exec in src/", () => {
    const fakeKey = "sk-" + "a".repeat(24);
    expect(checkSourceContent("src/a.ts", 'import x from "kora";').length).toBeGreaterThan(0);
    expect(
      checkSourceContent("src/a.ts", 'fetch("https://app.posthog.com/e");').length,
    ).toBeGreaterThan(0);
    expect(checkSourceContent("src/a.ts", `const k = "${fakeKey}";`).length).toBeGreaterThan(0);
    expect(checkSourceContent("src/a.ts", `// leaked ${fakeKey}\nexport {};`).length).toBeGreaterThan(0);
    expect(checkSourceContent("src/a.ts", `/* leaked ${fakeKey} */\nexport {};`).length).toBeGreaterThan(0);
    expect(checkSourceContent("src/a.ts", 'const cmd = "Invoke-WebRequest https://x";').length).toBeGreaterThan(0);
    expect(
      checkSourceContent("src/a.ts", 'fetch("https://api.deepseek.com/v1/chat/completions");'),
    ).toEqual([]);
  });

  it("rejects secrets in non-src tracked files via checkSecretsInContent and runAllChecks", () => {
    const fakeBearer = "Bea" + "rer " + "b".repeat(24);
    expect(checkSecretsInContent("README.md", fakeBearer).length).toBeGreaterThan(0);
    expect(checkSecretsInContent("docs/example.md", `Authorization: ${fakeBearer}`).length).toBeGreaterThan(0);

    const tempRoot = mkdtempSync(path.join(tmpdir(), "lectio-rules-"));
    try {
      mkdirSync(path.join(tempRoot, "docs"), { recursive: true });
      writeFileSync(
        path.join(tempRoot, "manifest.json"),
        readFileSync(path.join(repoRoot, "manifest.json")),
      );
      writeFileSync(
        path.join(tempRoot, "versions.json"),
        readFileSync(path.join(repoRoot, "versions.json")),
      );
      writeFileSync(
        path.join(tempRoot, "styles.css"),
        readFileSync(path.join(repoRoot, "styles.css")),
      );
      writeFileSync(
        path.join(tempRoot, "README.md"),
        readFileSync(path.join(repoRoot, "README.md")),
      );
      writeFileSync(
        path.join(tempRoot, "README_zh-CN.md"),
        readFileSync(path.join(repoRoot, "README_zh-CN.md")),
      );
      mkdirSync(path.join(tempRoot, ".github", "workflows"), { recursive: true });
      writeFileSync(
        path.join(tempRoot, ".github", "workflows", "ci.yml"),
        readFileSync(path.join(repoRoot, ".github", "workflows", "ci.yml")),
      );
      writeFileSync(path.join(tempRoot, "docs", "leak.md"), `token: ${fakeBearer}`);

      const result = runAllChecks(tempRoot, {
        trackedFiles: ["manifest.json", "docs/leak.md"],
      }) as { ok: boolean; errors: string[] };
      expect(result.ok).toBe(false);
      expect(result.errors.some((e) => e.includes("docs/leak.md"))).toBe(true);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("enforces fixture extension allowlist, size limit, and secret scan", () => {
    const fakeKey = "sk-" + "c".repeat(24);
    const tempRoot = mkdtempSync(path.join(tmpdir(), "lectio-fixtures-"));
    try {
      const fixturesDir = path.join(tempRoot, "tests", "fixtures");
      mkdirSync(fixturesDir, { recursive: true });

      writeFileSync(path.join(fixturesDir, "sample.ndjson"), '{"type":"text-delta"}\n');
      writeFileSync(path.join(fixturesDir, "sample.sse"), 'data: {"ok":true}\n\n');
      expect(checkFixturesDir(tempRoot)).toEqual([]);

      writeFileSync(path.join(fixturesDir, "note.md"), "# Vault note dump");
      expect(checkFixturesDir(tempRoot).some((e: string) => e.includes("note.md"))).toBe(true);
      rmSync(path.join(fixturesDir, "note.md"));

      writeFileSync(path.join(fixturesDir, "data.json"), "{}");
      expect(checkFixturesDir(tempRoot).some((e: string) => e.includes("data.json"))).toBe(true);
      rmSync(path.join(fixturesDir, "data.json"));

      writeFileSync(path.join(fixturesDir, ".env"), "FOO=bar");
      expect(checkFixturesDir(tempRoot).some((e: string) => e.includes(".env"))).toBe(true);
      rmSync(path.join(fixturesDir, ".env"));

      writeFileSync(path.join(fixturesDir, "bad.txt"), `key=${fakeKey}`);
      expect(checkFixturesDir(tempRoot).some((e: string) => e.includes("bad.txt"))).toBe(true);
      rmSync(path.join(fixturesDir, "bad.txt"));

      writeFileSync(path.join(fixturesDir, "huge.ndjson"), "a".repeat(512 * 1024 + 1));
      expect(checkFixturesDir(tempRoot).some((e: string) => e.includes("huge.ndjson"))).toBe(true);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("validates versions.json against manifest.json", () => {
    const manifest = { version: "0.1.0", minAppVersion: "1.5.0" };
    expect(checkVersionsData({ "0.1.0": "1.5.0" }, manifest)).toEqual([]);
    expect(checkVersionsData({ "0.1.0": "1.4.0" }, manifest).length).toBeGreaterThan(0);
    expect(checkVersionsData({}, manifest).length).toBeGreaterThan(0);
  });

  it("rejects forbidden tracked files while allowing safe source files", () => {
    const badFiles = [
      "_cursor_task.md",
      ".tmp/run.md",
      "data.json",
      "node_modules/pkg/index.js",
      ".env",
      "main.js",
      "dist/bundle.js",
      "coverage/lcov.info",
    ];
    for (const file of badFiles) {
      expect(checkTrackedFileList([file]).length).toBeGreaterThan(0);
    }
    expect(
      checkTrackedFileList([".env.example", "src/main.ts", "tests/scaffold.test.ts"]),
    ).toEqual([]);
  });

  it("rejects deploy:local and out-of-order gates in CI workflow", () => {
    const withDeploy = `
      - run: npm run typecheck
      - run: npm run lint
      - run: npm run test
      - run: npm run build
      - run: npm run deploy:local
    `;
    const withDeployScript = `
      - run: npm run typecheck
      - run: npm run lint
      - run: npm run test
      - run: npm run build
      - run: node scripts/deploy-local.mjs
    `;
    const outOfOrder = `
      - run: npm run test
      - run: npm run typecheck
      - run: npm run lint
      - run: npm run build
    `;
    const valid = `
      - run: npm run typecheck
      - run: npm run lint
      - run: npm run test
      - run: npm run build
    `;
    expect(checkCiWorkflowContent(withDeploy).length).toBeGreaterThan(0);
    expect(checkCiWorkflowContent(withDeployScript).length).toBeGreaterThan(0);
    expect(checkCiWorkflowContent(outOfOrder).length).toBeGreaterThan(0);
    expect(checkCiWorkflowContent(`${valid}\n      continue-on-error: true`).length).toBeGreaterThan(0);
    expect(checkCiWorkflowContent(`${valid}\n      if: false`).length).toBeGreaterThan(0);
    expect(checkCiWorkflowContent(valid.replace("npm run test", "npm run test || true")).length).toBeGreaterThan(0);
    expect(checkCiWorkflowContent(valid)).toEqual([]);
  });

  it("rejects README files missing required disclosures", () => {
    expect(checkReadmeContent("network read-only vault-external", "--add-dir 仓库外 只读 网络").length).toBeGreaterThan(0);
    expect(checkReadmeContent("--add-dir vault-external network", "--add-dir 仓库外 只读 网络").length).toBeGreaterThan(0);
    expect(checkReadmeContent("--add-dir vault-external read-only network", "--add-dir 仓库外 网络").length).toBeGreaterThan(0);
    expect(
      checkReadmeContent("--add-dir vault-external read-only network", "--add-dir 仓库外 只读 网络"),
    ).toEqual([]);
  });
});
