# Wait for PR CI with gh event listen in auto-ship

- **date**: 2026-12-28
- **dimension**: INV
- **motivation**: `scripts/auto-ship.mjs` slept 15 seconds blindly before its first `check-runs` query and polled GitHub every 15 seconds for up to 30 minutes even though `gh` 2.108.0 supports event-driven `gh event listen` on `github.com` PR check suites.

## Edits

### `scripts/auto-ship.mjs`
- **change**: Extracted `waitForPrCi` to check `check-runs` immediately before waiting, subscribe once to `com.github.pull_request.check_suite.status.changed.v1` on the PR URL, listen in bounded 60-second steps, delete the subscription in `finally`, and fall back to `sleep` polling if `gh event` fails or is unavailable.
- **observed**: Unit tests in `test/auto-ship.test.mjs` verify immediate pass with zero sleeps/subscriptions, event wakeup + exit-8 retry + subscription deletion, and polling fallback. Watch real `make ship` runs to confirm subscription cleanup and latency on `github.com`.
- **verdict**: pending

## Lesson

NO_ENTRY
