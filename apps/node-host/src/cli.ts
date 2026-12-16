import { runNodeHostCli } from "./bootstrap.js";

export { runNodeHostCli };

runNodeHostCli(process.argv.slice(2)).catch((error) => {
  const detail = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(`${detail}\n`);
  process.exit(1);
});
