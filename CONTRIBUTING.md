# Contributing

## Development

Use the Node.js version declared by `package.json` and install the locked
dependencies with `npm ci`. Start the server with `npm run dev`.

Before opening a pull request, run:

```bash
npm run lint
npm run typecheck
npm run test:coverage
npm run test:e2e
```

End-to-end tests regenerate `docs/screenshots/`; restore unrelated screenshot
changes before submitting. CI also runs a production build and Docker smoke
test on every pull request.

Keep the README's generated screenshot and coverage sections intact. Report
security vulnerabilities privately using [SECURITY.md](SECURITY.md).

## Releases

Use semantic versions in `package.json` and `package-lock.json`. Update
`CHANGELOG.md`, run the checks above, and let the pull-request CI pass before
merging. Tag the release commit `v<version>` (for example, `v1.1.0`). Releases
are source tags for self-hosted operators; this project does not publish an
application package or hosted server.
