#!/usr/bin/env node
// Entry point of the agent (main) container.
import { runMain } from './engine/log.ts';
import { run } from './engine/run.ts';
import { loadSettings } from './engine/settings.ts';

await runMain('agent', () => loadSettings().terminationLog, async () => {
  await run(loadSettings());
});
