import { relocateStorage } from "./relocation.js";

const [source, destination, extra] = process.argv.slice(2);
if (!source || !destination || extra !== undefined) {
  process.stderr.write("usage: node-host-relocation <old-root> <copied-root>\n");
  process.exit(2);
}

void relocateStorage(source, destination).then(
  () => process.exit(0),
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  },
);
