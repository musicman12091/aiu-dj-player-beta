#!/usr/bin/env node
// Minimal static server for browser verification and for showing the deck locally. It serves two
// project folders, laid out the way GitHub Pages lays them out, and nothing else on the PC:
//   /aiu-dj-player-beta/   this repo
//   /aiu-zur-visualizer/   the sibling ZUR repo (..\aiu-zur-visualizer), so the deck's stage frame
//                          (../aiu-zur-visualizer/) loads same-origin, as it does on github.io
// Usage: node tests/static-server.mjs [port]
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, normalize, extname } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const port = Number(process.argv[2] || process.env.PORT || 8765);
const BASE = '/aiu-dj-player-beta/';
const MOUNTS = [
  { base: BASE, dir: root },
  { base: '/aiu-zur-visualizer/', dir: fileURLToPath(new URL('../../aiu-zur-visualizer/', import.meta.url)) }
];
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.jpg': 'image/jpeg',
  '.glsl': 'text/plain; charset=utf-8', '.ico': 'image/x-icon', '.wasm': 'application/wasm', '.webmanifest': 'application/manifest+json'
};

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const mount = MOUNTS.find((m) => url.pathname.startsWith(m.base));
    if (!mount) { res.writeHead(404); res.end('not found'); return; }
    // Blank same-origin page the harness uses to seed localStorage before a load.
    if (url.pathname === BASE + '__seed') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<!doctype html><title>seed</title><link rel="icon" href="data:,">'); return; }
    const rel = (decodeURIComponent(url.pathname.slice(mount.base.length)) || 'index.html').replace(/\\/g, '/');
    const file = normalize(join(mount.dir, rel));
    if (!file.startsWith(mount.dir) || /(^|\/)(\.git|scratch|node_modules)(\/|$)/i.test(rel)) { res.writeHead(403); res.end('forbidden'); return; }
    const st = await stat(file).catch(() => null);
    if (!st || !st.isFile()) { res.writeHead(404); res.end('not found'); return; }
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(body);
  } catch (err) {
    res.writeHead(500); res.end('error');
  }
}).listen(port, '127.0.0.1', () => console.log('static server on http://127.0.0.1:' + port + BASE + ' (+ /aiu-zur-visualizer/)'));
