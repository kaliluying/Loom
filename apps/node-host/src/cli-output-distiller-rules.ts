/**
 * Pure per-family CLI output distillation rules.
 * Keeps every failure, diagnostic, changed hunk, file name, and summary line intact.
 */

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const DIFF_CONTEXT_KEEP_EDGE = 2;

const PASS_LINE_RE =
  /^\s*(?:[✓✔√]|PASS\b|PASSED\b|ok\s+\d+\b|test\s+\S+.*\.\.\.\s+ok\b|.*\bPASSED\b\s*(?:\[\s*\d+%\]|\(\d+.*?\))?\s*$)/;
const FAIL_START_RE =
  /^\s*(?:FAIL\b|FAILED\b|ERROR\b|[✖✕×●]|not ok\s+\d+\b|failures:|---- .+ stdout ----|____ .+ ____|AssertionError\b|TypeError\b|ReferenceError\b|SyntaxError\b|error\[E\d+\]|panicked at\b|test\s+\S+.*\.\.\.\s+FAILED\b|.*\bFAILED\b\s*(?:\[|\(|$))/;
const SUMMARY_LINE_RE =
  /^\s*(?:Test Files\b|Tests\b|Suites?\b|Snapshots?\b|Duration\b|Start at\b|Time:|test result:|ℹ\s+(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b|#{1}\s+(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b|=+\s+.*(?:passed|failed|error|skipped).*?=+|Ran \d+ test)/i;

const DIAG_LINE_RE =
  /(?:\berror\b|\bwarning\b|\bwarn\b|\bfailed\b|\bfatal\b|ERR!|\bTS\d{4}\b|\blint\/|\bFound \d+ error|\bChecked \d+ file|[✖✕×]|:\d+:\d+|\(\d+,\d+\))/i;
const BUILD_NOISE_RE =
  /^\s*(?:transforming\s*\(|computing gzip size|rendering chunks|dist\/\S+\s+[\d.]+\s*[kMGT]?B|\+\s*\S+\s+[\d.]+\s*m?s|>\s+@?\S+|vite v[\d.]+|building for |built in |✓ built|•\s|ℹ\s|Compiling\s+|Checking\s+|Downloading\s+|Downloaded\s+|Finished\s+dev|Finished\s+release)/i;

export function stripAnsiAndCr(text: string): string {
  const noAnsi = text.replace(ANSI_ESCAPE_RE, "");
  if (!noAnsi.includes("\r")) return noAnsi;
  const lines = noAnsi.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.includes("\r")) continue;
    const parts = line.split("\r");
    let kept = "";
    for (let j = parts.length - 1; j >= 0; j -= 1) {
      if (parts[j]!.length > 0) {
        kept = parts[j]!;
        break;
      }
    }
    lines[i] = kept;
  }
  return lines.join("\n");
}

function compactPathList(files: string[]): string {
  if (files.length < 4) return files.join(", ");
  const byDir = new Map<string, string[]>();
  for (const file of files) {
    const slash = file.lastIndexOf("/");
    const dir = slash >= 0 ? file.slice(0, slash) : ".";
    const name = slash >= 0 ? file.slice(slash + 1) : file;
    let list = byDir.get(dir);
    if (!list) {
      list = [];
      byDir.set(dir, list);
    }
    list.push(name);
  }
  const parts: string[] = [];
  for (const [dir, names] of byDir.entries()) {
    if (names.length === 1) {
      parts.push(dir === "." ? names[0]! : `${dir}/${names[0]!}`);
    } else {
      parts.push(dir === "." ? names.join(", ") : `${dir}/: {${names.join(", ")}}`);
    }
  }
  return parts.join("; ");
}

export function distillGitStatus(raw: string): string {
  const lines = stripAnsiAndCr(raw).split("\n");
  const header: string[] = [];
  const categories = new Map<string, string[]>();
  let section: "staged" | "unstaged" | "untracked" | "unmerged" | null = null;
  const push = (key: string, value: string) => {
    let list = categories.get(key);
    if (!list) {
      list = [];
      categories.set(key, list);
    }
    list.push(value);
  };
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('(use "git ') || line.startsWith("no changes added to commit") || line.startsWith("Your branch is ")) {
      continue;
    }
    if (line.startsWith("On branch ") || line.startsWith("HEAD detached")) header.push(line);
    else if (line === "Changes to be committed:") section = "staged";
    else if (line === "Changes not staged for commit:") section = "unstaged";
    else if (line === "Unmerged paths:") section = "unmerged";
    else if (line === "Untracked files:") section = "untracked";
    else if (section === "untracked") push("untracked", line);
    else if (section === "staged") {
      const m = /^([a-z ]+):\s+(.+)$/.exec(line);
      push(m ? `staged:${m[1]!.trim()}` : "staged", m ? m[2]! : line);
    } else if (section === "unstaged") {
      const m = /^([a-z ]+):\s+(.+)$/.exec(line);
      push(m ? m[1]!.trim() : "modified", m ? m[2]! : line);
    } else if (section === "unmerged") {
      const m = /^([a-z ]+):\s+(.+)$/.exec(line);
      push("conflicted", m ? `${m[1]!.trim()}: ${m[2]!}` : line);
    } else if (/^[MADRCU?!]{1,2}\s+/.test(rawLine)) {
      const code = rawLine.slice(0, 2).trim();
      push(code === "??" ? "untracked" : code, rawLine.slice(3).trim());
    } else {
      header.push(line);
    }
  }
  if (categories.size === 0) return raw;
  const counts = Array.from(categories.entries()).map(([k, v]) => `${k}: ${v.length}`);
  const out: string[] = [];
  if (header.length > 0) out.push(header.join(" | "));
  out.push(`summary: ${counts.join(", ")}`);
  for (const [key, files] of categories.entries()) {
    out.push(`${key} (${files.length}): ${compactPathList(files)}`);
  }
  return out.join("\n");
}

export function distillGitDiff(raw: string): string {
  const lines = stripAnsiAndCr(raw).split("\n");
  const body: string[] = [];
  let contextBuffer: string[] = [];
  let filesChanged = 0;
  let additions = 0;
  let deletions = 0;
  const flushContext = () => {
    if (contextBuffer.length === 0) return;
    if (contextBuffer.length > DIFF_CONTEXT_KEEP_EDGE * 2 + 1) {
      for (let i = 0; i < DIFF_CONTEXT_KEEP_EDGE; i += 1) body.push(contextBuffer[i]!);
      body.push(`  ... (${contextBuffer.length - DIFF_CONTEXT_KEEP_EDGE * 2} unchanged context lines omitted)`);
      for (let i = contextBuffer.length - DIFF_CONTEXT_KEEP_EDGE; i < contextBuffer.length; i += 1) {
        body.push(contextBuffer[i]!);
      }
    } else {
      for (const line of contextBuffer) body.push(line);
    }
    contextBuffer = [];
  };
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      flushContext();
      filesChanged += 1;
      body.push(line);
      continue;
    }
    if (line.startsWith("index ") && body.length > 0 && body[body.length - 1]!.startsWith("diff --git ")) continue;
    if (line.startsWith(" ") && !line.startsWith("  ... (")) {
      contextBuffer.push(line);
      continue;
    }
    flushContext();
    if (line.startsWith("+") && !line.startsWith("+++ ")) additions += 1;
    else if (line.startsWith("-") && !line.startsWith("--- ")) deletions += 1;
    body.push(line);
  }
  flushContext();
  if (filesChanged > 0) body.unshift(`diff summary: ${filesChanged} file(s) changed, +${additions} -${deletions}`);
  return body.join("\n");
}

export function distillGitLog(raw: string): string {
  const lines = stripAnsiAndCr(raw).split("\n");
  const entries: string[] = [];
  let sha = "";
  let author = "";
  let date = "";
  let subjectLines: string[] = [];
  const flush = () => {
    if (!sha) return;
    const subject = subjectLines.join(" | ").trim();
    const parts = [sha.slice(0, 8)];
    if (date) parts.push(date);
    if (author) parts.push(author);
    entries.push(subject ? `${parts.join(" ")}: ${subject}` : parts.join(" "));
    sha = "";
    author = "";
    date = "";
    subjectLines = [];
  };
  for (const line of lines) {
    const commitMatch = /^commit ([0-9a-f]{7,40})/.exec(line);
    if (commitMatch) {
      flush();
      sha = commitMatch[1]!;
      continue;
    }
    if (line.startsWith("Author:")) author = line.slice(7).replace(/<[^>]+>/g, "").trim();
    else if (line.startsWith("Date:")) date = line.slice(5).trim().replace(/\s+[+-]\d{4}$/, "");
    else if (!line.startsWith("Merge:") && line.trim()) subjectLines.push(line.trim());
  }
  flush();
  return entries.length > 0 ? entries.join("\n") : raw;
}

export function distillTestRunner(raw: string): string {
  const lines = stripAnsiAndCr(raw).split("\n");
  const out: string[] = [];
  let passedRun = 0;
  let inFailureBlock = false;
  const flushPassed = () => {
    if (passedRun > 0) {
      out.push(`[... ${passedRun} passed tests collapsed]`);
      passedRun = 0;
    }
  };
  for (const line of lines) {
    if (!line.trim()) {
      if (inFailureBlock) out.push(line);
      continue;
    }
    if (SUMMARY_LINE_RE.test(line)) {
      flushPassed();
      inFailureBlock = false;
      out.push(line);
      continue;
    }
    if (FAIL_START_RE.test(line)) {
      flushPassed();
      inFailureBlock = true;
      out.push(line);
      continue;
    }
    if (PASS_LINE_RE.test(line)) {
      if (inFailureBlock && !/^\s*(?:PASS\b|ok\s+\d+\b|[✓✔])/.test(line)) {
        out.push(line);
      } else {
        inFailureBlock = false;
        passedRun += 1;
      }
      continue;
    }
    if (inFailureBlock) out.push(line);
    else {
      flushPassed();
      out.push(line);
    }
  }
  flushPassed();
  return out.join("\n");
}

export function distillBuildLint(raw: string): string {
  const lines = stripAnsiAndCr(raw).split("\n");
  const out: string[] = [];
  let droppedNoise = 0;
  let diagContextRemaining = 0;
  let lastLine = "";
  const flushNoise = () => {
    if (droppedNoise > 0) {
      out.push(`[... ${droppedNoise} build/progress lines omitted]`);
      droppedNoise = 0;
    }
  };
  for (const line of lines) {
    if (!line.trim()) {
      if (diagContextRemaining > 0) {
        out.push(line);
        diagContextRemaining -= 1;
      }
      continue;
    }
    if (DIAG_LINE_RE.test(line)) {
      flushNoise();
      out.push(line);
      diagContextRemaining = 4;
      lastLine = line;
      continue;
    }
    if (diagContextRemaining > 0) {
      out.push(line);
      diagContextRemaining -= 1;
      lastLine = line;
      continue;
    }
    if (BUILD_NOISE_RE.test(line) || line === lastLine) {
      droppedNoise += 1;
      continue;
    }
    flushNoise();
    out.push(line);
    lastLine = line;
  }
  flushNoise();
  return out.join("\n");
}

function distillLsListing(lines: string[]): string | null {
  const entries: string[] = [];
  let dirs = 0;
  let files = 0;
  let matched = 0;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /^total\s+\d+$/.test(line)) continue;
    const m = /^([bcdlps-][rwxstST@+.-]{9,})\s+\d+\s+\S+\s+\S+\s+\d+\s+\S+\s+\d+\s+\S+\s+(.+)$/.exec(line);
    if (!m) continue;
    matched += 1;
    const mode = m[1]!;
    const name = m[2]!;
    if (name === "." || name === "..") continue;
    if (mode.startsWith("d")) {
      dirs += 1;
      entries.push(`${name}/`);
    } else {
      files += 1;
      entries.push(name);
    }
  }
  if (matched < 5) return null;
  return `total ${dirs + files} entries (${dirs} dirs, ${files} files)\n${entries.join(", ")}`;
}

function distillFindListing(lines: string[]): string | null {
  const byDir = new Map<string, string[]>();
  let totalPaths = 0;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const normalized = line.startsWith("./") ? line.slice(2) : line;
    const slash = normalized.lastIndexOf("/");
    const dir = slash >= 0 ? normalized.slice(0, slash) : ".";
    const name = slash >= 0 ? normalized.slice(slash + 1) : normalized;
    let list = byDir.get(dir);
    if (!list) {
      list = [];
      byDir.set(dir, list);
    }
    list.push(name);
    totalPaths += 1;
  }
  if (totalPaths < 5) return null;
  const out = [`${totalPaths} paths across ${byDir.size} dirs`];
  for (const [dir, names] of byDir.entries()) out.push(`${dir}/: ${names.join(", ")}`);
  return out.join("\n");
}

export function distillDirectoryListing(raw: string): string {
  const lines = stripAnsiAndCr(raw).split("\n");
  return distillLsListing(lines) ?? distillFindListing(lines) ?? raw;
}
