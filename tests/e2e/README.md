# Live E2E harness (`dsh-weaveflow`)

Zero-npm-dependency acceptance harness that drives the **running** DSH web server
(`http://127.0.0.1:3080`, profile `web`) through its real auth, HTTP API, and
headless Chrome (raw CDP, no Playwright).

## Files

| Path | Purpose |
|---|---|
| `scripts/e2e.mjs` | CLI entry: `--phase=smoke\|api\|ui\|all` (+ `--agent-flow`, `--report=...`) |
| `tests/e2e/lib/dsh.mjs` | Locate the running `dsh web` process, exchange launch token → cookie, RPC + plugin API client, SSE reader, boot-graph/profile/build-inspection helpers |
| `tests/e2e/lib/cdp.mjs` | Minimal Chrome DevTools Protocol driver over Node's built-in `WebSocket` (launch headless Chrome, navigate, evaluate, wait, cookies, console/exceptions) |
| `tests/e2e/last-run.json` | Machine-readable result of the most recent full run (written with `--report`; gitignored, contains local paths) |
| `tests/e2e/drag-stability.mjs` | Focused regression: drags a group frame aligned inside React Flow's 40px auto-pan band and asserts the viewport never moves (`node tests/e2e/drag-stability.mjs --url=http://127.0.0.1:3080`) |
| `tests/e2e/perf-canvas.mjs` | Canvas performance benchmark: deterministic 100-node / 150-edge / 6-group / 10-sticky fixture, measures click→paint, drag/zoom/pan frame intervals, selection DOM mutations; appends a baseline/after table to `docs/e2e-report.md` §14 (`node tests/e2e/perf-canvas.mjs --label=before`) |

## Run

```bash
# full acceptance (smoke + api + ui), write machine report, archive test sessions at the end
node scripts/e2e.mjs --phase=all --report=tests/e2e/last-run.json

# only the HTTP/API layer (plugin must be installed & built)
node scripts/e2e.mjs --phase=api

# add live model turns to exercise ticket preview + proposals (uses the test session's agent)
node scripts/e2e.mjs --phase=api --agent-flow --keep-data

# only the headless-browser layer
node scripts/e2e.mjs --phase=ui

# canvas performance baseline / after-refactor comparison (writes §14 of docs/e2e-report.md)
node tests/e2e/perf-canvas.mjs --label=before
node tests/e2e/perf-canvas.mjs --label=after
```

Optional env/args:
- `DSH_E2E_URL` (default `http://127.0.0.1:3080`), `DSH_E2E_PID`, `DSH_E2E_TOKEN`,
  `DSH_E2E_CHROME` (default `/usr/bin/google-chrome`), `DSH_PROFILE_DIR`.
- `--workspace=<repo>/test-workspace` (dedicated test workspace, created/cleaned by the run)
- `--session=session-e2e-weaveflow-0001`, `--second-session=session-e2e-weaveflow-0002`
- `--keep-data` (leave test boards/sessions for inspection), `--archive-sessions`
- `--allow-missing` (exit 0 instead of 2 when the plugin is not installed/built yet)

Exit codes: `0` all selected checks passed, `1` failure, `2` plugin not installed/built.

## How auth works

1. Find the `dsh web` process listening on the port (`/proc/<pid>/cmdline`), read
   `/proc/<pid>/fd/1` → its stdout log file, grep the last
   `dsh web: http://127.0.0.1:3080/?token=<token>` line.
2. `GET /?token=<token>` (redirect manual) → `303` + `set-cookie: dsh-auth-…`.
3. Use that cookie for every HTTP/SSE/RPC call and inject it into headless Chrome
   via `Network.setCookie` before navigating to `/`.

## Safety

- Only touches the dedicated `test-workspace/` and `session-e2e-weaveflow-*`.
- Boards created by the run are deleted at the end (`workflows/<id>` removed; DSH
  store moves removed board dirs to `<workspace>/.dsh-canvas/trash/`).
- Test sessions are archived at the end of a full (`all`) run. Never deletes
  user boards or sessions.
- The harness never restarts or modifies the running DSH server; it only reads
  the launch token from the process's stdout log.
- `tests/e2e/screenshots/` and `tests/e2e/last-run.json` are local-only outputs
  (gitignored): screenshots contain local UI state and the JSON report contains
  local paths and test-session IDs.
