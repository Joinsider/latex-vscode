import * as vscode from 'vscode';
import * as fs from 'node:fs';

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
  syncExclude: string[];
  darkMode: 'auto' | 'on' | 'off';
  showBoxWarnings: boolean;
  maxPages: number;
  wordCount: boolean;
  outlineCommands: Record<string, number>;
  disableWorkshopAutoBuild: boolean;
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
    syncExclude: c.get('syncExclude', []),
    darkMode: c.get('preview.darkMode', 'off'),
    showBoxWarnings: c.get('problems.showBoxWarnings', false),
    maxPages: c.get('maxPages', 0),
    wordCount: c.get('wordCount.enabled', true),
    outlineCommands: c.get('outline.commands', {}),
    disableWorkshopAutoBuild: c.get('latexWorkshop.disableAutoBuild', true),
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

/** GUI-launched VS Code on macOS often lacks Homebrew in PATH. */
function resolveEngine(engine: string): string {
  if (engine.includes('/')) {
    return engine;
  }
  const pathDirs = (process.env.PATH ?? '').split(':');
  const candidates = [...pathDirs, '/opt/homebrew/bin', '/usr/local/bin', '/opt/podman/bin', '/usr/bin'];
  for (const dir of candidates) {
    const p = `${dir}/${engine}`;
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      // try next
    }
  }
  return engine;
}
