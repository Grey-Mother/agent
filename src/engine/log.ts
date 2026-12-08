// Logging and failing. Everything goes to stdout: a pod log merges stdout and stderr without
// keeping their order, so one stream keeps the output document at the end in one piece.
import { writeFileSync } from 'node:fs';

let step = 'agent';

export function setStep(name: string): void {
  step = name;
}

export function log(message: string): void {
  process.stdout.write(`[${step}] ${message}\n`);
}

/** An error with a message meant for the person reading the pod log. No stack trace is printed. */
export class Fatal extends Error {}

export function fail(message: string): never {
  throw new Fatal(message);
}

export function errorMessage(err: unknown): string {
  if (err instanceof Fatal) return err.message;
  if (err instanceof Error) return err.stack ?? err.message;
  return String(err);
}

/** Kubernetes shows this in the pod status; the launcher prints it. */
export function writeTerminationMessage(file: string, message: string): void {
  try {
    writeFileSync(file, message.slice(0, 4000));
  } catch {
    // Not in a pod, or the file is not writable. The log has the message anyway.
  }
}

/** Runs a container's main function. A failure is logged, written as the termination message, and exits 1. */
export async function runMain(name: string, terminationLog: () => string, main: () => Promise<void>): Promise<void> {
  setStep(name);
  try {
    await main();
  } catch (err) {
    const message = errorMessage(err);
    log(`ERROR: ${message}`);
    let file = '/dev/termination-log';
    try {
      file = terminationLog();
    } catch {
      // Settings could not be read; keep the default path.
    }
    writeTerminationMessage(file, `${name} failed: ${err instanceof Error ? err.message : message}`);
    process.exitCode = 1;
  }
}
