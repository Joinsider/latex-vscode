import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createTar, TarEntry } from './tar';

export interface Overlay {
  /** Absolute host path → current (possibly unsaved) editor contents. */
  get(absPath: string): { text: string; version: number } | undefined;
  /** Unsaved files that do not exist on disk yet. */
  paths(): string[];
}

function globToRegExp(glob: string): RegExp {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${esc}$`);
}

export interface SyncPlan {
  tar?: Buffer;
  deletes: string[];
  changed: string[];
}

/**
 * Tracks which files have already been copied into the container so that each
 * build only transfers what changed (the original script re-copied everything).
 */
export class ProjectSync {
  private manifest = new Map<string, string>();
  private excludes: RegExp[] = [];

  constructor(private readonly root: string, excludes: string[], private readonly skip: Set<string>) {
    this.setExcludes(excludes);
  }

  setExcludes(excludes: string[]): void {
    this.excludes = excludes.map(globToRegExp);
  }

  reset(): void {
    this.manifest.clear();
  }

  get isFresh(): boolean {
    return this.manifest.size === 0;
  }

  private excluded(name: string, rel: string): boolean {
    return this.skip.has(rel) || this.excludes.some((r) => r.test(name));
  }

  private async walk(dir: string, rel: string, out: Map<string, { abs: string; key: string; mtime: number }>) {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    await Promise.all(entries.map(async (e) => {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (this.excluded(e.name, r)) {
        return;
      }
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        await this.walk(abs, r, out);
      } else if (e.isFile() || e.isSymbolicLink()) {
        try {
          const st = await fs.stat(abs);
          if (st.isFile()) {
            out.set(r, { abs, key: `${st.mtimeMs}:${st.size}`, mtime: st.mtimeMs / 1000 });
          }
        } catch {
          // vanished
        }
      }
    }));
  }

  async plan(overlay?: Overlay): Promise<SyncPlan> {
    const current = new Map<string, { abs: string; key: string; mtime: number }>();
    await this.walk(this.root, '', current);
    for (const abs of overlay?.paths() ?? []) {
      const rel = path.relative(this.root, abs).split(path.sep).join('/');
      if (!rel.startsWith('..') && !current.has(rel)) {
        current.set(rel, { abs, key: '', mtime: Date.now() / 1000 });
      }
    }
    const entries: TarEntry[] = [];
    const changed: string[] = [];
    const next = new Map<string, string>();
    for (const [rel, info] of current) {
      const dirty = overlay?.get(info.abs);
      const key = dirty ? `dirty:${dirty.version}:${info.key}` : info.key;
      next.set(rel, key);
      if (this.manifest.get(rel) === key) {
        continue;
      }
      try {
        const data = dirty ? Buffer.from(dirty.text, 'utf8') : await fs.readFile(info.abs);
        entries.push({ path: rel, data, mtime: dirty ? Date.now() / 1000 : info.mtime });
        changed.push(rel);
      } catch {
        next.delete(rel);
      }
    }
    const deletes = [...this.manifest.keys()].filter((rel) => !next.has(rel));
    this.pending = next;
    return { tar: entries.length ? createTar(entries) : undefined, deletes, changed };
  }

  private pending?: Map<string, string>;

  /** Call after the plan was applied successfully. */
  commit(): void {
    if (this.pending) {
      this.manifest = this.pending;
      this.pending = undefined;
    }
  }
}

export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
