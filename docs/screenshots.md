# Screenshots of UI changes

A code run that changes what people see in a browser shows it: before and after, at desktop
(1440x900) and phone (390x844) width. The pictures are in the pull request and on the ticket, and
no image file stays in the branch.

## Who does what

| Step | Who |
|---|---|
| Names the screens, in the plan's `## UI changes` section: at most 3, or "None" | The plan agent |
| Takes the pictures and looks at each one | The build agent, with its skill `ui-screenshots` |
| Checks the files, shows them in the pull request, saves them in forge | The engine ([src/engine/screenshots.ts](../src/engine/screenshots.ts)) |

The image has a pinned Playwright and its headless Chromium (`PLAYWRIGHT_VERSION` and `CHROMIUM_VERSION` in
the [Dockerfile](../Dockerfile)). The last step of the image build takes a screenshot as the `node`
user, so an image whose browser does not work is never built.

## With what data

**Only made-up data.** The build agent starts the app's dev server inside the pod and answers every API
call itself, with invented names and `example.com` addresses. It never uses a real API, the ticket's text or an
environment variable. The images of a public repository's pull request are public, and stay public: the
commit that holds them can be reached on GitHub after the merge too.

The engine leaves out a file whose bytes hold a secret it knows. It cannot read what a picture shows.

## What the build agent hands over

PNG files in `_output/screenshots/` and a list of them in `_output/screenshots.json`:

```json
{ "reason": "",
  "screenshots": [
    { "repository": "acme/web", "screen": "Orders", "state": "one open order", "size": "desktop",
      "before": "orders-desktop-before.png", "after": "orders-desktop-after.png" } ] }
```

`size` is `desktop` or `mobile`. `before` or `after` is `null` when there is none, for example for a new
screen. A build without a UI change does not write the file. The engine uses an image only when it is a
regular PNG file in that folder, 1440 or 390 pixels wide, at most 786,414 bytes (forge's 1 MB, as base64), free of known
secrets, and of a repository the run changes. Why it left one out is in the pull request and in the report.

## Where they go

This happens after the model stops and before the [result is checked](output.md), when the run did not fail. The git and GitHub
calls together get 60 seconds (`SCREENSHOTS_TIMEOUT`). When they run out, asking whether a push arrived and taking
the commits back get 15 seconds each (`SCREENSHOTS_FINISH_TIMEOUT`), and so do waiting until GitHub shows a push
and updating the pull request.
Commits the model did not push itself are never pushed along: the images are then not added to the branch.

1. **The branch, for a moment.** The engine commits the images to `.forge-screenshots/<run-id>/`, removes them in a
   second commit, and pushes both at once. The branch's files are the same as before, and GitHub keeps the first commit.
2. **The pull request.** A `## Screenshots` section, between two `forge:screenshots` markers, links to the
   images by the SHA of that first commit. A later run replaces the section and leaves the rest of the text alone.
3. **The ticket.** Each image is saved in forge as an artifact of type `image`, with its stage, screen and
   size, and the report names it. Both images of a pair are saved by every build that takes them, as forge-ui pairs
   the images of one build.

A ticket holds 50 artifacts. Screenshots fill it up to 48, so there is room for two more plans. A pair
that does not fit is only in the pull request.

Later runs of the ticket get the images as files they can open, in `_input/artifacts/`.

## When there are none

A build never fails because it has no screenshots. The report has `result.screenshots`:

```json
{ "taken": 4, "saved": 4, "reason": "" }
```

`taken` counts the images the engine could use, `saved` those forge has, and `reason` says why some are missing.

| Case | Pull request | `result.screenshots` |
|---|---|---|
| No UI change | No section | Left out |
| The agent gave a reason, or a file could not be used | The section says why | `reason` says why |
| The plan lists screens and the agent handed over nothing | "None were taken: the build agent gave no reason" | The same reason |
| The same, in a fix run | The section stays as it was | "no new screenshots in this fix round" |
| The push or the call to GitHub failed | The section says so when it can be written | `reason` says why |
| Forge does not save an image | The section has it | `reason` says why |
| There is no forge | The section has them | `saved` is 0, and the log says so |

**What does fail a run:** an image left in the branch. The engine looks at the files of each clone's last commit, for
a path under `.forge-screenshots/` and for a file with the same content as a screenshot of this run or of the ticket. It is
reported in `unpublished`, and the run is `incomplete`. A picture that was taken again and whose earlier version was committed
elsewhere is not found. An empty file is never taken for a screenshot, and a screenshot that cannot be read is named in the
log and not compared.
