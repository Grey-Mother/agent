---
name: add-http-endpoint
description: Use when the task asks to add or change an HTTP/REST endpoint in a Node.js service. Covers routing, validation, error responses and tests.
---

# Adding or changing an HTTP endpoint

This is an example skill. Replace it with your team's real conventions.

1. Find how existing routes are registered (Express/Fastify/Nest...) and copy that pattern
   exactly: same folder, same file naming, same way of wiring the handler.
2. Validate input at the edge with the validation library the service already uses.
   Return 400 with the service's standard error shape for invalid input.
3. Keep handlers thin: put logic in a service/module function that can be unit-tested.
4. Map errors to status codes the way existing handlers do (404 for missing resources,
   409 for conflicts, 500 only for unexpected errors). Never leak stack traces.
5. Tests: add a unit test for the logic and a route-level test for the happy path plus
   at least one validation failure, using the test framework already in the repo.
6. If the service documents its API (OpenAPI file, README table), update it too.
