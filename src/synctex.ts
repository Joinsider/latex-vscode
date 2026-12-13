import { ExecResult, OUT } from './container';
import { Project } from './builder';

export interface PdfLocation {
  page: number;
  /** PDF coordinates in big points from the top-left corner. */
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SourceLocation {
  file: string; // host path
  line: number; // 1-based
  column: number;
}

function parseRecords(out: string): Record<string, string>[] {
  const records: Record<string, string>[] = [];
  let cur: Record<string, string> | undefined;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith('SyncTeX result begin')) {
      continue;
    }
    const m = /^(\w+):(.*)$/.exec(line);
    if (!m) {
      continue;
    }
    const [, key, value] = m;
    if (key === 'Output' || (cur && key in cur && (key === 'Page' || key === 'Input'))) {
      cur = {};
      records.push(cur);
    }
    if (!cur) {
      cur = {};
      records.push(cur);
    }
    cur[key] = value;
  }
  return records.filter((r) => Object.keys(r).length > 1);
}

/** Run synctex; if the container was removed for idleness meanwhile, build again first (that recreates it). */
async function synctex(project: Project, args: string[]): Promise<ExecResult> {
  const r = await project.container.exec(args, { cwd: OUT });
  if (!project.container.lost || !project.rebuild) {
    return r;
  }
  await project.rebuild();
  return project.container.exec(args, { cwd: OUT });
}

/** Forward search: source line → PDF position (synctex runs inside the container). */
export async function forward(project: Project, hostFile: string, line: number, column: number): Promise<PdfLocation[]> {
  const input = project.toContainer(hostFile);
  const candidates = [input, input.replace('/data/src/', '/data/src/./')];
  for (const file of candidates) {
    const r = await synctex(project, ['synctex', 'view', '-i', `${line}:${column + 1}:${file}`, '-o', project.pdfContainerPath]);
    const recs = parseRecords(r.stdout.toString())
      .filter((rec) => rec.Page)
      .map((rec) => ({
        page: Number(rec.Page),
        x: Number(rec.h),
        y: Number(rec.v) - Number(rec.H || 0),
        width: Number(rec.W || 0),
        height: Number(rec.H || 0),
      }));
    if (recs.length) {
      return recs;
    }
  }
  return [];
}

/** Backward search: PDF position → source line. */
export async function backward(project: Project, page: number, x: number, y: number): Promise<SourceLocation | undefined> {
  const r = await synctex(project, ['synctex', 'edit', '-o', `${page}:${x.toFixed(2)}:${y.toFixed(2)}:${project.pdfContainerPath}`]);
  const rec = parseRecords(r.stdout.toString()).find((x) => x.Input);
  if (!rec) {
    return undefined;
  }
  const file = project.toHost(rec.Input.trim());
  if (!file) {
    return undefined;
  }
  return { file, line: Math.max(1, Number(rec.Line)), column: Math.max(0, Number(rec.Column)) };
}
