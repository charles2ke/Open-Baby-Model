/**
 * Serves the demo website built into `site/` by `npm run demo:build` the way
 * GitHub Pages publishes it: as static files under the repository's path, and
 * with no `/api` behind it, so the end-to-end tests see what visitors see.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const PORT = Number(process.env.DEMO_SITE_PORT ?? 4177);
const BASE_PATH = '/Open-Baby-Model/';
const SITE = path.resolve('site');
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

http
  .createServer((req, res) => {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');
    if (pathname === '/health') {
      res.writeHead(200).end('ok');
      return;
    }
    if (!pathname.startsWith(BASE_PATH)) {
      res.writeHead(404).end();
      return;
    }
    let file: string;
    try {
      file = path.resolve(SITE, decodeURIComponent(pathname.slice(BASE_PATH.length)) || 'index.html');
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (!file.startsWith(SITE + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  })
  .listen(PORT, '127.0.0.1');
