import { describe, expect, it } from "vitest";
import { isReadOnlyBashCommand } from "./bash-readonly-classifier.js";

describe("isReadOnlyBashCommand", () => {
  it.each([
    "ls",
    "ls -la src/",
    "cat package.json",
    "head -n 20 README.md",
    "tail -n 50 app.log",
    "wc -l src/index.ts",
    "pwd",
    "whoami",
    "uname -a",
    "which node",
    "stat package.json",
    "file dist/index.js",
    "grep -rn TODO src/",
    "rg -n foo packages/agent-runtime/src",
    "find src -name '*.ts'",
    "git status",
    "git status -s",
    "git log -n 5 --oneline",
    "git diff HEAD~1",
    "git show --stat HEAD",
    "git branch -a",
    "git rev-parse HEAD",
    "git ls-files",
    "git grep foo",
    "node -v",
    "node --version",
    "echo hello world",
    "rg foo src | head -n 10",
    "git status && git log -n 3 --oneline",
    "ls src; cat package.json",
    "ls src || pwd",
    "cat file.txt | wc -l",
    "cat file.txt | grep foo | sort | uniq -c",
  ])("classifies read-only command as true: %s", (command) => {
    expect(isReadOnlyBashCommand(command)).toBe(true);
  });

  it.each([
    "",
    "   ",
    "rm -rf dist",
    "mv a.ts b.ts",
    "cp a.ts b.ts",
    "touch foo.txt",
    "mkdir -p tmp/a",
    "rmdir tmp",
    "ln -s a b",
    "chmod +x script.sh",
    "chown user file",
    "echo hi > out.txt",
    "echo hi >> out.txt",
    "cat a.txt | tee b.txt",
    "sed -i 's/a/b/g' file.ts",
    "sed --in-place 's/a/b/g' file.ts",
    "find . -name '*.tmp' -delete",
    "find . -exec rm {} +",
    "git commit -m test",
    "git push origin main",
    "git checkout -- file.ts",
    "git reset --hard HEAD",
    "git clean -fd",
    "git add .",
    "git rm file.ts",
    "git mv a.ts b.ts",
    "git merge feat",
    "git rebase main",
    "git stash",
    "git branch -d old",
    "git branch -D old",
    "npm install foo",
    "pnpm add bar",
    "pnpm build",
    "curl -X POST https://example.com",
    "wget https://example.com/file",
    "python3 -c 'open(\"x\",\"w\")'",
    "node -e 'require(\"fs\").writeFileSync(\"x\",\"y\")'",
    "eval 'ls'",
    "exec sh",
    "cat $(whoami)",
    "echo `date`",
    "ls > /tmp/out",
    "ls 2>&1 > /tmp/out",
    "dd if=/dev/zero of=test",
    "kill -9 123",
    "unknown-custom-binary --flag",
    "(cd src && ls)",
    "sort -o out.txt file.txt",
    "sort --output=out.txt file.txt",
    "sort --output out.txt file.txt",
    "sort -ro out.txt file.txt",
    "uniq input.txt output.txt",
    "uniq -c input.txt output.txt",
    "yq -i '.a = 1' config.yaml",
    "yq --inplace '.a = 1' config.yaml",
    "rg --pre=sh foo",
    "rg --pre sh foo",
    "rg --pre-glob='*.pdf' foo",
    "git diff --output=/tmp/diff.txt",
    "git log --output=/tmp/log.txt",
    "git grep --open-files-in-pager=sh foo",
    "git -c core.pager=sh status",
    "git --paginate log",
    "git -p log",
    "sed 'w /tmp/out' file.txt",
    "sed 's/a/b/w /tmp/out' file.txt",
    "sed 's/a/b/e' file.txt",
    "sed -e 'e id' file.txt",
    "sed -f script.sed file.txt",
  ])("classifies mutating or ambiguous command as false: %s", (command) => {
    expect(isReadOnlyBashCommand(command)).toBe(false);
  });

  it("ignores operators inside quotes", () => {
    expect(isReadOnlyBashCommand("rg 'a > b' src")).toBe(true);
    expect(isReadOnlyBashCommand('grep "foo|bar" src')).toBe(true);
    expect(isReadOnlyBashCommand("git log --grep='fix && feat' -n 5")).toBe(true);
  });

  it("rejects unclosed quotes conservatively", () => {
    expect(isReadOnlyBashCommand("echo 'unclosed")).toBe(false);
    expect(isReadOnlyBashCommand('grep "unclosed src')).toBe(false);
  });

  it("allows safe fd redirections to /dev/null or 2>&1 without file writes", () => {
    expect(isReadOnlyBashCommand("git status 2>&1")).toBe(true);
    expect(isReadOnlyBashCommand("ls /missing 2>/dev/null")).toBe(true);
  });
});
