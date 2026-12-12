import * as vscode from 'vscode';
import { BuildManager, Project } from './builder';
import { getConfig } from './config';
import { backward, PdfLocation } from './synctex';

function nonce(): string {
  let s = '';
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) {
    s += chars[Math.floor(Math.random() * chars.length)];
  }
  return s;
}

export class PreviewManager implements vscode.Disposable {
  static readonly viewType = 'texpod.preview';
  private panel?: vscode.WebviewPanel;
  private project?: Project;
  private ready = false;
  private maximized = false;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly context: vscode.ExtensionContext, private readonly builds: BuildManager) {
    this.disposables.push(
      builds.onDidStart((p) => {
        if (p === this.project) {
          this.post({ type: 'status', state: 'building' });
        }
      }),
      builds.onDidBuild((r) => {
        if (r.cancelled) {
          this.post({ type: 'status', state: 'idle' });
          return;
        }
        if (!this.panel && r.pdf && getConfig().openPreviewOnBuild && !this.openedOnce) {
          this.show(r.project, vscode.ViewColumn.Beside, true);
          return;
        }
        if (r.project === this.project || !this.project) {
          this.project = r.project;
          this.post({ type: 'status', state: r.ok ? 'ok' : 'error', errors: r.errors });
          if (r.pdf) {
            this.sendPdf();
          }
        }
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('texpod.preview')) {
          this.post({ type: 'theme', dark: this.isDark() });
        }
      }),
      vscode.window.onDidChangeActiveColorTheme(() => this.post({ type: 'theme', dark: this.isDark() })),
    );
  }

  private openedOnce = false;

  get current(): Project | undefined {
    return this.project;
  }

  get isOpen(): boolean {
    return !!this.panel;
  }

  private isDark(): boolean {
    const mode = getConfig().darkMode;
    if (mode === 'auto') {
      const k = vscode.window.activeColorTheme.kind;
      return k === vscode.ColorThemeKind.Dark || k === vscode.ColorThemeKind.HighContrast;
    }
    return mode === 'on';
  }

  show(project: Project, column: vscode.ViewColumn = vscode.ViewColumn.Beside, preserveFocus = true): void {
    this.project = project;
    this.openedOnce = true;
    if (this.panel) {
      this.panel.title = `PDF: ${project.jobname}`;
      this.panel.reveal(undefined, preserveFocus);
      this.sendPdf();
      return;
    }
    const dist = vscode.Uri.joinPath(this.context.extensionUri, 'dist');
    this.panel = vscode.window.createWebviewPanel(
      PreviewManager.viewType,
      `PDF: ${project.jobname}`,
      { viewColumn: column, preserveFocus },
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [dist] },
    );
    this.panel.iconPath = new vscode.ThemeIcon('file-pdf');
    this.ready = false;
    this.panel.webview.html = this.html(this.panel.webview);
    this.panel.webview.onDidReceiveMessage((m) => this.onMessage(m), undefined, this.disposables);
    this.panel.onDidDispose(() => {
      this.panel = undefined;
      this.ready = false;
      this.maximized = false;
    });
  }

  async toggleFullscreen(project?: Project): Promise<void> {
    if (!this.panel) {
      if (!project) {
        return;
      }
      this.show(project, vscode.ViewColumn.Beside, false);
    } else {
      this.panel.reveal(undefined, false);
    }
    // Let the panel become the active editor before maximizing its group.
    await new Promise((r) => setTimeout(r, 50));
    await vscode.commands.executeCommand('workbench.action.toggleMaximizeEditorGroup');
    this.maximized = !this.maximized;
    this.post({ type: 'fullscreen', on: this.maximized });
  }

  highlight(locations: PdfLocation[]): void {
    this.panel?.reveal(undefined, true);
    this.post({ type: 'highlight', locations });
  }

  private post(msg: unknown): void {
    if (this.panel && this.ready) {
      void this.panel.webview.postMessage(msg);
    }
  }

  private sendPdf(): void {
    const pdf = this.project?.lastPdf;
    if (!pdf || !this.panel || !this.ready) {
      return;
    }
    void this.panel.webview.postMessage({
      type: 'pdf',
      data: new Uint8Array(pdf.buffer, pdf.byteOffset, pdf.byteLength),
      dark: this.isDark(),
    });
  }

  private async onMessage(m: { type: string; [k: string]: unknown }): Promise<void> {
    switch (m.type) {
      case 'ready':
        this.ready = true;
        this.post({ type: 'theme', dark: this.isDark() });
        if (this.project?.building) {
          this.post({ type: 'status', state: 'building' });
        }
        this.sendPdf();
        break;
      case 'synctex': {
        if (!this.project) {
          return;
        }
        const loc = await backward(this.project, Number(m.page), Number(m.x), Number(m.y));
        if (!loc) {
          void vscode.window.setStatusBarMessage('TeX Pod: keine SyncTeX-Zuordnung gefunden', 3000);
          return;
        }
        const doc = await vscode.workspace.openTextDocument(loc.file);
        const pos = new vscode.Position(loc.line - 1, 0);
        const shown = vscode.window.visibleTextEditors.find((e) => e.document.uri.fsPath === loc.file);
        const editor = await vscode.window.showTextDocument(doc, {
          viewColumn: shown?.viewColumn ?? vscode.ViewColumn.One,
          selection: new vscode.Range(pos, pos),
          preserveFocus: false,
        });
        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
        break;
      }
      case 'toggleFullscreen':
        await this.toggleFullscreen(this.project);
        break;
      case 'build':
        if (this.project) {
          void this.builds.build(this.project.root);
        }
        break;
      case 'darkMode':
        await vscode.workspace
          .getConfiguration('texpod')
          .update('preview.darkMode', m.on ? 'on' : 'off', vscode.ConfigurationTarget.Global);
        break;
      case 'openExternal':
        if (this.project) {
          void vscode.env.openExternal(vscode.Uri.file(this.project.pdfHostPath));
        }
        break;
    }
  }

  private html(webview: vscode.Webview): string {
    const n = nonce();
    const dist = vscode.Uri.joinPath(this.context.extensionUri, 'dist');
    const script = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'preview.js'));
    const worker = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'pdf.worker.min.mjs'));
    const csp = [
      `default-src 'none'`,
      `img-src ${webview.cspSource} blob: data:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource} data:`,
      `script-src 'nonce-${n}' ${webview.cspSource}`,
      `worker-src blob: ${webview.cspSource}`,
      `connect-src ${webview.cspSource}`,
    ].join('; ');
    const mod = process.platform === 'darwin' ? '⌘' : 'Strg';
    return /* html */ `<!DOCTYPE html>
<html lang="de">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  :root { color-scheme: light dark; }
  html, body { margin: 0; padding: 0; height: 100%; overflow: hidden;
    background: var(--vscode-editor-background); color: var(--vscode-foreground);
    font: 12px var(--vscode-font-family); }
  #toolbar { position: absolute; top: 0; left: 0; right: 0; height: 32px; display: flex; align-items: center;
    gap: 2px; padding: 0 6px; box-sizing: border-box; z-index: 5;
    background: var(--vscode-editorWidget-background); border-bottom: 1px solid var(--vscode-panel-border, transparent); }
  #toolbar button { background: transparent; color: inherit; border: 0; border-radius: 4px; height: 24px;
    min-width: 26px; padding: 0 6px; cursor: pointer; font: inherit; }
  #toolbar button:hover { background: var(--vscode-toolbar-hoverBackground); }
  #toolbar button.on { background: var(--vscode-toolbar-activeBackground, var(--vscode-toolbar-hoverBackground)); }
  #toolbar .sep { width: 1px; height: 16px; background: var(--vscode-panel-border, #8884); margin: 0 4px; }
  #toolbar .grow { flex: 1; }
  #pageinfo, #zoominfo { opacity: .8; padding: 0 4px; font-variant-numeric: tabular-nums; }
  #status { display: flex; align-items: center; gap: 6px; padding: 0 6px; opacity: .9; }
  #status .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--vscode-testing-iconPassed, #3a3); }
  #status.building .dot { background: var(--vscode-progressBar-background, #0af); animation: pulse 1s infinite; }
  #status.error .dot { background: var(--vscode-errorForeground, #e33); }
  @keyframes pulse { 50% { opacity: .3; } }
  #viewer { position: absolute; top: 32px; left: 0; right: 0; bottom: 0; overflow: auto; }
  .pages { display: flex; flex-direction: column; align-items: center; gap: 10px; padding: 12px 0 40px; }
  .page { position: relative; background: white; box-shadow: 0 1px 4px rgba(0,0,0,.35); }
  .page canvas { display: block; width: 100%; height: 100%; }
  body.dark .page { background: #1e1e1e; }
  body.dark .page canvas { filter: invert(0.92) hue-rotate(180deg); }
  .hl { position: absolute; border-radius: 2px; background: rgba(255, 200, 0, .35);
    outline: 2px solid rgba(255, 170, 0, .9); pointer-events: none; animation: fade 2.4s forwards; }
  @keyframes fade { 0%, 60% { opacity: 1; } 100% { opacity: 0; } }
  #empty { position: absolute; inset: 32px 0 0 0; display: flex; align-items: center; justify-content: center;
    flex-direction: column; gap: 8px; opacity: .7; text-align: center; }
  #empty code { background: var(--vscode-textCodeBlock-background); padding: 1px 4px; border-radius: 3px; }
  #hint { position: absolute; bottom: 8px; right: 12px; opacity: .5; font-size: 11px; pointer-events: none; }
</style>
</head>
<body>
  <div id="toolbar">
    <button id="zoomOut" title="Verkleinern (${mod} −)">−</button>
    <span id="zoominfo">100 %</span>
    <button id="zoomIn" title="Vergrößern (${mod} +)">+</button>
    <button id="fitWidth" title="Seitenbreite">↔</button>
    <button id="fitPage" title="Ganze Seite">⤢</button>
    <span class="sep"></span>
    <span id="pageinfo">– / –</span>
    <span class="grow"></span>
    <span id="status" title="Build-Status"><span class="dot"></span><span id="statustext">bereit</span></span>
    <span class="sep"></span>
    <button id="rebuild" title="Neu bauen">⟳</button>
    <button id="dark" title="Dunkelmodus">◐</button>
    <button id="external" title="Im externen PDF-Viewer öffnen">⇱</button>
    <button id="full" title="Vollbild umschalten (${mod}+Alt+F)">⛶</button>
  </div>
  <div id="viewer"></div>
  <div id="empty"><div>Noch kein PDF.</div><div>Speichern oder <code>${mod}+Alt+Enter</code> startet den Build.</div></div>
  <div id="hint">${mod}+Klick → zur Quelle</div>
  <script nonce="${n}">window.TEXPOD = { workerUrl: ${JSON.stringify(worker.toString())} };</script>
  <script nonce="${n}" type="module" src="${script}"></script>
</body>
</html>`;
  }

  dispose(): void {
    this.panel?.dispose();
    this.disposables.forEach((d) => d.dispose());
  }
}
