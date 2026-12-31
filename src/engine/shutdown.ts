// NOTE: SIGTERM for whatever cause (a stop, the Job's deadline, a node drain). The run's one flow notices it at each wait, so nothing is saved or reported twice
import { Fatal, log } from './log.ts';

export const TERMINATED: string = 'terminated';
// NOTE: below the 120 s of terminationGracePeriodSeconds in the Job template, after which Kubernetes kills the pod
const EXIT_AFTER_MS: number = 98_000;
// NOTE: for a save that starts after SIGTERM: with 32 s to stop OpenCode and 5 s for the report it ends before the exit above
export const SAVE_MAX_SECONDS: number = 60;

export class Terminated extends Fatal {}

export class Shutdown {
  private readonly controller: AbortController = new AbortController();
  readonly signal: AbortSignal = this.controller.signal;

  get requested(): boolean {
    return this.signal.aborted;
  }

  /** Stops the run. Only the first call does something. */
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

  /** Throws Terminated once the run has to stop. */
  check(): void {
    this.signal.throwIfAborted();
  }

  /** Waits for `work`, but rejects with Terminated as soon as the run has to stop. What becomes of the work then is ignored. */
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
