import { cp, mkdir, mkdtemp, rename, rm, writeFile, chmod } from "node:fs/promises";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const pythonHostDir = join(repoRoot, "apps/python-host");
const defaultOutputDir = join(pythonHostDir, "dist-bundle-linux");

async function setExecutableRecursively(directory) {
  if (!existsSync(directory)) return;
  const entries = readdirSync(directory);
  for (const entry of entries) {
    const fullPath = join(directory, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      await setExecutableRecursively(fullPath);
    } else {
      await chmod(fullPath, 0o755);
    }
  }
}

export async function bundlePythonHostLinux(outputDir = defaultOutputDir) {
  const venvDir = join(pythonHostDir, ".venv");
  if (!existsSync(venvDir)) {
    throw new Error(`Python Host virtualenv not found at ${venvDir}. Run uv sync first.`);
  }

  await mkdir(dirname(outputDir), { recursive: true });
  const stagingDir = await mkdtemp(join(dirname(outputDir), ".dist-linux-stage-"));
  const backupDir = join(dirname(outputDir), `.dist-linux-backup-${Date.now()}`);
  let previousMoved = false;

  try {
    // 1. Copy pi_host and agent_host packages
    await cp(join(pythonHostDir, "pi_host"), join(stagingDir, "pi_host"), {
      recursive: true,
      filter: (source) => !source.includes("__pycache__") && !source.endsWith(".pyc"),
    });
    if (existsSync(join(pythonHostDir, "agent_host"))) {
      await cp(join(pythonHostDir, "agent_host"), join(stagingDir, "agent_host"), {
        recursive: true,
        filter: (source) => !source.includes("__pycache__") && !source.endsWith(".pyc"),
      });
    }

    // 2. Copy reproducible locked manifests
    if (existsSync(join(pythonHostDir, "pyproject.toml"))) {
      await cp(join(pythonHostDir, "pyproject.toml"), join(stagingDir, "pyproject.toml"));
    }
    if (existsSync(join(pythonHostDir, "uv.lock"))) {
      await cp(join(pythonHostDir, "uv.lock"), join(stagingDir, "uv.lock"));
    }

    // 3. Copy isolated standalone .venv with dereferencing for self-contained runtime
    await cp(venvDir, join(stagingDir, ".venv"), {
      recursive: true,
      dereference: true,
      filter: (source) => {
        if (source.includes("__pycache__") || source.endsWith(".pyc")) return false;
        if (source.includes(".pytest_cache")) return false;
        return true;
      },
    });

    // Ensure binaries are executable
    const binDir = join(stagingDir, ".venv", "bin");
    await setExecutableRecursively(binDir);

    // 4. Write bundle metadata
    const manifest = {
      name: "pi-desktop-python-host-linux",
      platform: "linux",
      arch: process.arch,
      glibcFloor: "2.35",
      bundledAt: new Date().toISOString(),
      entry: "pi_host.server",
      pythonVersion: "3.14",
    };
    await writeFile(join(stagingDir, "bundle-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

    // 5. Verification check: execute using isolated minimal environment
    const testPy = join(stagingDir, ".venv", "bin", "python");
    const check = spawnSync(
      testPy,
      ["-c", "import sys; import grpc; import google.protobuf; import regex; import pi_host; sys.stdout.write('verified')"],
      {
        cwd: stagingDir,
        env: { PATH: "/usr/bin:/bin", PYTHONPATH: stagingDir },
        encoding: "utf8",
      },
    );
    if (check.status !== 0 || check.stdout !== "verified") {
      throw new Error(`Bundled Python Host self-check failed: status=${check.status}, stderr=${check.stderr}`);
    }

    // 6. Atomic swap into outputDir
    try {
      await rename(outputDir, backupDir);
      previousMoved = true;
    } catch (e) {
      if (e?.code !== "ENOENT") throw e;
    }

    await rename(stagingDir, outputDir);
    if (previousMoved) {
      await rm(backupDir, { recursive: true, force: true });
      previousMoved = false;
    }
    return outputDir;
  } finally {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    if (previousMoved) {
      await rename(backupDir, outputDir).catch(() => {});
    }
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  console.log("Bundling Python Host for Linux...");
  const out = await bundlePythonHostLinux();
  console.log(`Successfully bundled to ${out}`);
}
