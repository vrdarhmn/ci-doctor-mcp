# Changelog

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
