# Production readiness

This project is a self-hosted, single-instance Node.js application backed by
SQLite. The operator owns deployment, infrastructure and data handling. This
checklist records the repository's controls and the limits that do not apply
to a centrally operated SaaS service. Statuses describe controls, not a
certification of a deployment or proof that a particular CI run passed.

| Area | Status | Evidence or scope |
| --- | --- | --- |
| Dependencies and known vulnerabilities | Done | Exact direct dependency versions and `package-lock.json`; weekly Dependabot; pull-request CI runs `npm audit --audit-level=high`. |
| CI build, lint and tests | Configured | Pull requests run lint, typecheck, unit/API tests, end-to-end tests, production startup and Docker smoke tests. The 100% coverage thresholds exclude `server/src/index.ts`; startup behavior is tested separately. CI runs on Linux with Node 22. |
| Secrets | Done for application configuration; history review not asserted | Production keys are provided through environment variables/secret managers and are not defaults in source. Changed files were scanned before commit; a complete historical secret scan is outside this repository change. |
| Authentication, authorization and input validation | Reviewed | Authentication, CSRF, per-account authorization, request schemas and rate limits are documented in [SECURITY.md](SECURITY.md). The registration response's account-existence signal remains a documented residual risk. |
| Code scanning | Follow-up required | CodeQL checks passed on PR #35's `8337f1f` head, but no CodeQL workflow is defined in this checkout and alert access was denied. A repository security administrator must verify scanning configuration and review outstanding alerts. |
| Secret scanning and full history scan | Follow-up required | Alert access was denied; changed-file scans do not establish that history is clear. A repository security administrator must verify secret-scanning settings, review alerts, and arrange a full-history secret scan, remediating findings before marking this complete. |
| Health and structured logs | Done | `/api/health` checks database availability; application startup, shutdown, fallback and unexpected-error events are JSON logs. |
| Metrics and external error tracking | N/A | No telemetry or third-party error processor is enabled by design; the application may contain sensitive personal documents. Operators can monitor process/container health locally. |
| Configuration and environments | Done; shared staging environment N/A | Environment variables and production deployment expectations are documented in [README.md](README.md). Operators configure independent instances; this repository does not operate a shared staging or production service. |
| Setup, architecture, deployment and security documentation | Done | [README.md](README.md), [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md) and [LICENSE](LICENSE). |
| Versioning, changelog and reproducible dependency install | Done; hosted release automation N/A | Semantic versions, `CHANGELOG.md`, source tags and `npm ci` are documented. Operators deploy their own instances; no hosted application artifact is published. |
| Timeouts, retries, shutdown and load testing | Partly N/A | Ergo requests have a configured timeout and fall back to local answers; shutdown is graceful and health checks are available. Automatic retries are intentionally avoided to prevent duplicate external processing. A generic load target is N/A for a single-instance SQLite app with no centrally defined workload; operators should load-test their own deployment and dataset. |
