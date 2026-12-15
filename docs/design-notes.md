# Design notes

Why ci-doctor-mcp is built the way it is, and what was traded away.

## Rules, not a model, read the logs

The server finds errors with detectors (regular expressions and small state machines), not by
sending logs to a language model. The model that calls the tools does the reasoning; the server
does the reading.

- **Cheap and fast.** A 5,000-line log becomes a few hundred tokens of structured output.
- **Citable.** Every claim comes with 1-based line numbers that `get_job_log` uses too, so the
  model can quote evidence and a person can check it.
- **Predictable.** The same log always gives the same answer, which makes it testable with an
  eval set and a CI gate.

The cost is coverage: a format with no detector gets `unknown`. That is deliberate. An honest
`unknown`, with the lines GitHub itself marked as errors, is more useful than a confident wrong
category, and `get_job_log` lets the model read further.

## Detector order

Detectors run in a fixed order and the first match wins:

1. timeout, runner problem, out-of-memory: these explain everything else in the log, so a test
   that "failed" because the job was killed is reported as the kill;
2. tests, then types, lint and compile errors: the most specific signals;
3. network errors, dependency installs, bundlers, cancellation;
4. a fallback that returns `##[error]` lines, or the last few failure-like lines.

A network error near a failure does not change the category; it adds a `flakyReason`. A test
that failed on `ECONNRESET` is still a test failure, just one worth re-running before blaming the
code.

## Flaky means evidence

`find_flaky_tests` only reports a test with direct evidence:

- **passed on re-run**: it failed in one attempt of a run and the job passed in a later attempt;
- **same commit passed**: it failed in a run whose commit passed in another run of the same
  workflow.

A test that simply fails often is not flaky; it may just be broken. Heuristics such as "fails
30% of the time" would need much more history than the API returns cheaply, and would label real
regressions as noise. Both the number of job lists and the number of logs read are capped, and
the report says when a cap was reached.

## Treating logs as untrusted

Anything in a CI log was written by code from the branch under test, which can include a pull
request from a stranger. So:

- everything is redacted before it leaves the server, and `get_job_log` searches the redacted
  text, so a search cannot be used to confirm a guessed secret;
- log excerpts are fenced with a fence longer than any backtick run inside them, so a log cannot
  close the block and write text that looks like the server's own;
- tool descriptions, results and the server instructions say that log lines are data, not
  instructions;
- nothing in a log can trigger an action: the server has no write operations.

Redaction is pattern-based, so it is a safety net, not a guarantee. GitHub's own masking of
registered secrets remains the first line of defence.

## Talking to GitHub

- Responses are validated with schemas, so an unexpected API change becomes a clear
  `bad_response` error instead of `undefined` deep in a tool.
- The log endpoint answers with a redirect to a signed download URL on another host. The client
  follows it by hand, without the `Authorization` header, so the token is never sent there.
- Errors are mapped to codes a model can act on: `rate_limited` (with when to retry),
  `unauthorized`, `forbidden` (missing "Actions: read"), `not_found` (private repository or wrong
  id), `logs_expired`.
- A small in-memory cache sits in front: finished runs and logs never change, so they are kept
  for minutes to an hour; the list of recent runs only for 30 seconds. The cache has entry and
  byte limits.

## Two transports, two protocol eras

stdio is the default (Claude Desktop, Claude Code). Streamable HTTP is for a shared deployment.
Both serve the 2026-07-28 protocol and older clients, and both are covered by contract tests
that run a real MCP client against the server: in memory, over HTTP and over stdio against the
built program.

HTTP mode is strict by default: it refuses to start without authentication off loopback, without
a repository allow-list when reading GitHub, or without an https public URL off loopback. It
checks Host and Origin headers, accepts a shared bearer token or OAuth 2.1 JWTs (asymmetric
algorithms only; issuer, audience, expiry and scope checked), and publishes Protected Resource
Metadata so clients can find the authorization server.

## Measuring it

Three labelled sets live in `evals/`. The logs are hand-written in each tool's real format, so
they measure format coverage, not real-world accuracy. `cases` was written alongside the
detectors. `holdout` was written before any scoring and run once (66.7% category accuracy);
`holdout2` was written after the `holdout` fixes and run once (75.0%). Both first runs are saved
in this folder. The misses were then fixed, so neither set is unseen any more; a new holdout is
the way to get a fresh number.

One label in `holdout` was changed after its first run: a Terraform error had been labelled
`unknown` because no Terraform detector existed. When `holdout2` labelled the same kind of error
`build_error`/`terraform`, the two labels were made consistent. The first-run score above is the
score against the original label.

## Next steps

- Read JUnit XML test reports when a workflow uploads them, instead of parsing console output.
- Compare a failure with the last green run on the same branch ("what changed").
- Support GitLab CI and other providers behind the same `ActionsSource` interface.
