import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { BuildManager } from './builder';
import { getConfig } from './config';
import { findRoot } from './root';
import { matchHeadings, parseHeadings, readEntries, SourceHeading, TocEntry } from './sectionNumbers';

/** If this extension is active, TeX Pod leaves the editor hints to it. */
export const OTHER_HINTS_EXTENSION = 'LordElias.latex-section-number-hints';

/**
 * Compiled section numbers per root: from the last build in this session, else from
 * `.latex-build/` (exported by an earlier session), so hints show up before the first build.
 */
export class SectionNumbers implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  private readonly disk = new Map<string, { mtime: number; entries?: TocEntry[] }>();
  private readonly subscription: vscode.Disposable;

  constructor(private readonly builds: BuildManager) {
    this.subscription = builds.onDidBuild((r) => {
      if (!r.cancelled) {
        this.emitter.fire();
      }
    });
  }

  entries(root: string): TocEntry[] | undefined {
    return this.builds.find(root)?.tocEntries ?? this.fromDisk(root);
  }

  private fromDisk(root: string): TocEntry[] | undefined {
    const dir = path.join(path.dirname(root), '.latex-build');
    const job = path.basename(root).replace(/\.[^.]+$/, '');
    const mtime = Math.max(mtimeOf(path.join(dir, `${job}.toc`)), mtimeOf(path.join(dir, `${job}.aux`)));
    if (mtime < 0) {
      return undefined;
    }
    const cached = this.disk.get(root);
    if (cached?.mtime === mtime) {
      return cached.entries;
    }
    const entries = readEntries(job, (rel) => {
      const file = path.resolve(dir, rel);
      if (!file.startsWith(dir + path.sep)) {
        return undefined;
      }
      try {
        return fs.readFileSync(file, 'utf8');
      } catch {
        return undefined;
      }
    });
    this.disk.set(root, { mtime, entries });
    return entries;
  }

  refresh(): void {
    this.disk.clear();
    this.emitter.fire();
  }

  dispose(): void {
    this.subscription.dispose();
    this.emitter.dispose();
  }
}

function mtimeOf(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return -1;
  }
}

/** Compiled section numbers as inlay hints in front of the heading title. */
export class SectionHintsProvider implements vscode.InlayHintsProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeInlayHints = this.emitter.event;
  private readonly cache = new WeakMap<vscode.TextDocument, { version: number; key: string; headings: SourceHeading[] }>();
  private readonly disposables: vscode.Disposable[];

  constructor(private readonly numbers: SectionNumbers) {
    const fire = () => this.emitter.fire();
    this.disposables = [
      numbers.onDidChange(fire),
      vscode.extensions.onDidChange(fire),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('texpod.sectionNumbers') || e.affectsConfiguration('texpod.outline.commands')) {
          fire();
        }
      }),
    ];
  }

  async provideInlayHints(
    document: vscode.TextDocument,
    range: vscode.Range,
    token: vscode.CancellationToken,
  ): Promise<vscode.InlayHint[]> {
    const cfg = getConfig(document.uri);
    if (!cfg.sectionNumbersEditor || vscode.extensions.getExtension(OTHER_HINTS_EXTENSION)) {
      return [];
    }
    const root = await findRoot(document);
    const entries = root ? this.numbers.entries(root) : undefined;
    if (!entries?.length || token.isCancellationRequested) {
      return [];
    }
    const hints: vscode.InlayHint[] = [];
    for (const { heading, entry } of matchHeadings(this.headings(document, cfg.outlineCommands), entries)) {
      const pos = document.positionAt(heading.titleStart);
      if (!range.contains(pos)) {
        continue;
      }
      const hint = new vscode.InlayHint(pos, entry.number, vscode.InlayHintKind.Parameter);
      hint.paddingRight = true;
      hint.tooltip = `Nummer im PDF (${entry.kind}, Stand des letzten Builds)`;
      hints.push(hint);
    }
    return hints;
  }

  /** Hint requests repeat on scroll; only re-parse when the document changed. */
  private headings(document: vscode.TextDocument, commands: Record<string, number>): SourceHeading[] {
    const key = JSON.stringify(commands);
    const cached = this.cache.get(document);
    if (cached?.version === document.version && cached.key === key) {
      return cached.headings;
    }
    const headings = parseHeadings(document.getText(), commands);
    this.cache.set(document, { version: document.version, key, headings });
    return headings;
  }

  dispose(): void {
    this.emitter.dispose();
    this.disposables.forEach((d) => d.dispose());
  }
}
