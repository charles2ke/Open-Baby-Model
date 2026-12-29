# Changelog

Notable changes to this project are recorded here. Versions follow
[Semantic Versioning](https://semver.org/).

## Unreleased

- Pin dependencies to exact versions, enable weekly Dependabot updates, and
  audit dependencies in pull-request CI.
- Require Node.js 22.13 or newer in the 22.x series, 24.x, or 26 or newer;
  operators upgrading from Node.js 20 must upgrade Node.js first.
- Add linting and change application startup, shutdown, fallback and
  unexpected-error logs to structured JSON; update log parsers accordingly.
  Records include `timestamp`, `level` and `event`; event names are
  `server.listening`, `ergo.enabled`, `server.shutdown`,
  `server.shutdown_timeout`, `ergo_fallback` and `request.unexpected_error`.
- Accept text fields at their configured maximum size consistently in the
  server and browser demo.
