// Sandboxes that execute untrusted test runs.
//
// DockerRunner (production, inside the TEE): one throwaway container per run with
//   no network, read-only root fs, all capabilities dropped, no privilege escalation,
//   unprivileged user, and hard CPU / memory / process / file-size / time limits.
//   The hidden tests are a separate READ-ONLY mount: nothing in the run can change them.
//   The container is created, started and inspected in separate steps, so a failure of
//   docker itself (an InfraError) is never mistaken for the solution failing its tests.
// ProcessRunner (dev only): runs the command directly on the host. NOT a sandbox.
//   The config refuses it in tee mode.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, cp, mkdir, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { HIDDEN_DIR } from '@proofyr/core';

export interface RunSpec {
  image: string;
  /** host directory mounted as the workspace (/work) */
  workdir: string;
  /** host directory with the hidden tests, mounted read-only at /work/.proofyr-hidden */
  hiddenDir: string | null;
  command: string[];
  timeoutSec: number;
  memoryMb: number;
  cpus: number;
}

export interface RunResult {
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  /** last bytes of combined output, for logs only (never hashed, never served) */
  outputTail: string;
}

/**
 * The sandbox failed, not the solution: retry later, never record a verdict. `machine` means
 * the host itself is unfit (docker down, disk low): nothing can run until it recovers. Otherwise
 * the failure may come from this one run, and the engine may give up on it after a few tries.
 */
export class InfraError extends Error {
  readonly machine: boolean;
  constructor(message: string, machine = false) {
    super(message);
    this.machine = machine;
  }
}

export interface SandboxRunner {
  readonly kind: string;
  run(spec: RunSpec): Promise<RunResult>;
  /** one-time setup before the first run (e.g. pulling images) */
  prepare?(log: (m: string) => void): Promise<void>;
  /** true when the sandbox host works (used to tell a broken run from a broken machine) */
  healthy?(): Promise<boolean>;
}

const TAIL_BYTES = 16 * 1024;
/** a run does not start with less free disk than this */
const MIN_FREE_TO_START = 2 * 1024 ** 3;
/** a run that pushes free disk below this is stopped and fails: it was filling the disk */
const MIN_FREE_WHILE_RUNNING = 1024 ** 3;
/** largest single file a run may write */
const MAX_FILE_BYTES = 256 * 1024 * 1024;

async function freeBytes(dir: string): Promise<number> {
  const s = await statfs(dir);
  return Number(s.bavail) * Number(s.bsize);
}

interface Exec extends RunResult {
  spawnFailed: boolean;
}

function exec(cmd: string, args: string[], opts: { cwd?: string; timeoutMs: number; onTimeout?: () => void; env?: NodeJS.ProcessEnv }): Promise<Exec> {
  return new Promise((resolve) => {
    const started = Date.now();
    let out = Buffer.alloc(0);
    let timedOut = false;
    let spawnFailed = false;
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? {}, stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true });
    const keep = (d: Buffer) => {
      out = Buffer.concat([out, d]);
      if (out.length > TAIL_BYTES * 2) out = out.subarray(out.length - TAIL_BYTES);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => {
      timedOut = true;
      opts.onTimeout?.();
      child.kill('SIGKILL');
    }, opts.timeoutMs);
    let done = false;
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({
        exitCode: code ?? -1,
        timedOut,
        spawnFailed,
        durationMs: Date.now() - started,
        outputTail: out.subarray(Math.max(0, out.length - TAIL_BYTES)).toString('utf8'),
      });
    };
    child.on('error', () => {
      spawnFailed = true;
      finish(-1);
    });
    child.on('close', finish);
  });
}

export class DockerRunner implements SandboxRunner {
  readonly kind = 'docker';
  readonly allowedImages: string[];
  readonly dockerBin: string;
  /** where runs are written (for the free-disk part of healthy()) */
  readonly workRoot: string | null;

  constructor(allowedImages: string[], dockerBin = 'docker', workRoot: string | null = null) {
    this.allowedImages = allowedImages;
    this.dockerBin = dockerBin;
    this.workRoot = workRoot;
  }

  private docker(args: string[], timeoutMs = 60_000) {
    return exec(this.dockerBin, args, { timeoutMs, env: process.env });
  }

  /**
   * Pull every allowed image once, before judging starts, so download time never eats into a
   * submission's test timeout. Retries forever with backoff: judging waits until it succeeds.
   */
  async prepare(log: (m: string) => void): Promise<void> {
    for (const image of this.allowedImages) {
      for (let attempt = 1; ; attempt++) {
        const r = await this.docker(['pull', image], 15 * 60_000);
        if (r.exitCode === 0) break;
        log(`pull ${image} failed (attempt ${attempt}): ${r.outputTail.slice(-200)}`);
        await new Promise((res) => setTimeout(res, Math.min(300_000, 5_000 * 2 ** attempt)));
      }
      log(`sandbox image ready: ${image}`);
    }
  }

  async healthy(): Promise<boolean> {
    const r = await this.docker(['version', '--format', '{{.Server.Version}}'], 30_000);
    if (r.exitCode !== 0) return false;
    if (!this.workRoot) return true;
    try {
      return (await freeBytes(this.workRoot)) >= MIN_FREE_TO_START;
    } catch {
      return false;
    }
  }

  async run(spec: RunSpec): Promise<RunResult> {
    if (!this.allowedImages.includes(spec.image)) throw new InfraError(`image not allowed: ${spec.image}`, true);
    if ((await freeBytes(spec.workdir)) < MIN_FREE_TO_START) throw new InfraError('not enough free disk to start a run', true);

    const name = `proofyr-run-${randomBytes(8).toString('hex')}`;
    const create = [
      'create', '--name', name,
      // allowed images are pre-pulled by prepare(); never download during a timed run
      '--pull', 'never',
      '--network', 'none',
      '--read-only',
      '--tmpfs', '/tmp:rw,nosuid,nodev,size=64m',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--user', '65534:65534',
      '--pids-limit', '256',
      '--memory', `${spec.memoryMb}m`,
      '--memory-swap', `${spec.memoryMb}m`,
      '--cpus', String(spec.cpus),
      '--ulimit', 'nofile=1024:1024',
      '--ulimit', `fsize=${MAX_FILE_BYTES}:${MAX_FILE_BYTES}`,
      '--env', 'HOME=/tmp',
      // output reaches us through attach only; no log file can grow on the docker data disk
      '--log-driver', 'none',
      '--mount', `type=bind,source=${spec.workdir},target=/work`,
      ...(spec.hiddenDir ? ['--mount', `type=bind,source=${spec.hiddenDir},target=/work/${HIDDEN_DIR.slice(0, -1)},readonly`] : []),
      '--workdir', '/work',
      '--entrypoint', spec.command[0]!,
      spec.image,
      ...spec.command.slice(1),
    ];
    const made = await this.docker(create);
    if (made.exitCode !== 0) {
      await this.docker(['rm', '-f', name]);
      throw new InfraError(`docker create failed: ${made.outputTail.slice(-300)}`);
    }

    let diskFull = false;
    const watchdog = setInterval(() => {
      freeBytes(spec.workdir).then((free) => {
        if (free < MIN_FREE_WHILE_RUNNING && !diskFull) {
          diskFull = true;
          spawn(this.dockerBin, ['kill', name], { stdio: 'ignore', env: process.env });
        }
      }, () => undefined);
    }, 2_000);
    try {
      const ran = await exec(this.dockerBin, ['start', '--attach', name], {
        timeoutMs: spec.timeoutSec * 1000 + 15_000, // + container start-up
        env: process.env,
        onTimeout: () => { spawn(this.dockerBin, ['kill', name], { stdio: 'ignore', env: process.env }); },
      });
      if (ran.spawnFailed) throw new InfraError('docker could not be started', true);
      const ins = await this.docker(['inspect', '--format', '{{json .State}}', name]);
      if (ins.exitCode !== 0) throw new InfraError(`docker inspect failed: ${ins.outputTail.slice(-300)}`);
      let state: { ExitCode?: number; Error?: string; StartedAt?: string; OOMKilled?: boolean };
      try {
        state = JSON.parse(ins.outputTail.trim()) as typeof state;
      } catch {
        throw new InfraError('docker inspect returned no state');
      }
      // The test command is missing (127) or cannot be executed (126): that is the run failing,
      // decided by the terms and the solution, not the machine.
      if (state.Error && (state.ExitCode === 126 || state.ExitCode === 127)) {
        return { exitCode: state.ExitCode, timedOut: false, durationMs: ran.durationMs, outputTail: `the test command could not start: ${state.Error.slice(0, 300)}` };
      }
      if (state.Error) throw new InfraError(`docker: ${state.Error.slice(0, 300)}`);
      if (!state.StartedAt || state.StartedAt.startsWith('0001-')) throw new InfraError('the sandbox never started');
      if (diskFull) return { exitCode: -2, timedOut: false, durationMs: ran.durationMs, outputTail: 'stopped: the run was filling the disk' };
      // a run killed at its timeout may still look alive to inspect: report it as killed
      const exitCode = ran.timedOut ? 137 : typeof state.ExitCode === 'number' ? state.ExitCode : -1;
      return { exitCode, timedOut: ran.timedOut, durationMs: ran.durationMs, outputTail: ran.outputTail };
    } finally {
      clearInterval(watchdog);
      // the container is always removed, also after a timeout or an error
      await this.docker(['rm', '-f', name]);
    }
  }
}

/** DEV ONLY. Runs untrusted code on the host without isolation. */
export class ProcessRunner implements SandboxRunner {
  readonly kind = 'process-unsafe';
  async run(spec: RunSpec): Promise<RunResult> {
    if (spec.hiddenDir) {
      const into = join(spec.workdir, HIDDEN_DIR);
      await mkdir(into, { recursive: true });
      await chmod(into, 0o755);
      await cp(spec.hiddenDir, into, { recursive: true });
    }
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: spec.workdir };
    const r = await exec(spec.command[0]!, spec.command.slice(1), { cwd: spec.workdir, timeoutMs: spec.timeoutSec * 1000, env });
    if (r.spawnFailed) throw new InfraError(`could not start ${spec.command[0]}`);
    return { exitCode: r.exitCode, timedOut: r.timedOut, durationMs: r.durationMs, outputTail: r.outputTail };
  }
}
