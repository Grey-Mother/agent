// NOTE: SIGTERM for whatever cause (a stop, the Job's deadline, a node drain). The run's one flow notices it at each wait, so nothing is saved or reported twice
import { EXIT_AFTER_MS, TERMINATED } from './settings.ts';
import { Fatal, log } from './log.ts';

export class Terminated extends Fatal {}

export function isStopped({ reason }: AbortSignal): boolean {
  const stopped: boolean = reason instanceof Terminated;

  return stopped;
}

export class Shutdown {
  private readonly controller: AbortController = new AbortController();
  readonly signal: AbortSignal = this.controller.signal;

  get requested(): boolean {
    return this.signal.aborted;
  }

  // NOTE: only the first call does something, as a second SIGTERM must not restart the exit timer
  request(): void {
    if (this.requested) return;

    log('SIGTERM: stopping the run');
    const timer: NodeJS.Timeout = setTimeout(() => {
      log(`ERROR: the run did not stop within ${EXIT_AFTER_MS / 1000}s, so it exits now`);
      process.exit(1);
    }, EXIT_AFTER_MS);

    timer.unref();
    const reason: Terminated = new Terminated(TERMINATED);
    this.controller.abort(reason);
  }

  check(): void {
    this.signal.throwIfAborted();
  }

  // NOTE: for work that may still go on for a while after the stop, also when it began before it
  signalAfter(ms: number): AbortSignal {
    const late: AbortController = new AbortController();
    const arm = (): void => {
      const timer: NodeJS.Timeout = setTimeout(() => late.abort(this.signal.reason), ms);
      timer.unref();
    };

    if (this.requested) arm();
    else this.signal.addEventListener('abort', arm, { once: true });

    return late.signal;
  }

  // NOTE: rejects as soon as the run has to stop; what becomes of the work then is ignored
  async race<T>(work: Promise<T>): Promise<T> {
    let onAbort: () => void = () => undefined;
    const stopped: Promise<never> = new Promise((_resolve, reject) => {
      onAbort = () => reject(this.signal.reason);
    });

    if (this.requested) onAbort();
    else this.signal.addEventListener('abort', onAbort);

    try {
      // NOTE: race also handles the rejection of the one that loses, so it never ends the process
      const result: T = await Promise.race([stopped, work]);

      return result;
    } finally {
      this.signal.removeEventListener('abort', onAbort);
    }
  }
}
