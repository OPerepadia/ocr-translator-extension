# AGENTS.md

## Extension architecture

Firefox: MV3 event page; OCR worker runs directly.
Chrome: MV3 service worker + offscreen document.

OCR threads: Chrome uses ONNX Runtime threads (cross-origin isolated); Firefox
uses helper workers. See `docs/OCR-THREADS.md` before changing either.

Content UI runs in a WXT shadow root; keep styles in `src/entrypoints/content/style.css`.

## Tests

Run browser tests outside the container sandbox. Otherwise they may fail to launch or hang.

Run `npm run test:browser:common` after changing content UI. Unit tests do not cover it.

The Chrome and Firefox browser tests load the built extension from `.output/`. Run them after changing the background, messaging, OCR, or live translation. Rebuild first (`npm run build`, `npm run build:chrome`), or they test old code.

Use generic, fictional text in test fixtures. Do not add real names, places, quoted dialogue, news excerpts, or text copied from screenshots or other source material; common greetings and neutral examples are fine.

## Overlay screenshots

To see an overlay change on real images, use `scripts/overlay-shots.mjs` instead of writing a new harness. It runs the built extension in Chrome or Firefox with made-up translations, and compares two builds. Rebuild first, and run it outside the sandbox.

## Localization

Use i18n helpers for user-facing text.

## OCR models

Read `src/public/assets/ocr/README.md` before replacing or re-converting packaged models.

## Commit attribution

If adding AI attribution, use an `Assisted-by:` trailer, not `Co-Authored-By:`.
Format: `Assisted-by: AGENT_NAME:MODEL_VERSION`, for example: `Assisted-by: Codex:gpt-5`.
