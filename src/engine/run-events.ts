// What people see of a run while it works: short events, sent to forge every few seconds. Nothing
// here may slow a run down or fail it, so events are dropped when forge does not take them.

/**
 * The end of every run's prompt. It is not in the system prompt, because OpenCode gives that one
 * (AGENTS.md) to the subagents too, and nothing a subagent writes is shown.
 */
export const NARRATION: string = `## Say what you are doing
People follow this run through short lines that you write. Before each new step of the work, write one short, plain sentence: what you do next and why. A step is a piece of the work, not a tool call. When something fails and changes what you do, say so in the next sentence. Use no Markdown and no secrets. This changes nothing about your task, the files you write or your final message.`;
