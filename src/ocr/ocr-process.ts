import type { ChildProcess, spawn } from 'node:child_process';
import type * as fs from 'node:fs/promises';
import type * as os from 'node:os';
import type * as path from 'node:path';
import type * as process from 'node:process';
import { Platform } from 'obsidian';

interface Desktop {
  fs: typeof fs;
  os: typeof os;
  path: typeof path;
  process: typeof process;
  spawn: typeof spawn;
}

function desktop(): Desktop {
  // Resolve the host loader only when a desktop OCR command is invoked.
  const load = Platform.isDesktopApp ? window.require : undefined;
  if (load === undefined) throw new Error('OCR requires Obsidian desktop.');
  return {
    fs: load('fs/promises') as typeof fs,
    os: load('os') as typeof os,
    path: load('path') as typeof path,
    process: load('process') as typeof process,
    spawn: (load('child_process') as Pick<Desktop, 'spawn'>).spawn,
  };
}

export interface OcrSession extends Desktop {
  cwd: string;
  env: NodeJS.ProcessEnv;
  win: boolean;
  signal: AbortSignal;
  ocrmypdf: string;
  tesseract: string;
}

interface Command {
  tool: 'ocrmypdf' | 'tesseract';
  args: string[];
  input?: Uint8Array;
  progress?: (chunk: string) => void;
}

function paths(node: Desktop, configured: string, win: boolean, dirs: string[]): string[] {
  const { path } = node;
  // Windows treats a path relative to the current drive as absolute.
  const absolute = (dir: string): boolean =>
    path.isAbsolute(dir) && (!win || /^[a-zA-Z]:/u.test(dir));
  if (!win) dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin');
  if (configured !== '') {
    if (!absolute(configured) || (win && !configured.toLowerCase().endsWith('.exe')))
      throw new Error('Enter the absolute path to the OCRmyPDF executable.');
    if (!configured.includes(path.delimiter)) dirs.unshift(path.dirname(configured));
  }
  return [...new Set(dirs.filter(absolute))];
}

function environment(
  node: Desktop,
  configured: string,
  cwd: string,
): { win: boolean; search: string[]; env: NodeJS.ProcessEnv } {
  const { path, process } = node;
  const win = process.platform === 'win32';
  const env = { ...process.env };
  const key = win ? (Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH') : 'PATH';
  const dirs = (env[key] ?? '').split(path.delimiter);
  if (win) {
    for (const k of Object.keys(env)) {
      if (['PATH', 'TMPDIR', 'TMP', 'TEMP', 'OMP_THREAD_LIMIT'].includes(k.toUpperCase()))
        delete env[k];
    }
  }
  const search = paths(node, configured, win, dirs);
  return {
    win,
    search,
    env: {
      ...env,
      PATH: search.join(path.delimiter),
      TMPDIR: cwd,
      TEMP: cwd,
      TMP: cwd,
      OMP_THREAD_LIMIT: '1',
    },
  };
}

async function executable(node: Desktop, files: string[], tool: string): Promise<string> {
  for (const file of files) {
    try {
      await node.fs.access(file, node.fs.constants.X_OK);
      if ((await node.fs.stat(file)).isFile()) return file;
    } catch {
      // The next absolute PATH entry may contain the binary.
    }
  }
  throw new Error(`${tool} not found. Check the installation and executable path.`);
}

export async function withOcr<T>(
  configured: string,
  signal: AbortSignal,
  run: (job: OcrSession) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const node = desktop();
  const cwd = await node.fs.mkdtemp(node.path.join(node.os.tmpdir(), 'abyss-ocr-'));
  try {
    const { win, search, env } = environment(node, configured, cwd);
    const candidates = (name: string): string[] =>
      search.map((dir) => node.path.join(dir, win ? `${name}.exe` : name));
    const ocrmypdf = await executable(
      node,
      configured === '' ? candidates('ocrmypdf') : [configured],
      'OCRmyPDF 17',
    );
    const tesseract = await executable(node, candidates('tesseract'), 'Tesseract');
    return await run({ ...node, cwd, win, env, signal, ocrmypdf, tesseract });
  } finally {
    await node.fs.rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}

function stopWindowsTree(job: OcrSession, pid: number): Promise<boolean> {
  const root = job.env['SystemRoot'] ?? job.env['SYSTEMROOT'] ?? '';
  const system = /^[A-Za-z]:[\\/]/u.test(root) ? root : 'C:\\Windows';
  const taskkill = job.path.join(system, 'System32', 'taskkill.exe');
  return new Promise<boolean>((resolve) => {
    const killer = job.spawn(taskkill, ['/PID', String(pid), '/T', '/F'], {
      cwd: job.cwd,
      env: job.env,
      windowsHide: true,
      stdio: 'ignore',
      shell: false,
    });
    let failed = false;
    killer.once('error', () => {
      failed = true;
    });
    killer.once('close', (code) => {
      resolve(!failed && code === 0);
    });
  }).catch(() => false);
}

async function stop(job: OcrSession, child: ChildProcess): Promise<boolean> {
  const { pid } = child;
  if (pid === undefined) return true;
  if (job.win) {
    const stopped = await stopWindowsTree(job, pid);
    if (!stopped) child.kill();
    return stopped;
  }
  try {
    job.process.kill(-pid, 'SIGKILL');
  } catch {
    // The group may have already exited.
    child.kill('SIGKILL');
  }
  return true;
}

interface Status {
  failed: boolean;
  timedOut: boolean;
  progressError?: Error;
}

function checkExit(tool: Command['tool'], status: Status, code: number | null): void {
  if (status.progressError !== undefined) throw status.progressError;
  const name = tool === 'ocrmypdf' ? 'OCRmyPDF' : 'Tesseract';
  if (status.timedOut) throw new Error(`${name} timed out. Check the installation.`);
  if (status.failed)
    throw new Error(`Could not run ${name}. Check the executable and permissions.`);
  if (code !== 0)
    throw new Error(
      `${name} failed (exit ${code ?? 'unknown'}). Check the installation and document.`,
    );
}

export async function command(job: OcrSession, command: Command): Promise<string> {
  const { signal, cwd, env, win } = job;
  const { args, tool, progress } = command;
  signal.throwIfAborted();
  const child = job.spawn(job[tool], args, {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    detached: !win,
  });
  let output = '';
  const status: Status = { failed: false, timedOut: false };
  let stopped: Promise<boolean> | undefined;
  const abort = (): void => {
    stopped ??= stop(job, child);
  };
  const failedLaunch = (): void => {
    status.failed = true;
  };
  child.once('error', failedLaunch);
  child.stdin.on('error', failedLaunch);
  child.stdout
    .on('error', failedLaunch)
    .setEncoding('utf8')
    .on('data', (chunk: string) => {
      output = (output + chunk).slice(0, 65536);
    });
  child.stderr
    .on('error', failedLaunch)
    .setEncoding('utf8')
    .on('data', (chunk: string) => {
      if (stopped !== undefined) return;
      try {
        progress?.(chunk);
      } catch (error) {
        status.progressError =
          error instanceof Error ? error : new Error('Could not show OCR progress.');
        abort();
      }
    });
  signal.addEventListener('abort', abort, { once: true });
  const timer =
    progress === undefined
      ? window.setTimeout(() => {
          status.timedOut = true;
          abort();
        }, 15000)
      : undefined;
  const closed = new Promise<number | null>((resolve) => {
    child.once('close', resolve);
  });
  child.stdin.end(command.input);
  const code = await closed;
  window.clearTimeout(timer);
  signal.removeEventListener('abort', abort);
  if ((await stopped) === false)
    throw new Error(
      'Could not stop all OCR processes. Check Task Manager for remaining OCRmyPDF or Tesseract processes.',
    );
  signal.throwIfAborted();
  checkExit(tool, status, code);
  return output.trim();
}
