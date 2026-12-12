import * as vscode from 'vscode';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { engineFlavor } from './config';

export const SRC = '/data/src';
export const OUT = '/data/out';

export interface ExecResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

export interface ExecOptions {
  stdin?: Buffer;
  onOutput?: (chunk: string) => void;
  cwd?: string;
  env?: Record<string, string>;
}

export type EngineErrorKind = 'notFound' | 'unreachable' | 'other';

function unreachableMessage(engine: string): string {
  const flavor = engineFlavor(engine);
  if (flavor === 'docker') {
    return process.platform === 'linux'
      ? 'Docker ist nicht erreichbar. Läuft der Docker-Dienst (sudo systemctl start docker) und ist der Benutzer in der Gruppe docker?'
      : 'Docker ist nicht erreichbar. Läuft Docker Desktop?';
  }
  if (flavor === 'podman' && process.platform !== 'linux') {
    return 'Podman ist nicht erreichbar. Läuft die Podman-Machine? (podman machine start)';
  }
  return `Container-Engine "${engine}" ist nicht erreichbar.`;
}

export class EngineError extends Error {
  constructor(
    message: string,
    readonly kind: EngineErrorKind = 'other',
  ) {
    super(message);
  }
}

/**
 * One long-running container per project. The project is copied into a named
 * volume (fast VM-native filesystem) instead of bind-mounting the host folder,
 * which is what makes build-fast.sh fast; keeping the container alive avoids
 * paying the container start-up time on every build.
 */
export class ProjectContainer {
  readonly name: string;
  private readonly imageKey: string;
  readonly volume: string;
  /** Set when the container was (re)created or (re)started in this session. */
  private ready = false;
  /** True after the container was recreated for a different image: build output must be discarded. */
  imageChanged = false;

  constructor(
    readonly engine: string,
    readonly image: string,
    private readonly platform: string,
    readonly projectDir: string,
    private readonly log: vscode.OutputChannel,
  ) {
    this.imageKey = platform ? `${image}@${platform}` : image;
    // Windows paths are case-insensitive and the drive letter's case varies between APIs.
    const key = process.platform === 'win32' ? projectDir.toLowerCase() : projectDir;
    const hash = createHash('sha256').update(key).digest('hex').slice(0, 12);
    this.name = `texpod-${hash}`;
    this.volume = `texpod-${hash}`;
  }

  run(args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.engine, args, { stdio: ['pipe', 'pipe', 'pipe'] });
      const out: Buffer[] = [];
      let err = '';
      child.stdout.on('data', (d: Buffer) => {
        out.push(d);
        opts.onOutput?.(d.toString('utf8'));
      });
      child.stderr.on('data', (d: Buffer) => {
        err += d.toString('utf8');
        opts.onOutput?.(d.toString('utf8'));
      });
      child.on('error', (e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') {
          reject(new EngineError(`Container-CLI "${this.engine}" nicht gefunden. Bitte Podman oder Docker installieren oder texpod.containerEngine setzen.`, 'notFound'));
        } else {
          reject(e);
        }
      });
      child.on('close', (code) => resolve({ code: code ?? -1, stdout: Buffer.concat(out), stderr: err }));
      child.stdin.on('error', () => {
        /* process exited early; reported via close */
      });
      if (opts.stdin) {
        child.stdin.end(opts.stdin);
      } else {
        child.stdin.end();
      }
    });
  }

  exec(cmd: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    const env = Object.entries(opts.env ?? {}).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
    const args = ['exec', '-i', '-w', opts.cwd ?? SRC, ...env, this.name, ...cmd];
    return this.run(args, opts);
  }

  sh(script: string, opts: ExecOptions = {}): Promise<ExecResult> {
    return this.exec(['sh', '-c', script], opts);
  }

  /** Returns true if the container was freshly created/started (sync state must be reset). */
  async ensure(): Promise<boolean> {
    if (this.ready) {
      return false;
    }
    const inspect = await this.run([
      'container', 'inspect', '--format', '{{.State.Running}}|{{index .Config.Labels "texpod.image"}}', this.name,
    ]);
    if (
      inspect.code !== 0 &&
      /cannot connect|connection refused|error during connect|podman machine|docker daemon|docker_engine|no such file or directory.*sock/i.test(
        inspect.stderr,
      )
    ) {
      throw new EngineError(unreachableMessage(this.engine) + '\n' + inspect.stderr.trim(), 'unreachable');
    }
    if (inspect.code === 0) {
      const [running, image] = inspect.stdout.toString().trim().split('|');
      if (image !== this.imageKey) {
        this.log.appendLine(`[texpod] Image geändert (${image} → ${this.imageKey}), Container wird neu erstellt.`);
        await this.run(['rm', '-f', this.name]);
        this.imageChanged = true;
      } else if (running === 'true') {
        this.ready = true;
        return true;
      } else {
        this.log.appendLine(`[texpod] Starte Container ${this.name}`);
        const r = await this.run(['start', this.name]);
        if (r.code === 0) {
          this.ready = true;
          return true;
        }
        await this.run(['rm', '-f', this.name]);
      }
    }
    await this.ensureImage();
    this.log.appendLine(`[texpod] Erstelle Container ${this.name} (Volume ${this.volume})`);
    const args = ['run', '-d', '--name', this.name,
      '--label', `texpod.image=${this.imageKey}`,
      '--label', `texpod.project=${this.projectDir}`,
      '--volume', `${this.volume}:/data`,
      '--workdir', SRC,
      '--entrypoint', 'sh'];
    if (this.platform) {
      args.push('--platform', this.platform);
    }
    args.push(this.image, '-c',
      `mkdir -p ${SRC} ${OUT}; trap 'exit 0' TERM INT; while :; do sleep 3600 & wait $!; done`);
    const r = await this.run(args);
    if (r.code !== 0) {
      throw new EngineError(`Container konnte nicht gestartet werden:\n${r.stderr.trim()}`);
    }
    this.ready = true;
    return true;
  }

  private async ensureImage(): Promise<void> {
    // Same tag can exist locally for another architecture (multi-arch images) → check it.
    const inspect = await this.run(['image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', this.image]);
    const localPlatform = inspect.stdout.toString().trim();
    if (inspect.code === 0 && (!this.platform || localPlatform === this.platform)) {
      return;
    }
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `TeX Pod: lade ${this.image} (einmalig, mehrere GB)…` },
      async () => {
        this.log.show(true);
        const args = ['pull'];
        if (this.platform) {
          args.push('--platform', this.platform);
        }
        args.push(this.image);
        const r = await this.run(args, { onOutput: (s) => this.log.append(s) });
        if (r.code !== 0) {
          throw new EngineError(`Image konnte nicht geladen werden: ${r.stderr.trim()}`);
        }
      },
    );
  }

  invalidate(): void {
    this.ready = false;
  }

  async stop(): Promise<void> {
    this.ready = false;
    await this.run(['stop', '-t', '1', this.name]);
  }

  async remove(): Promise<void> {
    this.ready = false;
    await this.run(['rm', '-f', this.name]);
    await this.run(['volume', 'rm', '-f', this.volume]);
  }
}
