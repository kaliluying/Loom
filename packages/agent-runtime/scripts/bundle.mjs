import { build } from "esbuild";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const outputDir = join(packageRoot, "dist-bundle");

const resizeWorkerBanner = [
  "import { createRequire as __piCreateRequire } from 'node:module';",
  "import { fileURLToPath as __piFileURLToPath } from 'node:url';",
  "import { dirname as __piDirname } from 'node:path';",
  "const require = __piCreateRequire(import.meta.url);",
  "const __dirname = __piDirname(__piFileURLToPath(import.meta.url));",
].join(" ");
const banner = "import { createRequire as __piCreateRequire } from 'node:module'; const require = __piCreateRequire(import.meta.url);";

async function bundleImageResizeAssets(directory) {
  const codingAgentEntry = fileURLToPath(
    import.meta.resolve("@earendil-works/pi-coding-agent"),
  );
  const codingAgentRequire = createRequire(codingAgentEntry);
  const photonEntry = codingAgentRequire.resolve("@silvia-odwyer/photon-node");
  const chunksDirectory = join(directory, "chunks");
  await mkdir(chunksDirectory, { recursive: true });
  await build({
    entryPoints: [join(dirname(codingAgentEntry), "utils/image-resize-worker.js")],
    bundle: true,
    platform: "node",
    format: "esm",
    minify: true,
    outfile: join(chunksDirectory, "image-resize-worker.js"),
    banner: { js: resizeWorkerBanner },
  });
  await copyFile(
    join(dirname(photonEntry), "photon_rs_bg.wasm"),
    join(chunksDirectory, "photon_rs_bg.wasm"),
  );
}

async function bundleCodemodeAssets(directory) {
  const codemodeWorkerEntry = fileURLToPath(
    import.meta.resolve("@earendil-works/pi-codemode/worker"),
  );
  const codemodeRequire = createRequire(codemodeWorkerEntry);
  const quickjsWasmPath = codemodeRequire.resolve("quickjs-wasi/quickjs.wasm");
  const chunksDirectory = join(directory, "chunks");
  await mkdir(chunksDirectory, { recursive: true });
  await build({
    entryPoints: [codemodeWorkerEntry],
    bundle: true,
    platform: "node",
    format: "esm",
    minify: true,
    outfile: join(chunksDirectory, "codemode-worker.js"),
    banner: { js: banner },
  });
  await copyFile(
    quickjsWasmPath,
    join(chunksDirectory, "quickjs.wasm"),
  );
}

export async function writeBundlePackageManifest(directory) {
  await writeFile(
    join(directory, "package.json"),
    `${JSON.stringify({ type: "module" }, null, 2)}\n`,
  );
}

function createSidecarLazyChunkPlugin() {
  const lazyTargets = new Map([
    ["./runtime.js", "./chunks/runtime.js"],
    ["./native-pi-session.js", "./chunks/native-pi-session.js"],
  ]);
  return {
    name: "loom-sidecar-lazy-chunks",
    setup(buildCtx) {
      buildCtx.onResolve({ filter: /^\.\/(runtime|native-pi-session)\.js$/ }, (args) => {
        if (!args.importer.endsWith("/sidecar.ts") && !args.importer.endsWith("\\sidecar.ts")) {
          return null;
        }
        const rewritten = lazyTargets.get(args.path);
        return rewritten ? { path: rewritten, external: true } : null;
      });
    },
  };
}

async function bundleLazySidecarChunks(directory) {
  const chunksDirectory = join(directory, "chunks");
  await mkdir(chunksDirectory, { recursive: true });
  const targets = [
    { entry: "src/runtime.ts", outfile: "runtime.js" },
    { entry: "src/native-pi-session.ts", outfile: "native-pi-session.js" },
  ];
  await Promise.all(
    targets.map((target) =>
      build({
        entryPoints: [join(packageRoot, target.entry)],
        bundle: true,
        platform: "node",
        format: "esm",
        minify: true,
        splitting: false,
        outfile: join(chunksDirectory, target.outfile),
        define: { PI_BUNDLED_NODE: "true" },
        banner: { js: banner },
      }),
    ),
  );
}

export async function bundleAgentRuntime(outputDir = join(packageRoot, "dist-bundle")) {
  await mkdir(dirname(outputDir), { recursive: true });
  const stagingDir = await mkdtemp(join(dirname(outputDir), ".dist-bundle-stage-"));
  const backupDir = join(dirname(outputDir), `.dist-bundle-backup-${randomUUID()}`);
  let previousOutputMoved = false;

  try {
    await build({
      entryPoints: [join(packageRoot, "src/sidecar.ts")],
      bundle: true,
      platform: "node",
      format: "esm",
      minify: true,
      splitting: false,
      outdir: stagingDir,
      entryNames: "sidecar",
      define: { PI_BUNDLED_NODE: "true" },
      banner: { js: banner },
      plugins: [createSidecarLazyChunkPlugin()],
    });

    await bundleLazySidecarChunks(stagingDir);
    await bundleImageResizeAssets(stagingDir);
    await bundleCodemodeAssets(stagingDir);
    await writeBundlePackageManifest(stagingDir);

    try {
      await rename(outputDir, backupDir);
      previousOutputMoved = true;
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        // A first build has no previous output to preserve.
      } else {
        throw error;
      }
    }

    try {
      await rename(stagingDir, outputDir);
    } catch (error) {
      if (previousOutputMoved) {
        try {
          await rename(backupDir, outputDir);
          previousOutputMoved = false;
        } catch (restoreError) {
          throw new AggregateError(
            [error, restoreError],
            "Could not install the new sidecar bundle or restore the previous bundle",
          );
        }
      }
      throw error;
    }

    if (previousOutputMoved) {
      await rm(backupDir, { recursive: true });
      previousOutputMoved = false;
    }
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
    if (!previousOutputMoved) await rm(backupDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await bundleAgentRuntime();
}
