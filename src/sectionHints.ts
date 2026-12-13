import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { BuildManager } from './builder';
import { getConfig } from './config';
import { findRoot } from './root';
import {
  LabelInfo,
  matchHeadings,
  parseHeadings,
  parseRefs,
  readEntries,
  readLabels,
  SourceHeading,
  SourceRef,
  TocEntry,
} from './sectionNumbers';

/** If this extension is active, TeX Pod leaves the editor hints to it. */
export const OTHER_HINTS_EXTENSION = 'LordElias.latex-section-number-hints';

/**
 * Compiled section numbers per root: from the last build in this session, else from
 * `.latex-build/` (exported by an earlier session), so hints show up before the first build.
 */
export class SectionNumbers implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  private readonly disk = new Map<string, { mtime: number; entries?: TocEntry[]; labels?: Map<string, LabelInfo> }>();
  private readonly subscription: vscode.Disposable;

  constructor(private readonly builds: BuildManager) {
    this.subscription = builds.onDidBuild((r) => {
      if (!r.cancelled) {
        this.emitter.fire();
      }
    });
  }

  entries(root: string): TocEntry[] | undefined {
    return this.builds.find(root)?.tocEntries ?? this.fromDisk(root)?.entries;
  }

  labels(root: string): Map<string, LabelInfo> | undefined {
    return this.builds.find(root)?.labels ?? this.fromDisk(root)?.labels;
  }

  private fromDisk(root: string): { entries?: TocEntry[]; labels?: Map<string, LabelInfo> } | undefined {
    const dir = path.join(path.dirname(root), '.latex-build');
    const job = path.basename(root).replace(/\.[^.]+$/, '');
    const mtime = Math.max(mtimeOf(path.join(dir, `${job}.toc`)), mtimeOf(path.join(dir, `${job}.aux`)));
    if (mtime < 0) {
      return undefined;
    }
    const cached = this.disk.get(root);
    if (cached?.mtime === mtime) {
      return cached;
    }
    const read = (rel: string) => {
      const file = path.resolve(dir, rel);
      if (!file.startsWith(dir + path.sep)) {
        return undefined;
      }
      try {
        return fs.readFileSync(file, 'utf8');
      } catch {
        return undefined;
      }
    };
    const result = { mtime, entries: readEntries(job, read), labels: readLabels(job, read) };
    this.disk.set(root, result);
    return result;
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
  private readonly cache = new WeakMap<
    vscode.TextDocument,
    { version: number; key: string; headings: SourceHeading[]; refs: SourceRef[] }
  >();
  private readonly disposables: vscode.Disposable[];

  constructor(private readonly numbers: SectionNumbers) {
    const fire = () => this.emitter.fire();
    this.disposables = [
      numbers.onDidChange(fire),
      vscode.extensions.onDidChange(fire),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (
          e.affectsConfiguration('texpod.sectionNumbers') ||
          e.affectsConfiguration('texpod.referenceHints') ||
          e.affectsConfiguration('texpod.outline.commands')
        ) {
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
    const sections = cfg.sectionNumbersEditor && !vscode.extensions.getExtension(OTHER_HINTS_EXTENSION);
    if (!sections && !cfg.referenceHints) {
      return [];
    }
    const root = await findRoot(document);
    if (!root || token.isCancellationRequested) {
      return [];
    }
    const parsed = this.parse(document, cfg.outlineCommands);
    const hints: vscode.InlayHint[] = [];
    const entries = sections ? this.numbers.entries(root) : undefined;
    const labels = cfg.referenceHints ? this.numbers.labels(root) : undefined;
    if (labels) {
      for (const ref of parsed.refs) {
        const pos = document.positionAt(ref.end);
        if (range.contains(pos) && !(ref.kind === 'label' && !labels.has(ref.keys[0]))) {
          hints.push(refHint(pos, ref, labels));
        }
      }
    }
    for (const { heading, entry } of matchHeadings(parsed.headings, entries ?? [])) {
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
  private parse(document: vscode.TextDocument, commands: Record<string, number>) {
    const key = JSON.stringify(commands);
    const cached = this.cache.get(document);
    if (cached?.version === document.version && cached.key === key) {
      return cached;
    }
    const text = document.getText();
    const parsed = { version: document.version, key, headings: parseHeadings(text, commands), refs: parseRefs(text) };
    this.cache.set(document, parsed);
    return parsed;
  }

  dispose(): void {
    this.emitter.dispose();
    this.disposables.forEach((d) => d.dispose());
  }
}

const TYPE_NAMES: Record<string, string> = {
  part: 'Teil',
  chapter: 'Kapitel',
  section: 'Abschnitt',
  subsection: 'Abschnitt',
  subsubsection: 'Abschnitt',
  paragraph: 'Absatz',
  appendix: 'Anhang',
  figure: 'Abbildung',
  subfigure: 'Teilabbildung',
  table: 'Tabelle',
  subtable: 'Teiltabelle',
  equation: 'Gleichung',
  AMS: 'Gleichung',
  Item: 'Aufzählungspunkt',
  enumi: 'Aufzählungspunkt',
  footnote: 'Fußnote',
  lstlisting: 'Listing',
  listing: 'Listing',
  theorem: 'Satz',
  lemma: 'Lemma',
  definition: 'Definition',
};

function describe(key: string, info: LabelInfo | undefined): string {
  if (!info) {
    return `${key}: im letzten Build nicht definiert`;
  }
  const type = info.type ? (TYPE_NAMES[info.type] ?? info.type) : 'Nummer';
  return `${key}: ${type} ${info.number}, Seite ${info.page}` + (info.title ? ` · „${info.title}“` : '');
}

function refHint(pos: vscode.Position, ref: SourceRef, labels: Map<string, LabelInfo>): vscode.InlayHint {
  const infos = ref.keys.map((k) => labels.get(k));
  const value = (info: LabelInfo | undefined): string => {
    if (!info) {
      return '??';
    }
    switch (ref.kind) {
      case 'eqref':
        return `(${info.number})`;
      case 'pageref':
        return `S. ${info.page}`;
      case 'nameref':
        return info.title ? (info.title.length > 40 ? `${info.title.slice(0, 39)}…` : info.title) : info.number;
      default:
        return info.number;
    }
  };
  const hint = new vscode.InlayHint(pos, infos.map(value).join(', '), vscode.InlayHintKind.Type);
  hint.paddingLeft = true;
  hint.tooltip = ref.keys.map((k, i) => describe(k, infos[i])).join('\n') + '\n(Stand des letzten Builds)';
  return hint;
}
