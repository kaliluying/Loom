import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const hostRoot = fileURLToPath(new URL("../../../node-host/src/", import.meta.url));

function sourceFilesSync(directory) {
  return readdirSync(directory, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name))
    .flatMap((entry) => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) return sourceFilesSync(path);
      return entry.isFile() && path.endsWith(".ts") ? [path] : [];
    });
}

export function readHostSourceSync() {
  return sourceFilesSync(hostRoot)
    .map((path) => `\n// ${relative(hostRoot, path)}\n${readFileSync(path, "utf8")}`)
    .join("\n");
}
