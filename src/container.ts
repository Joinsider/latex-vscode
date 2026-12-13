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
 * Bump when the container's start script or run flags change: containers
 * created by an older version are removed and recreated.
 */
const LIFECYCLE_REV = 4;
/**
 * Least privilege for the container, which runs untrusted input (TeX
 * documents, a project's latexmkrc): no Linux capabilities, no privilege
 * gain via setuid binaries.
 */
const HARDENING = ['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges'];
/**
 * Against fork bombs and runaway documents. Generous: big LuaLaTeX documents
 * need 1–2 GB, latexmk + biber a few dozen processes.
 */
const LIMITS = ['--pids-limit', '512', '--memory', '4g'];
/** Engines that cannot set cgroup limits (rootless Podman on cgroup v1) fail or complain with this. */
const LIMITS_UNSUPPORTED = /cgroup|memory limit|pids.?limit|resource limit/i;

/** Touched on every exec and while one is running; the container exits when it gets too old. */
const ALIVE = '/tmp/texpod-alive';
/** stderr of `exec` when the container is gone (exited after idling, removed by hand …). */
const GONE = /no such container|is not running|state improper/i;

/**
 * PID 1 of the container. Without an idle limit it sleeps forever. With one it
 * checks once a minute whether a command is running (processes started by
 * `exec` have PPid 0 inside the container) and exits after `idleSeconds`
 * without any; `--rm` then removes the container and its volume.
 */
export function containerScript(idleSeconds: number): string {
  const init = `mkdir -p ${SRC} ${OUT}; trap 'exit 0' TERM INT; `;
  if (idleSeconds <= 0) {
    return init + 'while :; do sleep 3600 & wait $!; done';
  }
  return (
    init +
    `touch ${ALIVE}; while :; do sleep ${Math.min(60, idleSeconds)} & wait $!; ` +
    `for f in /proc/[0-9]*/status; do [ "$f" = /proc/1/status ] && continue; ` +
    `grep -qs '^PPid:[[:space:]]*0$' "$f" && touch ${ALIVE} && break; done; ` +
    `[ $(( $(date +%s) - $(stat -c %Y ${ALIVE}) )) -ge ${idleSeconds} ] && exit 0; done`
  );
}

/** Run the container CLI (no shell). */
export function runEngine(engine: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(engine, args, { stdio: ['pipe', 'pipe', 'pipe'] });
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
        reject(new EngineError(`Container-CLI "${engine}" nicht gefunden. Bitte Podman oder Docker installieren oder texpod.containerEngine setzen.`, 'notFound'));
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

/**
 * One long-running container per project. The project is copied into the
 * container's own anonymous volume (fast VM-native filesystem) instead of
 * bind-mounting the host folder; keeping the container alive between builds
 * avoids paying the start-up time on every build. It exits after `idleSeconds`
 * without commands (0 = never), and `--rm` then removes it together with the
 * volume: everything in there can be copied or built again.
 */
export class ProjectContainer {
  readonly name: string;
  /** Image and platform; containers and saved build state are only reused for the same key. */
  readonly imageKey: string;
  /** Set when the container was (re)created or (re)started in this session. */
  private ready = false;
  /** Start of the last exec: the container cannot have exited for idleness before lastUsed + idle. */
  private lastUsed = 0;
  /** True after the container was recreated for a different image: build output must be discarded. */
  imageChanged = false;
  /** True after ensure() created a new container with an empty volume, until takeCreated(). */
  private created = false;
  /** An exec found the container gone (idle exit, removed by hand): the next ensure() recreates it. */
  lost = false;
  private readonly lifecycleKey: string;

  constructor(
    readonly engine: string,
    readonly image: string,
    private readonly platform: string,
    readonly projectDir: string,
    private readonly log: vscode.OutputChannel,
    private readonly idleSeconds = 0,
    private readonly allowNetwork = false,
  ) {
    this.imageKey = platform ? `${image}@${platform}` : image;
    this.lifecycleKey = `${LIFECYCLE_REV}:${idleSeconds}:${allowNetwork ? 'net' : 'nonet'}`;
    // Windows paths are case-insensitive and the drive letter's case varies between APIs.
    const key = process.platform === 'win32' ? projectDir.toLowerCase() : projectDir;
    const hash = createHash('sha256').update(key).digest('hex').slice(0, 12);
    this.name = `texpod-${hash}`;
  }

  run(args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    return runEngine(this.engine, args, opts);
  }

  async exec(cmd: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    const env = Object.entries(opts.env ?? {}).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
    // Mark the container as in use, then run the command in place of the shell.
    const args = ['exec', '-i', '-w', opts.cwd ?? SRC, ...env, this.name,
      'sh', '-c', `touch ${ALIVE} 2>/dev/null; exec "$@"`, 'sh', ...cmd];
    this.lastUsed = Date.now();
    const r = await this.run(args, opts);
    if (r.code !== 0 && GONE.test(r.stderr)) {
      // A new container would start with an empty volume: the caller has to sync again.
      this.log.appendLine(`[texpod] Container ${this.name} läuft nicht mehr.`);
      this.ready = false;
      this.lost = true;
    }
    return r;
  }

  sh(script: string, opts: ExecOptions = {}): Promise<ExecResult> {
    return this.exec(['sh', '-c', script], opts);
  }

  /** True once after ensure() created a new container: its volume is empty. */
  takeCreated(): boolean {
    const c = this.created;
    this.created = false;
    return c;
  }

  /** Returns true if the container's volume may differ from what this session synced (sync state must be reset). */
  async ensure(): Promise<boolean> {
    // Close to the idle limit the container may have exited on its own: look again.
    const mayHaveExited = this.idleSeconds > 0 && Date.now() - this.lastUsed > (this.idleSeconds - 30) * 1000;
    if (this.ready && !mayHaveExited) {
      return false;
    }
    const wasReady = this.ready;
    this.ready = false;
    const inspect = await this.run([
      'container', 'inspect', '--format',
      '{{.State.Running}}|{{index .Config.Labels "texpod.image"}}|{{index .Config.Labels "texpod.lifecycle"}}', this.name,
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
      const [running, image, lifecycle] = inspect.stdout.toString().trim().split('|');
      if (image !== this.imageKey) {
        this.log.appendLine(`[texpod] Image geändert (${image} → ${this.imageKey}), Container wird neu erstellt.`);
        await this.removeContainer();
        this.imageChanged = true;
      } else if (lifecycle !== this.lifecycleKey) {
        this.log.appendLine(`[texpod] Container ${this.name} stammt von einer älteren Version oder Einstellung, wird neu erstellt.`);
        await this.removeContainer();
      } else if (running === 'true') {
        this.ready = true;
        this.lost = false;
        this.lastUsed = Date.now();
        // Still the container this session synced into → nothing to redo.
        return !wasReady;
      } else {
        // Exiting right now (--rm removes it in a moment), or left over: start from scratch.
        await this.removeContainer();
      }
    }
    await this.ensureImage();
    this.log.appendLine(`[texpod] Erstelle Container ${this.name}`);
    const args = ['run', '-d', '--rm', '--name', this.name,
      '--label', `texpod.image=${this.imageKey}`,
      '--label', `texpod.lifecycle=${this.lifecycleKey}`,
      '--label', `texpod.project=${this.projectDir}`,
      // Anonymous volume: removed together with the container.
      '--volume', '/data',
      '--workdir', SRC,
      '--entrypoint', 'sh',
      ...HARDENING];
    if (!this.allowNetwork) {
      // TeX needs no network; a document exploiting a TeX bug (e.g. CVE-2023-32700) cannot send anything out.
      args.push('--network', 'none');
    }
    if (this.platform) {
      args.push('--platform', this.platform);
    }
    const tail = [this.image, '-c', containerScript(this.idleSeconds)];
    let r = await this.run([...args, ...LIMITS, ...tail]);
    if (r.code !== 0 && LIMITS_UNSUPPORTED.test(r.stderr)) {
      this.log.appendLine(`[texpod] Ressourcen-Limits nicht möglich, Container läuft ohne: ${r.stderr.trim()}`);
      await this.removeContainer();
      r = await this.run([...args, ...tail]);
    }
    if (r.code !== 0) {
      throw new EngineError(`Container konnte nicht gestartet werden:\n${r.stderr.trim()}`);
    }
    this.ready = true;
    this.lost = false;
    this.created = true;
    this.lastUsed = Date.now();
    return true;
  }

  /** `rm -v`: also removes the anonymous volume (an explicit rm does not do that on its own). */
  private async removeContainer(): Promise<void> {
    await this.run(['rm', '-f', '-v', this.name]);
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

  /** Stops the container; `--rm` removes it together with its volume. */
  async stop(): Promise<void> {
    this.ready = false;
    await this.run(['stop', '-t', '1', this.name]);
  }

  async remove(): Promise<void> {
    this.ready = false;
    await this.removeContainer();
  }
}

const isTexpod = (name: string) => /^texpod-[0-9a-f]{12}$/.test(name);

async function names(engine: string, args: string[]): Promise<string[]> {
  const r = await runEngine(engine, args);
  return r.code === 0 ? r.stdout.toString().split(/\s+/).filter(isTexpod) : [];
}

/** All TeX Pod containers of every project, running or not. */
export function listContainers(engine: string): Promise<string[]> {
  return names(engine, ['ps', '-a', '--filter', 'label=texpod.project', '--format', '{{.Names}}']);
}

/**
 * Remove what older versions left behind: containers that sleep forever and
 * were never removed, and the named volumes `texpod-<hash>` they used (now
 * each container has an anonymous volume that goes with it). Volumes still in
 * use, e.g. by a window running an old version, are left alone.
 */
export async function removeLegacy(engine: string, log: vscode.OutputChannel): Promise<void> {
  const [all, current] = await Promise.all([
    names(engine, ['ps', '-a', '--filter', 'label=texpod.project', '--format', '{{.Names}}']),
    names(engine, ['ps', '-a', '--filter', 'label=texpod.lifecycle', '--format', '{{.Names}}']),
  ]);
  const legacy = all.filter((n) => !current.includes(n));
  if (legacy.length) {
    log.appendLine(`[texpod] Entferne ${legacy.length} alte(n) Container: ${legacy.join(', ')}`);
    await runEngine(engine, ['rm', '-f', ...legacy]);
  }
  const volumes = await names(engine, ['volume', 'ls', '--filter', 'name=texpod-', '--format', '{{.Name}}']);
  let removed = 0;
  for (const v of volumes) {
    // No -f: a volume still mounted somewhere stays.
    if ((await runEngine(engine, ['volume', 'rm', v])).code === 0) {
      removed++;
    }
  }
  if (removed) {
    log.appendLine(`[texpod] ${removed} alte(s) Volume(s) entfernt`);
  }
}
