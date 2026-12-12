import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { parseOutline } from './outline';

export interface Macro {
  name: string; // without backslash
  args: number;
  optional?: string;
  body: string;
  file: string;
  line: number;
}

function readText(file: string): string | undefined {
  const open = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === file);
  if (open) {
    return open.getText();
  }
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

function group(text: string, start: number): [string, number] | undefined {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') {
      i++;
    } else if (c === '{') {
      depth++;
    } else if (c === '}') {
      depth--;
      if (depth === 0) {
        return [text.slice(start + 1, i), i + 1];
      }
    }
  }
  return undefined;
}

function stripComments(text: string): string {
  return text.replace(/(^|[^\\])%.*$/gm, '$1');
}

/** All project files reachable from the root (root first). */
export function projectFiles(root: string): string[] {
  const { files } = parseOutline(root, {});
  return [root, ...files.map((f) => f.file)];
}

const INTERNAL =
  /^(?:familydefault|rmdefault|sfdefault|ttdefault|arraystretch|baselinestretch|the[a-z]+|labelitem[iv]+|labelenum[iv]+|(?:ref|contents|list|bibname|abstract|figure|table|chapter|part|appendix|index)name|maketitle|today)$/;

export function scanMacros(root: string): Macro[] {
  const out: Macro[] = [];
  for (const file of projectFiles(root)) {
    const raw = readText(file);
    if (!raw) {
      continue;
    }
    const text = stripComments(raw);
    const re = /\\(?:(?:re)?newcommand|providecommand|DeclareRobustCommand)\*?\s*\{?\s*\\([a-zA-Z@]+)\s*\}?\s*(?:\[(\d)\])?\s*(?:\[([^\]]*)\])?\s*\{/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const g = group(text, m.index + m[0].length - 1);
      if (!g) {
        continue;
      }
      out.push({
        name: m[1],
        args: m[2] ? Number(m[2]) : 0,
        optional: m[3],
        body: g[0].trim(),
        file,
        line: text.slice(0, m.index).split('\n').length - 1,
      });
      re.lastIndex = g[1];
    }
    const op = /\\DeclareMathOperator(\*?)\s*\{\\([a-zA-Z]+)\}\s*\{([^}]*)\}/g;
    while ((m = op.exec(text))) {
      out.push({
        name: m[2],
        args: 0,
        body: `\\operatorname${m[1]}{${m[3]}}`,
        file,
        line: text.slice(0, m.index).split('\n').length - 1,
      });
    }
  }
  // later definitions win; skip internal parameters that are not user macros
  const byName = new Map<string, Macro>();
  for (const mac of out) {
    if (INTERNAL.test(mac.name) || mac.name.includes('@')) {
      continue;
    }
    byName.set(mac.name, mac);
  }
  return [...byName.values()];
}

export function scanPackages(root: string): Set<string> {
  const pkgs = new Set<string>();
  for (const file of projectFiles(root)) {
    const text = readText(file);
    if (!text) {
      continue;
    }
    const re = /\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(stripComments(text)))) {
      m[1].split(',').forEach((p) => pkgs.add(p.trim()));
    }
  }
  // packages loaded implicitly
  if (pkgs.has('tcolorbox')) {
    pkgs.add('tikz');
  }
  if (pkgs.has('amssymb')) {
    pkgs.add('amsfonts');
  }
  if (pkgs.has('mathtools')) {
    pkgs.add('amsmath');
  }
  return pkgs;
}

/** Location of the last \usepackage line in the project (where a new package should go). */
export function lastUsepackage(root: string): { file: string; line: number } | undefined {
  let best: { file: string; line: number } | undefined;
  for (const file of projectFiles(root)) {
    const text = readText(file);
    if (!text) {
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (/^\s*\\usepackage/.test(lines[i])) {
        best = { file, line: i };
      }
      if (/\\begin\s*\{document\}/.test(lines[i])) {
        break;
      }
    }
    if (best) {
      return best;
    }
  }
  return best;
}

const MATH_ENVS = 'equation|align|alignat|gather|multline|flalign|eqnarray|math|displaymath';

export interface MathRange {
  start: number;
  end: number;
  tex: string;
  display: boolean;
}

/** Find the math formula surrounding `offset` in a LaTeX document. */
export function mathAt(text: string, offset: number): MathRange | undefined {
  // 1. Environments and \[ \], \( \)
  const before = text.slice(0, offset);
  const envOpen = new RegExp(`\\\\begin\\s*\\{(${MATH_ENVS})(\\*?)\\}`, 'g');
  let m: RegExpExecArray | null;
  let lastOpen: { idx: number; len: number; env: string } | undefined;
  while ((m = envOpen.exec(before))) {
    lastOpen = { idx: m.index, len: m[0].length, env: m[1] + m[2] };
  }
  if (lastOpen) {
    const closeTag = `\\end{${lastOpen.env}}`;
    const closedBefore = before.indexOf(closeTag, lastOpen.idx);
    if (closedBefore === -1) {
      const close = text.indexOf(closeTag, lastOpen.idx);
      if (close !== -1 && close + closeTag.length >= offset) {
        const tex = text.slice(lastOpen.idx + lastOpen.len, close);
        const env = lastOpen.env.replace('*', '');
        const wrapped = /^(align|alignat|flalign|eqnarray)$/.test(env)
          ? `\\begin{aligned}${tex.replace(/\\label\{[^}]*\}|\\nonumber|\\notag/g, '')}\\end{aligned}`
          : env === 'gather'
            ? `\\begin{gathered}${tex}\\end{gathered}`
            : tex.replace(/\\label\{[^}]*\}|\\nonumber|\\notag/g, '');
        return { start: lastOpen.idx, end: close + closeTag.length, tex: wrapped, display: true };
      }
    }
  }
  for (const [open, close, display] of [['\\[', '\\]', true], ['\\(', '\\)', false]] as const) {
    const o = before.lastIndexOf(open);
    if (o !== -1 && before.indexOf(close, o) === -1) {
      const c = text.indexOf(close, o + 2);
      if (c !== -1) {
        return { start: o, end: c + 2, tex: text.slice(o + 2, c), display };
      }
    }
  }
  // 2. $…$ / $$…$$ within the current paragraph
  const paraStart = Math.max(0, before.lastIndexOf('\n\n'));
  let paraEnd = text.indexOf('\n\n', offset);
  if (paraEnd === -1) {
    paraEnd = text.length;
  }
  const para = text.slice(paraStart, paraEnd);
  const local = offset - paraStart;
  const re = /(?<!\\)(\$\$?)((?:\\.|[^$\\])+?)(?<!\\)\1/g;
  while ((m = re.exec(para))) {
    const s = m.index;
    const e = s + m[0].length;
    if (local >= s && local <= e) {
      return { start: paraStart + s, end: paraStart + e, tex: m[2], display: m[1] === '$$' };
    }
    if (s > local) {
      break;
    }
  }
  return undefined;
}

export function isInMath(doc: vscode.TextDocument, pos: vscode.Position): boolean {
  const r = mathAt(doc.getText(), doc.offsetAt(pos));
  if (!r) {
    return false;
  }
  const off = doc.offsetAt(pos);
  return off > r.start && off < r.end;
}

export function relPath(root: string, file: string): string {
  return path.relative(path.dirname(root), file);
}

/** \definecolor{name}{HTML|rgb}{…} → CSS color, so KaTeX previews can show project colors. */
export function scanColors(root: string): Record<string, string> {
  const colors: Record<string, string> = {};
  for (const file of projectFiles(root)) {
    const text = readText(file);
    if (!text) {
      continue;
    }
    const re = /\\definecolor\s*\{([^}]+)\}\s*\{(HTML|rgb|RGB)\}\s*\{([^}]+)\}/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const [, name, model, value] = m;
      if (model === 'HTML') {
        colors[name] = `#${value.trim()}`;
      } else {
        const parts = value.split(',').map((v) => Number(v.trim()));
        const f = model === 'rgb' ? 255 : 1;
        colors[name] = `rgb(${parts.map((v) => Math.round(v * f)).join(',')})`;
      }
    }
  }
  return colors;
}
