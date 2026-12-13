import * as vscode from 'vscode';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { BuildManager, BuildResult, Project } from './builder';
import { DEFAULT_IMAGES, getConfig, hostArch, ImageProfile, resolveImage } from './config';
import { listContainers, runEngine } from './container';
import { StateCache } from './stateCache';
import { OutlineProvider } from './outline';
import { PreviewManager } from './preview';
import { findRoot, pickRoot, setLastRoot } from './root';
import { SectionHintsProvider, SectionNumbers } from './sectionHints';
import { forward } from './synctex';
import { Overlay } from './sync';
import { SymbolsViewProvider } from './symbolsView';

const BUILD_TRIGGER = /\.(tex|bib|sty|cls|bst|png|jpe?g|pdf|eps|svg|tikz|pgf|csv|dat)$/i;

/** For deactivate(): stops this window's containers. */
let activeBuilds: BuildManager | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const log = vscode.window.createOutputChannel('TeX Pod');
  const state = new StateCache(path.join(context.globalStorageUri.fsPath, 'state'));
  void state.prune();
  const builds = new BuildManager(log, state);
  activeBuilds = builds;
  const preview = new PreviewManager(context, builds);
  const sectionNumbers = new SectionNumbers(builds);
  const sectionHints = new SectionHintsProvider(sectionNumbers);
  const outline = new OutlineProvider(sectionNumbers);
  const symbols = new SymbolsViewProvider(context);
  const outlineView = vscode.window.createTreeView('texpod.outline', { treeDataProvider: outline, showCollapseAll: true });
  outline.view = outlineView;

  // ── Status bar ───────────────────────────────────────────────────────────
  const status = vscode.window.createStatusBarItem('texpod.status', vscode.StatusBarAlignment.Left, 50);
  status.name = 'TeX Pod';
  status.command = 'texpod.openPreview';
  const pagesItem = vscode.window.createStatusBarItem('texpod.pages', vscode.StatusBarAlignment.Left, 49);
  pagesItem.name = 'TeX Pod Seiten/Wörter';
  pagesItem.command = 'texpod.showLog';
  const imageItem = vscode.window.createStatusBarItem('texpod.image', vscode.StatusBarAlignment.Left, 48);
  imageItem.name = 'TeX Pod Image';
  imageItem.command = 'texpod.selectImage';
  const updateImageItem = () => {
    const img = resolveImage();
    const emulated = img.platform && img.platform !== `linux/${hostArch()}`;
    imageItem.text = `$(server-environment) ${img.profile === 'custom' ? 'eigenes Image' : img.profile}${emulated ? ' (emuliert)' : ''}`;
    imageItem.tooltip = `TeX Pod Image: ${img.image}${img.platform ? ` · ${img.platform}` : ''}\nKlicken zum Wechseln`;
    imageItem.show();
  };
  updateImageItem();
  let lastResult: BuildResult | undefined;
  let overLimitNotified = false;

  const updateStatus = (state: 'idle' | 'building' | 'done', r?: BuildResult) => {
    if (state === 'building') {
      status.text = '$(sync~spin) TeX baut…';
      status.tooltip = 'TeX Pod: Build läuft (Klick: Vorschau)';
      status.backgroundColor = undefined;
    } else if (r) {
      if (r.cancelled) {
        status.text = '$(circle-slash) TeX abgebrochen';
      } else if (r.ok) {
        status.text = `$(check) TeX ${r.seconds.toFixed(1)} s`;
        status.backgroundColor = undefined;
      } else {
        status.text = `$(error) TeX ${r.errors} Fehler`;
        status.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
      }
      status.tooltip = `TeX Pod: ${r.project.rel} · ${r.errors} Fehler, ${r.warnings} Warnungen · ${r.seconds.toFixed(2)} s`;
    } else {
      status.text = '$(file-pdf) TeX Pod';
      status.tooltip = 'TeX Pod: Vorschau öffnen';
    }
    status.show();
    updatePages();
  };

  const updatePages = () => {
    const r = lastResult;
    if (!r || r.pages === undefined) {
      pagesItem.hide();
      return;
    }
    const words = r.project.lastWords;
    const over = r.maxPages !== undefined && r.pages > r.maxPages;
    pagesItem.text =
      `$(book) ${r.pages}${r.maxPages ? `/${r.maxPages}` : ''} S.` + (words !== undefined ? ` · ${words.toLocaleString('de-DE')} W.` : '');
    pagesItem.tooltip = over
      ? `Seitenlimit überschritten: ${r.pages} von max. ${r.maxPages} Seiten`
      : `${r.pages} Seite(n)` + (words !== undefined ? `, ${words} Wörter (texcount)` : '');
    pagesItem.backgroundColor = over ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    pagesItem.show();
  };

  builds.onDidStart(() => {
    void vscode.commands.executeCommand('setContext', 'texpod.building', true);
    updateStatus('building');
  });
  builds.onDidBuild((r) => {
    void vscode.commands.executeCommand('setContext', 'texpod.building', builds.isBuilding);
    if (!r.cancelled && r.pages !== undefined) {
      lastResult = r;
    }
    updateStatus('done', r);
    if (r.maxPages !== undefined && r.pages !== undefined) {
      if (r.pages > r.maxPages && !overLimitNotified) {
        overLimitNotified = true;
        void vscode.window.showWarningMessage(
          `TeX Pod: ${r.project.rel} hat ${r.pages} Seiten, das Limit ist ${r.maxPages}.`,
        );
      } else if (r.pages <= r.maxPages) {
        overLimitNotified = false;
      }
    }
  });
  builds.onDidCountWords((p) => {
    if (lastResult?.project === p) {
      updatePages();
    }
  });
  updateStatus('idle');

  // ── Helpers ──────────────────────────────────────────────────────────────
  const projectFor = async (doc?: vscode.TextDocument, ask = true): Promise<Project | undefined> => {
    const d = doc ?? vscode.window.activeTextEditor?.document;
    let root = await findRoot(d?.languageId === 'latex' ? d : undefined);
    if (!root && preview.current) {
      return preview.current;
    }
    if (!root && ask) {
      root = await pickRoot();
    }
    if (!root) {
      if (ask) {
        void vscode.window.showWarningMessage('TeX Pod: Keine Haupt-Datei (mit \\documentclass) gefunden.');
      }
      return undefined;
    }
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root));
    if (folder) {
      setLastRoot(folder.uri.fsPath, root);
    }
    return builds.project(root);
  };

  const overlay = (): Overlay => {
    const dirty = vscode.workspace.textDocuments.filter((d) => d.isDirty && d.uri.scheme === 'file');
    return {
      get: (abs) => {
        const d = dirty.find((x) => x.uri.fsPath === abs);
        return d ? { text: d.getText(), version: d.version } : undefined;
      },
      paths: () => dirty.map((d) => d.uri.fsPath),
    };
  };

  const build = async (doc?: vscode.TextDocument, opts: { clean?: boolean; ask?: boolean } = {}) => {
    const p = await projectFor(doc, opts.ask ?? true);
    if (p) {
      const cfg = getConfig(vscode.Uri.file(p.root));
      await builds.build(p.root, { clean: opts.clean, overlay: cfg.autoBuild === 'onChange' ? overlay() : undefined });
    }
  };

  // ── Auto build ───────────────────────────────────────────────────────────
  let autoTimer: NodeJS.Timeout | undefined;
  const scheduleAuto = (doc: vscode.TextDocument) => {
    clearTimeout(autoTimer);
    autoTimer = setTimeout(() => void build(doc, { ask: false }), getConfig(doc.uri).autoBuildDelay);
  };
  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((doc) => {
      const cfg = getConfig(doc.uri);
      if (cfg.autoBuild !== 'never' && (doc.languageId === 'latex' || doc.languageId === 'bibtex' || BUILD_TRIGGER.test(doc.fileName))) {
        if (path.basename(doc.fileName).startsWith('.')) {
          return;
        }
        scheduleAuto(doc);
      }
    }),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.contentChanges.length && e.document.languageId === 'latex' && getConfig(e.document.uri).autoBuild === 'onChange') {
        scheduleAuto(e.document);
      }
    }),
  );

  // Rebuild when images etc. change on disk (not via the editor).
  const watcher = vscode.workspace.createFileSystemWatcher('**/*.{png,jpg,jpeg,pdf,eps,svg,bib,csv}');
  const onFile = (uri: vscode.Uri) => {
    const p = builds.all.find((x) => uri.fsPath.startsWith(x.dir + path.sep));
    if (!p || uri.fsPath === p.pdfHostPath || getConfig(uri).autoBuild === 'never') {
      return;
    }
    if (/[/\\]\.(git|texpod|latex-build)[/\\]/.test(uri.fsPath)) {
      return;
    }
    clearTimeout(autoTimer);
    autoTimer = setTimeout(() => void builds.build(p.root), 800);
  };
  watcher.onDidChange(onFile);
  watcher.onDidCreate(onFile);
  watcher.onDidDelete(onFile);

  vscode.workspace.onDidChangeConfiguration((e) => {
    if (
      e.affectsConfiguration('texpod.image') ||
      e.affectsConfiguration('texpod.imageProfile') ||
      e.affectsConfiguration('texpod.images') ||
      e.affectsConfiguration('texpod.containerEngine') ||
      e.affectsConfiguration('texpod.platform') ||
      e.affectsConfiguration('texpod.syncExclude') ||
      e.affectsConfiguration('texpod.container.idleMinutes') ||
      e.affectsConfiguration('texpod.container.allowNetwork') ||
      e.affectsConfiguration('texpod.rootFile')
    ) {
      const current = preview.current?.root;
      builds.reset();
      updateImageItem();
      if (current && e.affectsConfiguration('texpod')) {
        void builds.build(current);
      }
    }
  }, undefined, context.subscriptions);

  // ── Commands ─────────────────────────────────────────────────────────────
  const reg = (id: string, fn: (...args: unknown[]) => unknown) =>
    context.subscriptions.push(vscode.commands.registerCommand(id, fn));

  reg('texpod.build', () => build());
  reg('texpod.cleanBuild', () => build(undefined, { clean: true }));
  reg('texpod.cancelBuild', () => builds.cancel());
  reg('texpod.showLog', () => log.show());
  reg('texpod.selectRoot', async () => {
    const r = await pickRoot();
    if (r) {
      builds.reset();
      void builds.build(r);
    }
  });
  reg('texpod.openPreview', async () => {
    const p = await projectFor();
    if (!p) {
      return;
    }
    preview.show(p, vscode.ViewColumn.Beside, true);
    if (!p.lastPdf && !p.building) {
      void builds.build(p.root);
    }
  });
  reg('texpod.togglePreviewFullscreen', async () => {
    const p = preview.current ?? (await projectFor());
    await preview.toggleFullscreen(p);
    if (p && !p.lastPdf && !p.building) {
      void builds.build(p.root);
    }
  });
  reg('texpod.syncToPdf', async () => {
    const ed = vscode.window.activeTextEditor;
    if (!ed || ed.document.languageId !== 'latex') {
      return;
    }
    const p = await projectFor(ed.document);
    if (!p) {
      return;
    }
    if (!preview.isOpen || preview.current !== p) {
      preview.show(p, vscode.ViewColumn.Beside, true);
    }
    if (!p.lastPdf) {
      await builds.build(p.root);
    }
    const pos = ed.selection.active;
    const locs = await forward(p, ed.document.uri.fsPath, pos.line + 1, pos.character);
    if (!locs.length) {
      void vscode.window.setStatusBarMessage('TeX Pod: keine SyncTeX-Position gefunden (Datei gespeichert und gebaut?)', 3000);
      return;
    }
    preview.highlight(locs);
  });
  reg('texpod.stopContainer', async () => {
    await builds.stopAll();
    void vscode.window.showInformationMessage('TeX Pod: Container gestoppt.');
  });
  reg('texpod.cleanupContainers', async () => {
    const engine = getConfig().engine;
    let containers: string[];
    try {
      containers = await listContainers(engine);
    } catch (e) {
      void vscode.window.showErrorMessage(`TeX Pod: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    const withState = 'Container und Build-Zustand';
    const choice = await vscode.window.showWarningMessage(
      `TeX Pod: ${containers.length} Container aller Projekte entfernen? ` +
        'Mit Build-Zustand baut der nächste Build jedes Projekts vollständig (mehrere LaTeX-Läufe).',
      { modal: true },
      'Nur Container',
      withState,
    );
    if (!choice) {
      return;
    }
    if (builds.isBuilding) {
      await builds.cancel();
    }
    if (containers.length) {
      await runEngine(engine, ['rm', '-f', '-v', ...containers]);
    }
    if (choice === withState) {
      await state.clear();
    }
    for (const c of builds.containers) {
      c.invalidate();
    }
    for (const p of builds.all) {
      p.sync.reset();
    }
    void vscode.window.showInformationMessage('TeX Pod: Aufgeräumt.');
  });
  reg('texpod.removeContainer', async () => {
    const p = await projectFor();
    if (!p) {
      return;
    }
    const ok = await vscode.window.showWarningMessage(
      `Container ${p.container.name} und gespeicherten Build-Zustand entfernen? Der nächste Build kopiert alles neu und baut vollständig.`,
      { modal: true },
      'Entfernen',
    );
    if (ok === 'Entfernen') {
      await p.container.remove();
      await state.delete(p.container.name);
      p.sync.reset();
      void vscode.window.showInformationMessage('TeX Pod: Container und Build-Zustand entfernt.');
    }
  });
  reg('texpod.selectImage', async () => {
    const cfg = vscode.workspace.getConfiguration('texpod');
    const current = cfg.get<ImageProfile>('imageProfile', 'auto');
    const arch = hostArch();
    const engine = getConfig().engine;
    const local = async (image: string, platform: string) => {
      const r = await new Promise<string>((resolve) => {
        execFile(engine, ['image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', image], (err, out) =>
          resolve(err ? '' : String(out).trim()),
        );
      });
      return r === platform ? 'lokal vorhanden' : 'wird beim ersten Build geladen (mehrere GB)';
    };
    const img = (p: 'arm64' | 'amd64') => cfg.get<string>(`images.${p}`, '') || DEFAULT_IMAGES[p];
    const items: (vscode.QuickPickItem & { value: ImageProfile })[] = [
      {
        value: 'auto',
        label: `Automatisch (${arch})`,
        description: 'native Architektur dieses Rechners',
        detail: `${img(arch)} · ${await local(img(arch), `linux/${arch}`)}`,
      },
      {
        value: 'arm64',
        label: 'arm64 nativ',
        description: arch === 'arm64' ? 'schnell auf Apple Silicon' : 'auf diesem Rechner emuliert',
        detail: `${img('arm64')} · ${await local(img('arm64'), 'linux/arm64')}`,
      },
      {
        value: 'amd64',
        label: 'amd64 nativ',
        description: arch === 'amd64' ? 'schnell auf Intel/AMD' : 'auf diesem Rechner emuliert (langsamer)',
        detail: `${img('amd64')} · ${await local(img('amd64'), 'linux/amd64')}`,
      },
      {
        value: 'custom',
        label: 'Eigenes Image',
        description: 'texpod.image + texpod.platform',
        detail: cfg.get<string>('image', '') || 'noch nicht gesetzt',
      },
    ];
    for (const it of items) {
      if (it.value === current) {
        it.label = `$(check) ${it.label}`;
      }
    }
    const pick = await vscode.window.showQuickPick(items, { placeHolder: 'TeX-Live-Image für TeX Pod wählen' });
    if (!pick) {
      return;
    }
    if (pick.value === 'custom' && !cfg.get<string>('image', '')) {
      const image = await vscode.window.showInputBox({ prompt: 'Image (z. B. docker.io/texlive/texlive:latest-full)' });
      if (!image) {
        return;
      }
      await cfg.update('image', image, vscode.ConfigurationTarget.Global);
    }
    await cfg.update('imageProfile', pick.value, vscode.ConfigurationTarget.Global);
  });
  reg('texpod.outline.refresh', () => {
    sectionNumbers.refresh();
    return outline.refresh();
  });
  reg('texpod.symbols.focus', () => symbols.focusSearch());

  context.subscriptions.push(
    log,
    builds,
    preview,
    sectionNumbers,
    sectionHints,
    vscode.languages.registerInlayHintsProvider({ language: 'latex', scheme: 'file' }, sectionHints),
    outline,
    outlineView,
    symbols,
    status,
    pagesItem,
    imageItem,
    watcher,
    vscode.window.registerWebviewViewProvider(SymbolsViewProvider.viewId, symbols, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    { dispose: () => clearTimeout(autoTimer) },
  );

  void configureLatexWorkshop();
}

/** Avoid double builds: LaTeX Workshop provides IntelliSense, TeX Pod builds. */
async function configureLatexWorkshop(): Promise<void> {
  if (!vscode.extensions.getExtension('james-yu.latex-workshop') || !vscode.workspace.workspaceFolders?.length) {
    return;
  }
  if (!getConfig().disableWorkshopAutoBuild) {
    return;
  }
  const lw = vscode.workspace.getConfiguration('latex-workshop');
  const inspect = lw.inspect<string>('latex.autoBuild.run');
  if (inspect?.workspaceValue === 'never' || inspect?.workspaceFolderValue === 'never') {
    return;
  }
  await lw.update('latex.autoBuild.run', 'never', vscode.ConfigurationTarget.Workspace);
  void vscode.window.setStatusBarMessage('TeX Pod: Auto-Build von LaTeX Workshop in diesem Workspace abgeschaltet', 5000);
}

export async function deactivate(): Promise<void> {
  // The volumes keep the project files, so the next session only pays the container start.
  if (activeBuilds && getConfig().stopOnExit) {
    await activeBuilds.stopAll();
  }
}
