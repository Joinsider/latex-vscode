/**
 * Parser for TeX log files. Builds run with max_print_line=100000, so log lines
 * are not wrapped at 79 characters, which keeps this parser simple.
 */

export type Severity = 'error' | 'warning' | 'info';

export interface LogMessage {
  /** File as written in the log (e.g. "./kapitel/05_svm.tex" or "/data/src/main.tex"). */
  file?: string;
  line?: number;
  severity: Severity;
  message: string;
  kind?: 'box';
}

export interface LogResult {
  messages: LogMessage[];
  pages?: number;
  noOutput: boolean;
}

const fileLineError = /^((?:\.{0,2}\/|\/)?[^:\s][^:]*\.[A-Za-z0-9]+):(\d+): (.*)$/;
const latexWarning = /^(?:LaTeX|LaTeX Font|Class \S+|Package \S+) Warning: (.*)$/;
const pkgContinuation = /^\((\S+)\)\s+(.*)$/;
const onInputLine = /on input line (\d+)\.?/;
const boxWarning = /^((?:Over|Under)full \\[hv]box .*?) (?:in paragraph |in alignment |detected )?at lines? (\d+)(?:--\d+)?/;
const outputWritten = /^Output written on .*\((\d+) pages?, \d+ bytes\)\./;
const bangError = /^! (.*)$/;
const lineRef = /^l\.(\d+)/;

/** Track the "(file … )" nesting TeX writes into the log to know the current file. */
class FileStack {
  private stack: (string | undefined)[] = [];

  feed(line: string): void {
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '(') {
        // "(./kapitel/00_mathe.tex" or "(/usr/local/texlive/…/article.cls"
        const m = /^\("?((?:\.{1,2}\/|\/)[^\s()"]*\.[A-Za-z0-9]+)"?/.exec(line.slice(i));
        if (m) {
          this.stack.push(m[1]);
          i += m[0].length - 1;
        } else {
          this.stack.push(undefined);
        }
      } else if (ch === ')') {
        this.stack.pop();
      }
    }
  }

  current(): string | undefined {
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const f = this.stack[i];
      if (f) {
        return f;
      }
    }
    return undefined;
  }
}

export function parseLog(log: string): LogResult {
  const lines = log.split(/\r?\n/);
  const messages: LogMessage[] = [];
  const files = new FileStack();
  let pages: number | undefined;
  let noOutput = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const fle = fileLineError.exec(line);
    if (fle) {
      let message = fle[3];
      // add following lines until an empty line / context line for more detail
      for (let j = i + 1; j < Math.min(i + 4, lines.length); j++) {
        const next = lines[j];
        if (!next.trim() || lineRef.test(next) || next.startsWith('!')) {
          break;
        }
        if (/^See the |^Type {2}H <return>/.test(next)) {
          break;
        }
        message += ' ' + next.trim();
      }
      const ctx = lines.slice(i + 1, i + 8).find((l) => lineRef.test(l));
      if (ctx) {
        message += `  [${ctx.trim()}]`;
      }
      messages.push({ file: fle[1], line: Number(fle[2]), severity: 'error', message });
      continue;
    }

    const bang = bangError.exec(line);
    if (bang) {
      let lineNo: number | undefined;
      for (let j = i + 1; j < Math.min(i + 12, lines.length); j++) {
        const m = lineRef.exec(lines[j]);
        if (m) {
          lineNo = Number(m[1]);
          break;
        }
      }
      messages.push({ file: files.current(), line: lineNo, severity: 'error', message: bang[1] });
      continue;
    }

    const warn = latexWarning.exec(line);
    if (warn) {
      let message = warn[1];
      for (let j = i + 1; j < lines.length; j++) {
        const c = pkgContinuation.exec(lines[j]);
        if (!c || !lines[j].trim()) {
          break;
        }
        message += ' ' + c[2];
        i = j;
      }
      const ln = onInputLine.exec(message);
      messages.push({
        file: files.current(),
        line: ln ? Number(ln[1]) : undefined,
        severity: 'warning',
        message: message.replace(/\s+/g, ' ').trim(),
      });
      continue;
    }

    const box = boxWarning.exec(line);
    if (box) {
      messages.push({ file: files.current(), line: Number(box[2]), severity: 'info', message: box[1], kind: 'box' });
      files.feed(line.slice(box[0].length));
      continue;
    }

    const out = outputWritten.exec(line);
    if (out) {
      pages = Number(out[1]);
    }
    if (line.startsWith('No pages of output.')) {
      noOutput = true;
      pages = 0;
    }

    files.feed(line);
  }
  return { messages, pages, noOutput };
}
