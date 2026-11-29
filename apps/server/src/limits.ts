/** Concurrency limits with no dependencies (imported by modules that must not import each other). */

/** A counting semaphore that never queues: a caller either gets a slot now or is told to come back. */
export class Semaphore {
  private used = 0;
  constructor(readonly max: number) {}
  tryAcquire(): (() => void) | null {
    if (this.used >= this.max) return null;
    this.used++;
    let released = false;
    return () => {
      if (!released) this.used--;
      released = true;
    };
  }
}

/** Per-key semaphores (e.g. one per user). */
export class KeyedSemaphore {
  private readonly used = new Map<string, number>();
  constructor(readonly max: number) {}
  tryAcquire(key: string): (() => void) | null {
    const n = this.used.get(key) ?? 0;
    if (n >= this.max) return null;
    this.used.set(key, n + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.used.get(key) ?? 1) - 1;
      if (left <= 0) this.used.delete(key);
      else this.used.set(key, left);
    };
  }
}

/** A counting semaphore whose callers wait their turn (for short CPU-bound work such as password hashing). */
export class AsyncSemaphore {
  private used = 0;
  private readonly waiting: (() => void)[] = [];
  constructor(readonly max: number) {}
  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.used >= this.max) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.used++;
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.used--;
    }
  }
}
