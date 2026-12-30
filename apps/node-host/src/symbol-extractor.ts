import { extname } from "node:path";

export type SupportedLanguage =
  | "typescript"
  | "javascript"
  | "python"
  | "go"
  | "rust"
  | "java"
  | "kotlin"
  | "c"
  | "cpp";

export type SymbolKind =
  | "function"
  | "class"
  | "interface"
  | "type"
  | "enum"
  | "method"
  | "struct"
  | "trait"
  | "impl"
  | "namespace"
  | "const";

export type ExtractedSymbol = {
  name: string;
  kind: SymbolKind;
  line: number;
  exported: boolean;
  signature: string;
  container?: string;
};

export type FileExtraction = {
  language: SupportedLanguage;
  symbols: ExtractedSymbol[];
  imports: string[];
};

const MAX_SIGNATURE_LENGTH = 140;

const EXT_TO_LANGUAGE: Record<string, SupportedLanguage> = {
  ".ts": "typescript",
  ".tsx": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".pyi": "python",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".kt": "kotlin",
  ".kts": "kotlin",
  ".c": "c",
  ".h": "c",
  ".cc": "cpp",
  ".cpp": "cpp",
  ".cxx": "cpp",
  ".hpp": "cpp",
  ".hh": "cpp",
};

const CONTROL_KEYWORDS = new Set([
  "if",
  "else",
  "for",
  "while",
  "switch",
  "catch",
  "return",
  "throw",
  "new",
  "super",
  "this",
  "typeof",
  "sizeof",
  "await",
  "yield",
  "case",
  "do",
  "try",
  "finally",
  "with",
]);

export function detectLanguage(relPath: string): SupportedLanguage | null {
  const ext = extname(relPath).toLowerCase();
  return EXT_TO_LANGUAGE[ext] ?? null;
}

function normalizeSignature(raw: string): string {
  const collapsed = raw
    .trim()
    .replace(/\s*\{\s*$/, "")
    .replace(/\s*;\s*$/, "")
    .replace(/\s+/g, " ");
  if (collapsed.length <= MAX_SIGNATURE_LENGTH) return collapsed;
  return `${collapsed.slice(0, MAX_SIGNATURE_LENGTH - 3)}...`;
}

function countBraceDelta(line: string): number {
  let delta = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    const next = line[i + 1];
    if (inSingle) {
      if (ch === "\\") i += 1;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inTemplate) {
      if (ch === "\\") i += 1;
      else if (ch === "`") inTemplate = false;
      continue;
    }
    if (ch === "/" && next === "/") break;
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "`") inTemplate = true;
    else if (ch === "{") delta += 1;
    else if (ch === "}") delta -= 1;
  }
  return delta;
}

function stripBlockComments(line: string, inBlockComment: boolean): { text: string; inBlock: boolean } {
  let inBlock = inBlockComment;
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (inBlock) {
      const end = line.indexOf("*/", i);
      if (end < 0) return { text: out, inBlock: true };
      i = end + 2;
      inBlock = false;
      continue;
    }
    const ch = line[i]!;
    const next = line[i + 1];
    if (ch === "/" && next === "/") {
      break;
    }
    if (ch === "/" && next === "*") {
      inBlock = true;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return { text: out, inBlock };
}

function extractTsJs(source: string): { symbols: ExtractedSymbol[]; imports: string[] } {
  const lines = source.split(/\r?\n/);
  const symbols: ExtractedSymbol[] = [];
  const imports: string[] = [];
  const seenImports = new Set<string>();
  const addImport = (spec: string) => {
    const trimmed = spec.trim();
    if (!trimmed || seenImports.has(trimmed)) return;
    seenImports.add(trimmed);
    imports.push(trimmed);
  };

  let inBlockComment = false;
  let braceDepth = 0;
  let classScope: { name: string; depth: number } | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const { text: clean, inBlock } = stripBlockComments(rawLine, inBlockComment);
    inBlockComment = inBlock;
    const trimmed = clean.trim();
    const lineNo = i + 1;

    if (!trimmed) continue;

    // Imports / re-exports / dynamic imports / requires
    const fromMatch = /(?:^|\s)from\s+["']([^"']+)["']/.exec(trimmed);
    if (fromMatch && (trimmed.startsWith("import") || trimmed.startsWith("export"))) {
      addImport(fromMatch[1]!);
    } else if (/^import\s+["']([^"']+)["']/.test(trimmed)) {
      const m = /^import\s+["']([^"']+)["']/.exec(trimmed);
      if (m) addImport(m[1]!);
    }
    const reqRe = /(?:require|import)\s*\(\s*["']([^"']+)["']\s*\)/g;
    let rm: RegExpExecArray | null;
    while ((rm = reqRe.exec(trimmed)) !== null) {
      addImport(rm[1]!);
    }

    const atTopLevel = braceDepth === 0;
    const insideClass = classScope !== null && braceDepth === classScope.depth;

    if (atTopLevel) {
      // Export / declare prefix
      const classMatch = /^(export\s+)?(default\s+)?(declare\s+)?(abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(trimmed);
      if (classMatch) {
        const name = classMatch[5]!;
        symbols.push({
          name,
          kind: "class",
          line: lineNo,
          exported: Boolean(classMatch[1]),
          signature: normalizeSignature(trimmed),
        });
        const delta = countBraceDelta(clean);
        if (delta > 0) classScope = { name, depth: braceDepth + 1 };
        braceDepth = Math.max(0, braceDepth + delta);
        continue;
      }

      const ifaceMatch = /^(export\s+)?(declare\s+)?interface\s+([A-Za-z_$][\w$]*)/.exec(trimmed);
      if (ifaceMatch) {
        symbols.push({
          name: ifaceMatch[3]!,
          kind: "interface",
          line: lineNo,
          exported: Boolean(ifaceMatch[1]),
          signature: normalizeSignature(trimmed),
        });
        braceDepth = Math.max(0, braceDepth + countBraceDelta(clean));
        continue;
      }

      const typeMatch = /^(export\s+)?(declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*=/.exec(trimmed);
      if (typeMatch) {
        symbols.push({
          name: typeMatch[3]!,
          kind: "type",
          line: lineNo,
          exported: Boolean(typeMatch[1]),
          signature: normalizeSignature(trimmed.split("=")[0]! + " = ..."),
        });
        braceDepth = Math.max(0, braceDepth + countBraceDelta(clean));
        continue;
      }

      const enumMatch = /^(export\s+)?(declare\s+)?(const\s+)?enum\s+([A-Za-z_$][\w$]*)/.exec(trimmed);
      if (enumMatch) {
        symbols.push({
          name: enumMatch[4]!,
          kind: "enum",
          line: lineNo,
          exported: Boolean(enumMatch[1]),
          signature: normalizeSignature(trimmed),
        });
        braceDepth = Math.max(0, braceDepth + countBraceDelta(clean));
        continue;
      }

      const fnMatch = /^(export\s+)?(default\s+)?(declare\s+)?(async\s+)?function\s*(\*)?\s*([A-Za-z_$][\w$]*)\s*(?:<[^>{]*>)?\s*\(/.exec(trimmed);
      if (fnMatch) {
        symbols.push({
          name: fnMatch[6]!,
          kind: "function",
          line: lineNo,
          exported: Boolean(fnMatch[1]),
          signature: normalizeSignature(trimmed),
        });
        braceDepth = Math.max(0, braceDepth + countBraceDelta(clean));
        continue;
      }

      const arrowMatch = /^(export\s+)?(const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\(|[A-Za-z_$][\w$]*\s*=>|function\b)/.exec(trimmed);
      if (arrowMatch) {
        symbols.push({
          name: arrowMatch[3]!,
          kind: "function",
          line: lineNo,
          exported: Boolean(arrowMatch[1]),
          signature: normalizeSignature(trimmed),
        });
        braceDepth = Math.max(0, braceDepth + countBraceDelta(clean));
        continue;
      }

      const exportedConstMatch = /^export\s+const\s+([A-Za-z_$][\w$]*)\s*(?::|=)/.exec(trimmed);
      if (exportedConstMatch) {
        symbols.push({
          name: exportedConstMatch[1]!,
          kind: "const",
          line: lineNo,
          exported: true,
          signature: normalizeSignature(trimmed),
        });
        braceDepth = Math.max(0, braceDepth + countBraceDelta(clean));
        continue;
      }

      const nsMatch = /^(export\s+)?(declare\s+)?namespace\s+([A-Za-z_$][\w$]*)/.exec(trimmed);
      if (nsMatch) {
        symbols.push({
          name: nsMatch[3]!,
          kind: "namespace",
          line: lineNo,
          exported: Boolean(nsMatch[1]),
          signature: normalizeSignature(trimmed),
        });
        braceDepth = Math.max(0, braceDepth + countBraceDelta(clean));
        continue;
      }
    } else if (insideClass) {
      const methodMatch =
        /^(?:(?:public|private|protected|static|async|override|readonly|get|set|abstract)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>{]*>)?\s*\([^)]*\)\s*(?::\s*[^{;]+)?\s*\{/.exec(
          trimmed,
        );
      if (methodMatch && !CONTROL_KEYWORDS.has(methodMatch[1]!)) {
        const isPrivate = /^\s*private\b/.test(trimmed) || methodMatch[1]!.startsWith("#");
        symbols.push({
          name: methodMatch[1]!,
          kind: "method",
          line: lineNo,
          exported: !isPrivate,
          signature: normalizeSignature(trimmed),
          container: classScope!.name,
        });
      }
    }

    braceDepth = Math.max(0, braceDepth + countBraceDelta(clean));
    if (classScope && braceDepth < classScope.depth) {
      classScope = null;
    }
  }

  return { symbols, imports };
}

function extractPython(source: string): { symbols: ExtractedSymbol[]; imports: string[] } {
  const lines = source.split(/\r?\n/);
  const symbols: ExtractedSymbol[] = [];
  const imports: string[] = [];
  const seenImports = new Set<string>();
  const classStack: Array<{ name: string; indent: number }> = [];

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = raw.search(/\S/);
    const lineNo = i + 1;

    while (classStack.length > 0 && indent <= classStack.at(-1)!.indent) {
      classStack.pop();
    }

    const fromMatch = /^from\s+([.\w]+)\s+import\s+/.exec(trimmed);
    if (fromMatch && !seenImports.has(fromMatch[1]!)) {
      seenImports.add(fromMatch[1]!);
      imports.push(fromMatch[1]!);
      continue;
    }
    const impMatch = /^import\s+([\w.]+)/.exec(trimmed);
    if (impMatch && !seenImports.has(impMatch[1]!)) {
      seenImports.add(impMatch[1]!);
      imports.push(impMatch[1]!);
      continue;
    }

    const classMatch = /^class\s+([A-Za-z_]\w*)/.exec(trimmed);
    if (classMatch) {
      const name = classMatch[1]!;
      symbols.push({
        name,
        kind: "class",
        line: lineNo,
        exported: !name.startsWith("_"),
        signature: normalizeSignature(trimmed.replace(/:\s*$/, "")),
        ...(classStack.length > 0 ? { container: classStack.at(-1)!.name } : {}),
      });
      classStack.push({ name, indent });
      continue;
    }

    const defMatch = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(trimmed);
    if (defMatch) {
      const name = defMatch[1]!;
      const container = classStack.at(-1)?.name;
      symbols.push({
        name,
        kind: container ? "method" : "function",
        line: lineNo,
        exported: !name.startsWith("_") || name === "__init__",
        signature: normalizeSignature(trimmed.replace(/:\s*$/, "")),
        ...(container ? { container } : {}),
      });
    }
  }

  return { symbols, imports };
}

function extractGo(source: string): { symbols: ExtractedSymbol[]; imports: string[] } {
  const lines = source.split(/\r?\n/);
  const symbols: ExtractedSymbol[] = [];
  const imports: string[] = [];
  let inBlockComment = false;
  let inImportBlock = false;

  for (let i = 0; i < lines.length; i += 1) {
    const { text: clean, inBlock } = stripBlockComments(lines[i]!, inBlockComment);
    inBlockComment = inBlock;
    const trimmed = clean.trim();
    const lineNo = i + 1;
    if (!trimmed) continue;

    if (inImportBlock) {
      if (trimmed === ")") {
        inImportBlock = false;
        continue;
      }
      const m = /["']([^"']+)["']/.exec(trimmed);
      if (m) imports.push(m[1]!);
      continue;
    }
    if (/^import\s*\(\s*$/.test(trimmed)) {
      inImportBlock = true;
      continue;
    }
    const singleImp = /^import\s+(?:[\w.]+\s+)?["']([^"']+)["']/.exec(trimmed);
    if (singleImp) {
      imports.push(singleImp[1]!);
      continue;
    }

    const methodMatch = /^func\s+\(\s*\w+\s+\*?([A-Za-z_]\w*)\s*\)\s+([A-Za-z_]\w*)\s*\(/.exec(trimmed);
    if (methodMatch) {
      const name = methodMatch[2]!;
      symbols.push({
        name,
        kind: "method",
        line: lineNo,
        exported: /^[A-Z]/.test(name),
        signature: normalizeSignature(trimmed),
        container: methodMatch[1]!,
      });
      continue;
    }

    const funcMatch = /^func\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/.exec(trimmed);
    if (funcMatch) {
      const name = funcMatch[1]!;
      symbols.push({
        name,
        kind: "function",
        line: lineNo,
        exported: /^[A-Z]/.test(name),
        signature: normalizeSignature(trimmed),
      });
      continue;
    }

    const typeMatch = /^type\s+([A-Za-z_]\w*)\s+(struct|interface|\S+)/.exec(trimmed);
    if (typeMatch) {
      const name = typeMatch[1]!;
      const rawKind = typeMatch[2]!;
      const kind: SymbolKind =
        rawKind === "struct" ? "struct" : rawKind === "interface" ? "interface" : "type";
      symbols.push({
        name,
        kind,
        line: lineNo,
        exported: /^[A-Z]/.test(name),
        signature: normalizeSignature(trimmed),
      });
    }
  }

  return { symbols, imports };
}

function extractRust(source: string): { symbols: ExtractedSymbol[]; imports: string[] } {
  const lines = source.split(/\r?\n/);
  const symbols: ExtractedSymbol[] = [];
  const imports: string[] = [];
  let inBlockComment = false;
  let braceDepth = 0;
  let implScope: { name: string; depth: number } | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const { text: clean, inBlock } = stripBlockComments(lines[i]!, inBlockComment);
    inBlockComment = inBlock;
    const trimmed = clean.trim();
    const lineNo = i + 1;
    if (!trimmed || trimmed.startsWith("#[")) continue;

    const modMatch = /^(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\s*;/.exec(trimmed);
    if (modMatch) imports.push(modMatch[1]!);

    const implMatch = /^impl(?:<[^>]*>)?\s+(?:[A-Za-z_:][\w:]*\s+for\s+)?([A-Za-z_]\w*)/.exec(trimmed);
    if (implMatch && braceDepth === 0) {
      const target = implMatch[1]!;
      symbols.push({
        name: target,
        kind: "impl",
        line: lineNo,
        exported: true,
        signature: normalizeSignature(trimmed),
      });
      const delta = countBraceDelta(clean);
      if (delta > 0) implScope = { name: target, depth: braceDepth + 1 };
      braceDepth = Math.max(0, braceDepth + delta);
      continue;
    }

    const fnMatch = /^(pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?fn\s+([A-Za-z_]\w*)/.exec(trimmed);
    if (fnMatch) {
      const container = implScope && braceDepth === implScope.depth ? implScope.name : undefined;
      symbols.push({
        name: fnMatch[2]!,
        kind: container ? "method" : "function",
        line: lineNo,
        exported: Boolean(fnMatch[1]),
        signature: normalizeSignature(trimmed),
        ...(container ? { container } : {}),
      });
    } else if (braceDepth === 0) {
      const declMatch = /^(pub(?:\([^)]*\))?\s+)?(struct|enum|trait|type)\s+([A-Za-z_]\w*)/.exec(trimmed);
      if (declMatch) {
        symbols.push({
          name: declMatch[3]!,
          kind: declMatch[2] as SymbolKind,
          line: lineNo,
          exported: Boolean(declMatch[1]),
          signature: normalizeSignature(trimmed),
        });
      }
    }

    braceDepth = Math.max(0, braceDepth + countBraceDelta(clean));
    if (implScope && braceDepth < implScope.depth) implScope = null;
  }

  return { symbols, imports };
}

function extractJavaKotlin(source: string): { symbols: ExtractedSymbol[]; imports: string[] } {
  const lines = source.split(/\r?\n/);
  const symbols: ExtractedSymbol[] = [];
  const imports: string[] = [];
  let inBlockComment = false;

  for (let i = 0; i < lines.length; i += 1) {
    const { text: clean, inBlock } = stripBlockComments(lines[i]!, inBlockComment);
    inBlockComment = inBlock;
    const trimmed = clean.trim();
    const lineNo = i + 1;
    if (!trimmed) continue;

    const impMatch = /^import\s+([\w.*]+)/.exec(trimmed);
    if (impMatch) {
      imports.push(impMatch[1]!);
      continue;
    }

    const typeMatch =
      /^(?:(public|private|protected|internal)\s+)?(?:(?:abstract|final|open|sealed|data|static)\s+)*(class|interface|enum|record|object)\s+([A-Za-z_]\w*)/.exec(
        trimmed,
      );
    if (typeMatch) {
      const kind: SymbolKind =
        typeMatch[2] === "interface" ? "interface" : typeMatch[2] === "enum" ? "enum" : "class";
      symbols.push({
        name: typeMatch[3]!,
        kind,
        line: lineNo,
        exported: typeMatch[1] !== "private",
        signature: normalizeSignature(trimmed),
      });
      continue;
    }

    const ktFun = /^(?:(public|private|protected|internal)\s+)?(?:suspend\s+)?fun\s+(?:<[^>]*>\s*)?(?:[\w.]+\.)?([A-Za-z_]\w*)\s*\(/.exec(
      trimmed,
    );
    if (ktFun) {
      symbols.push({
        name: ktFun[2]!,
        kind: "function",
        line: lineNo,
        exported: ktFun[1] !== "private",
        signature: normalizeSignature(trimmed),
      });
    }
  }

  return { symbols, imports };
}

function extractCCpp(source: string): { symbols: ExtractedSymbol[]; imports: string[] } {
  const lines = source.split(/\r?\n/);
  const symbols: ExtractedSymbol[] = [];
  const imports: string[] = [];
  let inBlockComment = false;

  for (let i = 0; i < lines.length; i += 1) {
    const { text: clean, inBlock } = stripBlockComments(lines[i]!, inBlockComment);
    inBlockComment = inBlock;
    const trimmed = clean.trim();
    const lineNo = i + 1;
    if (!trimmed) continue;

    const incMatch = /^#include\s+"([^"]+)"/.exec(trimmed);
    if (incMatch) {
      imports.push(incMatch[1]!);
      continue;
    }

    const declMatch = /^(?:typedef\s+)?(struct|class|enum|namespace)\s+([A-Za-z_]\w*)/.exec(trimmed);
    if (declMatch) {
      const kind: SymbolKind =
        declMatch[1] === "struct"
          ? "struct"
          : declMatch[1] === "enum"
            ? "enum"
            : declMatch[1] === "namespace"
              ? "namespace"
              : "class";
      symbols.push({
        name: declMatch[2]!,
        kind,
        line: lineNo,
        exported: true,
        signature: normalizeSignature(trimmed),
      });
      continue;
    }

    const fnMatch = /^(?:static\s+|inline\s+|virtual\s+|extern\s+)*(?:[\w:*&<>,\s]+?)\s+([A-Za-z_~]\w*)\s*\([^;]*\)\s*(?:const\s*)?(?:noexcept\s*)?\{/.exec(
      trimmed,
    );
    if (fnMatch && !CONTROL_KEYWORDS.has(fnMatch[1]!)) {
      symbols.push({
        name: fnMatch[1]!,
        kind: "function",
        line: lineNo,
        exported: !trimmed.startsWith("static "),
        signature: normalizeSignature(trimmed),
      });
    }
  }

  return { symbols, imports };
}

export function extractFileSymbols(relPath: string, source: string): FileExtraction {
  const language = detectLanguage(relPath) ?? "typescript";
  let result: { symbols: ExtractedSymbol[]; imports: string[] };
  switch (language) {
    case "typescript":
    case "javascript":
      result = extractTsJs(source);
      break;
    case "python":
      result = extractPython(source);
      break;
    case "go":
      result = extractGo(source);
      break;
    case "rust":
      result = extractRust(source);
      break;
    case "java":
    case "kotlin":
      result = extractJavaKotlin(source);
      break;
    case "c":
    case "cpp":
      result = extractCCpp(source);
      break;
  }
  return { language, symbols: result.symbols, imports: result.imports };
}
