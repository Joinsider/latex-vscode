import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getConfig } from './config';
import { findRoot } from './root';
import type { SectionNumbers } from './sectionHints';
import { kindForLevel, matchHeadings } from './sectionNumbers';

interface Node {
  title: string;
  level: number;
  file: string;
  line: number;
  kind: 'section' | 'file';
  children: Node[];
  /** TOC kind and title (short title if given) for matching; unset for starred headings. */
  toc?: { kind: string; title: string };
  /** Compiled number from the last build. */
  number?: string;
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

function stripComment(line: string): string {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '%' && (i === 0 || line[i - 1] !== '\\')) {
      return line.slice(0, i);
    }
  }
  return line;
}

/** Read a balanced {...} group starting at index of "{". */
function group(text: string, start: number): string | undefined {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '\\') {
      i++;
      continue;
    }
    if (text[i] === '{') {
      depth++;
    } else if (text[i] === '}') {
      depth--;
      if (depth === 0) {
        return text.slice(start + 1, i);
      }
    }
  }
  return undefined;
}

function cleanTitle(t: string): string {
  return t
    .replace(/\\(?:color|textcolor)\s*\{[^}]*\}/g, '')
    .replace(/\\([&%$#_])/g, '$1')
    .replace(/\\[,;:! ]|~/g, ' ')
    .replace(/\\[a-zA-Z]+\*?/g, '')
    .replace(/[{}$]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseOutline(
  root: string,
  commands: Record<string, number>,
): { sections: Node[]; files: Node[]; flat: Node[] } {
  const names = Object.keys(commands).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const sectionRe = names.length
    ? new RegExp(`\\\\(${names.join('|')})(\\*?)\\s*(?:\\[([^\\]]*)\\]\\s*)?\\{`, 'g')
    : undefined;
  const includeRe = /\\(?:input|include|subfile|import\{[^}]*\})\s*\{([^}]+)\}/g;
  const flat: Node[] = [];
  const files: Node[] = [];
  const visited = new Set<string>();
  const baseDir = path.dirname(root);

  const visit = (file: string) => {
    if (visited.has(file) || visited.size > 500) {
      return;
    }
    visited.add(file);
    const text = readText(file);
    if (text === undefined) {
      return;
    }
    const lines = text.split(/\r?\n/);
    for (let ln = 0; ln < lines.length; ln++) {
      const line = stripComment(lines[ln]);
      if (!line.includes('\\')) {
        continue;
      }
      // Collect events in this line in order of appearance.
      const events: { idx: number; run: () => void }[] = [];
      if (sectionRe) {
        sectionRe.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = sectionRe.exec(line))) {
          const cmd = m[1];
          const braceIdx = m.index + m[0].length - 1;
          // allow titles spanning a few lines
          const rest = line.slice(braceIdx) + '\n' + lines.slice(ln + 1, ln + 4).join('\n');
          const title = group(rest, 0);
          const lineNo = ln;
          const tocKind = kindForLevel(commands[cmd]);
          const toc = !m[2] && tocKind && title !== undefined ? { kind: tocKind, title: m[3] ?? title } : undefined;
          if (title !== undefined) {
            events.push({
              idx: m.index,
              run: () =>
                flat.push({
                  title: cleanTitle(title) || `\\${cmd}`,
                  level: commands[cmd],
                  file,
                  line: lineNo,
                  kind: 'section',
                  children: [],
                  toc,
                }),
            });
          }
        }
      }
      includeRe.lastIndex = 0;
      let inc: RegExpExecArray | null;
      while ((inc = includeRe.exec(line))) {
        let target = inc[1].trim();
        if (!/\.\w+$/.test(target)) {
          target += '.tex';
        }
        const abs = path.resolve(baseDir, target);
        events.push({
          idx: inc.index,
          run: () => {
            files.push({ title: path.relative(baseDir, abs), level: 0, file: abs, line: 0, kind: 'file', children: [] });
            visit(abs);
          },
        });
      }
      events.sort((a, b) => a.idx - b.idx).forEach((e) => e.run());
    }
  };
  visit(root);

  // Build tree from flat list by level.
  const top: Node[] = [];
  const stack: Node[] = [];
  for (const n of flat) {
    while (stack.length && stack[stack.length - 1].level >= n.level) {
      stack.pop();
    }
    (stack.length ? stack[stack.length - 1].children : top).push(n);
    stack.push(n);
  }
  return { sections: top, files, flat };
}

export class OutlineProvider implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private roots: Node[] = [];
  private timer?: NodeJS.Timeout;
  private readonly disposables: vscode.Disposable[] = [];
  private rootFile?: string;
  view?: vscode.TreeView<Node>;

  constructor(private readonly numbers?: SectionNumbers) {
    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor(() => this.schedule()),
      vscode.workspace.onDidSaveTextDocument(() => this.schedule()),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.document.languageId === 'latex') {
          this.schedule(1000);
        }
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('texpod.outline') || e.affectsConfiguration('texpod.sectionNumbers')) {
          this.schedule();
        }
      }),
    );
    if (numbers) {
      this.disposables.push(numbers.onDidChange(() => this.schedule(0)));
    }
    this.schedule(0);
  }

  schedule(delay = 250): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.refresh(), delay);
  }

  async refresh(): Promise<void> {
    const doc = vscode.window.activeTextEditor?.document;
    const root = doc?.languageId === 'latex' ? await findRoot(doc) : (this.rootFile ?? (await findRoot()));
    if (!root) {
      this.roots = [];
      this.emitter.fire(undefined);
      return;
    }
    this.rootFile = root;
    const cfg = getConfig(vscode.Uri.file(root));
    const { sections, files, flat } = parseOutline(root, cfg.outlineCommands);
    const entries = cfg.sectionNumbersOutline ? this.numbers?.entries(root) : undefined;
    if (entries?.length) {
      const numbered = flat.filter((n) => n.toc).map((n) => ({ ...n.toc!, node: n }));
      for (const { heading, entry } of matchHeadings(numbered, entries)) {
        heading.node.number = entry.number;
      }
    }
    this.roots = sections.length ? sections : files;
    if (this.view) {
      this.view.description = path.basename(root);
      this.view.message = sections.length
        ? undefined
        : 'Keine Abschnitte gefunden. Eigene Makros über „texpod.outline.commands“ ergänzen, z. B. "Sec": 2.';
    }
    this.emitter.fire(undefined);
  }

  getTreeItem(n: Node): vscode.TreeItem {
    const item = new vscode.TreeItem(
      n.number ? `${n.number}  ${n.title}` : n.title,
      n.children.length ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None,
    );
    item.iconPath = new vscode.ThemeIcon(n.kind === 'file' ? 'file' : n.level <= 1 ? 'symbol-namespace' : 'symbol-key');
    item.description = n.kind === 'section' && this.rootFile && n.file !== this.rootFile ? path.basename(n.file) : undefined;
    item.tooltip = `${vscode.workspace.asRelativePath(n.file)}:${n.line + 1}`;
    item.command = {
      command: 'vscode.open',
      title: 'Öffnen',
      arguments: [vscode.Uri.file(n.file), { selection: new vscode.Range(n.line, 0, n.line, 0) }],
    };
    return item;
  }

  getChildren(n?: Node): Node[] {
    return n ? n.children : this.roots;
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.emitter.dispose();
    this.disposables.forEach((d) => d.dispose());
  }
}
