/**
 * Conservative static classifier for shell commands.
 *
 * Returns `true` only when a command is demonstrably read-only using an
 * allowlist of safe utilities and subcommands, with no file redirections,
 * command substitutions, subshells, or mutating flags. Any ambiguous or
 * unrecognized syntax returns `false` so the batch stays sequential.
 */

const SIMPLE_READONLY_COMMANDS = new Set([
  "ls",
  "ll",
  "cat",
  "head",
  "tail",
  "wc",
  "pwd",
  "whoami",
  "id",
  "uname",
  "hostname",
  "date",
  "which",
  "type",
  "stat",
  "file",
  "du",
  "df",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "echo",
  "printf",
  "true",
  "false",
  "test",
  "[",
  "env",
  "printenv",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "ack",
  "sort",
  "uniq",
  "cut",
  "tr",
  "nl",
  "tac",
  "rev",
  "diff",
  "cmp",
  "comm",
  "jq",
  "yq",
  "tree",
  "bat",
  "fd",
  "less",
  "more",
  "column",
  "paste",
  "join",
  "fold",
  "fmt",
  "strings",
  "hexdump",
  "od",
  "cksum",
  "shasum",
  "sha256sum",
  "md5",
  "md5sum",
]);

const GIT_READONLY_SUBCOMMANDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "rev-list",
  "ls-files",
  "ls-tree",
  "ls-remote",
  "cat-file",
  "grep",
  "blame",
  "shortlog",
  "describe",
  "merge-base",
  "name-rev",
  "for-each-ref",
  "show-ref",
  "check-ignore",
  "check-attr",
  "count-objects",
  "verify-commit",
  "verify-tag",
]);

const GIT_MUTATING_BRANCH_FLAGS = new Set([
  "-d",
  "-D",
  "-m",
  "-M",
  "-c",
  "-C",
  "--delete",
  "--move",
  "--copy",
  "--set-upstream-to",
  "--unset-upstream",
  "--edit-description",
]);

const VERSION_ONLY_RUNTIMES = new Set([
  "node",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "python",
  "python3",
  "go",
  "rustc",
  "cargo",
  "java",
  "git",
]);

const FIND_MUTATING_FLAGS = new Set([
  "-delete",
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
]);

/**
 * Split a command string on top-level `|`, `&&`, `||`, and `;` operators while
 * respecting single/double quotes and backslash escapes. Returns `null` when
 * quotes are unclosed or unsupported shell syntax (subshells, command
 * substitution, unsafe redirections) is detected.
 */
function splitReadOnlySegments(command: string): string[][] | null {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;

  const pushToken = () => {
    if (hasToken) {
      tokens.push(current);
      current = "";
      hasToken = false;
    }
  };

  const pushSegment = () => {
    pushToken();
    if (tokens.length > 0) {
      segments.push(tokens);
      tokens = [];
    }
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    const next = command[i + 1];

    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      continue;
    }

    if (inDouble) {
      if (ch === "\\") {
        if (next === undefined) return null;
        current += next;
        i += 1;
        continue;
      }
      if (ch === "`" || (ch === "$" && next === "(")) {
        return null;
      }
      if (ch === '"') {
        inDouble = false;
      } else {
        current += ch;
      }
      continue;
    }

    // Outside quotes.
    if (ch === "\\") {
      if (next === undefined) return null;
      hasToken = true;
      current += next;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (ch === "`" || ch === "(" || ch === ")" || (ch === "$" && next === "(")) {
      return null;
    }
    if (ch === "\n") {
      pushSegment();
      continue;
    }
    if (ch === ";") {
      pushSegment();
      continue;
    }
    if (ch === "|") {
      pushSegment();
      if (next === "|") i += 1;
      continue;
    }
    if (ch === "&") {
      if (next === "&") {
        pushSegment();
        i += 1;
        continue;
      }
      // Backgrounding `&` is not allowed in read-only parallel batch.
      return null;
    }
    if (ch === ">") {
      // Allow only `2>&1` and `2>/dev/null` (or `>/dev/null`).
      if (current === "2" || current === "1" || current === "") {
        const rest = command.slice(i);
        const safeRedirect = /^>&1(?=\s|$|[|;&])|^>\s*\/dev\/null(?=\s|$|[|;&])/.exec(rest);
        if (safeRedirect) {
          current = "";
          hasToken = false;
          i += safeRedirect[0].length - 1;
          continue;
        }
      }
      return null;
    }
    if (ch === "<") {
      // Reject input redirections / here-docs conservatively.
      return null;
    }
    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }
    hasToken = true;
    current += ch;
  }

  if (inSingle || inDouble) return null;
  pushSegment();
  return segments.length > 0 ? segments : null;
}

function isReadOnlySegment(tokens: string[]): boolean {
  if (tokens.length === 0) return false;
  const cmd = tokens[0]!;
  const args = tokens.slice(1);

  if (VERSION_ONLY_RUNTIMES.has(cmd)) {
    if (args.length === 1 && (args[0] === "-v" || args[0] === "-V" || args[0] === "--version")) {
      return true;
    }
  }

  if (cmd === "git") {
    // Skip global options that don't mutate (e.g. -C <dir>, --no-pager).
    let idx = 0;
    while (idx < args.length) {
      const arg = args[idx]!;
      if (arg === "--no-pager" || arg === "-p" || arg === "--paginate") {
        idx += 1;
        continue;
      }
      if (arg === "-C" && idx + 1 < args.length) {
        idx += 2;
        continue;
      }
      if (arg.startsWith("-")) return false;
      break;
    }
    const sub = args[idx];
    if (!sub) return false;
    if (GIT_READONLY_SUBCOMMANDS.has(sub)) return true;
    if (sub === "branch") {
      return !args.slice(idx + 1).some((arg) => GIT_MUTATING_BRANCH_FLAGS.has(arg));
    }
    return false;
  }

  if (cmd === "find") {
    return !args.some((arg) => FIND_MUTATING_FLAGS.has(arg));
  }

  if (cmd === "sed") {
    const hasInPlace = args.some(
      (arg) => arg === "-i" || arg.startsWith("-i") || arg === "--in-place" || arg.startsWith("--in-place="),
    );
    return !hasInPlace;
  }

  if (SIMPLE_READONLY_COMMANDS.has(cmd)) {
    return true;
  }

  return false;
}

/**
 * Returns `true` if `command` is statically proven to be read-only and safe to
 * execute concurrently with other read-only operations.
 */
export function isReadOnlyBashCommand(command: string): boolean {
  if (typeof command !== "string") return false;
  const trimmed = command.trim();
  if (!trimmed) return false;
  const segments = splitReadOnlySegments(trimmed);
  if (!segments) return false;
  return segments.every(isReadOnlySegment);
}
