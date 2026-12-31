#!/usr/bin/env node
/**
 * Builds the demo website that GitHub Pages publishes: the portal in `web/`,
 * unchanged, with every `/api` request it makes answered in the visitor's
 * browser by `demo/`, so nothing anyone adds or asks there is sent anywhere.
 * Run with `npm run demo:build` (CI does this automatically); the site is
 * written to `site/`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const webDir = path.join(root, 'web');
const demoDir = path.join(root, 'demo');
const siteDir = path.join(root, 'site');

/** The server's policy, which GitHub Pages cannot send as a header; `frame-ancestors` only works as one. */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "form-action 'self'",
  "object-src 'none'",
  "base-uri 'none'",
].join('; ');

const BANNER = `
    <aside class="demo-banner" aria-label="About this demo">
      <p>
        <strong>Live demo.</strong> This portal runs entirely in your browser: nothing you add or ask
        is sent anywhere, and your vault is kept encrypted in this tab.
        <a href="https://github.com/charles2ke/Open-Baby-Model#quick-start">Run your own</a> to keep
        your documents.
      </p>
    </aside>`;

const SAMPLE = `
        <div class="demo-sample">
          <p>Just looking? Open a sample vault with five documents and a trained model.</p>
          <button id="demo-sample-button" type="button">Open the sample vault</button>
        </div>`;

/** Edits to `web/index.html`, each of whose targets must appear in it exactly once. */
const EDITS = [
  [
    '<meta name="referrer" content="no-referrer" />',
    `<meta name="referrer" content="no-referrer" />
    <meta http-equiv="Content-Security-Policy" content="${CONTENT_SECURITY_POLICY}" />`,
  ],
  // The portal must never be indexed because it holds vaults; the demo holds none and is meant to be found.
  [/\n\s*<meta\s+name="robots"[^>]*>/, ''],
  [/\n\s*<meta\s+name="googlebot"[^>]*>/, ''],
  ['<title>baby-model &middot; your private document model</title>', '<title>baby-model &middot; live demo</title>'],
  // Relative paths, so that the site works under the repository's path on GitHub Pages.
  [
    '<link rel="stylesheet" href="/styles.css" />',
    `<link rel="stylesheet" href="styles.css" />
    <link rel="stylesheet" href="demo.css" />`,
  ],
  // The demo has to be in place to answer the portal's first requests, so it loads before `app.js`.
  [
    '<script src="/theme-init.js"></script>',
    `<script src="theme-init.js"></script>
    <script src="demo.js"></script>`,
  ],
  ['<script src="/app.js" type="module"></script>', '<script src="app.js" type="module"></script>'],
  ['</header>', `</header>${BANNER}`],
  [
    '<h1 tabindex="-1">Sign in or create your private vault</h1>',
    `<h1 tabindex="-1">Sign in or create your private vault</h1>${SAMPLE}`,
  ],
  ['encrypted on this server.', 'encrypted in this browser tab.'],
];

function applyEdit(html, [target, replacement]) {
  const pattern = new RegExp(
    typeof target === 'string' ? target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : target.source,
    'g',
  );
  const found = html.match(pattern)?.length ?? 0;
  if (found !== 1) {
    throw new Error(`web/index.html has ${found} matches for ${pattern}, not 1: update scripts/build-demo.mjs`);
  }
  return html.replace(pattern, () => replacement);
}

fs.rmSync(siteDir, { recursive: true, force: true });
fs.mkdirSync(siteDir);

await build({
  entryPoints: [path.join(demoDir, 'main.ts')],
  outfile: path.join(siteDir, 'demo.js'),
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  // The server's modules read and write text with Node's `Buffer`.
  inject: [path.join(demoDir, 'buffer.ts')],
  minify: true,
  logLevel: 'warning',
});
const bundle = fs.readFileSync(path.join(siteDir, 'demo.js'), 'utf8');
for (const nodeOnly of ['node:', 'process.', 'require(']) {
  if (bundle.includes(nodeOnly)) {
    throw new Error(`site/demo.js uses "${nodeOnly}", which browsers do not have`);
  }
}

for (const file of ['app.js', 'passkeys.js', 'styles.css', 'theme-init.js']) {
  fs.copyFileSync(path.join(webDir, file), path.join(siteDir, file));
}
fs.copyFileSync(path.join(demoDir, 'demo.css'), path.join(siteDir, 'demo.css'));
fs.writeFileSync(
  path.join(siteDir, 'index.html'),
  EDITS.reduce(applyEdit, fs.readFileSync(path.join(webDir, 'index.html'), 'utf8')),
);
process.stdout.write('Demo website built in site/\n');
