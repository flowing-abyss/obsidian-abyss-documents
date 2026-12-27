import { BinaryWriteBoundary } from '../binary-write-boundary.js';
export { baseTokenFor, SaveVerificationError } from '../binary-write-boundary.js';

export class PdfWriteBoundary extends BinaryWriteBoundary {
  protected override permitsRecoveryOverwrite(path: string): boolean {
    return path.toLowerCase().endsWith('.pdf');
  }
}
