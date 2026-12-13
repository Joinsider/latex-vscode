/**
 * Compiled section numbers from .toc/.aux, matched to headings in the source.
 *
 * Parsing and matching are adapted from "LaTeX Section Number Hints"
 * (https://github.com/LordEliasTM/latex-section-number-hints, MIT, © 2026 Elias Kerlin).
 * No VS Code imports here so this stays unit-testable.
 */

/** TOC kinds by TeX Pod outline level (texpod.outline.commands). */
const KIND_BY_LEVEL = ['part', 'chapter', 'section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph'];
const KINDS = new Set(KIND_BY_LEVEL);

export function kindForLevel(level: number): string | undefined {
  return KIND_BY_LEVEL[level];
}

export interface TocEntry {
  kind: string;
  number: string;
  title: string;
}

export interface Heading {
  kind: string;
  /** Title as written to the TOC (the optional short title if present). */
  title: string;
}

export interface SourceHeading extends Heading {
  /** Offset of the first character inside the title braces. */
  titleStart: number;
}

interface Group {
  contentStart: number;
  contentEnd: number;
  end: number;
}

/**
 * Numbered (non-starred) sectioning commands in a source text.
 * `commands` maps command names to TeX Pod outline levels, so custom macros like `\Sec` work too.
 */
export function parseHeadings(source: string, commands: Record<string, number>): SourceHeading[] {
  const kinds = new Map<string, string>();
  for (const [cmd, level] of Object.entries(commands)) {
    const kind = kindForLevel(level);
    if (kind && /^[a-zA-Z@]+$/.test(cmd)) {
      kinds.set(cmd, kind);
    }
  }
  if (!kinds.size) {
    return [];
  }
  const text = stripComments(source);
  const pattern = new RegExp(`\\\\(${[...kinds.keys()].join('|')})(?![a-zA-Z@])`, 'g');
  const headings: SourceHeading[] = [];
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    let index = skipWhitespace(text, pattern.lastIndex);
    const starred = text[index] === '*';
    if (starred) {
      index = skipWhitespace(text, index + 1);
    }
    let shortTitle: Group | undefined;
    if (text[index] === '[') {
      shortTitle = readGroup(text, index, '[', ']');
      if (!shortTitle) {
        continue;
      }
      index = skipWhitespace(text, shortTitle.end);
    }
    if (text[index] !== '{') {
      continue;
    }
    const title = readGroup(text, index, '{', '}');
    if (!title) {
      continue;
    }
    pattern.lastIndex = title.end;
    if (starred) {
      continue;
    }
    const tocTitle = shortTitle ?? title;
    headings.push({
      kind: kinds.get(match[1])!,
      title: text.slice(tocTitle.contentStart, tocTitle.contentEnd),
      titleStart: title.contentStart,
    });
  }
  return headings;
}

/** Numbered entries from a `.toc` file (or the `{toc}` part of `\@writefile`). */
export function parseToc(toc: string): TocEntry[] {
  const entries: TocEntry[] = [];
  let index = 0;
  while ((index = toc.indexOf('\\contentsline', index)) >= 0) {
    index += '\\contentsline'.length;
    const kindGroup = readBraceGroup(toc, index);
    if (!kindGroup) {
      continue;
    }
    const contentGroup = readBraceGroup(toc, kindGroup.end);
    if (!contentGroup) {
      index = kindGroup.end;
      continue;
    }
    index = contentGroup.end;
    const kind = toc.slice(kindGroup.contentStart, kindGroup.contentEnd).trim();
    if (!KINDS.has(kind)) {
      continue;
    }
    const numbered = splitNumber(kind, toc.slice(contentGroup.contentStart, contentGroup.contentEnd));
    if (numbered?.number) {
      entries.push({ kind, ...numbered });
    }
  }
  return entries;
}

/**
 * TOC entries from `<job>.aux`, following `\@input{chapter.aux}` (from `\include`).
 * `read` returns a file's content by its path relative to the output directory.
 */
export function parseAux(main: string, read: (rel: string) => string | undefined, visited = new Set<string>()): TocEntry[] {
  const entries: TocEntry[] = [];
  const pattern = /\\@(writefile|input)(?![a-zA-Z@])/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(main)) !== null) {
    const argument = readBraceGroup(main, pattern.lastIndex);
    if (!argument) {
      continue;
    }
    pattern.lastIndex = argument.end;
    const value = main.slice(argument.contentStart, argument.contentEnd).trim();
    if (match[1] === 'input') {
      if (!visited.has(value)) {
        visited.add(value);
        const child = read(value);
        if (child !== undefined) {
          entries.push(...parseAux(child, read, visited));
        }
      }
      continue;
    }
    if (value !== 'toc') {
      continue;
    }
    const content = readBraceGroup(main, argument.end);
    if (!content) {
      continue;
    }
    pattern.lastIndex = content.end;
    entries.push(...parseToc(main.slice(content.contentStart, content.contentEnd)));
  }
  return entries;
}

/** Prefer `<job>.toc`, else `<job>.aux` with its `\include` children. */
export function readEntries(jobname: string, read: (rel: string) => string | undefined): TocEntry[] | undefined {
  const toc = read(`${jobname}.toc`);
  if (toc !== undefined) {
    return parseToc(toc);
  }
  const aux = read(`${jobname}.aux`);
  return aux === undefined ? undefined : parseAux(aux, read, new Set([`${jobname}.aux`]));
}

export interface LabelInfo {
  number: string;
  page: string;
  /** Heading or caption text (hyperref only). */
  title?: string;
  /** Counter type, e.g. figure, equation (from the hyperref anchor or cleveref). */
  type?: string;
}

/** All `\newlabel` entries from `<job>.aux` and its `\@input` children. */
export function parseLabels(
  main: string,
  read: (rel: string) => string | undefined,
  labels = new Map<string, LabelInfo>(),
  visited = new Set<string>(),
): Map<string, LabelInfo> {
  const crefTypes = new Map<string, string>();
  const pattern = /\\(newlabel|@input)(?![a-zA-Z@])/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(main)) !== null) {
    const nameGroup = readBraceGroup(main, pattern.lastIndex);
    if (!nameGroup) {
      continue;
    }
    pattern.lastIndex = nameGroup.end;
    const name = main.slice(nameGroup.contentStart, nameGroup.contentEnd).trim();
    if (match[1] === '@input') {
      if (!visited.has(name)) {
        visited.add(name);
        const child = read(name);
        if (child !== undefined) {
          parseLabels(child, read, labels, visited);
        }
      }
      continue;
    }
    const value = readBraceGroup(main, nameGroup.end);
    if (!value) {
      continue;
    }
    pattern.lastIndex = value.end;
    const fields: string[] = [];
    for (let g = readBraceGroup(main, value.contentStart); g && g.end <= value.contentEnd; g = readBraceGroup(main, g.end)) {
      fields.push(main.slice(g.contentStart, g.contentEnd));
    }
    if (name.endsWith('@cref')) {
      const type = /^\[([^\]]*)\]/.exec(fields[0] ?? '')?.[1];
      if (type) {
        crefTypes.set(name.slice(0, -5), type);
      }
      continue;
    }
    if (fields.length < 2) {
      continue;
    }
    const anchorType = /^([a-zA-Z]+)\./.exec(fields[3] ?? '')?.[1];
    labels.set(name, {
      number: cleanNumber(fields[0]),
      page: cleanNumber(fields[1]),
      title: fields[2] ? cleanNumber(fields[2]) || undefined : undefined,
      type: anchorType,
    });
  }
  for (const [name, type] of crefTypes) {
    const info = labels.get(name);
    if (info && !info.type) {
      info.type = type;
    }
  }
  return labels;
}

/** Labels of `<job>.aux` (and `\include` children), or undefined without an .aux. */
export function readLabels(jobname: string, read: (rel: string) => string | undefined): Map<string, LabelInfo> | undefined {
  const aux = read(`${jobname}.aux`);
  return aux === undefined ? undefined : parseLabels(aux, read, new Map(), new Set([`${jobname}.aux`]));
}

function cleanNumber(text: string): string {
  return text
    .replace(/\\[a-zA-Z@]+\*?\s*/g, '')
    .replace(/[{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export type RefKind = 'label' | 'ref' | 'eqref' | 'pageref' | 'nameref';

export interface SourceRef {
  kind: RefKind;
  command: string;
  keys: string[];
  /** Offset just after the closing brace. */
  end: number;
}

const REF_COMMANDS: Record<string, RefKind> = {
  label: 'label',
  ref: 'ref',
  autoref: 'ref',
  Autoref: 'ref',
  cref: 'ref',
  Cref: 'ref',
  vref: 'ref',
  Vref: 'ref',
  labelcref: 'ref',
  subref: 'ref',
  eqref: 'eqref',
  pageref: 'pageref',
  cpageref: 'pageref',
  Cpageref: 'pageref',
  vpageref: 'pageref',
  nameref: 'nameref',
  Nameref: 'nameref',
};

/** `\label{…}` and reference commands (`\ref`, `\eqref`, `\cref{a,b}` …) in a source text. */
export function parseRefs(source: string): SourceRef[] {
  const text = stripComments(source);
  const pattern = new RegExp(`\\\\(${Object.keys(REF_COMMANDS).join('|')})(?![a-zA-Z@])\\*?`, 'g');
  const refs: SourceRef[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    let index = skipWhitespace(text, pattern.lastIndex);
    if (text[index] === '[') {
      const opt = readGroup(text, index, '[', ']');
      if (!opt) {
        continue;
      }
      index = skipWhitespace(text, opt.end);
    }
    const group = text[index] === '{' ? readGroup(text, index, '{', '}') : undefined;
    if (!group) {
      continue;
    }
    pattern.lastIndex = group.end;
    const keys = text
      .slice(group.contentStart, group.contentEnd)
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean);
    if (keys.length) {
      refs.push({ kind: REF_COMMANDS[match[1]], command: match[1], keys, end: group.end });
    }
  }
  return refs;
}

export interface Match<T> {
  heading: T;
  entry: TocEntry;
}

/**
 * Pair headings with TOC entries, assuming both appear in the same order. The headings may be
 * any contiguous excerpt of the document (e.g. one \input file). Ambiguous headings get no match.
 */
export function matchHeadings<T extends Heading>(headings: T[], entries: TocEntry[]): Match<T>[] {
  const positionsByKey = new Map<string, number[]>();
  entries.forEach((entry, index) => {
    const key = headingKey(entry.kind, entry.title);
    const positions = positionsByKey.get(key);
    if (positions) {
      positions.push(index);
    } else {
      positionsByKey.set(key, [index]);
    }
  });
  const candidates = headings.map((h) => positionsByKey.get(headingKey(h.kind, h.title)) ?? []);
  const first = candidates.findIndex((positions) => positions.length > 0);
  if (first < 0) {
    return [];
  }

  // Try every placement of the first matchable heading; prefer most matches, then the tightest span.
  let best: Alignment[] = [];
  for (const start of candidates[first]) {
    const alignment = alignFrom(candidates, first, start);
    const leader = best[0];
    if (!leader || alignment.count > leader.count || (alignment.count === leader.count && alignment.span < leader.span)) {
      best = [alignment];
    } else if (alignment.count === leader.count && alignment.span === leader.span) {
      best.push(alignment);
    }
  }

  const matches: Match<T>[] = [];
  best[0].entryIndices.forEach((entryIndex, i) => {
    if (entryIndex >= 0 && best.every((a) => a.entryIndices[i] === entryIndex)) {
      matches.push({ heading: headings[i], entry: entries[entryIndex] });
    }
  });
  return matches;
}

export function normalizeTitle(title: string): string {
  return (
    title
      .replace(/\\nobreakspace\b\s*(?:\{\})?/g, '~')
      // The .toc writes a space after control words (`\textbf {x}`), so consume it on both sides.
      .replace(/\\[a-zA-Z@]+\*?\s*(?:\[[^\]]*\]\s*)?/g, '')
      .replace(/\\([#$%&_{}])/g, '$1')
      .replace(/[{}]/g, '')
      .replace(/~/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase()
  );
}

interface Alignment {
  /** TOC entry index per heading, or -1. */
  entryIndices: number[];
  count: number;
  span: number;
}

/** Greedily assign each heading after `first` to the next matching TOC entry. */
function alignFrom(candidates: number[][], first: number, start: number): Alignment {
  const entryIndices = new Array<number>(candidates.length).fill(-1);
  entryIndices[first] = start;
  let cursor = start;
  let count = 1;
  for (let i = first + 1; i < candidates.length; i++) {
    const next = firstGreaterThan(candidates[i], cursor);
    if (next !== undefined) {
      entryIndices[i] = next;
      cursor = next;
      count++;
    }
  }
  return { entryIndices, count, span: cursor - start };
}

function firstGreaterThan(sorted: number[], value: number): number | undefined {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (sorted[mid] <= value) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low < sorted.length ? sorted[low] : undefined;
}

function headingKey(kind: string, title: string): string {
  return `${kind}\0${normalizeTitle(title)}`;
}

// Standard classes write parts as `\thepart\hspace{1em}Title` instead of using \numberline.
const PART_NUMBER = /^\s*([^\s\\{}]+)\s*\\hspace\s*\{[^}]*\}/;

function splitNumber(kind: string, content: string): { number: string; title: string } | undefined {
  const numberline = content.indexOf('\\numberline');
  if (numberline >= 0) {
    const group = readBraceGroup(content, numberline + '\\numberline'.length);
    return (
      group && {
        number: content.slice(group.contentStart, group.contentEnd).trim(),
        title: content.slice(group.end).trim(),
      }
    );
  }
  const part = kind === 'part' ? PART_NUMBER.exec(content) : null;
  return part ? { number: part[1], title: content.slice(part[0].length).trim() } : undefined;
}

function readBraceGroup(text: string, start: number): Group | undefined {
  const index = skipWhitespace(text, start);
  return text[index] === '{' ? readGroup(text, index, '{', '}') : undefined;
}

function readGroup(text: string, start: number, open: string, close: string): Group | undefined {
  if (text[start] !== open) {
    return undefined;
  }
  let depth = 1;
  for (let i = start + 1; i < text.length; i++) {
    if (isEscaped(text, i)) {
      continue;
    }
    if (text[i] === open) {
      depth++;
    } else if (text[i] === close && --depth === 0) {
      return { contentStart: start + 1, contentEnd: i, end: i + 1 };
    }
  }
  return undefined;
}

function skipWhitespace(text: string, start: number): number {
  let index = start;
  while (index < text.length && /\s/.test(text[index])) {
    index++;
  }
  return index;
}

/** Blank out `%` comments while preserving offsets. */
function stripComments(text: string): string {
  const chars = text.split('');
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] !== '%' || isEscaped(text, i)) {
      continue;
    }
    while (i < chars.length && chars[i] !== '\n') {
      chars[i] = ' ';
      i++;
    }
  }
  return chars.join('');
}

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) {
    backslashes++;
  }
  return backslashes % 2 === 1;
}
