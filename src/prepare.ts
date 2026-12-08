#!/usr/bin/env node
// Entry point of the prepare (init) container.
import { runMain } from './engine/log.ts';
import { prepare } from './engine/prepare.ts';
import { loadSettings } from './engine/settings.ts';

await runMain('prepare', () => loadSettings().terminationLog, () => prepare(loadSettings()));
