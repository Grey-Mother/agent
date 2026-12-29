---
name: ui-screenshots
description: Take before and after screenshots of a UI change at desktop and phone width, with made-up data, and hand them to the engine. Use it when the plan's "UI changes" section lists screens, or your change alters what people see in a browser.
---

# Screenshots of a UI change

You take the pictures and look at them. The engine does the rest after you finish: it checks the
files, shows them in the pull request and saves them on the ticket. Never commit an image and never
write a "## Screenshots" section yourself.

Playwright and its Chromium are in this image. Do not install either of them, and do not add
them to the repository.

## Data rules

A pull request can be public, and its images then stay public for good, also after it is closed.

- Only invented names, addresses at `example.com` and invented ticket text.
- Never copy the ticket, a file in `_input/`, an environment variable or a real answer into a mock.
- Never point the app at a real API. Every API call is answered by the script.

## 1. Before

Take the screens from the base branch, in a worktree outside the clone (`<base>` is the branch the
pull request goes into):

```bash
cd /workspace/<repository>
git fetch --quiet origin <base>
git worktree add --detach /tmp/before FETCH_HEAD
```

Install its dependencies there from the lockfile and start its dev server on `127.0.0.1`, on a
port of its own, in the background. Then run the script below with the stage `before`.

A screen that does not exist on the base branch has no before image: write `null` for it.

**In a fix round,** do not take the before images again. `_input/artifacts.md` names each image of the
ticket, for example `Screenshot before: Artifacts, one image artifact (phone)`. Copy the newest one
(the last in the list) of that screen, state and size to `_output/screenshots/`, and list it like a new
one. Take it again only if it is missing. Every build that takes screenshots hands over both images.

## 2. After

Run the same script with the stage `after` against your changed clone. Then stop both servers and
remove the worktree:

```bash
git worktree remove --force /tmp/before
```

Check that `git status` in the clone is clean of anything the server or the install wrote.

## 3. The script

Keep it at `/tmp/shots.mjs`, never in a repository. Adapt `SCREENS` and `answerFor`:

```js
// node /tmp/shots.mjs <before|after> <http://127.0.0.1:port>
import { mkdirSync } from 'node:fs';
import { chromium } from '/usr/local/lib/node_modules/playwright/index.mjs';

const [stage, baseUrl] = process.argv.slice(2);
const OUT = '/workspace/_output/screenshots';
const SIZES = { desktop: { width: 1440, height: 900 }, mobile: { width: 390, height: 844 } };
const SCREENS = [{ file: 'artifacts', path: '/artifacts', ready: 'text=Release notes' }];

// The made-up answer of each API call. Return undefined for a path you have no answer for.
function answerFor(method, path) {
  if (method === 'GET' && path === '/api/v1/users/me') return { id: '1', name: 'Alex Example', email: 'alex@example.com', permissions: [] };
  return undefined;
}

mkdirSync(OUT, { recursive: true });
const missing = new Set();
const browser = await chromium.launch({ timeout: 30_000 });
try {
  for (const [size, viewport] of Object.entries(SIZES)) {
    const context = await browser.newContext({ viewport, deviceScaleFactor: 1, locale: 'en-GB', timezoneId: 'UTC', reducedMotion: 'reduce' });
    for (const screen of SCREENS) {
      const page = await context.newPage();
      await page.clock.setFixedTime(new Date('2026-01-15T10:00:00Z'));
      page.on('pageerror', (error) => console.error(`page error on ${screen.path}: ${error.message}`));
      await page.route(/^(?!data:|blob:)/, async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin !== baseUrl) return route.abort();
        if (!url.pathname.startsWith('/api/')) return route.continue();
        const body = answerFor(request.method(), url.pathname);
        if (body === undefined) missing.add(`${request.method()} ${url.pathname}`);
        return route.fulfill({ status: body === undefined ? 404 : 200, json: body ?? {} });
      });
      await page.goto(`${baseUrl}${screen.path}`);
      await page.locator(screen.ready).first().waitFor({ timeout: 30_000 });
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: `${OUT}/${screen.file}-${size}-${stage}.png`, animations: 'disabled' });
      await page.close();
    }
    await context.close();
  }
} finally {
  await browser.close();
}
for (const call of missing) console.error(`no answer for ${call}`);
```

- Use the default launch options. `chromiumSandbox: true` does not work in this pod.
- Keep `deviceScaleFactor: 1` and do not take full-page pictures. The engine refuses an image that
  is not 1440 (`desktop`) or 390 (`mobile`) pixels wide, is not a PNG or is over 786,414 bytes.
- Add an answer for each call the script says has none before you trust a picture: a screen without its
  data can look finished and be wrong.
- Take the before and the after with the same answers, so only your change differs.

### Example: Grey-Mother/forge-ui

- Install: `pnpm install --frozen-lockfile`. Server: `pnpm exec vite --host 127.0.0.1 --port 5174 --strictPort`.
- The API is at `/api/v1/...`. `/api/v1/users/me` is enough to pass the sign-in: answer it with a
  made-up person and the permissions the screen needs. Read `src/api/` for the shape of each answer.

## 4. Look at them

Open every PNG with the `read` tool. Is it the right screen and state, with its data, at the right size, with
nothing cut off, overlapping or real in it? Fix what is wrong, in the UI or in the mock, and take it again.

## 5. Hand them over

Write `/workspace/_output/screenshots.json`, one entry per screen, state and size:

```json
{
  "reason": "",
  "screenshots": [
    {
      "repository": "Grey-Mother/forge-ui",
      "screen": "Artifacts",
      "state": "one image artifact",
      "size": "desktop",
      "before": "artifacts-desktop-before.png",
      "after": "artifacts-desktop-after.png"
    }
  ]
}
```

- `size` is `desktop` (1440x900) or `mobile` (390x844, which the plan calls "phone").
- `screen` and `state` are the plan's words, the same in every round, and together at most 98 characters.
- `before` and `after` are file names in `_output/screenshots/`, or `null` when there is none.
- `reason` says why a screenshot is missing. It is shown in the pull request: no secrets.
- Remove the pictures you do not list from `_output/screenshots/`.

## When it does not work

Do not fail the run and do not spend the build's time on it. After two failed tries at the same problem,
write the `reason` (with an empty list when you have no picture at all), say it in your final message and
carry on with the build.
