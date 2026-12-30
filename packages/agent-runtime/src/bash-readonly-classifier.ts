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

function isSedScriptReadOnly(script: string): boolean {
  let i = 0;
  const len = script.length;
  const skipWsAndSeparators = () => {
    while (i < len && /[\s;]/.test(script[i]!)) i += 1;
  };
  const skipAddress = () => {
    while (i < len) {
      while (i < len && /[\s,]/.test(script[i]!)) i += 1;
      const ch = script[i];
      if (!ch) break;
      if (ch === "$" || ch === "!") {
        i += 1;
        continue;
      }
      if (/[0-9]/.test(ch)) {
        while (i < len && /[0-9]/.test(script[i]!)) i += 1;
        if (script[i] === "+" || script[i] === "~") {
          i += 1;
          while (i < len && /[0-9]/.test(script[i]!)) i += 1;
        }
        continue;
      }
      if (ch === "/") {
        i += 1;
        while (i < len) {
          if (script[i] === "\\") {
            i += 2;
            continue;
          }
          if (script[i] === "/") {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (ch === "\\") {
        const delim = script[i + 1];
        if (!delim) return;
        i += 2;
        while (i < len) {
          if (script[i] === "\\") {
            i += 2;
            continue;
          }
          if (script[i] === delim) {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
      break;
    }
  };

  while (i < len) {
    skipWsAndSeparators();
    if (i >= len) break;
    if (script[i] === "#") {
      while (i < len && script[i] !== "\n") i += 1;
      continue;
    }
    if (script[i] === "{" || script[i] === "}") {
      i += 1;
      continue;
    }
    skipAddress();
    while (i < len && /[ \t!]/.test(script[i]!)) i += 1;
    if (i >= len) break;
    const cmd = script[i]!;
    if (cmd === "w" || cmd === "W" || cmd === "e") {
      return false;
    }
    if (cmd === "s" || cmd === "y") {
      const delim = script[i + 1];
      if (!delim) return false;
      i += 2;
      let delimsSeen = 0;
      while (i < len && delimsSeen < 2) {
        if (script[i] === "\\") {
          i += 2;
          continue;
        }
        if (script[i] === delim) {
          delimsSeen += 1;
        }
        i += 1;
      }
      if (cmd === "s") {
        while (i < len && /[A-Za-z0-9]/.test(script[i]!)) {
          const flag = script[i]!;
          if (flag === "w" || flag === "W" || flag === "e") {
            return false;
          }
          i += 1;
        }
      }
      continue;
    }
    // Single-line / remainder commands (e.g., p, d, n, q, a, i, c, b, t, :) consume until `;` or `\n`.
    while (i < len && script[i] !== ";" && script[i] !== "\n" && script[i] !== "}") {
      if (script[i] === "\\") {
        i += 2;
        continue;
      }
      i += 1;
    }
  }
  return true;
}

function isSortReadOnly(args: string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (arg === "-o" || arg === "--output" || arg.startsWith("--output=")) return false;
    if (/^-[A-Za-z]+$/.test(arg) && arg.includes("o")) return false;
    if (arg.startsWith("-o") && arg.length > 2) return false;
  }
  return true;
}

function isUniqReadOnly(args: string[]): boolean {
  let positionalCount = 0;
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!afterDoubleDash) {
      if (arg === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (arg === "-f" || arg === "-s" || arg === "-w" || arg === "--skip-fields" || arg === "--skip-chars" || arg === "--check-chars") {
        i += 1;
        continue;
      }
      if (arg.startsWith("-") && arg !== "-") continue;
    }
    positionalCount += 1;
    if (positionalCount >= 2) return false;
  }
  return true;
}

function isYqReadOnly(args: string[]): boolean {
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === "-i" || arg === "--inplace") return false;
    if (/^-[A-Za-z]+$/.test(arg) && arg.includes("i")) return false;
  }
  return true;
}

function isRgReadOnly(args: string[]): boolean {
  for (const arg of args) {
    if (arg === "--") break;
    if (
      arg === "--pre" ||
      arg.startsWith("--pre=") ||
      arg === "--pre-glob" ||
      arg.startsWith("--pre-glob=")
    ) {
      return false;
    }
  }
  return true;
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
      if (arg === "--no-pager") {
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
    const subArgs = args.slice(idx + 1);
    if (sub === "diff" || sub === "log") {
      if (subArgs.some((arg) => arg === "--output" || arg.startsWith("--output="))) {
        return false;
      }
      return true;
    }
    if (sub === "grep") {
      if (
        subArgs.some(
          (arg) =>
            arg === "--open-files-in-pager" ||
            arg.startsWith("--open-files-in-pager=") ||
            arg === "-O",
        )
      ) {
        return false;
      }
      return true;
    }
    if (GIT_READONLY_SUBCOMMANDS.has(sub)) return true;
    if (sub === "branch") {
      return !subArgs.some((arg) => GIT_MUTATING_BRANCH_FLAGS.has(arg));
    }
    return false;
  }

  if (cmd === "find") {
    return !args.some((arg) => FIND_MUTATING_FLAGS.has(arg));
  }

  if (cmd === "sort") {
    return isSortReadOnly(args);
  }

  if (cmd === "uniq") {
    return isUniqReadOnly(args);
  }

  if (cmd === "yq") {
    return isYqReadOnly(args);
  }

  if (cmd === "rg") {
    return isRgReadOnly(args);
  }

  if (cmd === "sed") {
    let sawExpressionFlag = false;
    let sawPositionalScript = false;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (arg === "--") break;
      if (
        arg === "-i" ||
        arg.startsWith("-i") ||
        arg === "--in-place" ||
        arg.startsWith("--in-place=") ||
        arg === "-f" ||
        arg === "--file" ||
        arg.startsWith("--file=") ||
        (/^-[A-Za-z]+$/.test(arg) && arg.includes("f"))
      ) {
        return false;
      }
      if (arg === "-e" || arg === "--expression") {
        sawExpressionFlag = true;
        const script = args[i + 1];
        if (script === undefined || !isSedScriptReadOnly(script)) return false;
        i += 1;
        continue;
      }
      if (arg.startsWith("--expression=")) {
        sawExpressionFlag = true;
        if (!isSedScriptReadOnly(arg.slice("--expression=".length))) return false;
        continue;
      }
      if (arg.startsWith("-e") && arg.length > 2) {
        sawExpressionFlag = true;
        if (!isSedScriptReadOnly(arg.slice(2))) return false;
        continue;
      }
      if (arg.startsWith("-")) continue;
      if (!sawExpressionFlag && !sawPositionalScript) {
        sawPositionalScript = true;
        if (!isSedScriptReadOnly(arg)) return false;
      }
    }
    return true;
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
