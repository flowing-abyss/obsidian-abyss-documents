import { command, withOcr, type OcrSession } from './ocr-process.js';
import type { OcrProgress } from './ocr-provider.js';

const hook = `from ocrmypdf import hookimpl
import json,sys
class Measure:
    def __init__(self,total=None,desc=None,unit=None,**kwargs):
        self.total,self.desc,self.unit,self.n=total,desc,unit,0
    def __enter__(self):
        self.update(0)
        return self
    def update(self,n=1,*,completed=None):
        self.n=self.n+n if completed is None else completed
        print('OBS',json.dumps([self.desc,self.n,self.total,self.unit]),file=sys.stderr,flush=True)
    def __exit__(self,*args):
        return False
@hookimpl(tryfirst=True)
def get_progressbar_class():
    return Measure
`;

interface Installation {
  executable: string;
  version: string;
  languages: readonly string[];
}

interface Recognition {
  path: string;
  pdf: Uint8Array;
  languages: readonly string[];
  pageIndex: number | undefined;
  signal: AbortSignal;
  onProgress: (progress: OcrProgress) => void;
}

function isLanguageModel(id: string): boolean {
  return (
    id.length >= 2 &&
    id.length <= 35 &&
    !['osd', 'equ'].includes(id.toLowerCase()) &&
    /^[A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)*$/u.test(id)
  );
}

async function probe(job: OcrSession): Promise<Installation> {
  const version = await command(job, { tool: 'ocrmypdf', args: ['--version'] });
  if (!/^17\.\d+\.\d+$/u.test(version))
    throw new Error('Install OCRmyPDF 17.x and check its path.');
  const models = await command(job, { tool: 'tesseract', args: ['--list-langs'] });
  const languages = models.split(/\r?\n/u).filter(isLanguageModel);
  if (languages.length === 0) throw new Error('Install a Tesseract language model and test again.');
  return { executable: job.ocrmypdf, version, languages };
}

export function probeOcr(path: string, signal: AbortSignal): Promise<Installation> {
  return withOcr(path, signal, probe);
}

export function detectScript(
  path: string,
  png: Uint8Array,
  signal: AbortSignal,
): Promise<string | null> {
  return withOcr(path, signal, async (job) => {
    const report = await command(job, {
      tool: 'tesseract',
      args: ['stdin', 'stdout', '-l', 'osd', '--psm', '0'],
      input: png,
    });
    return /^Script: ([\w-]+)/mu.exec(report)?.[1] ?? null;
  });
}

function isPageCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function progressLine(line: string): OcrProgress | null {
  if (!line.startsWith('OBS ')) return null;
  try {
    return pageProgress(JSON.parse(line.slice(4)));
  } catch {
    return null;
  }
}

function pageProgress(event: unknown): OcrProgress | null {
  if (!Array.isArray(event) || event[3] !== 'page') return null;
  const completed: unknown = event[1];
  const total: unknown = event[2];
  if (!isPageCount(completed) || !isPageCount(total) || completed > total || total === 0)
    return null;
  if (event[0] === 'OCR') return { phase: 'recognizing', completed, total };
  if (event[0] === 'Scanning contents') return { phase: 'loading', completed, total };
  return null;
}

function progressReader(onProgress: Recognition['onProgress']): (chunk: string) => void {
  let pending = '';
  return (chunk) => {
    const lines = (pending + chunk).split('\n');
    pending = (lines.pop() ?? '').slice(0, 1024);
    for (const line of lines) {
      const event = progressLine(line);
      if (event !== null) onProgress(event);
    }
  };
}

export function recognizePdf(request: Recognition): Promise<Uint8Array> {
  return withOcr(request.path, request.signal, async (job) => {
    const { languages, pageIndex, pdf, onProgress } = request;
    const available = await probe(job);
    if (languages.length === 0 || languages.some((id) => !available.languages.includes(id)))
      throw new Error('A selected Tesseract language is unavailable. Test the connection again.');
    const input = job.path.join(job.cwd, 'input.pdf');
    const output = job.path.join(job.cwd, 'output.pdf');
    const plugin = job.path.join(job.cwd, 'progress.py');
    await job.fs.writeFile(plugin, hook);
    await job.fs.writeFile(input, pdf);
    const args = [
      '--plugin',
      plugin,
      '--ocr-engine',
      'tesseract',
      '-l',
      languages.join('+'),
      '-j',
      '2',
      '--mode',
      'skip',
      '--output-type',
      'pdf',
      '--optimize',
      '0',
    ];
    if (pageIndex !== undefined) args.push('--pages', String(pageIndex + 1));
    args.push(input, output);
    await command(job, { tool: 'ocrmypdf', args, progress: progressReader(onProgress) });
    const result = await job.fs.readFile(output);
    request.signal.throwIfAborted();
    return Uint8Array.from(result);
  });
}
