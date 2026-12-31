import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  checkCiWorkflowContent,
  checkManifestData,
  checkReadmeContent,
  checkSourceContent,
  checkStylesContent,
  checkTrackedFileList,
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
    expect(checkSourceContent("src/a.ts", 'const cmd = "Invoke-WebRequest https://x";').length).toBeGreaterThan(0);
    expect(
      checkSourceContent("src/a.ts", 'fetch("https://api.deepseek.com/v1/chat/completions");'),
    ).toEqual([]);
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
