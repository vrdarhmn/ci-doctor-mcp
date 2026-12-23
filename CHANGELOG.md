# Changelog

## 0.1.1 (2026-12-24)

Security

- Redaction now also removes Stripe secret, restricted and webhook keys, Google API keys,
  Hugging Face, PyPI, Docker Hub, Shopify and SendGrid tokens, and Slack and Discord webhook
  URLs. Before this release a log line holding one of them reached the model unchanged.

Changed

- Node 22.12 or later is required. Node 20 reached end of life in April 2026, and the test
  runner already needed 22.12.
- CI tests Node 22, 24 and 26 with every action pinned to a commit, installs the packed tarball
  to check what users get, and cancels superseded runs. Dependabot keeps actions and npm
  packages current.
- `npm pack` and `npm publish` build `dist/` first (a `prepack` script). Before, packing a
  fresh checkout produced a package with no `dist/` and no working `ci-doctor-mcp` command;
  the new packed-package CI job caught it.

## 0.1.0 (2026-12-15)

First release.

- Tools: `list_failed_runs`, `diagnose_run`, `find_flaky_tests`, `get_job_log`, with input and
  output schemas and read-only annotations.
- Resource `ci-doctor://logs/{owner}/{repo}/{jobId}` and prompt `diagnose_failure`.
- Log detectors for test runners, type checkers, linters, compilers, bundlers, package managers,
  timeouts, out-of-memory kills and runner problems.
- Secret redaction before any log text leaves the server.
- stdio and Streamable HTTP transports (2026-07-28 protocol, plus stateless support for older
  clients), with a shared token or OAuth 2.1 JWT access tokens.
- Demo data (`ci-doctor-mcp demo`) and three labelled eval sets.
