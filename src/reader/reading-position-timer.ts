import type { ReadingPositionPolicy } from '../document-core/document.js';

export class ReadingPositionTimer {
  private first: number | null = null;
  private last = 0;
  private eligible = 0;
  private writingSince: number | null = null;
  private flushAfterWrite = false;
  private unsavedAfterFailure = false;

  constructor(
    private readonly policy: ReadingPositionPolicy,
    private readonly owner: Window,
  ) {}

  get pending(): boolean {
    return this.first !== null;
  }

  get hasLocalMotion(): boolean {
    return this.pending || this.unsavedAfterFailure;
  }

  moved(): void {
    this.last = this.owner.performance.now();
    this.first ??= this.last;
  }

  get delay(): number | null {
    if (this.first === null || this.writingSince !== null) return null;
    const due = Math.min(this.last + this.policy.idleMs, this.first + this.policy.maximumWaitMs);
    return Math.max(0, Math.ceil(Math.max(this.eligible, due) - this.owner.performance.now()));
  }

  take(): boolean {
    if (this.writingSince !== null) {
      this.flushAfterWrite = true;
      return false;
    }
    if (!this.pending) return false;
    this.unsavedAfterFailure = false;
    this.first = null;
    return true;
  }

  beginWrite(): void {
    this.writingSince = this.owner.performance.now();
  }

  finishWrite(verified: boolean): boolean {
    if (verified && this.writingSince !== null) {
      const now = this.owner.performance.now();
      this.eligible = now + this.policy.repeatInterval(now - this.writingSince);
    }
    this.writingSince = null;
    // Keep newer input local, but don't retry it against the failed base on close.
    if (!verified) {
      this.unsavedAfterFailure = this.pending;
      this.first = null;
    }
    const flush = verified && this.flushAfterWrite;
    this.flushAfterWrite = false;
    return flush;
  }
}
