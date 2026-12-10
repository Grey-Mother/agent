#!/usr/bin/env node
// Writes a release's version into the source: package.json, package-lock.json and
// chart/agent/Chart.yaml (version X.Y.Z, appVersion "vX.Y.Z"). The release:tag workflow runs it
// and commits the result, so the tagged commit names its own version.
//
//   node scripts/set-version.mjs v0.2.0
//
// It changes only the version lines and leaves the rest of each file as it is.
import { readFileSync, writeFileSync } from 'node:fs';

const tag = process.argv[2] ?? '';
if (!/^v\d+\.\d+\.\d+$/.test(tag)) {
  console.error(`usage: set-version.mjs vX.Y.Z (got '${tag}')`);
  process.exit(1);
}
const version = tag.slice(1);

/** Replaces exactly `count` lines that match `pattern`, from the top of the file. */
function setLines(path, pattern, replacement, count) {
  let done = 0;
  const lines = readFileSync(path, 'utf8').split('\n').map((line) => {
    if (done < count && pattern.test(line)) {
      done++;
      return line.replace(pattern, replacement);
    }
    return line;
  });
  if (done !== count) throw new Error(`${path}: expected ${count} version line(s), found ${done}`);
  writeFileSync(path, lines.join('\n'));
}

const jsonVersion = /^(\s*"version": )"[^"]*"/;
setLines('package.json', jsonVersion, `$1"${version}"`, 1);
// The lock file names the package's own version twice: at the top and under packages[""].
setLines('package-lock.json', jsonVersion, `$1"${version}"`, 2);
setLines('chart/agent/Chart.yaml', /^version: .*$/, `version: ${version}`, 1);
setLines('chart/agent/Chart.yaml', /^appVersion: .*$/, `appVersion: "${tag}"`, 1);

// Read the files back: a line that looked right but was the wrong one must not be committed.
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
const chart = readFileSync('chart/agent/Chart.yaml', 'utf8');
const found = {
  'package.json': pkg.version,
  'package-lock.json': lock.version,
  'package-lock.json packages[""]': lock.packages?.['']?.version,
  'Chart.yaml version': chart.match(/^version: (.*)$/m)?.[1],
};
for (const [where, value] of Object.entries(found)) {
  if (value !== version) throw new Error(`${where} is ${value}, not ${version}`);
}
if (chart.match(/^appVersion: (.*)$/m)?.[1] !== `"${tag}"`) throw new Error(`Chart.yaml appVersion is not "${tag}"`);
console.log(`package.json, package-lock.json and Chart.yaml are at ${version}`);
