// Copies each agent type's prompt and skills next to its compiled hooks, so dist/agents/<type>/
// is a complete agent type folder (agent.js + system-prompt.md + skills/), and the shell script.
import { cpSync } from 'node:fs';

cpSync('agents', 'dist/agents', {
  recursive: true,
  filter: (src) => !src.endsWith('.ts'),
});
cpSync('shell', 'dist/shell', { recursive: true });
