import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { EngineError, OUT, ProjectContainer, removeLegacy, SRC } from './container';
import { engineFlavor, getConfig, resolveImage } from './config';
import { LogMessage, parseLog } from './logParser';
import { readMagicMaxPages } from './root';
import { LabelInfo, readEntries, readLabels, TocEntry } from './sectionNumbers';
import { Overlay, ProjectSync, shellQuote } from './sync';
import { isSafeRelPath, STATE_FIND, StateCache } from './stateCache';
import { readTar } from './tar';

export const TEX_ENV = { max_print_line: '100000', error_line: '254', half_error_line: '238' };

export class Project {
  readonly dir: string;
  /** Root path relative to dir, posix separators. */
  readonly rel: string;
  readonly jobname: string;
  readonly container: ProjectContainer;
  readonly sync: ProjectSync;
  building = false;
  pending?: BuildOptions;
  lastPdf?: Buffer;
  lastPages?: number;
  lastWords?: number;
  /** Compiled section numbers from the last build that produced a .toc/.aux. */
  tocEntries?: TocEntry[];
  /** \label → number/page from the last build that produced an .aux. */
  labels?: Map<string, LabelInfo>;
  /** Build again (e.g. after the container was removed for idleness). Set by BuildManager. */
  rebuild?: () => Promise<void>;

  constructor(readonly root: string, log: vscode.OutputChannel) {
    const cfg = getConfig(vscode.Uri.file(root));
    this.dir = path.dirname(root);
    this.rel = path.basename(root);
    this.jobname = this.rel.replace(/\.[^.]+$/, '');
    const img = resolveImage(vscode.Uri.file(root));
    this.container = new ProjectContainer(cfg.engine, img.image, img.platform, this.dir, log, Math.round(cfg.idleMinutes * 60), cfg.allowNetwork);
    this.sync = new ProjectSync(this.dir, cfg.syncExclude, new Set([`${this.jobname}.pdf`, `${this.jobname}.synctex.gz`]));
  }

  get pdfHostPath(): string {
    return path.join(this.dir, `${this.jobname}.pdf`);
  }

  get pdfContainerPath(): string {
    return `${OUT}/${this.jobname}.pdf`;
  }

  /** Map a file name from the log / synctex to an absolute host path inside the project. */
  toHost(file: string): string | undefined {
    let f = file.replace(/^"|"$/g, '');
    if (f.startsWith(SRC + '/')) {
      f = f.slice(SRC.length + 1);
    } else if (f.startsWith('/')) {
      return undefined;
    }
    f = path.posix.normalize(f);
    if (f.startsWith('..')) {
      return undefined;
    }
    return path.join(this.dir, f);
  }

  toContainer(hostFile: string): string {
    return `${SRC}/${path.relative(this.dir, hostFile).split(path.sep).join('/')}`;
  }
}

export interface BuildOptions {
  clean?: boolean;
  overlay?: Overlay;
}

export interface BuildResult {
  project: Project;
  ok: boolean;
  cancelled?: boolean;
  pdf?: Buffer;
  pages?: number;
  maxPages?: number;
  seconds: number;
  errors: number;
  warnings: number;
}

export class BuildManager implements vscode.Disposable {
  private readonly projects = new Map<string, Project>();
  readonly diagnostics = vscode.languages.createDiagnosticCollection('texpod');
  private readonly startEmitter = new vscode.EventEmitter<Project>();
  private readonly doneEmitter = new vscode.EventEmitter<BuildResult>();
  private readonly wordsEmitter = new vscode.EventEmitter<Project>();
  readonly onDidStart = this.startEmitter.event;
  readonly onDidBuild = this.doneEmitter.event;
  readonly onDidCountWords = this.wordsEmitter.event;
  private cancelled = new Set<Project>();
  /** Every container used in this session, also of projects dropped by reset(): stopped on exit. */
  private readonly used = new Map<string, ProjectContainer>();
  private legacyChecked = false;

  constructor(
    private readonly log: vscode.OutputChannel,
    readonly state: StateCache,
  ) {}

  project(root: string): Project {
    let p = this.projects.get(root);
    if (!p) {
      p = new Project(root, this.log);
      p.rebuild = () => this.build(root);
      this.projects.set(root, p);
    }
    return p;
  }

  get containers(): ProjectContainer[] {
    return [...this.used.values()];
  }

  /** Stop all containers of this session (they remove themselves, the volumes stay). */
  async stopAll(): Promise<void> {
    await Promise.allSettled(this.containers.map((c) => c.stop()));
  }

  /** An existing project for this root, without creating one. */
  find(root: string): Project | undefined {
    return this.projects.get(root);
  }

  get all(): Project[] {
    return [...this.projects.values()];
  }

  /** Drop cached projects after settings changed (image, engine, excludes …). */
  reset(): void {
    this.projects.clear();
  }

  get isBuilding(): boolean {
    return this.all.some((p) => p.building);
  }

  async build(root: string, opts: BuildOptions = {}): Promise<void> {
    const project = this.project(root);
    if (project.building) {
      project.pending = { ...project.pending, ...opts };
      return;
    }
    project.building = true;
    this.startEmitter.fire(project);
    let result: BuildResult;
    try {
      let first: BuildResult | undefined;
      try {
        first = await this.run(project, opts);
      } catch (e) {
        if (!project.container.lost) {
          throw e;
        }
      }
      if (first && (first.cancelled || !project.container.lost)) {
        result = first;
      } else {
        // Container vanished mid-build (idle exit, removed by hand): once more with a new one.
        this.log.appendLine('[texpod] Neuer Versuch mit neuem Container');
        project.sync.reset();
        result = await this.run(project, opts);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.log.appendLine(`[texpod] ${msg}`);
      if (e instanceof EngineError) {
        const engine = project.container.engine;
        const canStartMachine =
          e.kind === 'unreachable' && engineFlavor(engine) === 'podman' && process.platform !== 'linux';
        const actions = [
          ...(canStartMachine ? ['Podman Machine starten'] : []),
          ...(e.kind === 'notFound' ? ['Einstellung öffnen'] : []),
          'Ausgabe',
        ];
        const action = await vscode.window.showErrorMessage(`TeX Pod: ${msg.split('\n')[0]}`, ...actions);
        if (action === 'Podman Machine starten') {
          // Run the CLI directly (no shell): works the same in zsh, bash, PowerShell and cmd.
          const term = vscode.window.createTerminal({ name: 'Podman', shellPath: engine, shellArgs: ['machine', 'start'] });
          term.show();
        } else if (action === 'Einstellung öffnen') {
          void vscode.commands.executeCommand('workbench.action.openSettings', 'texpod.containerEngine');
        } else if (action === 'Ausgabe') {
          this.log.show();
        }
      }
      project.container.invalidate();
      project.sync.reset();
      result = { project, ok: false, seconds: 0, errors: 1, warnings: 0 };
    } finally {
      project.building = false;
    }
    this.doneEmitter.fire(result);
    if (project.pending) {
      const next = project.pending;
      project.pending = undefined;
      void this.build(root, next);
    }
  }

  async cancel(): Promise<void> {
    for (const p of this.all.filter((x) => x.building)) {
      this.cancelled.add(p);
      p.pending = undefined;
      // pkill is not available in every image (Debian slim) → walk /proc
      await p.container.sh(
        'for d in /proc/[0-9]*; do pid=${d#/proc/}; [ "$pid" = "$$" ] && continue; ' +
          'tr "\\0" " " < $d/cmdline 2>/dev/null | grep -qE "(^|/)(latexmk|pdflatex|lualatex|xelatex|biber|bibtex)( |$)" && kill $pid; done; true',
      );
    }
  }

  private async run(project: Project, opts: BuildOptions): Promise<BuildResult> {
    const started = Date.now();
    const t = () => ((Date.now() - started) / 1000).toFixed(2);
    const cfg = getConfig(vscode.Uri.file(project.root));
    this.cancelled.delete(project);
    this.log.appendLine(`\n[texpod] ── Build ${project.rel} (${new Date().toLocaleTimeString()}) ──`);

    const container = project.container;
    if (await container.ensure()) {
      project.sync.reset();
    }
    const created = container.takeCreated();
    this.used.set(container.name, container);
    if (!this.legacyChecked) {
      // The engine is reachable now: clear out what older versions left behind, once per session.
      this.legacyChecked = true;
      void removeLegacy(container.engine, this.log).catch(() => undefined);
    }
    if (container.imageChanged) {
      // aux files of another TeX Live version would confuse latexmk
      container.imageChanged = false;
      opts = { ...opts, clean: true };
    }
    if (opts.clean) {
      project.sync.reset();
      await this.state.delete(container.name).catch(() => undefined);
    } else if (created) {
      // New container, empty volume: give latexmk back its state from the last successful build.
      const saved = await this.state.load(container.name, container.imageKey).catch(() => undefined);
      if (saved) {
        const r = await container.sh(`mkdir -p ${OUT} && tar -xf - -C ${OUT}`, { stdin: saved.tar, cwd: '/' });
        this.log.appendLine(
          r.code === 0
            ? `[texpod] ${t()}s Build-Zustand wiederhergestellt (${saved.count} Datei(en))`
            : `[texpod] Build-Zustand konnte nicht wiederhergestellt werden: ${r.stderr.trim()}`,
        );
      }
    }

    // 1. Sync changed files into the container volume.
    const fresh = project.sync.isFresh;
    const plan = await project.sync.plan(opts.overlay);
    const script: string[] = ['set -e', `mkdir -p ${SRC} ${OUT}`];
    if (fresh) {
      script.push(`find ${SRC} -mindepth 1 -delete`);
    }
    if (opts.clean) {
      script.push(`find ${OUT} -mindepth 1 -delete`);
    }
    if (plan.deletes.length) {
      script.push(`cd ${SRC} && rm -f -- ${plan.deletes.map(shellQuote).join(' ')}`);
    }
    if (plan.tar) {
      script.push(`tar -xf - -C ${SRC}`);
    }
    if (script.length > 2 || plan.tar) {
      const r = await project.container.sh(script.join('\n'), { stdin: plan.tar, cwd: '/' });
      if (r.code !== 0) {
        project.sync.reset();
        throw new Error(`Synchronisation fehlgeschlagen: ${r.stderr.trim()}`);
      }
    }
    project.sync.commit();
    this.log.appendLine(
      `[texpod] ${t()}s Sync: ${plan.changed.length} Datei(en) übertragen` +
        (plan.deletes.length ? `, ${plan.deletes.length} gelöscht` : '') +
        (fresh ? ' (vollständig)' : ''),
    );

    // 2. latexmk
    const args = ['latexmk', ...cfg.latexmkArgs, '-synctex=1', `-outdir=${OUT}`, project.rel];
    const build = await project.container.exec(args, {
      env: TEX_ENV,
      onOutput: (s) => this.log.append(s),
    });
    this.log.appendLine(`[texpod] ${t()}s latexmk beendet mit Code ${build.code}`);
    if (this.cancelled.has(project)) {
      this.log.appendLine('[texpod] abgebrochen');
      return { project, ok: false, cancelled: true, seconds: (Date.now() - started) / 1000, errors: 0, warnings: 0 };
    }

    // 3. Fetch PDF and log (plus .toc/.aux for other tools) in a single round trip.
    const job = shellQuote(project.jobname);
    // Always with latexmk's state files (aux, bbl, fdb_latexmk …), saved for the next container.
    const fetch = await project.container.sh(
      `cd ${OUT} && find . -type f \\( -path ./${job}.pdf -o -path ./${job}.log -o ${STATE_FIND} \\) ` +
        `-exec tar -cf - {} + 2>/dev/null; true`,
    );
    const files = new Map([...readTar(fetch.stdout)].filter(([name]) => isSafeRelPath(name)));
    if (cfg.exportAuxFiles) {
      await this.exportAux(project, files);
    }
    if (build.code === 0) {
      // Only after successful builds: a broken .aux would otherwise break the next session too.
      await this.state.save(project.container.name, project.container.imageKey, files).catch((e) => {
        this.log.appendLine(`[texpod] Build-Zustand konnte nicht gespeichert werden: ${e instanceof Error ? e.message : e}`);
      });
    }
    const readOut = (rel: string) => files.get(rel)?.toString('utf8');
    const entries = readEntries(project.jobname, readOut);
    if (entries) {
      project.tocEntries = entries;
    }
    const labels = readLabels(project.jobname, readOut);
    if (labels) {
      project.labels = labels;
    }
    const pdf = files.get(`${project.jobname}.pdf`);
    const logText = files.get(`${project.jobname}.log`)?.toString('utf8') ?? '';
    const parsed = parseLog(logText);

    if (pdf && pdf.length > 0) {
      project.lastPdf = pdf;
      if (cfg.copyPdfToWorkspace) {
        await fs.writeFile(project.pdfHostPath, pdf);
      }
    }
    project.lastPages = parsed.pages;

    // 4. Diagnostics
    const { errors, warnings } = this.publishDiagnostics(project, parsed.messages, cfg.showBoxWarnings, build.code !== 0);
    const maxPages = readMagicMaxPages(project.root) ?? (cfg.maxPages > 0 ? cfg.maxPages : undefined);
    this.log.appendLine(
      `[texpod] ${t()}s fertig: ${parsed.pages ?? '?'} Seite(n), ${errors} Fehler, ${warnings} Warnung(en)`,
    );

    // 5. Word count (async, does not block the preview)
    if (cfg.wordCount) {
      void this.countWords(project);
    }

    return {
      project,
      ok: build.code === 0 && errors === 0,
      pdf: pdf && pdf.length > 0 ? pdf : undefined,
      pages: parsed.pages,
      maxPages,
      seconds: (Date.now() - started) / 1000,
      errors,
      warnings,
    };
  }

  private publishDiagnostics(project: Project, messages: LogMessage[], showBox: boolean, failed: boolean) {
    // Clear diagnostics of files that belong to this project.
    const stale: vscode.Uri[] = [];
    this.diagnostics.forEach((uri) => {
      if (uri.fsPath.startsWith(project.dir + path.sep)) {
        stale.push(uri);
      }
    });
    stale.forEach((uri) => this.diagnostics.delete(uri));
    const byFile = new Map<string, vscode.Diagnostic[]>();
    let errors = 0;
    let warnings = 0;
    const seen = new Set<string>();
    for (const m of messages) {
      if (m.kind === 'box' && !showBox) {
        continue;
      }
      const host = (m.file && project.toHost(m.file)) || project.root;
      const line = Math.max(0, (m.line ?? 1) - 1);
      const key = `${host}:${line}:${m.message}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      const sev =
        m.severity === 'error'
          ? vscode.DiagnosticSeverity.Error
          : m.severity === 'warning'
            ? vscode.DiagnosticSeverity.Warning
            : vscode.DiagnosticSeverity.Information;
      if (m.severity === 'error') {
        errors++;
      } else if (m.severity === 'warning') {
        warnings++;
      }
      const d = new vscode.Diagnostic(new vscode.Range(line, 0, line, Number.MAX_SAFE_INTEGER), m.message, sev);
      d.source = 'TeX Pod';
      if (!byFile.has(host)) {
        byFile.set(host, []);
      }
      byFile.get(host)!.push(d);
    }
    if (failed && errors === 0) {
      errors = 1;
      const d = new vscode.Diagnostic(
        new vscode.Range(0, 0, 0, 0),
        'latexmk ist fehlgeschlagen. Details: „TeX Pod: Build-Ausgabe anzeigen“.',
        vscode.DiagnosticSeverity.Error,
      );
      d.source = 'TeX Pod';
      byFile.set(project.root, [...(byFile.get(project.root) ?? []), d]);
    }
    for (const [file, diags] of byFile) {
      this.diagnostics.set(vscode.Uri.file(file), diags);
    }
    return { errors, warnings };
  }

  /** Mirror <job>.toc and all .aux files into <dir>/.latex-build/, writing only what changed. */
  private async exportAux(project: Project, files: Map<string, Buffer>): Promise<void> {
    const base = path.join(project.dir, '.latex-build');
    // The project folder may come from an untrusted repository: never follow links out of .latex-build.
    let realBase: string;
    try {
      await fs.mkdir(base, { recursive: true });
      realBase = await fs.realpath(base);
      if (realBase !== path.join(await fs.realpath(project.dir), '.latex-build')) {
        this.log.appendLine('[texpod] .latex-build ist ein Link, Export übersprungen');
        return;
      }
    } catch (e) {
      this.log.appendLine(`[texpod] ${base} nicht beschreibbar: ${e instanceof Error ? e.message : e}`);
      return;
    }
    let written = 0;
    for (const [name, data] of files) {
      if (!(name.endsWith('.aux') || name === `${project.jobname}.toc`) || !isSafeRelPath(name)) {
        continue;
      }
      const target = path.join(base, ...name.split('/'));
      try {
        await fs.mkdir(path.dirname(target), { recursive: true });
        const realDir = await fs.realpath(path.dirname(target));
        const isLink = await fs.lstat(target).then((st) => st.isSymbolicLink(), () => false);
        if ((realDir !== realBase && !realDir.startsWith(realBase + path.sep)) || isLink) {
          continue;
        }
        const old = await fs.readFile(target).catch(() => undefined);
        if (old && old.equals(data)) {
          continue;
        }
        await fs.writeFile(target, data);
        written++;
      } catch (e) {
        this.log.appendLine(`[texpod] ${target} konnte nicht geschrieben werden: ${e instanceof Error ? e.message : e}`);
      }
    }
    if (written) {
      this.log.appendLine(`[texpod] ${written} Hilfsdatei(en) nach .latex-build/ exportiert`);
    }
  }

  private async countWords(project: Project): Promise<void> {
    const r = await project.container.exec(['texcount', '-1', '-sum', '-inc', '-utf8', '-q', project.rel]);
    const n = parseInt(r.stdout.toString().trim().split(/\s+/)[0] ?? '', 10);
    if (!Number.isNaN(n)) {
      project.lastWords = n;
      this.wordsEmitter.fire(project);
    }
  }

  dispose(): void {
    this.diagnostics.dispose();
    this.startEmitter.dispose();
    this.doneEmitter.dispose();
    this.wordsEmitter.dispose();
  }
}
