#!/usr/bin/env node
// Entry point of the agent (main) container.
import { runMain } from './engine/log.ts';
import { run } from './engine/run.ts';
import { loadSettings } from './engine/settings.ts';
import type { Settings } from './engine/settings.ts';
import { Shutdown } from './engine/shutdown.ts';

const shutdown: Shutdown = new Shutdown();
// NOTE: node is PID 1 in the container, where the kernel ignores a SIGTERM nobody handles. Not `once`: a second SIGTERM would then end the process in the middle of the save
process.on('SIGTERM', () => shutdown.request());

await runMain('agent', () => loadSettings().terminationLog, async () => {
  const settings: Settings = loadSettings();
  await run(settings, shutdown);
});

// NOTE: an open connection must not keep a stopped run alive, and it never counts as a success
if (shutdown.requested) process.exit(1);
