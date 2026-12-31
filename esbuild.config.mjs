import { builtinModules } from "node:module";
import esbuild from "esbuild";

const prod = process.argv[2] === "production";

const nodeBuiltins = Array.from(
  new Set(builtinModules.flatMap((mod) => [mod, `node:${mod}`])),
);

try {
  const context = await esbuild.context({
    entryPoints: ["src/main.ts"],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "es2022",
    outfile: "main.js",
    logLevel: "info",
    sourcemap: prod ? false : "inline",
    treeShaking: true,
    minify: prod,
    external: ["obsidian", "electron", "@codemirror/*", "@lezer/*", ...nodeBuiltins],
  });

  if (prod) {
    await context.rebuild();
    await context.dispose();
  } else {
    await context.watch();
  }
} catch (error) {
  console.error(error);
  process.exit(1);
}
