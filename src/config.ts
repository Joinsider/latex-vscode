import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as path from 'node:path';

export type ImageProfile = 'auto' | 'arm64' | 'amd64' | 'custom';

export interface ResolvedImage {
  /** Effective profile (auto resolved to arm64/amd64). */
  profile: Exclude<ImageProfile, 'auto'>;
  image: string;
  platform: string;
}

export interface TexPodConfig {
  engine: string;
  imageProfile: ImageProfile;
  image: string;
  platform: string;
  rootFile: string;
  latexmkArgs: string[];
  autoBuild: 'onSave' | 'onChange' | 'never';
  autoBuildDelay: number;
  openPreviewOnBuild: boolean;
  copyPdfToWorkspace: boolean;
  exportAuxFiles: boolean;
  sectionNumbersEditor: boolean;
  sectionNumbersOutline: boolean;
  referenceHints: boolean;
  syncExclude: string[];
  darkMode: 'auto' | 'on' | 'off';
  showBoxWarnings: boolean;
  maxPages: number;
  wordCount: boolean;
  outlineCommands: Record<string, number>;
  disableWorkshopAutoBuild: boolean;
  /** Minutes without builds after which a container stops and removes itself (0 = never). */
  idleMinutes: number;
  stopOnExit: boolean;
  allowNetwork: boolean;
}

export function getConfig(scope?: vscode.Uri): TexPodConfig {
  const c = vscode.workspace.getConfiguration('texpod', scope);
  return {
    engine: resolveEngine(c.get('containerEngine', 'podman')),
    imageProfile: c.get('imageProfile', 'auto'),
    image: c.get('image', ''),
    platform: c.get('platform', ''),
    rootFile: c.get('rootFile', ''),
    latexmkArgs: c.get('latexmkArgs', ['-pdf', '-interaction=nonstopmode', '-file-line-error']),
    autoBuild: c.get('autoBuild', 'onSave'),
    autoBuildDelay: c.get('autoBuildDelay', 300),
    openPreviewOnBuild: c.get('openPreviewOnBuild', true),
    copyPdfToWorkspace: c.get('copyPdfToWorkspace', true),
    exportAuxFiles: c.get('exportAuxFiles', true),
    sectionNumbersEditor: c.get('sectionNumbers.editor', true),
    sectionNumbersOutline: c.get('sectionNumbers.outline', true),
    referenceHints: c.get('referenceHints', true),
    syncExclude: c.get('syncExclude', []),
    darkMode: c.get('preview.darkMode', 'off'),
    showBoxWarnings: c.get('problems.showBoxWarnings', false),
    maxPages: c.get('maxPages', 0),
    wordCount: c.get('wordCount.enabled', true),
    outlineCommands: c.get('outline.commands', {}),
    disableWorkshopAutoBuild: c.get('latexWorkshop.disableAutoBuild', true),
    idleMinutes: Math.max(0, c.get('container.idleMinutes', 30)),
    stopOnExit: c.get('container.stopOnExit', true),
    allowNetwork: c.get('container.allowNetwork', false),
  };
}

export const DEFAULT_IMAGES = {
  arm64: 'docker.io/texlive/texlive:latest',
  amd64: 'ghcr.io/xu-cheng/texlive-alpine:20261001',
};

export function hostArch(): 'arm64' | 'amd64' {
  return process.arch === 'arm64' ? 'arm64' : 'amd64';
}

/** Turn the image profile settings into the image + platform to run. */
export function resolveImage(scope?: vscode.Uri): ResolvedImage {
  const c = vscode.workspace.getConfiguration('texpod', scope);
  const setting = c.get<ImageProfile>('imageProfile', 'auto');
  const profile = setting === 'auto' ? hostArch() : setting;
  if (profile === 'custom') {
    return {
      profile,
      image: c.get('image', '') || DEFAULT_IMAGES[hostArch()],
      platform: c.get('platform', ''),
    };
  }
  return {
    profile,
    image: c.get<string>(`images.${profile}`, '') || DEFAULT_IMAGES[profile],
    platform: `linux/${profile}`,
  };
}

/** Well-known install locations that are often missing from PATH (e.g. GUI-launched VS Code on macOS). */
function extraEngineDirs(): string[] {
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles ?? 'C:\\Program Files';
    const local = process.env.LOCALAPPDATA;
    return [
      path.join(pf, 'RedHat', 'Podman'),
      path.join(pf, 'Docker', 'Docker', 'resources', 'bin'),
      ...(local ? [path.join(local, 'Programs', 'Podman')] : []),
    ];
  }
  return ['/opt/homebrew/bin', '/usr/local/bin', '/opt/podman/bin', '/usr/bin', '/snap/bin'];
}

export function resolveEngine(engine: string): string {
  if (engine.includes('/') || engine.includes('\\')) {
    return engine;
  }
  const isWin = process.platform === 'win32';
  const exts = isWin
    ? ['', ...(process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter(Boolean).map((e) => e.toLowerCase())]
    : [''];
  const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of [...pathDirs, ...extraEngineDirs()]) {
    for (const ext of exts) {
      const p = path.join(dir, engine + ext);
      try {
        fs.accessSync(p, isWin ? fs.constants.F_OK : fs.constants.X_OK);
        if (fs.statSync(p).isFile()) {
          return p;
        }
      } catch {
        // try next
      }
    }
  }
  return engine;
}

/** "podman" or "docker", derived from the configured CLI path. */
export function engineFlavor(engine: string): 'podman' | 'docker' | 'other' {
  const base = path.basename(engine).toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
  return base.includes('podman') ? 'podman' : base.includes('docker') ? 'docker' : 'other';
}
