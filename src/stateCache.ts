import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { createTar, readTar } from './tar';

/**
 * latexmk's incremental state from the output folder: what lets the first
 * build of a fresh container get by with one LaTeX run instead of several
 * plus biber. Not the PDF or .synctex.gz: without them latexmk runs once and
 * writes both again.
 */
const STATE_EXTENSIONS = [
  'aux', 'toc', 'lof', 'lot', 'lol', 'loa', 'out', 'thm',
  'bbl', 'bcf', 'run.xml',
  'fls', 'fdb_latexmk',
  'idx', 'ind', 'ilg', 'glo', 'gls', 'glg', 'acn', 'acr', 'alg', 'ist',
  'nav', 'snm', 'vrb',
];

/** `find` arguments (without the outer parentheses) that match the state files. */
export const STATE_FIND = STATE_EXTENSIONS.map((e) => `-name '*.${e}'`).join(' -o ');

const MAX_FILE = 16 * 1024 * 1024;
const MAX_TOTAL = 64 * 1024 * 1024;
/** State of projects not built for this long is deleted on start-up. */
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * A relative path that cannot leave the folder it is extracted into, on any OS:
 * no absolute paths, no `..`/`.`/empty segments, no backslashes, drive letters
 * or control characters.
 */
export function isSafeRelPath(name: string): boolean {
  if (!name || name.length > 512 || /[\\:\x00-\x1f]/.test(name) || name.startsWith('/')) {
    return false;
  }
  return name.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

export function isStateFile(name: string): boolean {
  return isSafeRelPath(name) && STATE_EXTENSIONS.some((e) => name.endsWith(`.${e}`));
}

interface Meta {
  imageKey: string;
  digest: string;
}

/**
 * Keeps latexmk's state per project in the extension's own storage, never in
 * the project folder: .aux & co. are TeX code that \input runs on the next
 * build, so they must not come from files a cloned repository could ship.
 * Stored as one tar under a fixed name; entries are filtered on save and again
 * on load, so nothing from the container decides where a file goes on the host.
 */
export class StateCache {
  constructor(private readonly dir: string) {}

  private paths(key: string): { tar: string; meta: string } {
    if (!/^[\w.-]+$/.test(key)) {
      throw new Error(`invalid state key ${key}`);
    }
    return { tar: path.join(this.dir, `${key}.tar`), meta: path.join(this.dir, `${key}.json`) };
  }

  private static pick(files: Map<string, Buffer>): Map<string, Buffer> | undefined {
    const picked = new Map<string, Buffer>();
    let total = 0;
    for (const [name, data] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
      if (!isStateFile(name)) {
        continue;
      }
      if (data.length > MAX_FILE || (total += data.length) > MAX_TOTAL) {
        return undefined;
      }
      picked.set(name, data);
    }
    return picked;
  }

  /** Saves the state files among `files`; returns false if there were none or they are too big. */
  async save(key: string, imageKey: string, files: Map<string, Buffer>): Promise<boolean> {
    const picked = StateCache.pick(files);
    if (!picked?.size) {
      return false;
    }
    const hash = createHash('sha256').update(imageKey);
    for (const [name, data] of picked) {
      hash.update(`\0${name}\0${data.length}\0`).update(data);
    }
    const meta: Meta = { imageKey, digest: hash.digest('hex') };
    const p = this.paths(key);
    const old = await this.readMeta(p.meta);
    if (old?.digest === meta.digest) {
      await fs.utimes(p.meta, new Date(), new Date()).catch(() => undefined);
      return true;
    }
    await fs.mkdir(this.dir, { recursive: true });
    const tar = createTar([...picked].map(([name, data]) => ({ path: name, data })));
    // Write to temp files and rename, so a crash never leaves a half-written state behind.
    await fs.writeFile(p.tar + '.tmp', tar);
    await fs.writeFile(p.meta + '.tmp', JSON.stringify(meta));
    await fs.rename(p.tar + '.tmp', p.tar);
    await fs.rename(p.meta + '.tmp', p.meta);
    return true;
  }

  /** A tar to unpack into the output folder, or undefined if nothing fits this image. */
  async load(key: string, imageKey: string): Promise<{ tar: Buffer; count: number } | undefined> {
    const p = this.paths(key);
    const meta = await this.readMeta(p.meta);
    if (meta?.imageKey !== imageKey) {
      // aux files of another TeX Live version would confuse latexmk
      return undefined;
    }
    const raw = await fs.readFile(p.tar).catch(() => undefined);
    if (!raw || raw.length > MAX_TOTAL * 2) {
      return undefined;
    }
    // Rebuild the archive from checked regular files only: no links, no odd paths.
    const picked = StateCache.pick(readTar(raw));
    if (!picked?.size) {
      return undefined;
    }
    return { tar: createTar([...picked].map(([name, data]) => ({ path: name, data }))), count: picked.size };
  }

  async delete(key: string): Promise<void> {
    const p = this.paths(key);
    await Promise.all([fs.rm(p.tar, { force: true }), fs.rm(p.meta, { force: true })]);
  }

  async clear(): Promise<void> {
    await fs.rm(this.dir, { recursive: true, force: true });
  }

  /** Remove state of projects that were not built for a month. */
  async prune(): Promise<void> {
    const names = await fs.readdir(this.dir).catch(() => [] as string[]);
    const now = Date.now();
    for (const n of names.filter((x) => x.endsWith('.json'))) {
      const meta = path.join(this.dir, n);
      const stat = await fs.stat(meta).catch(() => undefined);
      if (stat && now - stat.mtimeMs > MAX_AGE_MS) {
        await this.delete(n.slice(0, -'.json'.length)).catch(() => undefined);
      }
    }
  }

  private async readMeta(file: string): Promise<Meta | undefined> {
    try {
      const m = JSON.parse(await fs.readFile(file, 'utf8')) as Partial<Meta>;
      return typeof m.imageKey === 'string' && typeof m.digest === 'string' ? (m as Meta) : undefined;
    } catch {
      return undefined;
    }
  }
}
