import * as vscode from 'vscode';
import { CATEGORIES, SYMBOLS } from './symbols/data';
import { TEMPLATES } from './symbols/templates';
import { findRoot } from './root';
import { isInMath, lastUsepackage, mathAt, scanColors, scanMacros, scanPackages } from './texScan';

const RECENT_KEY = 'texpod.recentSymbols';

function escapeSnippet(s: string): string {
  return s.replace(/[\\$}]/g, '\\$&');
}

export class SymbolsViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewId = 'texpod.symbols';
  private view?: vscode.WebviewView;
  private lastEditor?: vscode.TextEditor;
  private readonly disposables: vscode.Disposable[] = [];
  private formulaTimer?: NodeJS.Timeout;
  private macroTimer?: NodeJS.Timeout;
  private root?: string;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor((e) => {
        if (e && e.document.languageId === 'latex') {
          this.lastEditor = e;
          this.scheduleMacros();
          this.scheduleFormula();
        }
      }),
      vscode.window.onDidChangeTextEditorSelection((e) => {
        if (e.textEditor.document.languageId === 'latex') {
          this.lastEditor = e.textEditor;
          this.scheduleFormula();
        }
      }),
      vscode.workspace.onDidSaveTextDocument((d) => {
        if (d.languageId === 'latex') {
          this.scheduleMacros();
        }
      }),
    );
    const active = vscode.window.activeTextEditor;
    if (active?.document.languageId === 'latex') {
      this.lastEditor = active;
    }
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const dist = vscode.Uri.joinPath(this.context.extensionUri, 'dist');
    view.webview.options = { enableScripts: true, localResourceRoots: [dist] };
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage((m) => this.onMessage(m), undefined, this.disposables);
    view.onDidChangeVisibility(() => {
      if (view.visible) {
        this.scheduleFormula(0);
      }
    });
  }

  focusSearch(): void {
    void vscode.commands.executeCommand(`${SymbolsViewProvider.viewId}.focus`).then(() => {
      void this.view?.webview.postMessage({ type: 'focusSearch' });
    });
  }

  private scheduleFormula(delay = 120): void {
    clearTimeout(this.formulaTimer);
    this.formulaTimer = setTimeout(() => this.sendFormula(), delay);
  }

  private scheduleMacros(delay = 300): void {
    clearTimeout(this.macroTimer);
    this.macroTimer = setTimeout(() => void this.sendMacros(), delay);
  }

  private sendFormula(): void {
    if (!this.view?.visible) {
      return;
    }
    const ed = this.lastEditor;
    if (!ed || ed.document.isClosed) {
      void this.view.webview.postMessage({ type: 'formula' });
      return;
    }
    const doc = ed.document;
    const r = mathAt(doc.getText(), doc.offsetAt(ed.selection.active));
    void this.view.webview.postMessage({
      type: 'formula',
      tex: r?.tex,
      display: r?.display,
      line: r ? doc.positionAt(r.start).line + 1 : undefined,
    });
  }

  private async sendMacros(): Promise<void> {
    if (!this.view) {
      return;
    }
    const root = await findRoot(this.lastEditor?.document);
    this.root = root;
    if (!root) {
      return;
    }
    const macros = scanMacros(root).map((m) => ({ name: m.name, args: m.args, optional: m.optional, body: m.body }));
    void this.view.webview.postMessage({ type: 'macros', macros, colors: scanColors(root) });
  }

  private async onMessage(m: { type: string; [k: string]: unknown }): Promise<void> {
    switch (m.type) {
      case 'ready': {
        void this.view?.webview.postMessage({
          type: 'init',
          categories: CATEGORIES,
          symbols: SYMBOLS,
          templates: TEMPLATES,
          recent: this.context.globalState.get<string[]>(RECENT_KEY, []),
        });
        await this.sendMacros();
        this.sendFormula();
        break;
      }
      case 'insert':
        await this.insert(m as unknown as InsertMsg);
        break;
    }
  }

  private async insert(m: InsertMsg): Promise<void> {
    let editor = this.lastEditor;
    if (!editor || editor.document.isClosed) {
      editor = vscode.window.visibleTextEditors.find((e) => e.document.languageId === 'latex');
    }
    if (!editor) {
      void vscode.window.showWarningMessage('TeX Pod: Kein LaTeX-Editor offen, in den eingefügt werden kann.');
      return;
    }
    let body = m.snippet ?? escapeSnippet(m.tex ?? '');
    if (m.math && !m.block && !isInMath(editor.document, editor.selection.active)) {
      // wrap in inline math: \$…\$ are literal dollars in snippet syntax, $0 is the final cursor
      body = '\\$' + body.replace(/\$0/g, '') + '\\$' + '$0';
    }
    await vscode.window.showTextDocument(editor.document, { viewColumn: editor.viewColumn, preserveFocus: false });
    await editor.insertSnippet(new vscode.SnippetString(body));

    if (m.id) {
      const recent = this.context.globalState.get<string[]>(RECENT_KEY, []).filter((x) => x !== m.id);
      recent.unshift(m.id);
      await this.context.globalState.update(RECENT_KEY, recent.slice(0, 24));
      void this.view?.webview.postMessage({ type: 'recent', recent: recent.slice(0, 24) });
    }
    if (m.pkg) {
      await this.checkPackage(m.pkg);
    }
  }

  private async checkPackage(pkg: string): Promise<void> {
    const root = this.root ?? (await findRoot(this.lastEditor?.document));
    if (!root) {
      return;
    }
    const names = pkg.split(/[,/ ]+/).filter(Boolean);
    const loaded = scanPackages(root);
    const missing = names.filter((p) => !loaded.has(p) && !(p === 'amsmath' && loaded.has('mathtools')));
    if (!missing.length || (names.length > 1 && missing.length < names.length)) {
      return;
    }
    const want = missing[0];
    const action = await vscode.window.showInformationMessage(
      `Das Symbol braucht \\usepackage{${want}}, das im Projekt noch nicht geladen wird.`,
      'Hinzufügen',
    );
    if (action !== 'Hinzufügen') {
      return;
    }
    const at = lastUsepackage(root);
    const file = at?.file ?? root;
    const doc = await vscode.workspace.openTextDocument(file);
    const line = at ? at.line + 1 : (() => {
      for (let i = 0; i < doc.lineCount; i++) {
        if (/\\documentclass/.test(doc.lineAt(i).text)) {
          return i + 1;
        }
      }
      return 0;
    })();
    const edit = new vscode.WorkspaceEdit();
    edit.insert(doc.uri, new vscode.Position(line, 0), `\\usepackage{${want}}\n`);
    await vscode.workspace.applyEdit(edit);
  }

  private html(webview: vscode.Webview): string {
    const dist = vscode.Uri.joinPath(this.context.extensionUri, 'dist');
    const script = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'symbols.js'));
    const katexCss = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'katex', 'katex.min.css'));
    const n = [...Array(24)].map(() => Math.random().toString(36)[2]).join('');
    const csp = [
      `default-src 'none'`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource}`,
      `img-src ${webview.cspSource} data:`,
      `script-src 'nonce-${n}'`,
    ].join('; ');
    return /* html */ `<!DOCTYPE html>
<html lang="de">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<link rel="stylesheet" href="${katexCss}">
<style>
  body { padding: 0 8px 16px; color: var(--vscode-foreground); font: 12px var(--vscode-font-family); }
  .search { position: sticky; top: 0; z-index: 2; padding: 8px 0 6px; background: var(--vscode-sideBar-background); }
  input { width: 100%; box-sizing: border-box; padding: 5px 8px; border-radius: 3px; font: inherit;
    color: var(--vscode-input-foreground); background: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, transparent); outline: none; }
  input:focus { border-color: var(--vscode-focusBorder); }
  .chips { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
  .chip { border: 1px solid var(--vscode-button-secondaryBackground, #8884); border-radius: 10px; padding: 1px 8px;
    cursor: pointer; background: transparent; color: inherit; font: inherit; font-size: 11px; }
  .chip.on { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border-color: transparent; }
  #formula { margin: 6px 0 4px; padding: 8px; border-radius: 4px; min-height: 18px; overflow-x: auto;
    background: var(--vscode-textCodeBlock-background, #8881); }
  #formula .label { font-size: 10px; opacity: .6; text-transform: uppercase; letter-spacing: .04em; margin-bottom: 4px; }
  #formula .err { color: var(--vscode-errorForeground); font-family: var(--vscode-editor-font-family); font-size: 11px; white-space: pre-wrap; }
  #formula.empty { opacity: .55; }
  h3 { font-size: 11px; text-transform: uppercase; letter-spacing: .04em; opacity: .75; margin: 14px 0 6px; font-weight: 600; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(44px, 1fr)); gap: 3px; }
  .tile { height: 40px; display: flex; align-items: center; justify-content: center; border-radius: 4px; cursor: pointer;
    background: var(--vscode-editor-background); border: 1px solid transparent; overflow: hidden; font-size: 14px; }
  .tile:hover, .tile:focus { border-color: var(--vscode-focusBorder); outline: none; }
  .tile .code { font-family: var(--vscode-editor-font-family); font-size: 10px; opacity: .8; padding: 0 2px; word-break: break-all; text-align: center; }
  .list .row { display: flex; align-items: center; gap: 8px; padding: 5px 6px; border-radius: 4px; cursor: pointer; border: 1px solid transparent; }
  .list .row:hover, .list .row:focus { background: var(--vscode-list-hoverBackground); border-color: var(--vscode-focusBorder); outline: none; }
  .row .name { flex: 0 0 auto; font-weight: 600; }
  .row .pv { flex: 1; overflow: hidden; text-align: right; opacity: .9; font-size: 12px; }
  .row .code { font-family: var(--vscode-editor-font-family); opacity: .7; font-size: 11px; }
  .row .sub { opacity: .6; font-size: 11px; }
  .empty-msg { opacity: .6; padding: 8px 0; }
  #tip { position: fixed; left: 8px; right: 8px; bottom: 6px; padding: 6px 8px; border-radius: 4px; pointer-events: none;
    background: var(--vscode-editorHoverWidget-background); border: 1px solid var(--vscode-editorHoverWidget-border);
    font-family: var(--vscode-editor-font-family); font-size: 11px; display: none; z-index: 5; }
  #tip .pkg { color: var(--vscode-textLink-foreground); }
</style>
</head>
<body>
  <div class="search">
    <input id="q" type="search" placeholder="Symbol suchen: pfeil, summe, ≤, alpha, matrix …" autofocus>
    <div class="chips" id="chips"></div>
  </div>
  <div id="formula" class="empty"><div class="label">Formel unter dem Cursor</div><div id="fbody">Cursor in eine Formel setzen …</div></div>
  <div id="results"></div>
  <div id="tip"></div>
  <script nonce="${n}" src="${script}"></script>
</body>
</html>`;
  }

  dispose(): void {
    clearTimeout(this.formulaTimer);
    clearTimeout(this.macroTimer);
    this.disposables.forEach((d) => d.dispose());
  }
}

interface InsertMsg {
  id?: string;
  tex?: string;
  snippet?: string;
  math?: boolean;
  block?: boolean;
  pkg?: string;
}
