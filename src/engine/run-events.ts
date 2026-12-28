// What people see of a run while it works: short events, sent to forge every few seconds. Nothing
// here may slow a run down or fail it, so events are dropped when forge does not take them.
import { log } from './log.ts';
import type { RunEvent, RunEventType, SendEvents } from './types.ts';

const SEND_EVERY_MS: number = 5_000;
// NOTE: forge takes no higher seq, so it is also the most events a run can have
const MAX_EVENTS: number = 5_000;
// NOTE: forge takes no larger batch
const MAX_BUFFERED: number = 500;
const MAX_TEXT: number = 300;
const LOG_FULL: string = 'The log of this run is full. What comes after is not shown.';

/**
 * The end of every run's prompt. It is not in the system prompt, because OpenCode gives that one
 * (AGENTS.md) to the subagents too, and nothing a subagent writes is shown.
 */
export const NARRATION: string = `## Say what you are doing
People follow this run through short lines that you write. Before each new step of the work, write one short, plain sentence: what you do next and why. A step is a piece of the work, not a tool call. When something fails and changes what you do, say so in the next sentence. Use no Markdown and no secrets. This changes nothing about your task, the files you write or your final message.`;

function isTaken(status: number): boolean {
  const taken: boolean = status >= 200 && status < 300;

  return taken;
}

// NOTE: forge does not know the route or the run, or the run ended: the next batch would get the same answer
function isRefused(status: number): boolean {
  const refused: boolean = status >= 400 && status < 500;

  return refused;
}

// NOTE: counted in whole characters, as forge does, so an emoji is never cut in half
function cut(text: string): string {
  const characters: string[] = Array.from(text);
  const short: string = characters.length > MAX_TEXT ? `${characters.slice(0, MAX_TEXT - 1).join('')}…` : text;

  return short;
}

export class RunEvents {
  private readonly send: SendEvents;
  private readonly hide: (text: string) => string;
  private readonly timer: NodeJS.Timeout;
  private buffer: RunEvent[] = [];
  private seq = 0;
  private sending: Promise<void> | undefined;
  private stopped = false;
  private failed = false;

  /** `send` makes one attempt and answers forge's status. `hide` takes the secrets out of a text. */
  constructor(send: SendEvents, hide: (text: string) => string) {
    this.send = send;
    this.hide = hide;
    this.timer = setInterval(() => this.flush(), SEND_EVERY_MS);
    // NOTE: a run that is over does not wait for the next tick
    this.timer.unref();
  }

  add(type: RunEventType, text: string): void {
    // NOTE: hidden before it is cut, so no half of a secret is left at the end
    const shown: string = cut(this.hide(text).replace(/\s+/g, ' ').trim());
    if (!shown || this.stopped || this.seq >= MAX_EVENTS) return;

    this.seq += 1;
    const last: boolean = this.seq === MAX_EVENTS;
    const time: string = new Date().toISOString();
    this.buffer.push({ seq: this.seq, time, type: last ? 'step' : type, text: last ? LOG_FULL : shown });
    if (this.buffer.length > MAX_BUFFERED) this.buffer.shift();
  }

  /** Sends what is left, once, after a request that is still open. Never rejects, so the run need not wait for it. */
  async close(): Promise<void> {
    clearInterval(this.timer);
    await this.sending;
    this.flush();
    await this.sending;
  }

  /** Sends the whole buffer, unless a request is still open. */
  private flush(): void {
    if (this.sending || this.stopped || !this.buffer.length) return;

    this.sending = this.sendBatch([...this.buffer]);
  }

  // NOTE: an event leaves the buffer only once forge has it; forge skips a seq it got before, so sending one twice is safe
  private async sendBatch(batch: RunEvent[]): Promise<void> {
    try {
      const status: number = await this.send(batch);
      const sent: number = batch.at(-1)?.seq ?? 0;
      if (isTaken(status)) this.buffer = this.buffer.filter(({ seq }) => seq > sent);
      else this.onFailure(`it answered ${status}`);
      if (isRefused(status)) this.stop();
    } catch (err) {
      this.onFailure(err instanceof Error ? err.message : String(err));
    } finally {
      this.sending = undefined;
    }
  }

  private stop(): void {
    this.stopped = true;
    this.buffer = [];
  }

  // NOTE: once per run: with forge down, a line every 5 seconds would bury the rest of the pod log
  private onFailure(reason: string): void {
    if (!this.failed) log(`warning: forge did not take the events of this run (${reason}), so its log there may miss some`);
    this.failed = true;
  }
}
