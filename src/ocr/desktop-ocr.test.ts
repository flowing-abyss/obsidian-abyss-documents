import type { SpawnOptions } from 'node:child_process';
import { Platform } from 'obsidian';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { detectScript, probeOcr, recognizePdf } from './desktop-ocr.js';

const { EventEmitter } = process.getBuiltinModule('events');
const { PassThrough } = process.getBuiltinModule('stream');
const paths = process.getBuiltinModule('path');
const cwd = '/private/job with spaces';
const path = '/Apps/OCR tools/ocrmypdf';
const pdf = Uint8Array.of(10, 23);
const version = '17.16.0';
const languages =
  'List of available languages (11):\nrus\neng\nosd\nequ\n-bad\n../bad\nOSD\nEQU\neng-\nſafe\nzh__foo\n';
const fs = {
  access: vi.fn(),
  stat: vi.fn(),
  constants: { X_OK: 1 },
  mkdtemp: vi.fn(),
  writeFile: vi.fn().mockResolvedValue(undefined),
  readFile: vi.fn(),
  rm: vi.fn().mockResolvedValue(undefined),
};

class Child extends EventEmitter {
  pid = 1234;
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  kill = vi.fn();

  close(code = 0) {
    this.emit('close', code);
  }
}

const node = {
  platform: 'darwin',
  env: { PATH: '/usr/bin::bin:.' } as NodeJS.ProcessEnv,
  kill: vi.fn(),
};
const spawned = vi.fn<(program: string, args: string[], options: SpawnOptions) => Child>();
let controller: AbortController;
const onProgress = vi.fn();
const recognize = (models = ['rus', 'eng']) =>
  recognizePdf({
    path,
    pdf,
    languages: models,
    signal: controller.signal,
    pageIndex: 3,
    onProgress,
  });
let responses: Record<string, string>;
const run = vi.fn((child: Child) => {
  child.close();
});

beforeEach(() => {
  controller = new AbortController();
  responses = {
    '--version': version,
    '--list-langs': languages,
    stdin: 'Script: Cyrillic\nScript confidence: 1.0\n',
  };
  fs.mkdtemp.mockResolvedValue(cwd);
  fs.stat.mockResolvedValue({ isFile: () => true });
  fs.readFile.mockResolvedValue(Uint8Array.of(48));
  Object.defineProperty(Platform, 'isDesktopApp', { configurable: true, value: true });
  node.platform = 'darwin';
  node.env = { PATH: '/usr/bin::bin:.' };
  vi.stubGlobal('require', (name: string) => {
    const modules: Record<string, unknown> = {
      path: node.platform === 'win32' ? paths.win32 : paths.posix,
      os: { tmpdir: () => '/private' },
      'fs/promises': fs,
      child_process: { spawn: spawned },
      process: node,
    };
    return modules[name];
  });
  spawned.mockImplementation((_program, args) => {
    const child = new Child();
    queueMicrotask(() => {
      const output = responses[args[0] ?? ''];
      if (output === undefined) {
        run(child);
        return;
      }
      child.stdout.write(output);
      child.close();
    });
    return child;
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('desktop OCR', () => {
  it('probes version and only installed, safe language models', async () => {
    await expect(probeOcr(path, controller.signal)).resolves.toEqual({
      version,
      executable: path,
      languages: ['rus', 'eng'],
    });
  });

  it('runs OCR with separate arguments, private files and fractional progress', async () => {
    run.mockImplementationOnce((child) => {
      child.stderr.write('warning\nOBS ["OCR", 0.');
      child.stderr.write('5, 8, "page"]\nOBS ["Linearizing", 7, 100, "%"]\n');
      child.close();
    });
    await expect(recognize()).resolves.toEqual(Uint8Array.of(48));
    const [program, args, options] = spawned.mock.calls[2] ?? [];
    expect(program).toBe(path);
    expect(args).toEqual([
      '--plugin',
      `${cwd}/progress.py`,
      '--ocr-engine',
      'tesseract',
      '-l',
      'rus+eng',
      '-j',
      '2',
      '--mode',
      'skip',
      '--output-type',
      'pdf',
      '--optimize',
      '0',
      '--pages',
      '4',
      `${cwd}/input.pdf`,
      `${cwd}/output.pdf`,
    ]);
    expect(options).toMatchObject({
      cwd,
      shell: false,
      detached: true,
      env: { TMPDIR: cwd, TEMP: cwd, TMP: cwd, OMP_THREAD_LIMIT: '1' },
    });
    expect(options?.env?.['PATH']?.split(':')).toContain('/opt/homebrew/bin');
    expect(options?.env?.['PATH']?.split(':').every((dir) => dir.startsWith('/'))).toBe(true);
    expect(fs.writeFile).toHaveBeenCalledWith(`${cwd}/input.pdf`, pdf);
    expect(fs.writeFile).toHaveBeenCalledWith(
      `${cwd}/progress.py`,
      expect.stringContaining('def get_progressbar_class():'),
    );
    expect(onProgress.mock.calls).toEqual([[{ phase: 'recognizing', completed: 0.5, total: 8 }]]);
    expect(fs.rm).toHaveBeenCalledWith(cwd, expect.objectContaining({ recursive: true }));
  });

  it('detects script from stdin without reading text', async () => {
    await expect(detectScript(path, pdf, controller.signal)).resolves.toBe('Cyrillic');
    expect(spawned.mock.calls[0]?.[1]).toEqual(['stdin', 'stdout', '-l', 'osd', '--psm', '0']);
  });

  it.each(['deu', 'osd', '../bad', '-bad', 'eng+rus'])(
    'rejects unavailable model %s',
    async (id) => {
      await expect(recognize([id])).rejects.toThrow(/language/i);
      expect(run).not.toHaveBeenCalled();
    },
  );

  it('rejects unsupported OCRmyPDF versions', async () => {
    responses['--version'] = '16.1.0';
    await expect(probeOcr(path, controller.signal)).rejects.toThrow('17.x');
  });

  it('reports a nonzero exit without exposing OCR text and still cleans up', async () => {
    run.mockImplementationOnce((child) => {
      child.stderr.write('secret text');
      child.close(7);
    });
    const result = recognize();
    await expect(result).rejects.toThrow(/OCRmyPDF.*7/u);
    await expect(result).rejects.not.toThrow('secret text');
    expect(fs.rm).toHaveBeenCalled();
  });

  it('kills the process group and waits for close before cleanup', async () => {
    run.mockImplementationOnce((child) => {
      controller.abort();
      expect(node.kill).toHaveBeenCalledWith(-child.pid, 'SIGKILL');
      expect(fs.rm).not.toHaveBeenCalled();
      child.close(1);
    });
    await expect(recognize()).rejects.toMatchObject({ name: 'AbortError' });
    expect(fs.rm).toHaveBeenCalled();
  });

  it('requires desktop and checks cancellation before loading Node', async () => {
    Object.defineProperty(Platform, 'isDesktopApp', { configurable: true, value: false });
    const loader = vi.fn();
    vi.stubGlobal('require', loader);
    await expect(probeOcr(path, controller.signal)).rejects.toThrow('desktop');
    controller.abort();
    await expect(probeOcr(path, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(loader).not.toHaveBeenCalled();
  });

  it('uses the Homebrew fallback and passes the same PATH to OCRmyPDF in GUI environments', async () => {
    node.env = {};
    fs.access.mockImplementation(async (file: string) => {
      if (!file.startsWith('/opt/homebrew/bin/')) throw new Error('missing');
    });
    await probeOcr('', controller.signal);
    expect(spawned.mock.calls.map(([file]) => file)).toEqual([
      '/opt/homebrew/bin/ocrmypdf',
      '/opt/homebrew/bin/tesseract',
    ]);
    expect(spawned.mock.calls[0]?.[2].env?.['PATH']).toBe(
      '/opt/homebrew/bin:/usr/local/bin:/usr/bin',
    );
  });

  it('skips directories named like executables when searching PATH', async () => {
    node.env = { PATH: '/first:/second' };
    fs.stat.mockImplementation(async (file: string) => ({
      isFile: () => file.startsWith('/second/'),
    }));
    await probeOcr('', controller.signal);
    expect(spawned.mock.calls.map(([file]) => file)).toEqual([
      '/second/ocrmypdf',
      '/second/tesseract',
    ]);
  });

  it('rejects relative executable paths without spawning', async () => {
    await expect(probeOcr('bin/ocrmypdf', controller.signal)).rejects.toThrow('absolute');
    expect(spawned).not.toHaveBeenCalled();
  });

  it('rejects model lists without recognition models', async () => {
    responses['--list-langs'] = 'osd\nequ\n';
    await expect(probeOcr(path, controller.signal)).rejects.toThrow('Tesseract language model');
  });

  it('identifies a missing Tesseract executable', async () => {
    fs.access.mockImplementation(async (file: string) => {
      if (file !== path) throw new Error('missing');
    });
    await expect(probeOcr(path, controller.signal)).rejects.toThrow('Tesseract not found');
    expect(spawned).not.toHaveBeenCalled();
    expect(fs.rm).toHaveBeenCalled();
  });

  it('caps diagnostic input and permits script suggestion to fall back', async () => {
    responses['stdin'] = `${'a'.repeat(70000)}\nScript: Latin\n`;
    await expect(detectScript(path, pdf, controller.signal)).resolves.toBeNull();
    const child = spawned.mock.results[0]?.value as Child;
    expect(Array.from(child.stdin.read() as Uint8Array)).toEqual(Array.from(pdf));
  });

  it('omits page restrictions for the whole document and ignores malformed or unrelated progress', async () => {
    run.mockImplementationOnce((child) => {
      child.stderr.write('OBS invalid\nOBS 0\nOBS ["OCR",null,1,"page"]\nOBS ["OCR",0,0,"page"]\n');
      child.stderr.write(
        'OBS ["OCR",3,2,"page"]\nOBS ["Other",1,2,"page"]\nOBS ["Scanning contents",1,2,"page"]\n',
      );
      child.close();
    });
    await recognizePdf({
      path,
      pdf,
      languages: ['eng'],
      pageIndex: undefined,
      signal: controller.signal,
      onProgress,
    });
    expect(onProgress.mock.calls).toEqual([[{ phase: 'loading', completed: 1, total: 2 }]]);
    expect(spawned.mock.calls[2]?.[1]).not.toContain('--pages');
  });

  it('reports launch errors safely after close', async () => {
    spawned.mockImplementationOnce(() => {
      const child = new Child();
      queueMicrotask(() => {
        child.emit('error', new Error('secret'));
        child.close(-1);
      });
      return child;
    });
    await expect(probeOcr(path, controller.signal)).rejects.toThrow('Could not run OCRmyPDF');
    expect(fs.rm).toHaveBeenCalled();
  });

  it('stops OCR before surfacing a progress callback error', async () => {
    onProgress.mockImplementationOnce(() => {
      throw new Error('progress failed');
    });
    let uncaught: unknown;
    run.mockImplementationOnce((child) => {
      try {
        child.stderr.write('OBS ["OCR",0,1,"page"]\n');
      } catch (error) {
        uncaught = error;
      }
      child.close();
    });
    await expect(recognize()).rejects.toThrow('progress failed');
    expect(uncaught).toBeUndefined();
    expect(node.kill).toHaveBeenCalledOnce();
    expect(fs.rm).toHaveBeenCalledOnce();
  });

  it('does not hide cleanup failures', async () => {
    fs.rm.mockRejectedValueOnce(new Error('cleanup failed'));
    await expect(recognize()).rejects.toThrow('cleanup failed');
  });

  it('times out a hung probe and falls back to the child if group termination fails', async () => {
    vi.useFakeTimers();
    node.kill.mockImplementationOnce(() => {
      throw new Error('ESRCH');
    });
    const child = new Child();
    spawned.mockReturnValueOnce(child);
    const result = probeOcr(path, controller.signal);
    await vi.advanceTimersByTimeAsync(20000);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    child.close();
    await expect(result).rejects.toThrow('timed out');
    expect(fs.rm).toHaveBeenCalled();
  });

  it('does not terminate a process twice while an aborted probe closes', async () => {
    vi.useFakeTimers();
    const child = new Child();
    spawned.mockReturnValueOnce(child);
    const result = probeOcr(path, controller.signal);
    await vi.advanceTimersByTimeAsync(1);
    controller.abort();
    await vi.advanceTimersByTimeAsync(20000);
    child.close();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(node.kill).toHaveBeenCalledTimes(1);
  });

  it('normalizes Windows environment keys and ignores relative search entries', async () => {
    node.platform = 'win32';
    node.env = { Path: 'C:\\OCR tools;.;;bin;C:relative;\\rooted', Tmp: 'old', Temp: 'old' };
    await probeOcr('', controller.signal);
    expect(spawned.mock.calls.map(([file]) => file)).toEqual([
      'C:\\OCR tools\\ocrmypdf.exe',
      'C:\\OCR tools\\tesseract.exe',
    ]);
    const options = spawned.mock.calls[0]?.[2];
    expect(options?.env).toEqual({
      PATH: 'C:\\OCR tools',
      TMPDIR: cwd,
      TMP: cwd,
      TEMP: cwd,
      OMP_THREAD_LIMIT: '1',
    });
    expect(options?.detached).toBe(false);
  });

  it.each(['C:\\bin\\ocrmypdf.bat', '\\bin\\ocrmypdf.exe'])(
    'rejects unsafe Windows executable %s',
    async (file) => {
      node.platform = 'win32';
      await expect(probeOcr(file, controller.signal)).rejects.toThrow('absolute');
      expect(spawned).not.toHaveBeenCalled();
    },
  );

  it.each(['success', 'nonzero exit', 'error', 'launch exception'])(
    'waits for Windows tree termination before cleanup (taskkill %s)',
    async (outcome) => {
      node.platform = 'win32';
      node.env = { SystemRoot: 'D:\\Windows' };
      const child = new Child();
      const killer = new Child();
      spawned.mockReturnValueOnce(child).mockImplementationOnce(() => {
        if (outcome === 'launch exception') throw new Error('taskkill unavailable');
        return killer;
      });
      const result = probeOcr('C:\\Tools\\ocrmypdf.exe', controller.signal);
      await vi.waitFor(() => {
        expect(spawned).toHaveBeenCalledTimes(1);
      });
      controller.abort();
      if (outcome === 'success') child.close(1);
      expect(spawned.mock.calls[1]?.slice(0, 2)).toEqual([
        'D:\\Windows\\System32\\taskkill.exe',
        ['/PID', '1234', '/T', '/F'],
      ]);
      await Promise.resolve();
      expect(fs.rm).not.toHaveBeenCalled();
      if (outcome === 'error') killer.emit('error', new Error('taskkill unavailable'));
      if (outcome !== 'launch exception') killer.close(outcome === 'nonzero exit' ? 1 : 0);
      if (outcome === 'success') {
        await expect(result).rejects.toBe(controller.signal.reason);
        expect(child.kill).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() => {
          expect(child.kill).toHaveBeenCalledOnce();
        });
        expect(fs.rm).not.toHaveBeenCalled();
        child.close(1);
        await expect(result).rejects.toThrow('Task Manager');
      }
      expect(fs.rm).toHaveBeenCalledOnce();
    },
  );
});
