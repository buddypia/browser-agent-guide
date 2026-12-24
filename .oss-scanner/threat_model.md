# Threat model for Browser Agent Guide

This file tells a security reviewer or scanner where to look. Report a vulnerability as [SECURITY.md](../SECURITY.md) asks, never in a public issue.

## What this project does and where untrusted input enters

Browser Agent Guide is a Chrome extension (Manifest V3) with a side-panel agent and an in-page annotation layer. The model can only act through a closed verb registry (`AI_VERBS`) and structured outputs. A separate local Node daemon in `daemon/` hands page feedback to AI coding CLIs over MCP and can relay a limited set of verbs back to the extension.

Untrusted input enters through:

1. **Host web pages**: DOM elements, attributes, text and scripts on any origin the user visits. This text also reaches the model, so indirect prompt injection is expected.
2. **Extension messages**: traffic between content scripts, the background service worker, the offscreen document and the side panel.
3. **Model responses**: JSON returned by the configured AI provider or judge service.
4. **Stored recipes, workflows and annotations**: replayed on later page loads, some of them imported from a file.
5. **Requests to the daemon**: `/mcp`, `/ws`, `/shot` and `/raw` on loopback, which other local processes and, through DNS rebinding, web pages may try to reach.

## Components that matter most and least

Most important:

- `content/content-script.js`: runs in every page. Holds the verb registry and the chat, recipe, autorun and external-agent lists, and handles anchoring, clicks and fills.
- `background/service-worker.js`: the only caller of AI providers and of privileged APIs such as `chrome.userScripts.execute`, `chrome.tabs.captureVisibleTab` and `chrome.downloads`.
- `content/clipboard-hook.js`: runs in the page's own JavaScript world, so the page can observe and tamper with it.
- `lib/storage.js`: API keys and settings, kept in `chrome.storage.local` only.
- `lib/recipe-merge.js` and `lib/workflow.js`: parsing and replaying multi-step actions.
- `daemon/src/http.js`, `ws.js`, `token.js` and `server.js`: Host and Origin checks, token comparison, and the verbs an external agent may run.
- `daemon/src/writer.js`, `inbox.js` and `store.js`: files written from browser input.

Out of scope:

- Cosmetic CSS in `sidepanel/` and `options/`.
- An attacker who already has a shell as the same user, or access to the Chrome profile directory.

## How to exercise it

- `npm run check:js` checks syntax.
- `npm run test:slug`, `test:recipe`, `test:prompt`, `test:workflow-lib`, `test:ai-client`, `test:judge` and `test:eg2` are unit tests that need no browser.
- `npm run test:agent-verbs` checks that the extension and the daemon allow the same verbs. It needs the daemon's dependencies.
- `npm test` in `daemon/` runs the daemon's tests.
- Browser tests (`npm run test:e2e`) need Chromium and are not part of the scanner image.

## Severity

- **Critical**: a web page runs code in the extension's origin; a stored API key leaves the browser for anywhere but the configured provider; an action meant for one origin runs on another without the user asking.
- **High**: chat, a recipe or an external agent runs a verb outside its list, or arbitrary JavaScript; a web page reaches the daemon past the Host and Origin checks; a captured image is served without a token; a file is written outside the inbox.
- **Medium**: a hostile page or oversized message crashes or hangs the service worker or the daemon.
- **Low**: visual distortion in overlays, or a selector that briefly loses its element.

## Leave alone

- `/mcp` has no token by design and relies on loopback binding with Host and Origin checks. Getting past those checks is in scope, and the missing token alone is not.
- Issues that need physical access to an unlocked device.
- Rate limits or quota at third-party AI providers.
