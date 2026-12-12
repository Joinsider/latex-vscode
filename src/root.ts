import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as path from 'node:path';

const magicRoot = /^\s*%\s*!\s*TeX\s+root\s*=\s*(.+?)\s*$/im;
const hasDocClass = /^[^%\n]*\\documentclass/m;
const hasBeginDoc = /^[^%\n]*\\begin\s*\{document\}/m;

function readHead(file: string, bytes = 64 * 1024): string | undefined {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    fs.closeSync(fd);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return undefined;
  }
}

function isRootText(text: string): boolean {
  return hasDocClass.test(text) && hasBeginDoc.test(text);
}

/** Remembered per session: last root used for a given workspace folder. */
const lastRoot = new Map<string, string>();

export function setLastRoot(folder: string, root: string): void {
  lastRoot.set(folder, root);
}

/**
 * Determine the root .tex file for a document:
 * 1. texpod.rootFile setting, 2. `% !TEX root = …` magic comment,
 * 3. the document itself if it has \documentclass, 4. last used root,
 * 5. nearest main.tex / root-looking .tex file in this or a parent directory.
 */
export async function findRoot(doc?: vscode.TextDocument): Promise<string | undefined> {
  const uri = doc?.uri ?? vscode.window.activeTextEditor?.document.uri;
  const folder = uri ? vscode.workspace.getWorkspaceFolder(uri) : vscode.workspace.workspaceFolders?.[0];
  const setting = vscode.workspace.getConfiguration('texpod', uri).get<string>('rootFile', '');
  if (setting && folder) {
    return path.resolve(folder.uri.fsPath, setting);
  }
  if (doc && doc.uri.scheme === 'file' && doc.languageId === 'latex') {
    const text = doc.getText();
    const magic = magicRoot.exec(text.slice(0, 4096));
    if (magic) {
      return path.resolve(path.dirname(doc.uri.fsPath), magic[1]);
    }
    if (isRootText(text)) {
      return doc.uri.fsPath;
    }
  }
  if (folder && lastRoot.has(folder.uri.fsPath)) {
    const r = lastRoot.get(folder.uri.fsPath)!;
    if (!doc || doc.uri.fsPath.startsWith(path.dirname(r))) {
      return r;
    }
  }
  // Walk up from the document's directory looking for a root file.
  if (doc && doc.uri.scheme === 'file' && folder) {
    let dir = path.dirname(doc.uri.fsPath);
    const stop = path.dirname(folder.uri.fsPath);
    while (dir.startsWith(folder.uri.fsPath) && dir !== stop) {
      const main = path.join(dir, 'main.tex');
      const t = readHead(main);
      if (t && isRootText(t)) {
        return main;
      }
      let files: string[] = [];
      try {
        files = fs.readdirSync(dir).filter((f) => f.endsWith('.tex'));
      } catch {
        // ignore
      }
      for (const f of files) {
        const ft = readHead(path.join(dir, f));
        if (ft && isRootText(ft)) {
          return path.join(dir, f);
        }
      }
      dir = path.dirname(dir);
    }
  }
  // Fallback: search the workspace.
  const found = await vscode.workspace.findFiles('**/*.tex', '**/node_modules/**', 200);
  const roots = found
    .map((u) => u.fsPath)
    .filter((f) => {
      const t = readHead(f);
      return t !== undefined && isRootText(t);
    })
    .sort((a, b) => Number(path.basename(b) === 'main.tex') - Number(path.basename(a) === 'main.tex') || a.length - b.length);
  return roots[0];
}

export async function pickRoot(): Promise<string | undefined> {
  const found = await vscode.workspace.findFiles('**/*.tex', '**/node_modules/**', 500);
  const roots = found.filter((u) => {
    const t = readHead(u.fsPath);
    return t !== undefined && isRootText(t);
  });
  const pick = await vscode.window.showQuickPick(
    roots.map((u) => ({ label: vscode.workspace.asRelativePath(u), uri: u })),
    { placeHolder: 'Haupt-Datei für TeX Pod wählen' },
  );
  if (!pick) {
    return undefined;
  }
  const folder = vscode.workspace.getWorkspaceFolder(pick.uri);
  if (folder) {
    await vscode.workspace
      .getConfiguration('texpod', pick.uri)
      .update('rootFile', path.relative(folder.uri.fsPath, pick.uri.fsPath), vscode.ConfigurationTarget.WorkspaceFolder);
  }
  return pick.uri.fsPath;
}

export function readMagicMaxPages(rootFile: string): number | undefined {
  const t = readHead(rootFile, 8192);
  const m = t && /^\s*%\s*!\s*TeX\s+maxpages\s*=\s*(\d+)/im.exec(t);
  return m ? Number(m[1]) : undefined;
}
