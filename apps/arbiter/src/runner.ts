// Sandboxes that execute untrusted test runs.
//
// DockerRunner (production, inside the TEE): one throwaway container per run with
//   no network, read-only root fs, all capabilities dropped, no privilege escalation,
//   unprivileged user, and hard CPU / memory / process / time limits.
// ProcessRunner (dev only): runs the command directly on the host. NOT a sandbox.
//   The config refuses it in tee mode.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

export interface RunSpec {
  image: string;
  /** host directory mounted as the workspace */
  workdir: string;
  command: string[];
  timeoutSec: number;
  memoryMb: number;
  cpus: number;
}

export interface RunResult {
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  /** last bytes of combined output, for logs only (never hashed) */
  outputTail: string;
}

export interface SandboxRunner {
  readonly kind: string;
  run(spec: RunSpec): Promise<RunResult>;
  /** one-time setup before the first run (e.g. pulling images) */
  prepare?(log: (m: string) => void): Promise<void>;
}

const TAIL_BYTES = 16 * 1024;

function exec(cmd: string, args: string[], opts: { cwd?: string; timeoutMs: number; onTimeout?: () => void; env?: NodeJS.ProcessEnv }): Promise<RunResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    let out = Buffer.alloc(0);
    let timedOut = false;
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
    const finish = (code: number | null) => {
      clearTimeout(timer);
      resolve({
        exitCode: code ?? -1,
        timedOut,
        durationMs: Date.now() - started,
        outputTail: out.subarray(Math.max(0, out.length - TAIL_BYTES)).toString('utf8'),
      });
    };
    child.on('error', () => finish(-1));
    child.on('close', finish);
  });
}

export class DockerRunner implements SandboxRunner {
  readonly kind = 'docker';
  readonly allowedImages: string[];
  readonly dockerBin: string;

  constructor(allowedImages: string[], dockerBin = 'docker') {
    this.allowedImages = allowedImages;
    this.dockerBin = dockerBin;
  }

  /**
   * Pull every allowed image once, before judging starts, so download time never eats into a
   * submission's test timeout. Retries forever with backoff: judging waits until it succeeds.
   */
  async prepare(log: (m: string) => void): Promise<void> {
    for (const image of this.allowedImages) {
      for (let attempt = 1; ; attempt++) {
        const r = await exec(this.dockerBin, ['pull', image], { timeoutMs: 15 * 60_000, env: process.env });
        if (r.exitCode === 0) break;
        log(`pull ${image} failed (attempt ${attempt}): ${r.outputTail.slice(-200)}`);
        await new Promise((res) => setTimeout(res, Math.min(300_000, 5_000 * 2 ** attempt)));
      }
      log(`sandbox image ready: ${image}`);
    }
  }

  async run(spec: RunSpec): Promise<RunResult> {
    if (this.allowedImages.length && !this.allowedImages.includes(spec.image)) {
      return { exitCode: -1, timedOut: false, durationMs: 0, outputTail: `image not allowed: ${spec.image}` };
    }
    const name = `proofyr-run-${randomBytes(8).toString('hex')}`;
    const args = [
      'run', '--rm', '--name', name,
      // allowed images are pre-pulled by prepare(); never download during a timed run
      '--pull', this.allowedImages.length ? 'never' : 'missing',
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
      '--env', 'HOME=/tmp',
      '--mount', `type=bind,source=${spec.workdir},target=/work`,
      '--workdir', '/work',
      '--entrypoint', spec.command[0]!,
      spec.image,
      ...spec.command.slice(1),
    ];
    return exec(this.dockerBin, args, {
      timeoutMs: spec.timeoutSec * 1000 + 15_000, // + container start-up
      env: process.env,
      onTimeout: () => { spawn(this.dockerBin, ['kill', name], { stdio: 'ignore' }); },
    });
  }
}

/** DEV ONLY. Runs untrusted code on the host without isolation. */
export class ProcessRunner implements SandboxRunner {
  readonly kind = 'process-unsafe';
  async run(spec: RunSpec): Promise<RunResult> {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: spec.workdir };
    return exec(spec.command[0]!, spec.command.slice(1), { cwd: spec.workdir, timeoutMs: spec.timeoutSec * 1000, env });
  }
}
