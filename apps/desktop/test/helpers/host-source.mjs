import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const hostRoot = fileURLToPath(new URL("../../../python-host/pi_host/", import.meta.url));

function sourceFilesSync(directory) {
  return readdirSync(directory, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name))
    .flatMap((entry) => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) return sourceFilesSync(path);
      return entry.isFile() && path.endsWith(".py") ? [path] : [];
    });
}

/**
 * Read the Python Host as one contract surface: `store.py` fronts a set of
 * domain mixins, and a behavior assertion should not break because the method
 * it pins moved between them.
 */
export function readHostSourceSync() {
  return sourceFilesSync(hostRoot)
    .filter((path) => !path.endsWith("/__init__.py"))
    .map((path) => `\n# ${relative(hostRoot, path)}\n${readFileSync(path, "utf8")}`)
    .join("\n");
}
