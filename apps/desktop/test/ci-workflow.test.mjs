import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [
  ciWorkflowSource,
  desktopPackageSource,
  agentRuntimePackageSource,
  i18nPackageSource,
  pluginSdkPackageSource,
  sharedPackageSource,
  releaseAsarScriptSource,
] = await Promise.all([
  read("../../../.github/workflows/ci.yml"),
  read("../package.json"),
  read("../../../packages/agent-runtime/package.json"),
  read("../../../packages/i18n/package.json"),
  read("../../../packages/plugin-sdk/package.json"),
  read("../../../packages/shared/package.json"),
  read("../../../scripts/export-linux-asar.mjs"),
]);

test("CI skips documentation-only pushes and pull requests", () => {
  assert.equal(
    (ciWorkflowSource.match(/- 'docs\/\*\*'/g) ?? []).length,
    2,
    "docs path is ignored by push and pull_request triggers",
  );
  assert.equal(
    (ciWorkflowSource.match(/- '\*\*\/\*\.md'/g) ?? []).length,
    2,
    "Markdown files are ignored by push and pull_request triggers",
  );
  assert.match(ciWorkflowSource, /^  workflow_dispatch:/m);
});

test("CI does not typecheck workspace dependencies twice", () => {
  for (const source of [
    agentRuntimePackageSource,
    i18nPackageSource,
    pluginSdkPackageSource,
    sharedPackageSource,
  ]) {
    assert.match(JSON.parse(source).scripts.build, /^tsc\b/);
  }

  assert.match(
    ciWorkflowSource,
    /run: pnpm --filter @pi-desktop\/desktop typecheck/,
  );
  assert.doesNotMatch(ciWorkflowSource, /run: pnpm typecheck/);
});

test("Linux ASAR export script produces architecture-scoped filenames", () => {
  assert.match(
    releaseAsarScriptSource,
    /linuxUnpackedDirName\(releaseArch\)\}\/resources\/app\.asar/,
  );
  assert.match(
    releaseAsarScriptSource,
    /loom-\$\{releaseVersion\}-linux-\$\{releaseArch\}\.asar/,
  );
});

test("the Linux and macOS package configs support target architectures cleanly", () => {
  const build = JSON.parse(desktopPackageSource).build;
  // electron-builder prefers a target's configured arch list over the CLI
  // `--x64`/`--arm64` flag, so pinning both here would restrict target selection.
  for (const entry of build.linux.target) {
    assert.equal(
      entry.arch,
      undefined,
      `linux target ${entry.target} must not pin an arch`,
    );
  }
  assert.match(
    build.linux.artifactName,
    /-linux-\$\{arch\}\.\$\{ext\}$/,
    "the AppImage name carries its architecture",
  );
  assert.equal(build.deb.artifactName, "loom_${version}_${arch}.${ext}");
  assert.equal(build.rpm.artifactName, "loom-${version}-${arch}.${ext}");
  assert.equal(
    build.mac.artifactName,
    "loom-${version}-${arch}-mac.${ext}",
    "macOS ZIP names include the target architecture",
  );
  assert.equal(
    build.dmg.artifactName,
    "loom-${version}-${arch}.${ext}",
    "macOS DMG names include the target architecture",
  );
});

test("removed GitHub Actions release/package/mirror workflows and signing scripts stay absent", async () => {
  for (const removedFile of [
    "../../../.github/workflows/release.yml",
    "../../../.github/workflows/linux-package.yml",
    "../../../.github/workflows/mirror-to-cnb.yml",
    "../../../scripts/release-macos.sh",
    "../../../scripts/macos-signing-watchdog.mjs",
    "../../../scripts/notarize-and-staple-macos-release-dmg.sh",
    "../../../scripts/verify-macos-release.sh",
  ]) {
    await assert.rejects(access(new URL(removedFile, import.meta.url)), { code: "ENOENT" });
  }
});
