#!/usr/bin/env node
import { execSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Always build workspace dependencies required by Electron
execSync("pnpm run build:deps", { stdio: "inherit" });

// On Windows, host-core is still Rust-based; on macOS and Linux, Python Host is the default
if (process.platform === "win32") {
  execSync("cargo build --manifest-path ../../Cargo.toml -p host-core", { stdio: "inherit" });
}
