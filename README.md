# ci-doctor-mcp

[![CI](https://github.com/vrdarhmn/ci-doctor-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/vrdarhmn/ci-doctor-mcp/actions/workflows/ci.yml)

An [MCP](https://modelcontextprotocol.io) server that answers **"why did this build fail?"** for GitHub Actions.

Point Claude (or any MCP client) at a repository and ask about a red build. The server reads the
job logs, finds the failing step, the error lines and the failing tests, says whether the failure
looks flaky, and suggests the next step. It never changes anything: every tool is read-only.

```text
> Why is CI red on feature/discounts?

acme/shop-api run 9006 (CI, attempt 1): 3 of 4 jobs failed.
lint: 2 lint errors from ruff; the first is src/shop/cart.py:3 F401 [*] `os` imported but unused.
typecheck: 2 type errors from mypy; the first is src/shop/cart.py:42 Argument 1 to "add" of "Cart"
  has incompatible type "str"; expected "int".
test: 1 failing test (pytest): tests/test_cart.py::test_total_with_discount.
```

## Why

A failed CI run usually means opening the run, finding the red job, scrolling a 5,000-line log
and working out which of the errors matters. A language model can do that reading, but pasting
whole logs into a chat is slow, expensive and leaks whatever the log contains. This server does
the mechanical part (fetch, clean, find the error, redact secrets) and gives the model a short,
structured answer with line numbers it can cite.

## Tools

| Tool               | What it does                                                                                                                                                                  |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_failed_runs` | Recent failed workflow runs, newest first. Filter by branch or workflow.                                                                                                      |
| `diagnose_run`     | For each failed job (up to 10): category, tool, failing tests, error lines, a short excerpt, the failed step and a next step. Groups matrix jobs that failed the same way.    |
| `find_flaky_tests` | Tests and jobs with direct evidence of flakiness: they failed and then passed when the run was re-run, or failed on a commit that passed in another run of the same workflow. |
| `get_job_log`      | Page through a cleaned, redacted log, or search it (plain text, case-insensitive).                                                                                            |

Also a resource, `ci-doctor://logs/{owner}/{repo}/{jobId}` (the end of a job log), and a prompt,
`diagnose_failure`, that walks a model through the steps above.

Every tool has an input schema and an output schema, so a client gets both readable text and
`structuredContent` it can rely on.

### Failure categories

`test_failure`, `type_error`, `lint`, `build_error`, `dependency_install`, `timeout`,
`out_of_memory`, `infrastructure` (runner lost, network), `cancelled`, `unknown`.

Recognised tools include pytest, Jest, Vitest, Mocha, Playwright, node:test, go test, cargo test,
JUnit (Gradle and Maven), dotnet test, RSpec, PHPUnit; tsc, mypy, pyright, Next.js; ESLint, ruff,
flake8, Black, Prettier, golangci-lint, go vet, clippy, actionlint, ShellCheck; gcc/clang, javac,
kotlinc, rustc, swift, go build, webpack, Vite, Docker, Terraform; npm, pnpm, yarn, pip, uv,
Poetry, Go modules, Cargo, Bundler and Composer.

## Try it in two minutes (no token needed)

The package ships with recorded runs for a made-up repository, `acme/shop-api`: a run with three
failing jobs, a dependency conflict, a nightly job that timed out, and a test that is flaky in two
different ways.

```bash
git clone https://github.com/vrdarhmn/ci-doctor-mcp.git
cd ci-doctor-mcp
npm ci
npm run build
```

**Claude Code**

```bash
claude mcp add ci-doctor -- node "$(pwd)/dist/cli.js" demo
```

**Claude Desktop** (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "ci-doctor": {
      "command": "node",
      "args": ["/absolute/path/to/ci-doctor-mcp/dist/cli.js", "demo"]
    }
  }
}
```

Then ask: _"Why did the last build of acme/shop-api fail?"_ or _"Are there flaky tests in acme/shop-api?"_

You can also diagnose a saved log without any MCP client:

```bash
node dist/cli.js diagnose-log path/to/job.log
```

## Use it on your own repositories

Create a [fine-grained token](https://github.com/settings/personal-access-tokens) with
**Actions: read** on the repositories you want (public repositories work without a token, at a
low rate limit). Pass it as `GITHUB_TOKEN`:

```bash
claude mcp add ci-doctor -e GITHUB_TOKEN="$(gh auth token)" -- node "$(pwd)/dist/cli.js"
```

Optional settings:

| Variable                  | Meaning                                                                    |
| ------------------------- | -------------------------------------------------------------------------- |
| `CI_DOCTOR_ALLOWED_REPOS` | Comma-separated `owner/repo` or `owner/*`. Other repositories are refused. |
| `GITHUB_API_URL`          | API base URL for GitHub Enterprise Server.                                 |
| `CI_DOCTOR_MAX_LOG_MB`    | Larger logs keep only their end (default 10).                              |

### Remote (Streamable HTTP)

`ci-doctor-mcp http` serves the same tools at `/mcp` over Streamable HTTP. It speaks the
2026-07-28 protocol and, statelessly, older clients.

```bash
CI_DOCTOR_ALLOWED_REPOS="my-org/*" \
CI_DOCTOR_HTTP_TOKEN="$(openssl rand -hex 32)" \
GITHUB_TOKEN=... \
node dist/cli.js http
```

| Variable                              | Meaning                                                                                          |
| ------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `CI_DOCTOR_HOST`, `CI_DOCTOR_PORT`    | Bind address, default `127.0.0.1:3333`.                                                          |
| `CI_DOCTOR_HTTP_TOKEN`                | Shared bearer token (32+ characters).                                                            |
| `CI_DOCTOR_OAUTH_ISSUER`              | Instead of a shared token: accept OAuth 2.1 access tokens (JWTs) from this authorization server. |
| `CI_DOCTOR_OAUTH_AUDIENCE`            | Expected `aud` claim. Defaults to the public URL.                                                |
| `CI_DOCTOR_PUBLIC_URL`                | The https URL clients use, ending in `/mcp`. Required off loopback.                              |
| `CI_DOCTOR_ALLOWED_HOSTS`, `_ORIGINS` | Host and Origin allow-lists. Default to the public URL's host.                                   |

`node dist/cli.js http --demo` serves the demo data on `http://127.0.0.1:3333/mcp`.

## How it works

```text
MCP client ──► server.ts (tools, schemas, allow-list) ──► service.ts (analysis)
                                                            │
                         ┌──────────────────────────────────┼─────────────────────┐
                         ▼                                  ▼                     ▼
              github/client.ts (REST, schemas)     logs/normalize.ts      logs/detectors.ts
              github/cache.ts (TTL + LRU)          (timestamps, ANSI,     (one detector per
              github/fixtures.ts (demo data)        step sections)         failure family)
                                                            │
                                                     redact.ts (before anything leaves)
```

1. **Fetch.** The GitHub client checks every response against a schema. It follows the log
   download redirect itself, so the token is never sent to the download host. Very large logs
   keep only their end.
2. **Clean.** Timestamps, colour codes and the byte-order mark go; `##[group]` lines split the
   log into steps.
3. **Detect.** Detectors run in priority order (timeouts, runner problems and out-of-memory first,
   then tests, types, lint, compile, network, dependencies, bundlers, a fallback). Each returns the key line
   numbers, failing tests, a one-sentence summary and, if a network error sits near the failure,
   a reason it may be flaky.
4. **Redact.** Tokens (GitHub, cloud, npm, Slack, JWTs...), `Authorization` headers,
   `password=` values, passwords in URLs and private-key blocks are replaced with `[redacted]`
   before any text leaves the server, including search results.

More detail on the trade-offs is in [docs/design-notes.md](docs/design-notes.md).

## How well it works

The detectors are measured against labelled job logs in `evals/`. Each label says the expected
category, tool, failing tests and one line that must appear among the error lines.

The logs are **written by hand in each tool's real output format**, not copied from real projects,
so they are a test of format coverage rather than a sample of real-world failures.

| Set        | Logs | When it was written                     | First run (category / key line) | Now         |
| ---------- | ---- | --------------------------------------- | ------------------------------- | ----------- |
| `cases`    | 39   | Alongside the detectors (practice set)  | n/a                             | 100% / 100% |
| `holdout`  | 27   | After the detectors, before any scoring | **66.7% / 66.7%**               | 100% / 100% |
| `holdout2` | 12   | After the `holdout` fixes               | **75.0% / 91.7%**               | 100% / 100% |

The first-run numbers are the honest measure of how it does on formats it has not seen; the raw
output of both first runs is in [`docs/`](docs). After each first run the misses were fixed, so
those sets are no longer unseen. Most misses were formats with no detector yet (answered
`unknown`, which is the intended behaviour when unsure); two were answered with the wrong kind of
failure.

```bash
npm run eval -- --set holdout     # add --gate 0.9 to fail below 90%, --json for details
```

CI runs lint, formatting, type checks, 209 tests (about 96% line coverage) and the eval gate on
every push.

## Security

- **Read-only.** Every tool is annotated `readOnlyHint`; the server has no write calls.
- **Logs are untrusted.** Anything in a log was written by whatever ran in CI, including text that
  tries to instruct a model. Tool descriptions and results say so, log excerpts are fenced (with
  a fence longer than any backtick run in the log), summaries and test names are
  clipped to 500 characters and redacted, and nothing in a log changes what the server does.
- **Secrets.** See _Redact_ above. GitHub already masks the repository's registered secrets as
  `***`; the redactor catches the ones it does not know about.
- **Scope.** `CI_DOCTOR_ALLOWED_REPOS` limits which repositories can be read. HTTP mode refuses to
  start without it when reading GitHub, refuses to run without authentication off loopback, and
  checks Host and Origin headers against DNS rebinding.
- **OAuth.** Only asymmetric JWT algorithms are accepted; issuer, audience, expiry and the
  `ci:read` scope are checked; the authorization server's metadata must name the same issuer.
  Protected Resource Metadata (RFC 9728) is published so clients can discover the server.

## Limits

- GitHub Actions only.
- Logs expire (90 days by default on GitHub); `diagnose_run` reports an expired log instead of
  guessing.
- Flakiness needs evidence from re-runs or repeated commits. A test that fails only sometimes,
  but was never re-run, will not be reported.
- The detectors know common formats. For anything else the answer is `unknown` with the lines
  GitHub marked as errors, and `get_job_log` lets the model read further.

## Development

```bash
npm ci
npm test            # builds first, then runs the tests
npm run lint
npm run typecheck
npm run eval -- --set cases --gate 0.9
```

Requires Node 22.12 or later. Node 20 reached end of life in April 2026; CI tests Node 22, 24 and 26.

## License

[MIT](LICENSE) © 2026 Warda Rehman
