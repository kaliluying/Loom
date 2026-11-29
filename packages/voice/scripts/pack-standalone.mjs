import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { rollup } from "rollup";
import { dts } from "rollup-plugin-dts";

const root = fileURLToPath(new URL("../", import.meta.url));
const workspace = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const { engines: { node: nodeEngine } } = JSON.parse(await readFile(join(root, "../../package.json"), "utf8"));
const runtime = JSON.parse(await readFile(new URL("../../voice-runtime/package.json", import.meta.url), "utf8"));
const destination = resolve(process.argv[2] ?? "dist");
const dependencies = {
  ...runtime.dependencies,
  ws: workspace.dependencies.ws,
  "@types/node": workspace.devDependencies["@types/node"],
  "@types/react": workspace.devDependencies["@types/react"],
  "@types/ws": workspace.devDependencies["@types/ws"],
  i18next: workspace.devDependencies.i18next,
};
const optionalDependencies = { ...runtime.optionalDependencies, ...workspace.optionalDependencies };
const peerDependencies = { electron: workspace.devDependencies.electron, react: workspace.devDependencies.react };
const external = [
  ...Object.keys(dependencies),
  ...Object.keys(optionalDependencies),
  ...Object.keys(peerDependencies),
];
const jsEntries = {};
const typeEntries = {};
for (const entry of Object.values(workspace.exports)) {
  if (typeof entry === "string") continue;
  const name = entry.import.slice("./dist/".length, -".js".length);
  jsEntries[name] = resolve(root, entry.import);
  typeEntries[name] = resolve(root, entry.types);
}
const { "ui/index": browserEntry, ...nodeEntries } = jsEntries;

await mkdir(destination, { recursive: true });
const staging = await mkdtemp(join(tmpdir(), "pi-voice-package-"));
try {
  const outdir = join(staging, "dist");
  const common = { bundle: true, format: "esm", target: "es2022", external, outdir };
  const [, browser] = await Promise.all([
    build({ ...common, entryPoints: nodeEntries, platform: "node", splitting: true, chunkNames: "chunks/[name]-[hash]" }),
    build({ ...common, entryPoints: { "ui/index": browserEntry }, platform: "browser", external: [...external, "node:*"], metafile: true }),
  ]);
  for (const output of Object.values(browser.metafile.outputs)) {
    if (output.imports.some(({ path }) => path.startsWith("node:"))) {
      throw new Error("The Voice renderer bundle must not import Node built-ins");
    }
  }
  const declarations = await rollup({
    input: typeEntries,
    external: (id) => id.startsWith("node:") || external.some((name) => id === name || id.startsWith(`${name}/`)),
    plugins: [dts({ respectExternal: true, tsconfig: join(root, "tsconfig.json") })],
    onwarn(warning, defaultHandler) {
      if (warning.code === "UNRESOLVED_IMPORT") throw new Error(warning.message);
      defaultHandler(warning);
    },
  });
  try {
    await declarations.write({ dir: outdir, format: "es", entryFileNames: "[name].d.ts", chunkFileNames: "types/[name]-[hash].d.ts" });
  } finally {
    await declarations.close();
  }
  await cp(join(root, "assets"), join(staging, "assets"), { recursive: true });
  await cp(join(root, "README.md"), join(staging, "README.md"));
  await cp(join(root, "../../LICENSE"), join(staging, "LICENSE"));
  await writeFile(join(staging, "package.json"), `${JSON.stringify({
    name: workspace.name,
    version: workspace.version,
    type: workspace.type,
    engines: { node: nodeEngine },
    license: "LGPL-3.0-only",
    exports: workspace.exports,
    dependencies,
    optionalDependencies,
    peerDependencies,
    peerDependenciesMeta: { electron: { optional: true }, react: { optional: true } },
  }, null, 2)}\n`);
  execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", destination], { cwd: staging, stdio: "inherit" });
} finally {
  await rm(staging, { recursive: true, force: true });
}
