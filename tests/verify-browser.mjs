#!/usr/bin/env node
// Seeded browser verification for the deck and submit.html (v4.3).
// Drives the box's local Google Chrome over the DevTools protocol on port 9343
// using Node's built-in WebSocket: no Playwright/Puppeteer install.
// All non-local network is intercepted: Suno embeds get a stub page, the Worker
// gets a mock, everything else gets an empty 204. Nothing reaches production:
// interception is enabled before the first navigation, and every outbound
// request the page starts is matched against what was intercepted (leak count).
// The deck's stage frame is same-origin here (../aiu-zur-visualizer/): it gets a stub with ZUR's HUD
// contract, or the real sibling ZUR repo in the alpha-zur scenarios (DECK_ZUR=real).
// Run through tests/run-browser-verify.ps1 (Windows) or tests/run-browser-verify.sh (server, timeout, cleanup).
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, readdirSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
const argPort = process.argv.indexOf('--port');
const PORT = Number(argPort > -1 ? process.argv[argPort + 1] : 8765);
const ORIGIN = 'http://127.0.0.1:' + PORT;
const BASE = ORIGIN + '/aiu-dj-player-beta/';
const DEBUG_PORT = 9343;
const CHROME = process.env.CHROME || 'google-chrome';
// DECK_GPU=d3d11 drives Chrome with ANGLE on Direct3D 11 (hardware GPU) instead of --disable-gpu.
const GPU_MODE = (process.env.DECK_GPU || 'off').toLowerCase();
// DECK_ONLY=alpha runs only the ALPHA v5.1 stage scenarios.
const ONLY = (process.env.DECK_ONLY || '').toLowerCase();
// ZUR_LIVE=1 lets the real ZUR stage load from musicman12091.github.io (everything else stays intercepted).
const ZUR_LIVE = process.env.ZUR_LIVE === '1';
const ZUR_ORIGIN = 'https://musicman12091.github.io';
const ZUR_STAGE_RE = /^https:\/\/musicman12091\.github\.io\/aiu-zur-visualizer\//;
// The deck's default stage on 127.0.0.1:8765 is the sibling folder, same origin (../aiu-zur-visualizer/).
const ZUR_LOCAL = ORIGIN + '/aiu-zur-visualizer/';
// 'stub' answers that folder with ZUR_STUB (fast, deterministic); 'real' lets the sibling ZUR repo load
// from the local server (the alpha-zur scenarios).
let zurLocalMode = 'stub';
// ZUR stage stub: a neon gradient with ZUR's HUD contract (.control-hud shown on boot, a click on #stage
// toggles .is-hidden, #btn-hide-hud hides, #hud-toggle collapses). It acknowledges every bridge message.
const ZUR_STUB = '<!doctype html><title>ZUR stage stub</title><style>html,body{margin:0;height:100%}#stage{position:fixed;inset:0;background:radial-gradient(circle at 30% 30%,#7a1cff 0,#14062e 45%,#02030a 100%)}' +
  '#hud-root{position:fixed;z-index:10;inset:12px auto 12px 12px}.hud{box-sizing:border-box;width:min(410px,calc(100vw - 24px));padding:12px;background:#101018;color:#eee;font:12px sans-serif}.hud.is-hidden{display:none}.hud.is-collapsed .hud-body{display:none}</style>' +
  '<body><div id="stage"></div><div id="hud-root"></div><script>(function(){var root=document.getElementById("hud-root");var p=document.createElement("aside");p.className="hud control-hud";p.id="hud";' +
  'p.innerHTML=\'<button id="btn-hide-hud" type="button">Hide HUD</button><button id="hud-toggle" type="button">ZUR</button><div class="hud-body">stub hud</div>\';root.appendChild(p);' +
  'function setHidden(h){p.classList.toggle("is-hidden",h);root.classList.toggle("is-hidden",h)}' +
  'document.getElementById("btn-hide-hud").addEventListener("click",function(){setHidden(true)});' +
  'document.getElementById("hud-toggle").addEventListener("click",function(){p.classList.toggle("is-collapsed")});' +
  'document.getElementById("stage").addEventListener("click",function(e){if(e.target!==this)return;setHidden(!p.classList.contains("is-hidden"))});' +
  'addEventListener("message",function(e){try{parent.postMessage({type:"zur:stub-ack",origin:e.origin,data:e.data},"*")}catch(x){}});})();</script>';
const T0 = Date.now();
const log = (...a) => console.log('[T+' + ((Date.now() - T0) / 1000).toFixed(1) + 's]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- results ----------
const results = [];
function check(group, name, pass, detail) {
  results.push({ group, name, pass: !!pass, detail: detail === undefined ? '' : detail });
  log((pass ? 'PASS ' : 'FAIL ') + group + ' · ' + name + (detail !== undefined ? ' · ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''));
}

// ---------- WCAG maths (shared with the in-page audit) ----------
function lum(rgb) {
  const c = rgb.slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function ratio(a, b) { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); }
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

// ---------- Chrome + CDP ----------
const profile = mkdtempSync(join(tmpdir(), 'djdeck-chrome-'));
const downloads = resolve(repo, 'scratch/downloads');
mkdirSync(downloads, { recursive: true });
for (const f of readdirSync(downloads)) rmSync(join(downloads, f), { force: true });
const gpuArgs = GPU_MODE === 'd3d11'
  ? ['--use-gl=angle', '--use-angle=d3d11', '--ignore-gpu-blocklist', '--enable-gpu-rasterization', '--enable-webgl']
  : ['--disable-gpu'];
const chrome = spawn(CHROME, [
  '--headless=new', '--remote-debugging-port=' + DEBUG_PORT, '--user-data-dir=' + profile,
  '--no-first-run', '--no-default-browser-check', ...gpuArgs, '--no-sandbox', '--mute-audio',
  '--disable-extensions', '--disable-component-extensions-with-background-pages',
  '--disable-features=site-per-process,IsolateOrigins,Translate,MediaRouter', '--disable-site-isolation-trials',
  '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1' + (ZUR_LIVE ? ' , EXCLUDE musicman12091.github.io' : ''),
  'about:blank'
], { stdio: ['ignore', 'ignore', 'pipe'] });
let chromeErr = '';
chrome.stderr.on('data', (d) => { chromeErr += d; });

function shutdown(code) {
  try { chrome.kill('SIGKILL'); } catch (err) { /* ignore */ }
  try { rmSync(profile, { recursive: true, force: true }); } catch (err) { /* ignore */ }
  process.exit(code);
}

async function wsUrl() {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch('http://127.0.0.1:' + DEBUG_PORT + '/json/version');
      const j = await r.json();
      if (j.webSocketDebuggerUrl) return j.webSocketDebuggerUrl;
    } catch (err) { /* not up yet */ }
    await sleep(100);
  }
  throw new Error('Chrome did not open port ' + DEBUG_PORT + ': ' + chromeErr.slice(0, 400));
}

class CDP {
  constructor(url) { this.url = url; this.id = 0; this.pending = new Map(); this.handlers = new Set(); }
  open() {
    return new Promise((res, rej) => {
      this.ws = new WebSocket(this.url);
      this.ws.onopen = () => res();
      this.ws.onerror = (e) => rej(new Error('ws error'));
      this.ws.onmessage = (e) => {
        const m = JSON.parse(typeof e.data === 'string' ? e.data : String(e.data));
        if (m.id && this.pending.has(m.id)) {
          const p = this.pending.get(m.id);
          this.pending.delete(m.id);
          if (m.error) p.rej(new Error(p.method + ': ' + m.error.message)); else p.res(m.result);
        } else for (const h of this.handlers) h(m);
      };
    });
  }
  send(method, params, sessionId) {
    const id = ++this.id;
    const msg = { id, method, params: params || {} };
    if (sessionId) msg.sessionId = sessionId;
    this.ws.send(JSON.stringify(msg));
    return new Promise((res, rej) => this.pending.set(id, { res, rej, method }));
  }
  waitFor(pred, timeout, label) {
    return new Promise((res, rej) => {
      const h = (m) => { if (pred(m)) { this.handlers.delete(h); clearTimeout(t); res(m); } };
      const t = setTimeout(() => { this.handlers.delete(h); rej(new Error('timeout waiting for ' + (label || 'event'))); }, timeout || 10000);
      this.handlers.add(h);
    });
  }
}

let cdp, sid;
const frameUrls = new Map(); // frameId -> url
function inZurFrame(contextId) {
  const fid = ctxFrame.get(contextId);
  if (!fid || fid === topFrameId) return false;
  const url = frameUrls.get(fid) || '';
  return ZUR_STAGE_RE.test(url) || url.startsWith(ZUR_ORIGIN + '/') || url.startsWith(ZUR_LOCAL);
}
const badResponses = [];    // HTTP >= 400 answers from the local server (deck or sibling ZUR files)
const errors = [];          // console.error, uncaught exceptions, Log errors
const embedLoads = [];      // every Suno embed URL any frame requested
const zurLoads = [];        // every ZUR stage request (stubbed unless ZUR_LIVE)
const zurFrameErrors = [];  // console / page errors raised inside the ZUR stage frame (reported, not deck errors)
const ctxFrame = new Map(); // executionContextId -> frameId
let topFrameId = null;
const workerCalls = [];     // mock Worker requests
const externalBlocked = []; // other third-party requests (answered 204)
const pausedIds = new Set(); // network ids of every request the interceptor answered or continued
const outbound = new Map();  // non-local http(s) requests the page started (Network domain)
let phase = 'boot';
// Mock Worker behaviour + the state a real Worker would hold.
const mockMode = { submit: 'ok', health: '3.4.1' };
const mockServer = { tracks: 0, inbox: 0, withdrawn: 0 };

const cors = [
  { name: 'Access-Control-Allow-Origin', value: '*' },
  { name: 'Access-Control-Allow-Headers', value: '*' },
  { name: 'Access-Control-Allow-Methods', value: 'GET, POST, OPTIONS' }
];
const b64 = (s) => Buffer.from(s).toString('base64');

function mockWorker(url, method, postData) {
  const u = new URL(url);
  const J = (status, obj) => ({ status, body: JSON.stringify(obj) });
  if (method === 'OPTIONS') return { status: 204, body: '' };
  if (u.pathname === '/health') {
    const endpoints = ['/resolve?url=', '/stream?id=', '/queue', '/playlist', '/login', '/submit', '/unsubmit', '/inbox', '/account/reset'];
    return J(200, { ok: true, service: 'aiu-dj-worker', version: mockMode.health, endpoints: mockMode.health === '3.5.0' ? endpoints.concat(['/reset']) : endpoints });
  }
  if (u.pathname === '/queue' && method === 'GET') return J(200, { ok: true, data: null });
  if (u.pathname === '/queue') {
    let d = null;
    try { d = JSON.parse(postData || 'null'); } catch (err) { d = null; }
    if (d && d.data && Array.isArray(d.data.tracks)) mockServer.tracks = d.data.tracks.length;
    return J(200, { ok: true, updatedAt: Date.now() });
  }
  if (u.pathname === '/reset' && method === 'POST') {
    mockServer.tracks = 0; mockServer.inbox = 0; mockServer.withdrawn = 0;
    return J(200, { ok: true, updatedAt: Date.now(), inboxDeleted: 2, uploadsDeleted: 0 });
  }
  if (u.pathname === '/inbox' && method === 'GET') return J(200, { ok: true, items: [], withdrawn: [], marker: 0 });
  if (u.pathname === '/resolve' && method === 'GET') {
    const target = u.searchParams.get('url') || '';
    if (/hang|timeout/i.test(target)) {
      return { hang: true };
    }
    const um = target.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    if (um) {
      const id = um[0].toLowerCase();
      return J(200, {
        ok: true,
        songUuid: id,
        title: 'Resolved ' + id.slice(0, 8),
        artist: '@ResolvedArtist',
        durationSeconds: 185,
        coverUrl: 'https://cdn2.suno.ai/image_' + id + '.jpeg'
      });
    }
    if (/\/s\/([A-Za-z0-9_-]+)/.test(target)) {
      const code = target.match(/\/s\/([A-Za-z0-9_-]+)/)[1];
      if (code === 'ResolveFast1') {
        const id = '99999999-8888-4777-8666-555555555555';
        return J(200, {
          ok: true,
          songUuid: id,
          title: 'Short Resolved Track',
          artist: '@ShortArtist',
          durationSeconds: 142,
          coverUrl: 'https://cdn2.suno.ai/image_' + id + '.jpeg'
        });
      }
      return { status: 504, body: JSON.stringify({ ok: false, error: 'timeout' }) };
    }
    return J(400, { ok: false, error: 'not_a_song_link' });
  }
  if (u.pathname === '/playlist') {
    return J(200, { ok: true, submissionsOpen: true, inboxOpen: true, nowPlaying: null, upNext: [], recent: [], pendingCount: 0, pendingSongs: [], playedSongs: [] });
  }
  if (u.pathname === '/submit' && method === 'POST') {
    if (mockMode.submit === 'fail409') return J(409, { ok: false, error: 'already_in_queue', where: 'incoming', title: 'Mock Song' });
    if (mockMode.submit === 'fail500') return { status: 500, body: '<html>upstream exploded</html>' };
    if (mockMode.submit === 'failOdd') return J(400, { ok: false, error: 'weird_new_code' });
    return J(200, { ok: true, id: 'sub:mock1', songUuid: '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b', title: 'Mock Song', artist: '@Mock', durationSeconds: 120, name: 'Sam', owner: 'sam', newName: true });
  }
  return J(200, { ok: false, error: 'mock' });
}

async function onPaused(m) {
  const p = m.params;
  const url = p.request.url;
  const method = p.request.method;
  if (p.networkId) pausedIds.add(p.networkId);
  try {
    if (url.startsWith(ZUR_LOCAL)) {
      // Same-origin stage (the deck's default here): the real sibling ZUR repo, or the stub.
      zurLoads.push({ phase, url: url.slice(0, 160), at: Date.now(), local: zurLocalMode });
      if (zurLocalMode === 'real') {
        await cdp.send('Fetch.continueRequest', { requestId: p.requestId }, m.sessionId);
      } else {
        await cdp.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'text/html' }], body: b64(ZUR_STUB) }, m.sessionId);
      }
    } else if (url.startsWith(ORIGIN) || !/^https?:/i.test(url)) {
      await cdp.send('Fetch.continueRequest', { requestId: p.requestId }, m.sessionId);
    } else if (ZUR_STAGE_RE.test(url) || (ZUR_LIVE && url.startsWith(ZUR_ORIGIN + '/'))) {
      zurLoads.push({ phase, url, at: Date.now() });
      if (ZUR_LIVE) {
        await cdp.send('Fetch.continueRequest', { requestId: p.requestId }, m.sessionId);
      } else {
        // Cross-origin stage (the fallback URL, or ?zurUrl=): the same stub.
        await cdp.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'text/html' }], body: b64(ZUR_STUB) }, m.sessionId);
      }
    } else if (/^https:\/\/suno\.com\/embed\//.test(url)) {
      embedLoads.push({ phase, url, at: Date.now() });
      await cdp.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
        body: b64('<!doctype html><title>Suno embed stub</title><body style="margin:0;background:#111;color:#eee;font:12px sans-serif">stub embed</body>') }, m.sessionId);
    } else if (/^https:\/\/(?:www\.)?youtube(?:-nocookie)?\.com\/embed\//.test(url)) {
      embedLoads.push({ phase, url, at: Date.now() });
      await cdp.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
        body: b64('<!doctype html><title>YouTube embed stub</title><body style="margin:0;background:#111;color:#eee;font:12px sans-serif">stub youtube</body>') }, m.sessionId);
    } else if (/^https:\/\/(?:cdn2\.suno\.ai\/image_|i\.ytimg\.com\/vi\/)/.test(url)) {
      const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
      await cdp.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'image/png' }],
        body: png1x1 }, m.sessionId);
    } else if (/workers\.dev/.test(url)) {
      workerCalls.push({ phase, method, url, headers: p.request.headers || {}, body: p.request.postData || null });
      const r = mockWorker(url, method, p.request.postData);
      if (r && r.hang) {
        // Hold open >8s so index.html's own 8s AbortController timeout aborts it cleanly (never hits network)
        setTimeout(() => {
          cdp.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'Aborted' }, m.sessionId).catch(() => {});
        }, 10000);
        return;
      }
      await cdp.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: r.status,
        responseHeaders: cors.concat([{ name: 'Content-Type', value: 'application/json' }]), body: b64(r.body) }, m.sessionId);
    } else {
      externalBlocked.push({ phase, method, url: url.slice(0, 120) });
      await cdp.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 204, responseHeaders: cors, body: '' }, m.sessionId);
    }
  } catch (err) { /* request went away (navigation) */ }
}

async function setupPage() {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  sid = sessionId;
  const s = (mth, prm) => cdp.send(mth, prm, sid);
  await s('Page.enable');
  await s('Runtime.enable');
  await s('Log.enable');
  await s('Network.enable');
  await s('Network.setBypassServiceWorker', { bypass: true });
  await s('Network.setCacheDisabled', { cacheDisabled: true });
  await s('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true });
  cdp.handlers.add((m) => {
    if (m.sessionId !== sid) return;
    if (m.method === 'Fetch.requestPaused') onPaused(m);
    else if (m.method === 'Network.requestWillBeSent') {
      const u = m.params.request.url;
      if (/^https?:/i.test(u) && !u.startsWith(ORIGIN)) outbound.set(m.params.requestId, { phase, method: m.params.request.method, url: u.slice(0, 120) });
    }
    else if (m.method === 'Network.responseReceived') {
      const rs = m.params.response;
      if (rs && rs.status >= 400 && String(rs.url).startsWith(ORIGIN)) badResponses.push({ phase, status: rs.status, url: String(rs.url).slice(0, 160) });
    }
    else if (m.method === 'Runtime.executionContextCreated') {
      const c = m.params.context;
      if (c && c.auxData && c.auxData.frameId) ctxFrame.set(c.id, c.auxData.frameId);
    } else if (m.method === 'Page.frameNavigated') {
      const f = m.params.frame;
      frameUrls.set(f.id, f.url || '');
      if (!f.parentId) topFrameId = f.id;
    }
    else if (m.method === 'Runtime.consoleAPICalled' && (m.params.type === 'error' || m.params.type === 'assert')) {
      const entry = { phase, kind: 'console.' + m.params.type, text: m.params.args.map((a) => a.value !== undefined ? String(a.value) : a.description || '').join(' ').slice(0, 300) };
      (inZurFrame(m.params.executionContextId) ? zurFrameErrors : errors).push(entry);
    } else if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      const entry = { phase, kind: 'pageerror', text: ((d.exception && d.exception.description) || d.text || '').slice(0, 300) };
      (inZurFrame(d.executionContextId) ? zurFrameErrors : errors).push(entry);
    } else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
      const entry = { phase, kind: 'log.' + m.params.entry.source, text: (m.params.entry.text + ' ' + (m.params.entry.url || '')).slice(0, 300) };
      const entryUrl = String(m.params.entry.url || '');
      (ZUR_STAGE_RE.test(entryUrl) || entryUrl.startsWith(ZUR_ORIGIN + '/') || entryUrl.startsWith(ZUR_LOCAL) ? zurFrameErrors : errors).push(entry);
    }
  });
}
const S = (mth, prm) => cdp.send(mth, prm, sid);

async function evaluate(expr) {
  const r = await S('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error('eval failed: ' + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text) + ' :: ' + expr.slice(0, 120));
  return r.result.value;
}
async function navigate(url) {
  const loaded = cdp.waitFor((m) => m.sessionId === sid && m.method === 'Page.loadEventFired', 15000, 'load ' + url);
  await S('Page.navigate', { url });
  await loaded;
}
async function viewport(kind) {
  if (kind === 'mobile') {
    await S('Emulation.setDeviceMetricsOverride', { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true });
    await S('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  } else {
    await S('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await S('Emulation.setTouchEmulationEnabled', { enabled: false });
  }
}
// Real pointer input (fires pointerdown, so the deck sees a user gesture).
async function click(selector) {
  const box = await evaluate('(() => { const el = document.querySelector(' + JSON.stringify(selector) + '); if (!el) return null; el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()');
  if (!box || !box.w) throw new Error('not clickable: ' + selector);
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await S('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
  }
  await sleep(120);
}
async function until(expr, timeout) {
  const end = Date.now() + (timeout || 4000);
  while (Date.now() < end) {
    if (await evaluate(expr)) return true;
    await sleep(80);
  }
  return false;
}

// ---------- in-page probes ----------
const PROBES = String.raw`
window.__probe = {
  visible(el) {
    if (!el || !el.getClientRects().length) return false;
    if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) return false;
    return true;
  },
  tagScan() {
    const re = /aiu|aui|ai:\s*underground/i;
    const hits = [];
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) {
      if (n.parentElement && this.visible(n.parentElement) && re.test(n.textContent)) hits.push('text: ' + n.textContent.trim().slice(0, 80));
    }
    for (const el of document.querySelectorAll('*')) {
      for (const a of ['title', 'aria-label', 'placeholder', 'alt', 'aria-description']) {
        const v = el.getAttribute(a);
        if (v && re.test(v)) hits.push(a + ': ' + v.slice(0, 80));
      }
      if ((el.tagName === 'INPUT' && /^(button|submit|reset)$/i.test(el.type)) && re.test(el.value)) hits.push('value: ' + el.value);
    }
    if (re.test(document.title)) hits.push('title: ' + document.title);
    for (const m of document.querySelectorAll('meta[name], meta[property]')) {
      if (re.test(m.getAttribute('content') || '')) hits.push('meta ' + (m.getAttribute('name') || m.getAttribute('property')) + ': ' + m.getAttribute('content'));
    }
    return hits;
  },
  parse(c) {
    const m = /rgba?\(([^)]+)\)/.exec(c || '');
    if (!m) return [0, 0, 0, 0];
    const p = m[1].split(/[\s,\/]+/).filter(Boolean).map(Number);
    return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
  },
  over(top, under) { const a = top[3]; return [0, 1, 2].map((i) => top[i] * a + under[i] * (1 - a)).concat([1]); },
  lum(rgb) {
    const c = rgb.slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  },
  ratio(a, b) { const x = this.lum(a), y = this.lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); },
  bgOf(el, stageBase) {
    const layers = [];
    let reachedRoot = false;
    for (let e = el; e; e = e.parentElement) {
      const c = this.parse(getComputedStyle(e).backgroundColor);
      if (stageBase && (e === document.body || e === document.documentElement)) { reachedRoot = true; break; }
      if (c[3] > 0) layers.push(c);
      if (c[3] >= 1) break;
    }
    let base = reachedRoot ? stageBase.concat([1]) : (layers.length && layers[layers.length - 1][3] >= 1 ? layers.pop() : [255, 255, 255, 1]);
    for (let i = layers.length - 1; i >= 0; i--) base = this.over(layers[i], base);
    return base;
  },
  opacity(el) { let o = 1; for (let e = el; e; e = e.parentElement) o *= Number(getComputedStyle(e).opacity); return o; },
  // minNeed: one floor for every text node (ALPHA uses 6.1). stageBase: [r,g,b] painted behind the
  // translucent zones instead of the page background (models a bright ZUR frame behind the deck).
  contrast(minNeed, stageBase) {
    const out = { checked: 0, skippedDisabled: 0, min: 99, minAt: '', failures: [] };
    const seen = new Set();
    const consider = (el, fgCss, label) => {
      const bg = this.bgOf(el, stageBase);
      let fg = this.parse(fgCss);
      fg = this.over(fg, bg);
      const op = this.opacity(el);
      if (op < 1) fg = this.over([fg[0], fg[1], fg[2], op], bg);
      const cs = getComputedStyle(el);
      const size = parseFloat(cs.fontSize);
      const bold = Number(cs.fontWeight) >= 700;
      const large = size >= 24 || (size >= 18.66 && bold);
      const need = minNeed || (large ? 3 : 4.5);
      const r = this.ratio(fg, bg);
      out.checked++;
      if (r < out.min) { out.min = r; out.minAt = label; }
      if (r < need) out.failures.push({ label, ratio: Math.round(r * 100) / 100, need, fg: fg.slice(0, 3).map(Math.round), bg: bg.slice(0, 3).map(Math.round) });
    };
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) {
      const el = n.parentElement;
      if (!el || !n.textContent.trim() || seen.has(el) || !this.visible(el)) continue;
      if (el.closest('script,style,noscript,option')) continue;
      seen.add(el);
      if (el.closest('button:disabled, [aria-disabled="true"]')) { out.skippedDisabled++; continue; }
      consider(el, getComputedStyle(el).color, el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + ' "' + n.textContent.trim().slice(0, 40) + '"');
    }
    for (const el of document.querySelectorAll('input[placeholder], textarea[placeholder]')) {
      if (!this.visible(el) || el.value) continue;
      consider(el, getComputedStyle(el, '::placeholder').color, 'placeholder#' + el.id);
    }
    out.min = Math.round(out.min * 100) / 100;
    return out;
  }
};
`;

const shotsDir = resolve(repo, 'scratch/shots');
mkdirSync(shotsDir, { recursive: true });
async function shot(name) {
  const r = await S('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(shotsDir, name + '.png'), Buffer.from(r.data, 'base64'));
}

async function installProbes() {
  await evaluate(PROBES + '; window.__zurAcks = []; window.addEventListener("message", function (e) { if (e.data && e.data.type === "zur:stub-ack") window.__zurAcks.push({ from: e.origin, deckOrigin: e.data.origin, data: e.data.data, at: performance.now() }); }); true');
}

// ---------- seed data ----------
const U = (n) => '1111111' + n + '-2222-4333-8444-55555555555' + n;
const T = (n, status, extra) => Object.assign({ id: 'trk_seed_' + n, songUuid: U(n), title: 'Seed Song ' + n, artist: '@Seed' + n, originalUrl: 'https://suno.com/song/' + U(n), status, titled: true, durationSeconds: 120, addedAt: Date.now() - 100000 + n }, extra || {});
function seedState() {
  const np = T(0, 'playing', { startedAt: Date.now() - 5000 });
  return {
    activeTab: 'queued',
    nowPlaying: { id: np.id, songUuid: np.songUuid, title: np.title, artist: np.artist, startedAt: np.startedAt, durationSeconds: 120 },
    preCue: null,
    submissionsOpen: true,
    tracks: [np, T(1, 'queued'), T(2, 'queued'), T(3, 'queued'), T(4, 'played', { startedAt: Date.now() - 900000 }), T(5, 'played', { startedAt: Date.now() - 800000 }), T(6, 'incoming'), T(7, 'failed')]
  };
}
const LEGACY = {
  aiu_beta_a57_dj_spike_state_v1: JSON.stringify({ queue: [{ id: 'old1', url: 'https://suno.com/song/' + U(8) }], history: ['x'] }),
  aiu_beta_suno_playback_deck: JSON.stringify({ playlist: [U(9)], played: [U(8)] }),
  aiu_beta_guest_requests: JSON.stringify([{ id: 'req1', title: 'My request', at: Date.now() }]),
  aiu_beta_submit_draft_v1: JSON.stringify({ url: 'https://youtu.be/dQw4w9WgXcQ', title: 'draft', artist: '', note: '' })
};
const KEEP = { unrelated_app_key: 'keep-me', aiu_beta_resolve_cache_v2: '{}', aiu_beta_worker_url: 'https://aiu-dj-worker.musicman12091.workers.dev' };
const LIST_KEYS = ['aiu_beta_a57_dj_deck_v2'].concat(Object.keys(LEGACY));

async function seed() {
  await navigate(BASE + '__seed');
  const data = Object.assign({}, LEGACY, KEEP, { aiu_beta_a57_dj_deck_v2: JSON.stringify(seedState()) });
  await evaluate('(() => { localStorage.clear(); sessionStorage.clear(); const d = ' + JSON.stringify(data) + '; for (const k in d) localStorage.setItem(k, d[k]); return true; })()');
}
const stateExpr = '(() => { const s = window.__aiuDeck.getState(); return { tracks: s.tracks.length, np: s.nowPlaying && s.nowPlaying.id, cue: s.preCue && s.preCue.id, played: s.tracks.filter((t) => t.status === "played").map((t) => t.id), queued: s.tracks.filter((t) => t.status === "queued").map((t) => t.id), ended: !!window.__aiuDeck.player.embedEnded, endedReason: window.__aiuDeck.player.endedReason || null, src: document.getElementById("sunoEmbedFrame").getAttribute("src"), auto: window.__aiuDeck.autoNext() }; })()';
const keysExpr = '(() => { const o = {}; for (const k of ' + JSON.stringify(LIST_KEYS.concat(Object.keys(KEEP), ['aiu_beta_auto_next_v2'])) + ') o[k] = localStorage.getItem(k); return o; })()';

// ---------- deck scenario ----------
async function deckScenario(vp) {
  const G = 'deck/' + vp;
  phase = G + '/load';
  await viewport(vp);
  await seed();
  const errBefore = errors.length;
  const embedsBefore = embedLoads.length;
  await navigate(BASE + 'index.html');
  await sleep(1200);
  await installProbes();

  // (d) no autoplay on load / refresh
  let st = await evaluate(stateExpr);
  const audios = await evaluate('[...document.querySelectorAll("audio")].map((a) => ({ paused: a.paused, loop: a.loop, autoplay: a.autoplay, src: a.getAttribute("src") }))');
  const frames = await evaluate('[...document.querySelectorAll("iframe")].map((f) => f.getAttribute("src"))');
  check(G, 'd1 no autoplay on load (iframes idle, no autoplay=1, audio paused, loop off)',
    frames.every((s) => s === 'about:blank' || !/autoplay=1/.test(s)) && embedLoads.slice(embedsBefore).every((e) => !/autoplay=1/.test(e.url)) && audios.every((a) => a.paused && !a.loop && !a.autoplay) && st.np === 'trk_seed_0',
    { frames, audios: audios.length, embedRequests: embedLoads.length - embedsBefore, nowPlaying: st.np, autoNext: st.auto });
  await navigate(BASE + 'index.html');
  await sleep(800);
  await installProbes();
  const framesAfterRefresh = await evaluate('[...document.querySelectorAll("iframe")].map((f) => f.getAttribute("src"))');
  check(G, 'd2 no autoplay after refresh', framesAfterRefresh.every((s) => !/autoplay=1/.test(s || '')) && embedLoads.slice(embedsBefore).every((e) => !/autoplay=1/.test(e.url)), framesAfterRefresh);
  check(G, 'd3 Auto-Next defaults OFF (Pause on End) and toggle is visible',
    (await evaluate('window.__aiuDeck.autoNext() === false && document.getElementById("btnAutoToggle").getAttribute("aria-pressed") === "false" && window.__probe.visible(document.getElementById("btnAutoToggle")) && localStorage.getItem("aiu_beta_auto_next_v2") === null')));

  // (b) v5.1 broadcast header + (f) contrast on every tab
  const hdrCheck = await evaluate(`(() => {
    const h1 = document.querySelector('#leftPlayerRail > #deckHeader h1'); const onAir = document.getElementById('onAirPill');
    return { h1: h1 && h1.textContent.replace(/\\s+/g, ' ').trim(), onAir: onAir && onAir.getAttribute('aria-label'), onAirShown: !!onAir && onAir.getClientRects().length > 0,
      buttons: [...document.querySelectorAll('#deckHeader > button')].map((b) => b.textContent.trim()), topBar: !!document.querySelector('body > header, .deck-header') };
  })()`);
  check(G, 'b v5.1 Left Player header: AI: UNDERGROUND · AFTERPARTY HOST DECK badge + ON AIR + Stage ON/OFF + ZUR HUD + Focus (H) + Reset; no top bar',
    /AI: UNDERGROUND · AFTERPARTY HOST DECK$/.test(hdrCheck.h1 || '') && /ON AIR/i.test(hdrCheck.onAir || '') && hdrCheck.onAirShown && !hdrCheck.topBar &&
    JSON.stringify(hdrCheck.buttons) === JSON.stringify(['Stage: ON', 'ZUR HUD', 'Focus (H)', 'Reset']), hdrCheck);
  const contrast = [];
  contrast.push(await evaluate('window.__probe.contrast()'));
  await evaluate('window.scrollTo(0, 0)');
  await shot('deck-' + vp + '-playlist');
  await evaluate('document.getElementById("historyDrawer").open = true; true');
  for (const tab of ['#tabPlayed', '#tabFailed']) {
    await click(tab);
    contrast.push(await evaluate('window.__probe.contrast()'));
  }
  await evaluate('document.getElementById("historyDrawer").open = false; true');

  // (c) one unconfirmed Reset click keeps everything
  phase = G + '/reset-unconfirmed';
  const keysBefore = await evaluate(keysExpr);
  await click('#btnReset');
  const modalOpen = await evaluate('!document.getElementById("resetModal").classList.contains("hidden")');
  contrast.push(await evaluate('window.__probe.contrast()')); // modal open
  await shot('deck-' + vp + '-reset-dialog');
  st = await evaluate(stateExpr);
  const keysMid = await evaluate(keysExpr);
  check(G, 'c1 single Reset click only opens the confirm dialog; lists + legacy keys intact (stale v4 incoming dropped)',
    modalOpen && st.tracks === 7 && st.np === 'trk_seed_0' && LIST_KEYS.every((k) => keysMid[k] !== null && keysMid[k] === keysBefore[k]),
    { modalOpen, tracks: st.tracks, listKeysPresent: LIST_KEYS.filter((k) => keysMid[k] !== null).length + '/' + LIST_KEYS.length });
  await click('#btnResetCancel');
  await S('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  st = await evaluate(stateExpr);
  check(G, 'c2 Cancel closes the dialog without wiping', (await evaluate('document.getElementById("resetModal").classList.contains("hidden")')) && st.tracks === 7);

  // (d) Next works (real click), ended pauses by default
  phase = G + '/next';
  const e0 = embedLoads.length;
  await click('#btnAdvanceNext');
  await until('window.__aiuDeck.getState().nowPlaying && window.__aiuDeck.getState().nowPlaying.id === "trk_seed_1"', 4000);
  st = await evaluate(stateExpr);
  check(G, 'd4 Next advances and requests playback (user gesture)',
    st.np === 'trk_seed_1' && /\/embed\/11111111-/.test(st.src) && /autoplay=1/.test(st.src) && st.played.includes('trk_seed_0') && st.cue === 'trk_seed_2',
    { np: st.np, src: st.src, cue: st.cue });
  const pauseExpired = await evaluate('window.__aiuDeck.testing.expireClock()');
  await sleep(1500);
  st = await evaluate(stateExpr);
  const autoplayAfterEnd = embedLoads.slice(e0).filter((e) => /autoplay=1/.test(e.url)).length;
  check(G, 'd5 track end with Auto-Next OFF pauses and stays stopped (no replay, no advance)',
    pauseExpired && st.np === 'trk_seed_1' && st.ended && st.endedReason === 'pause-on-end' && !/autoplay=1/.test(st.src) && /stopped=/.test(st.src) && st.cue === 'trk_seed_2' && autoplayAfterEnd === 1,
    { np: st.np, ended: st.ended, reason: st.endedReason, src: st.src, autoplayRequestsSinceNext: autoplayAfterEnd });

  // (d) Auto-Next ON advances, then stops at the end of the queue
  phase = G + '/auto-next';
  await click('#btnAutoToggle');
  const persisted = await evaluate('localStorage.getItem("aiu_beta_auto_next_v2")');
  await click('#btnAdvanceNext');
  await until('window.__aiuDeck.getState().nowPlaying.id === "trk_seed_2"', 4000);
  st = await evaluate(stateExpr);
  const okStart = st.np === 'trk_seed_2' && st.cue === 'trk_seed_3' && st.auto && persisted === 'on';
  await evaluate('window.__aiuDeck.testing.expireClock()');
  await until('window.__aiuDeck.getState().nowPlaying.id === "trk_seed_3"', 4000);
  st = await evaluate(stateExpr);
  check(G, 'd6 Auto-Next ON (persisted) starts the next queued song when one ends',
    okStart && st.np === 'trk_seed_3' && /autoplay=1/.test(st.src) && /11111113-/.test(st.src) && !st.ended,
    { persisted, np: st.np, src: st.src, cue: st.cue });
  const e1 = embedLoads.length;
  await evaluate('window.__aiuDeck.testing.expireClock()');
  await sleep(2500);
  st = await evaluate(stateExpr);
  const after = embedLoads.slice(e1);
  check(G, 'd7 final track end stops: no wrap to track 1, no replay',
    st.np === 'trk_seed_3' && st.ended && st.endedReason === 'queue-end' && !/autoplay=1/.test(st.src) && after.every((e) => !/autoplay=1/.test(e.url) && !/11111111-/.test(e.url)) && st.queued.length === 0 && st.played.includes('trk_seed_1'),
    { np: st.np, reason: st.endedReason, src: st.src, framesLoadedAfterEnd: after.length, queued: st.queued.length });
  await navigate(BASE + 'index.html');
  await sleep(700);
  await installProbes();
  st = await evaluate(stateExpr);
  check(G, 'd8 reload keeps Auto-Next ON and still does not autoplay', st.auto === true && st.src === 'about:blank', { auto: st.auto, src: st.src });
  contrast.push(await evaluate('window.__probe.contrast()'));

  // (c) confirmed Reset wipes lists + legacy keys, keeps unrelated keys, survives reload
  phase = G + '/reset-confirmed';
  await click('#btnReset');
  await click('#btnResetConfirm');
  await sleep(300);
  st = await evaluate(stateExpr);
  let keys = await evaluate(keysExpr);
  const domCounts = await evaluate('["countQueued","countPlayed","countFailed"].map((id) => document.getElementById(id).textContent.trim())');
  const storedNow = keys.aiu_beta_a57_dj_deck_v2 ? JSON.parse(keys.aiu_beta_a57_dj_deck_v2) : null;
  check(G, 'c3 confirmed Reset clears memory, current + N-1 keys and the UI; stops playback',
    st.tracks === 0 && !st.np && !st.cue && st.src === 'about:blank' && Object.keys(LEGACY).every((k) => keys[k] === null) && (!storedNow || (storedNow.tracks.length === 0 && !storedNow.nowPlaying)) && domCounts.every((c) => c === '0'),
    { tracks: st.tracks, src: st.src, currentKey: keys.aiu_beta_a57_dj_deck_v2 === null ? 'removed' : 'empty', legacyCleared: Object.keys(LEGACY).filter((k) => keys[k] === null).length + '/' + Object.keys(LEGACY).length, domCounts });
  check(G, 'c4 unrelated keys and settings untouched', Object.keys(KEEP).every((k) => keys[k] === KEEP[k]) && keys.aiu_beta_auto_next_v2 === 'on', Object.keys(KEEP));
  contrast.push(await evaluate('window.__probe.contrast()'));
  await navigate(BASE + 'index.html');
  await sleep(1000);
  await installProbes();
  st = await evaluate(stateExpr);
  keys = await evaluate(keysExpr);
  check(G, 'c5 still empty after reload', st.tracks === 0 && !st.np && Object.keys(LEGACY).every((k) => keys[k] === null) && (await evaluate('document.getElementById("countPlayed").textContent.trim()')) === '0', { tracks: st.tracks, np: st.np });

  // (e) Local-only PC deck: 0 KV /queue, /inbox, /inbox/ack, /reset requests
  const kvCalls = workerCalls.filter((c) => /\/(queue|inbox|inbox\/ack|reset)(\?|$)/.test(c.url));
  check(G, 'e 0 KV queue/inbox/reset requests from index.html (local-only PC deck)', kvCalls.length === 0, { kvCalls: kvCalls.length });

  // (f) + (a)
  const all = contrast.reduce((a, c) => ({ checked: a.checked + c.checked, min: Math.min(a.min, c.min), minAt: c.min < a.min ? c.minAt : a.minAt, failures: a.failures.concat(c.failures) }), { checked: 0, min: 99, minAt: '', failures: [] });
  check(G, 'f WCAG AA text contrast (4.5:1 normal, 3:1 large) across 4 tabs, dialog, playback, empty state',
    all.failures.length === 0, { textNodesChecked: all.checked, minRatio: all.min, minAt: all.minAt, failures: all.failures.slice(0, 6) });
  const mine = errors.slice(errBefore);
  check(G, 'a 0 console errors / 0 page errors', mine.length === 0, mine.length ? mine.slice(0, 5) : 'console=0 page=0');
}

// ---------- Host file dropper + YouTube playback scenario (v4.3) ----------
async function hostDropperScenario(vp) {
  const G = 'host-dropper/' + vp;
  phase = G;
  await viewport(vp);
  await navigate(BASE + '__seed');
  // Deliberately NO host key (Read-only mode) to prove local drops and YouTube work without a host key.
  await evaluate('localStorage.clear(); sessionStorage.clear(); localStorage.setItem("aiu_beta_worker_url", "https://aiu-dj-worker.musicman12091.workers.dev"); true');
  const errBefore = errors.length;
  await navigate(BASE + 'index.html');
  await sleep(800);
  await installProbes();
  const contrast = [];

  // Verify old submit-page redirect note is gone and new dropper + YouTube placeholder are present
  const ui = await evaluate('(() => { const inp = document.getElementById("inputSunoUrl"); const btn = document.getElementById("btnChooseAudio"); const cs = getComputedStyle(btn); return { ph: inp.placeholder, hasDrop: !!document.getElementById("hostDropZone"), multi: document.getElementById("inputHostAudioFiles").multiple, oldLink: !!document.getElementById("linkSubmitPage"), syncChip: document.getElementById("syncChip").textContent, btnBg: cs.backgroundColor, btnColor: cs.color, btnH: btn.getBoundingClientRect().height }; })()');
  const rgb = (c) => (c.match(/\d+/g) || []).slice(0, 3).map(Number);
  const btnRatio = ratio(rgb(ui.btnColor), rgb(ui.btnBg));
  check(G, 'h0 Suno card updated for Discord/Suno/YouTube + multi-file audio dropper; Local PC active (no Read-only); AA contrast',
    // Touch layout keeps 44px targets; the fixed rails (>= 900px, mouse) use 34px controls.
    /YouTube/.test(ui.ph) && ui.hasDrop && ui.multi && !ui.oldLink && /Local PC/i.test(ui.syncChip) && ui.btnH >= (vp === 'mobile' ? 44 : 34) && btnRatio >= 4.5,
    { placeholder: ui.ph, syncChip: ui.syncChip, btnHeight: Math.round(ui.btnH) + 'px', btnContrast: btnRatio.toFixed(2) + ':1' });

  // (b) Select real .wav, .ogg, .mp3 files in Read-only mode -> added directly to Playlist
  const { root } = await S('DOM.getDocument', { depth: 0 });
  const { nodeId } = await S('DOM.querySelector', { nodeId: root.nodeId, selector: '#inputHostAudioFiles' });
  await S('DOM.setFileInputFiles', {
    nodeId,
    files: [
      resolve(repo, 'scratch/fixtures/tone.wav'),
      resolve(repo, 'scratch/fixtures/tone.ogg'),
      resolve(repo, 'scratch/fixtures/tone.mp3')
    ]
  });
  await sleep(300);
  const afterFiles = await evaluate('(() => { const s = window.__aiuDeck.getState(); const q = s.tracks.filter((t) => t.status === "queued" && t.trackType === "file"); return { tab: s.activeTab, count: q.length, titles: q.map((t) => t.title), mimes: q.map((t) => t.fileMime), live: window.__aiuDeck.liveObjectUrls(), status: document.getElementById("hostDropStatus").textContent }; })()');
  contrast.push(await evaluate('window.__probe.contrast()'));
  check(G, 'b1 selecting .wav/.ogg/.mp3 adds all 3 directly to always-visible Active Playlist',
    afterFiles.count === 3 && afterFiles.titles.join(',') === 'tone,tone,tone' && afterFiles.live === 3, afterFiles);

  // Also check empty-MIME + MIME-variant acceptance and invalid extension/MIME rejection (e)
  const valCases = await evaluate('(() => { const v = window.__aiuDeck.validateHostAudioFile; return { wav: v({ name: "a.wav", type: "audio/wav", size: 64 }).ok, xwav: v({ name: "b.wav", type: "audio/x-wav", size: 64 }).ok, ogg: v({ name: "c.ogg", type: "audio/ogg", size: 64 }).ok, mp3: v({ name: "d.mp3", type: "audio/mpeg", size: 64 }).ok, emptyMimeWav: v({ name: "e.wav", type: "", size: 64 }).ok, emptyMimeMp3: v({ name: "f.mp3", type: "", size: 64 }).ok, badTxt: !v({ name: "notes.txt", type: "text/plain", size: 64 }).ok, badFlac: !v({ name: "song.flac", type: "audio/flac", size: 64 }).ok, badMime: !v({ name: "fake.mp3", type: "video/mp4", size: 64 }).ok, emptySize: !v({ name: "zero.wav", type: "audio/wav", size: 0 }).ok }; })()');
  // Trigger real invalid file pick through #inputHostAudioFiles to verify UI rejection message
  await S('DOM.setFileInputFiles', { nodeId, files: [resolve(repo, 'scratch/fixtures/notes.txt'), resolve(repo, 'scratch/fixtures/tone.flac')] });
  await sleep(200);
  const rejUi = await evaluate('({ isErr: document.getElementById("hostDropStatus").classList.contains("is-error"), msg: document.getElementById("hostDropStatus").textContent, count: window.__aiuDeck.getState().tracks.length })');
  contrast.push(await evaluate('window.__probe.contrast()'));
  check(G, 'e invalid extensions (.txt, .flac) and bad MIME rejected cleanly with non-blocking message; empty MIME with valid ext accepted',
    Object.values(valCases).every(Boolean) && rejUi.isErr && /Unsupported file/.test(rejUi.msg) && rejUi.count === 3, Object.assign({}, valCases, rejUi));

  // (c) Paste all 4 YouTube URL formats + a Suno URL -> YouTube goes to Playlist, Suno goes to Pending
  const addLink = async (text, artist) => {
    await evaluate('(() => { document.getElementById("inputSunoUrl").value = ' + JSON.stringify(text) + '; document.getElementById("inputArtistName").value = ' + JSON.stringify(artist || '') + '; return true; })()');
    await click('#btnFetchAndSubmit');
    await sleep(200);
  };
  await addLink('https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'Rick');
  await addLink('https://youtu.be/9bZkp7q19f0');
  await addLink('https://www.youtube.com/shorts/aqz-KE-bpKQ');
  await addLink('https://music.youtube.com/watch?v=kJQP7kiw5Fk');
  await addLink('https://suno.com/song/22222222-3333-4444-8555-666666666666', '@SunoTest');
  const afterLinks = await evaluate('(() => { const s = window.__aiuDeck.getState(); return { yt: s.tracks.filter((t) => t.trackType === "youtube" && t.status === "queued").map((t) => t.youtubeId + ":" + t.artist), suno: s.tracks.filter((t) => t.trackType === "suno" && t.status === "queued").map((t) => t.songUuid) }; })()');
  check(G, 'c all 4 YouTube URL variants + Suno URL add directly to Active Playlist in one step',
    afterLinks.yt.length === 4 && afterLinks.yt[0] === 'dQw4w9WgXcQ:Rick' && afterLinks.yt.some((x) => /^9bZkp7q19f0:/.test(x)) && afterLinks.yt.some((x) => /^aqz-KE-bpKQ:/.test(x)) && afterLinks.yt.some((x) => /^kJQP7kiw5Fk:/.test(x)) && afterLinks.suno.length === 1,
    afterLinks);

  // (b2 + d) Play local audio file -> loads into <audio> with loop === false, Suno & YouTube stopped/hidden
  const playByType = async (type) => {
    const ok = await evaluate('(() => { const s = window.__aiuDeck.getState(); const t = s.tracks.find((x) => x.status === "queued" && x.trackType === ' + JSON.stringify(type) + '); if (!t) return false; if (s.preCue && s.preCue.id === t.id) { document.getElementById("btnAdvanceNext").click(); return true; } const btn = document.querySelector("#queueListContainer [data-action=play-now][data-id=\\"" + t.id + "\\"]"); if (btn) { btn.click(); return true; } return false; })()');
    await sleep(350);
    return ok;
  };
  const stageExpr = '(() => { const a = document.getElementById("nativeAudioPlayer"); const yt = document.getElementById("youtubeEmbedFrame"); const ytW = document.getElementById("youtubeWrap"); const su = document.getElementById("sunoEmbedFrame"); const suW = document.getElementById("embedWrap"); return { mode: window.__aiuDeck.player.mode, audioSrc: a.getAttribute("src") || "", audioHidden: a.classList.contains("hidden"), audioLoop: a.loop, audioPaused: a.paused, ytSrc: yt.getAttribute("src") || "", ytHidden: ytW.classList.contains("hidden"), sunoSrc: su.getAttribute("src") || "", sunoHidden: suW.classList.contains("hidden"), extHidden: document.getElementById("npExternalLink").classList.contains("hidden"), extText: document.getElementById("npExternalLink").textContent.trim() }; })()';

  await playByType('file');
  const stFile = await evaluate(stageExpr);
  await shot('host-dropper-' + vp + '-audio');
  check(G, 'b2 local audio loads into <audio> with blob: src, loop === false; Suno & YouTube stopped and hidden',
    stFile.mode === 'native' && /^blob:/.test(stFile.audioSrc) && !stFile.audioHidden && stFile.audioLoop === false && stFile.ytSrc === 'about:blank' && stFile.ytHidden && stFile.sunoSrc === 'about:blank' && stFile.sunoHidden && stFile.extHidden,
    stFile);

  // (d1) Switch Local Audio -> YouTube: <audio> paused/cleared/hidden, YouTube active with enablejsapi=1&loop=0
  await playByType('youtube');
  const stYt = await evaluate(stageExpr);
  await shot('host-dropper-' + vp + '-youtube');
  check(G, 'd1 switch Local Audio → YouTube stops/hides <audio> and Suno; YouTube iframe loads with enablejsapi=1 & loop=0',
    stYt.mode === 'youtube' && stYt.audioSrc === '' && stYt.audioHidden && stYt.audioPaused && /^https:\/\/www\.youtube\.com\/embed\/[A-Za-z0-9_-]{11}\?/.test(stYt.ytSrc) && /enablejsapi=1/.test(stYt.ytSrc) && /loop=0/.test(stYt.ytSrc) && !stYt.ytHidden && stYt.sunoSrc === 'about:blank' && stYt.sunoHidden && !stYt.extHidden && stYt.extText === 'YouTube ↗',
    stYt);

  // Pause on End (Auto-Next OFF) on YouTube ended message -> pauses, does NOT advance
  const npBeforeYtEnd = await evaluate('window.__aiuDeck.getState().nowPlaying.id');
  await evaluate('(() => { window.postMessage(JSON.stringify({ event: "onStateChange", info: 0 }), location.origin); return true; })()');
  await sleep(250);
  const afterYtPause = await evaluate('({ np: window.__aiuDeck.getState().nowPlaying.id, ended: !!window.__aiuDeck.player.embedEnded, reason: window.__aiuDeck.player.endedReason, ytSrc: document.getElementById("youtubeEmbedFrame").getAttribute("src") })');
  check(G, 'd2 Auto-Next OFF: YouTube ENDED (info: 0) pauses without advancing or replaying',
    afterYtPause.np === npBeforeYtEnd && afterYtPause.ended && afterYtPause.reason === 'pause-on-end' && /autoplay=0/.test(afterYtPause.ytSrc), afterYtPause);

  // Auto-Next ON: YouTube ENDED advances to next track
  await click('#btnAutoToggle');
  await playByType('youtube');
  const npBeforeYtAuto = await evaluate('window.__aiuDeck.getState().nowPlaying.id');
  await evaluate('(() => { window.postMessage(JSON.stringify({ event: "onStateChange", info: 0 }), location.origin); return true; })()');
  await sleep(350);
  const npAfterYtAuto = await evaluate('window.__aiuDeck.getState().nowPlaying.id');
  check(G, 'd3 Auto-Next ON: YouTube ENDED (info: 0) advances to the next queued track',
    !!npAfterYtAuto && npAfterYtAuto !== npBeforeYtAuto, { before: npBeforeYtAuto, after: npAfterYtAuto });

  // Switch YouTube -> Suno: YouTube & <audio> stopped/hidden, Suno active
  await playByType('suno');
  const stSuno = await evaluate(stageExpr);
  check(G, 'd4 switch YouTube → Suno stops/hides YouTube and <audio>; Suno iframe active',
    stSuno.mode === 'embed' && stSuno.ytSrc === 'about:blank' && stSuno.ytHidden && stSuno.audioSrc === '' && stSuno.audioHidden && /\/embed\/22222222-/.test(stSuno.sunoSrc) && !stSuno.sunoHidden,
    stSuno);

  // Switch Suno -> Local Audio: Suno stopped/hidden, <audio> active, and <audio> ended advances when Auto-Next ON
  await playByType('file');
  const stFile2 = await evaluate(stageExpr);
  const npBeforeAudioEnd = await evaluate('window.__aiuDeck.getState().nowPlaying.id');
  await evaluate('(() => { document.getElementById("nativeAudioPlayer").dispatchEvent(new Event("ended")); return true; })()');
  await sleep(350);
  const npAfterAudioEnd = await evaluate('window.__aiuDeck.getState().nowPlaying.id');
  check(G, 'd5 switch Suno → Local Audio stops/hides Suno; Auto-Next ON advances on <audio> ended',
    stFile2.mode === 'native' && stFile2.sunoSrc === 'about:blank' && stFile2.sunoHidden && !!npAfterAudioEnd && npAfterAudioEnd !== npBeforeAudioEnd,
    { sunoSrc: stFile2.sunoSrc, before: npBeforeAudioEnd, after: npAfterAudioEnd });

  // ObjectURL revocation on confirmed Reset
  const liveBeforeReset = await evaluate('window.__aiuDeck.liveObjectUrls()');
  await click('#btnReset');
  await click('#btnResetConfirm');
  await sleep(300);
  const liveAfterReset = await evaluate('window.__aiuDeck.liveObjectUrls()');
  check(G, 'f2 confirmed Reset revokes all local file ObjectURLs',
    liveBeforeReset >= 1 && liveAfterReset === 0, { before: liveBeforeReset, after: liveAfterReset });

  // Reload resilience: seed an expired local file track in localStorage and reload -> dropped gracefully, 0 errors
  await evaluate('(() => { localStorage.setItem("aiu_beta_a57_dj_deck_v2", JSON.stringify({ activeTab: "queued", nowPlaying: { id: "trk_dead", songUuid: "file-dead", trackType: "file", title: "Gone" }, preCue: null, tracks: [{ id: "trk_dead", songUuid: "file-dead", trackType: "file", title: "Gone", artist: "Local Audio", status: "queued" }, { id: "trk_yt_keep", songUuid: "yt-dQw4w9WgXcQ", trackType: "youtube", youtubeId: "dQw4w9WgXcQ", title: "Kept YT", artist: "YouTube", status: "queued" }] })); return true; })()');
  await navigate(BASE + 'index.html');
  await sleep(600);
  await installProbes();
  const afterReload = await evaluate('(() => { const s = window.__aiuDeck.getState(); return { np: s.nowPlaying, tracks: s.tracks.map((t) => t.id + ":" + t.trackType) }; })()');
  check(G, 'f3 reload drops expired local file tracks gracefully without crashing while keeping YouTube tracks',
    afterReload.np === null && afterReload.tracks.length === 1 && afterReload.tracks[0] === 'trk_yt_keep:youtube', afterReload);

  const all = contrast.reduce((a, c) => ({ checked: a.checked + c.checked, min: Math.min(a.min, c.min), minAt: c.min < a.min ? c.minAt : a.minAt, failures: a.failures.concat(c.failures) }), { checked: 0, min: 99, minAt: '', failures: [] });
  check(G, 'f4 WCAG AA text contrast on host dropper + status/error states', all.failures.length === 0, { textNodesChecked: all.checked, minRatio: all.min, minAt: all.minAt, failures: all.failures.slice(0, 6) });
  const mine = errors.slice(errBefore);
  check(G, 'a 0 console errors / 0 page errors', mine.length === 0, mine.length ? mine.slice(0, 5) : 'console=0 page=0');
}


// ---------- v5.0 Afterparty Host Deck scenario: Discord paste, 1:1 cover art, runtimes, null-safe swap ----------
async function v5AfterpartyScenario(vp) {
  const G = 'v5-afterparty/' + vp;
  phase = G;
  await viewport(vp);
  await navigate(BASE + '__seed');
  await evaluate('(() => { localStorage.clear(); sessionStorage.clear(); localStorage.setItem("aiu_beta_worker_url", "https://aiu-dj-worker.musicman12091.workers.dev"); localStorage.setItem("aiu_beta_a57_dj_deck_v2", JSON.stringify({ activeTab: "incoming", nowPlaying: null, preCue: null, tracks: [{ id: "old_inc", songUuid: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", title: "Stale Pending", artist: "@Old", status: "incoming", durationSeconds: NaN }, { id: "old_blob", songUuid: "file-old_blob", trackType: "file", title: "Expired Blob", artist: "Local Audio", status: "queued" }] })); return true; })()');
  const errBefore = errors.length;
  const wcBefore = workerCalls.length;
  await navigate(BASE + 'index.html');
  await sleep(600);
  await installProbes();

  const cleanUi = await evaluate('(() => { const html = document.body.innerHTML; return { hasPendingTab: !!document.getElementById("tabPending") || !!document.querySelector("[data-tab=incoming]"), hasCopyGuest: /Copy guest link/i.test(html) || !!document.getElementById("btnCopyGuestLink"), hasSubmitLink: /submit\\.html/i.test(html), hasReadOnly: /Read-only/i.test(document.getElementById("syncChip").textContent), syncChip: document.getElementById("syncChip").textContent.trim(), playlistVisible: window.__probe.visible(document.getElementById("queueListContainer")), migratedTracks: window.__aiuDeck.getState().tracks.length }; })()');
  check(G, 'b 0 Pending UI, 0 Copy guest link / submit.html, 0 Read-only lockouts, Active Playlist always visible, v4.x stale incoming & expired blob dropped',
    !cleanUi.hasPendingTab && !cleanUi.hasCopyGuest && !cleanUi.hasSubmitLink && !cleanUi.hasReadOnly && cleanUi.playlistVisible && cleanUi.migratedTracks === 0,
    cleanUi);

  const discordChat = [
    '[10:42 PM] @DJ_Mlord: yo check these bangers!! https://suno.com/song/33333333-4444-4555-8666-777777777777',
    '[10:42 PM] @Guest2: oops pasted twice https://suno.com/song/33333333-4444-4555-8666-777777777777 and also https://youtu.be/dQw4w9WgXcQ!',
    '[10:43 PM] @Guest3: slow link https://suno.com/s/hangTimeout99 (test timeout)'
  ].join('\n');
  await evaluate('document.getElementById("inputSunoUrl").value = ' + JSON.stringify(discordChat) + '; true');
  await click('#btnFetchAndSubmit');
  await until('window.__aiuDeck.getState().tracks.some((t) => t.status === "failed")', 10500);

  const { root } = await S('DOM.getDocument', { depth: 0 });
  const { nodeId } = await S('DOM.querySelector', { nodeId: root.nodeId, selector: '#inputHostAudioFiles' });
  await S('DOM.setFileInputFiles', { nodeId, files: [resolve(repo, 'scratch/fixtures/tone.mp3')] });
  await sleep(600);

  await evaluate('document.getElementById("inputSunoUrl").value = "https://suno.com/song/33333333-4444-4555-8666-777777777777"; true');
  await click('#btnFetchAndSubmit');
  await sleep(250);
  const dupStatus = await evaluate('document.getElementById("statusText").textContent');

  const afterPaste = await evaluate('(() => { const s = window.__aiuDeck.getState(); const covers = [...document.querySelectorAll(".cover-art")].map((el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); const img = el.querySelector("img"); return { w: Math.round(r.width), h: Math.round(r.height), shrink: cs.flexShrink, src: img ? img.getAttribute("src") : null, fit: img ? getComputedStyle(img).objectFit : "fallback" }; }); const runtimes = [document.getElementById("npRuntime").textContent.trim(), document.getElementById("preCueRuntime").textContent.trim(), ...[...document.querySelectorAll(".track-runtime")].map((e) => e.textContent.trim())]; return { queuedCount: s.tracks.filter((t) => t.status === "queued").length, failedCount: s.tracks.filter((t) => t.status === "failed").length, totalRuntime: document.getElementById("playlistTotalRuntime").textContent.trim(), runtimes, hasNaN: runtimes.some((r) => /NaN/i.test(r)) || /NaN/i.test(document.getElementById("playlistTotalRuntime").textContent), covers, shortCoverBad: covers.some((c) => c.src && /image_short-/i.test(c.src)), hasSunoCover: covers.some((c) => c.src && c.src.includes("cdn2.suno.ai/image_33333333-")), hasYtCover: covers.some((c) => c.src && c.src.includes("i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg")), allSquare: covers.length >= 3 && covers.every((c) => c.w > 0 && c.w === c.h && c.shrink === "0") }; })()');
  check(G, 'c noisy Discord paste (deduped) + .mp3 drop adds directly to Active Playlist; 1:1 cover art (no shortId image), M:SS & M:SS+ runtimes (0 NaN), /resolve timeout survived, duplicate warned',
    afterPaste.queuedCount === 3 && afterPaste.failedCount === 1 && !afterPaste.hasNaN && /\d+:\d{2}\+/.test(afterPaste.totalRuntime) &&
    afterPaste.allSquare && !afterPaste.shortCoverBad && afterPaste.hasSunoCover && afterPaste.hasYtCover && /Already/i.test(dupStatus),
    Object.assign({}, afterPaste, { dupStatus }));

  await evaluate('document.getElementById("inputSunoUrl").value = "https://suno.com/song/44444444-5555-4666-8777-888888888888"; true');
  await click('#btnFetchAndSubmit');
  await sleep(300);
  await S('DOM.setFileInputFiles', { nodeId, files: [resolve(repo, 'scratch/fixtures/tone.mp3')] });
  await sleep(300);
  // Start playing the first local .mp3 right before d1/d2/d3 so it is actively playing (paused === false) during all 3 swaps
  await evaluate('(() => { const s = window.__aiuDeck.getState(); const mp3 = s.tracks.find((t) => t.status === "queued" && t.trackType === "file"); const btn = mp3 && [...document.querySelectorAll("#queueListContainer [data-action=play-now]")].find((b) => b.dataset.id === mp3.id); if (btn) btn.click(); window.__audioRefBefore = document.getElementById("nativeAudioPlayer"); return true; })()');
  await until('!document.getElementById("nativeAudioPlayer").paused', 1500);

  const d1 = await evaluate('(() => { const s = window.__aiuDeck.getState(); s.preCue = null; const yt = s.tracks.find((t) => t.status === "queued" && t.trackType === "youtube"); const ok = window.__aiuDeck.swapToUpNext(yt.id); const rem = window.AiuSlots.remainingPlaylist(s); const a = document.getElementById("nativeAudioPlayer"); return { ok, preCueId: s.preCue && s.preCue.id, preCueSource: s.preCue && s.preCue.source, hasNullInTracks: s.tracks.some((t) => !t) || rem.some((t) => !t), ytStillInPlaylist: rem.some((t) => t.id === yt.id), preCueFrameSrc: document.getElementById("sunoPreCueFrame").getAttribute("src"), sameAudioNode: a === window.__audioRefBefore, audioPaused: a.paused }; })()');
  check(G, 'd1 Swap to Up Next when preCue is null promotes YouTube without inserting null, keeps Suno Pre-cue iframe blank, preserves active audio DOM + playing state',
    d1.ok && d1.preCueSource === 'youtube' && !d1.hasNullInTracks && !d1.ytStillInPlaylist && d1.preCueFrameSrc === 'about:blank' && d1.sameAudioNode && !d1.audioPaused,
    d1);

  const d2 = await evaluate('(() => { const s = window.__aiuDeck.getState(); const oldCueId = s.preCue && s.preCue.id; const mp3 = window.AiuSlots.remainingPlaylist(s).find((t) => t.trackType === "file"); const btn = [...document.querySelectorAll("#queueListContainer [data-action=swap-up-next]")].find((b) => b.dataset.id === mp3.id); if (btn) btn.click(); const rem = window.AiuSlots.remainingPlaylist(s); const a = document.getElementById("nativeAudioPlayer"); return { newCueId: s.preCue && s.preCue.id, newCueSource: s.preCue && s.preCue.source, displacedAtZero: rem.length > 0 && rem[0].id === oldCueId, preCueFrameSrc: document.getElementById("sunoPreCueFrame").getAttribute("src"), sameAudioNode: a === window.__audioRefBefore, audioPaused: a.paused }; })()');
  check(G, 'd2 1-click Swap local .mp3 into populated Up Next moves displaced YouTube to playlist[0], keeps Suno Pre-cue iframe blank, zero playback interruption',
    d2.newCueSource === 'file' && d2.displacedAtZero && d2.preCueFrameSrc === 'about:blank' && d2.sameAudioNode && !d2.audioPaused,
    d2);

  const d3 = await evaluate('(() => { const s = window.__aiuDeck.getState(); const oldCueId = s.preCue && s.preCue.id; const suno = window.AiuSlots.remainingPlaylist(s).find((t) => t.trackType === "suno"); const btn = [...document.querySelectorAll("#queueListContainer [data-action=swap-up-next]")].find((b) => b.dataset.id === suno.id); if (btn) btn.click(); const rem = window.AiuSlots.remainingPlaylist(s); const a = document.getElementById("nativeAudioPlayer"); return { newCueSource: s.preCue && s.preCue.source, displacedAtZero: rem.length > 0 && rem[0].id === oldCueId, preCueFrameSrc: document.getElementById("sunoPreCueFrame").getAttribute("src"), sameAudioNode: a === window.__audioRefBefore, audioPaused: a.paused }; })()');
  check(G, 'd3 1-click Swap Suno UUID into Up Next loads Suno Pre-cue iframe with embed URL, displaces previous cue to #1, zero playback interruption',
    d3.newCueSource === 'suno' && d3.displacedAtZero && /^https:\/\/suno\.com\/embed\/[0-9a-f-]+$/.test(d3.preCueFrameSrc) && d3.sameAudioNode && !d3.audioPaused,
    d3);

  const kvV5 = workerCalls.slice(wcBefore).filter((c) => /\/(queue|inbox|inbox\/ack|reset)(\?|$)/.test(c.url));
  const mine = errors.slice(errBefore);
  check(G, 'a 0 console/page errors and 0 KV queue/inbox/reset calls in v5AfterpartyScenario',
    mine.length === 0 && kvV5.length === 0,
    { errors: mine.slice(0, 5), kvCalls: kvV5.length });
}

// ---------- submit.html scenario ----------
async function submitScenario(vp) {
  const G = 'submit/' + vp;
  phase = G;
  await viewport(vp);
  await navigate(BASE + '__seed');
  await evaluate('localStorage.clear(); true');
  mockMode.submit = 'ok';
  const errBefore = errors.length;
  const posts = () => workerCalls.filter((c) => c.method === 'POST' && c.phase === G).length;
  await navigate(BASE + 'submit.html');
  await sleep(600);
  await installProbes();
  const contrast = [await evaluate('window.__probe.contrast()')];
  const hits = await evaluate('window.__probe.tagScan()');
  check(G, 'b no visible aiu/aui/"AI: Underground"', hits.length === 0, hits.length ? hits : 'title="' + (await evaluate('document.title')) + '"');

  // (b) nothing on the page leads back to the deck
  const routes = await evaluate('(() => { const here = new URL(".", location.href).href; const bad = []; for (const el of document.querySelectorAll("[href],[src],[action],[formaction],[data-href]")) { for (const a of ["href", "src", "action", "formaction", "data-href"]) { const v = el.getAttribute(a); if (v == null) continue; let u; try { u = new URL(v, location.href); } catch (e) { continue; } if (/index\\.html$/i.test(u.pathname) || u.href === here || u.href === location.origin + "/" || v === "./" || v === "/" || v === ".") bad.push(el.tagName + " " + a + "=" + v); } } return { bad, manifest: !!document.querySelector("link[rel=manifest]"), refresh: !!document.querySelector("meta[http-equiv=refresh i]"), anchors: document.querySelectorAll("a[href]").length, backLink: !!document.getElementById("linkBackToDeck") }; })()');
  check(G, 'e0 no route to index.html / ./ / deck (links, manifest, refresh, back link)',
    routes.bad.length === 0 && !routes.manifest && !routes.refresh && !routes.backLink, routes);

  // (c) no developer wording anywhere a guest can see or hear
  const jargonExpr = '(() => { const re = /json|payload|backend|endpoint|SUBMISSION_ENDPOINT/i; const hits = []; if (re.test(document.body.innerText)) hits.push("text: " + document.body.innerText.match(re)[0]); for (const el of document.querySelectorAll("*")) { for (const a of ["title", "aria-label", "placeholder", "alt", "aria-description", "value"]) { const v = el.getAttribute(a); if (v && re.test(v)) hits.push(a + ": " + v.slice(0, 60)); } } if (re.test(document.title)) hits.push("title"); return hits; })()';
  let jargon = await evaluate(jargonExpr);
  check(G, 'e1 no visible JSON / payload / backend / SUBMISSION_ENDPOINT (idle)', jargon.length === 0, jargon.length ? jargon : 'none');

  const state = '(() => { const i = document.getElementById("upLinkInfo"); const s = document.getElementById("upSend"); return { info: i.className, msg: i.textContent, send: !s.disabled }; })()';
  const setUrl = (u) => evaluate('(() => { const el = document.getElementById("upUrl"); el.value = ' + JSON.stringify(u) + '; el.dispatchEvent(new Event("input", { bubbles: true })); return ' + state + '; })()');
  const suno = ['https://suno.com/song/3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b', 'suno.com/s/AbCd1234', 'https://suno.com/embed/3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b'];
  const sOut = [];
  for (const u of suno) { const r = await setUrl(u); sOut.push(r.info === 'theme-ok' && r.send); }
  check(G, 'e2 Suno song links (3/3) enable Send to DJ', sOut.every(Boolean), sOut.filter(Boolean).length + '/' + sOut.length);
  const yt = ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'https://youtu.be/dQw4w9WgXcQ', 'https://m.youtube.com/shorts/dQw4w9WgXcQ', 'https://music.youtube.com/watch?v=dQw4w9WgXcQ&si=x'];
  const yOut = [];
  for (const u of yt) { const r = await setUrl(u); yOut.push(!r.send && r.msg === 'YouTube links coming soon — paste a Suno link for now.'); }
  contrast.push(await evaluate('window.__probe.contrast()'));
  check(G, 'e3 YouTube links (4/4) say "coming soon" and keep Send disabled (Worker is Suno-only)', yOut.every(Boolean), yOut.filter(Boolean).length + '/' + yOut.length);
  const invalid = ['https://evil.example/song/3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b', 'javascript:alert(1)', 'https://suno.com/playlist/abc', 'https://suno.com/song/not-a-uuid', 'ftp://example.com/x', 'https://suno.com.evil.example/song/3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b'];
  const iOut = [];
  for (const u of invalid) { const r = await setUrl(u); iOut.push(r.info === 'theme-err' && !r.send && !/json|payload|backend/i.test(r.msg)); }
  contrast.push(await evaluate('window.__probe.contrast()'));
  check(G, 'e4 rejects foreign / playlist / malformed links (6/6) in plain words', iOut.every(Boolean), iOut.filter(Boolean).length + '/' + iOut.length);
  await setUrl('');

  // Real files: local preview only, labelled "coming soon", never sendable
  const { root } = await S('DOM.getDocument', { depth: 0 });
  const { nodeId } = await S('DOM.querySelector', { nodeId: root.nodeId, selector: '#upFile' });
  const pick = async (name) => {
    await S('DOM.setFileInputFiles', { nodeId, files: [resolve(repo, 'scratch/fixtures/' + name)] });
    await sleep(250);
    return evaluate('(() => { const a = document.getElementById("upPreview"); return { info: document.getElementById("upFileInfo").className, src: a.getAttribute("src") || "", paused: a.paused, loop: a.loop, live: window.__submitPage.liveObjectUrls, send: !document.getElementById("upSend").disabled, soon: document.getElementById("upFileNote").textContent.trim(), soonVisible: window.__probe.visible(document.getElementById("upFileNote")) }; })()');
  };
  const fileOut = {};
  let prevSrc = '';
  let revokedOnReplace = true;
  let soon = null;
  for (const f of ['tone.wav', 'tone.ogg', 'tone.mp3']) {
    if (!existsSync(resolve(repo, 'scratch/fixtures/' + f))) { fileOut[f] = 'fixture missing'; continue; }
    const r = await pick(f);
    soon = r;
    fileOut[f] = r.info !== 'theme-err' && /^blob:/.test(r.src) && r.paused && !r.loop && r.live === 1 && !r.send ? 'preview' : 'FAIL ' + JSON.stringify(r);
    if (prevSrc) {
      phase = G + '/probe-revoked-fetch';
      const gone = await evaluate('fetch(' + JSON.stringify(prevSrc) + ').then(() => false, () => true)');
      revokedOnReplace = revokedOnReplace && gone;
      await sleep(50);
      phase = G;
    }
    prevSrc = r.src;
  }
  const withLink = await setUrl(suno[0]);
  contrast.push(await evaluate('window.__probe.contrast()'));
  await evaluate('document.getElementById("submitForm").scrollIntoView({ block: "start" })');
  await shot('submit-' + vp + '-file-soon');
  check(G, 'e5 .wav/.ogg/.mp3 preview locally (no autoplay/loop); Send stays disabled, even with a Suno link added',
    Object.values(fileOut).every((v) => v === 'preview') && !withLink.send, Object.assign({}, fileOut, { sendWithLinkAndFile: withLink.send }));
  check(G, 'e6 file option labelled "Audio file uploads coming soon — paste a Suno link for now."',
    soon && soon.soonVisible && soon.soon === 'Audio file uploads coming soon — paste a Suno link for now.', soon && soon.soon);
  check(G, 'e7 previous preview URL revoked on replacement (1 live object URL max)', revokedOnReplace && prevSrc !== '', { revokedOnReplace });

  // Forced clicks on a disabled Send (file / YouTube) never reach the Worker
  const forced = await evaluate('(async () => { const btn = document.getElementById("upSend"); const out = {}; btn.disabled = false; btn.click(); await new Promise((r) => setTimeout(r, 150)); out.file = document.getElementById("upStatus").textContent; document.getElementById("upFile").value = ""; document.getElementById("upFile").dispatchEvent(new Event("change")); const u = document.getElementById("upUrl"); u.value = "https://youtu.be/dQw4w9WgXcQ"; u.dispatchEvent(new Event("input")); btn.disabled = false; btn.click(); await new Promise((r) => setTimeout(r, 150)); out.youtube = document.getElementById("upStatus").textContent; out.liveAfterRemove = window.__submitPage.liveObjectUrls; return out; })()');
  check(G, 'e8 forced Send with a file or a YouTube link sends nothing (0 POSTs, no 400/415) and explains plainly',
    posts() === 0 && /Audio file uploads coming soon/.test(forced.file) && /YouTube links coming soon/.test(forced.youtube) && forced.liveAfterRemove === 0, Object.assign({ posts: posts() }, forced));

  // Bad files and MIME / size guards
  const bad = {};
  for (const f of ['notes.txt', 'tone.flac']) { const r = await pick(f); bad[f] = r.info === 'theme-err' && r.src === '' && r.live === 0 && !r.send; }
  const mimeCases = await evaluate('(() => { const put = (name, type, size) => { const dt = new DataTransfer(); dt.items.add(new File([new Uint8Array(size === undefined ? 64 : size)], name, { type })); const el = document.getElementById("upFile"); el.files = dt.files; el.dispatchEvent(new Event("change", { bubbles: true })); const i = document.getElementById("upFileInfo"); return { ok: i.className !== "theme-err", msg: i.textContent }; };' +
    'const r = {}; r.wav = put("a.wav", "audio/wav").ok; r.xwav = put("b.wav", "audio/x-wav").ok; r.ogg = put("c.ogg", "audio/ogg").ok; r.mpeg = put("d.mp3", "audio/mpeg").ok;' +
    'r.rejectMp3AsVideo = !put("e.mp3", "video/mp4").ok; r.rejectWavNoMime = !put("f.wav", "").ok; r.rejectExeAsAudio = !put("g.exe", "audio/mpeg").ok; r.rejectEmpty = !put("i.mp3", "audio/mpeg", 0).ok;' +
    'const big = put("big.mp3", "audio/mpeg", 26 * 1024 * 1024); r.warnOver25MB = big.ok && /Large file/.test(big.msg);' +
    'const v = window.__submitPage.validateFile({ name: "huge.wav", type: "audio/wav", size: 250 * 1024 * 1024 }); r.rejectOver200MB = !v.ok && /limit/.test(v.error); return r; })()');
  check(G, 'e9 rejects .txt/.flac picks; MIME variants + mismatches + size guards', Object.values(bad).every(Boolean) && Object.values(mimeCases).every(Boolean), Object.assign({}, bad, mimeCases));
  jargon = await evaluate(jargonExpr);
  check(G, 'e10 no visible JSON / payload / backend after file + error states', jargon.length === 0, jargon.length ? jargon : 'none');

  // Clear empties the form and releases the preview
  await S('DOM.setFileInputFiles', { nodeId, files: [resolve(repo, 'scratch/fixtures/tone.wav')] });
  await sleep(150);
  await setUrl(suno[0]);
  await click('#upClear');
  const cleared = await evaluate('({ url: document.getElementById("upUrl").value, file: document.getElementById("upFile").files.length, live: window.__submitPage.liveObjectUrls, send: !document.getElementById("upSend").disabled, draft: localStorage.getItem("aiu_beta_submit_draft_v1") })');
  check(G, 'e11 Clear empties link, file and preview; Send disabled again', cleared.url === '' && cleared.file === 0 && cleared.live === 0 && !cleared.send && cleared.draft === null, cleared);

  // Button colours: explicit, never opacity-dimmed (pointer moved off so no hover state)
  await S('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
  await sleep(80);
  const styles = await evaluate('(() => { const s = document.getElementById("upSend"); const c = document.getElementById("upClear"); const pick = (el) => { const cs = getComputedStyle(el); return { bg: cs.backgroundColor, color: cs.color, border: cs.borderTopColor, opacity: cs.opacity }; }; const off = pick(s); s.disabled = false; const on = pick(s); s.disabled = true; let focus = ""; for (const sh of document.styleSheets) { try { for (const r of sh.cssRules) if (r.selectorText === ".btn-send:focus-visible") focus = r.style.outline; } catch (e) {} } return { on, off, clear: pick(c), focus }; })()');
  const rgb = (c) => (c.match(/\d+/g) || []).slice(0, 3).map(Number);
  const offRatio = ratio(rgb(styles.off.color), rgb(styles.off.bg));
  check(G, 'e12 Send #A8172F/#FFFFFF (>= 6.1:1) + gold #F5C451 border/focus; disabled muted maroon #D4C2B8 (opacity 1); Clear dark maroon + #3B82F6 outline',
    styles.on.bg === 'rgb(168, 23, 47)' && styles.on.color === 'rgb(255, 255, 255)' && styles.on.border === 'rgb(245, 196, 81)' && styles.on.opacity === '1' &&
    styles.off.color === 'rgb(212, 194, 184)' && styles.off.opacity === '1' && offRatio >= 4.5 && /245, 196, 81|#f5c451/i.test(styles.focus) &&
    styles.clear.border === 'rgb(59, 130, 246)' && styles.clear.bg === 'rgb(42, 11, 20)' && styles.clear.opacity === '1',
    Object.assign({ disabledContrast: offRatio.toFixed(2) + ':1' }, styles));

  // (d) mocked live send: POST {worker}/submit, JSON, no host key
  await evaluate('(() => { const n = document.getElementById("inName"); n.value = "Sam"; const p = document.getElementById("inPin"); p.value = "1234"; return true; })()');
  await setUrl(suno[0]);
  await evaluate('(() => { const n = document.getElementById("upNote"); n.value = "Listen for the bridge"; n.dispatchEvent(new Event("input")); return true; })()');
  const before = workerCalls.length;
  await click('#upSend');
  await until('document.getElementById("upStatus").textContent.indexOf("Sent!") === 0', 4000);
  const sent = workerCalls.slice(before).filter((c) => c.method === 'POST');
  const call = sent[0] || {};
  let body = null;
  try { body = JSON.parse(call.body || 'null'); } catch (err) { body = null; }
  const okView = await evaluate('({ status: document.getElementById("upStatus").className, title: document.getElementById("upStatus").querySelector("p") && document.getElementById("upStatus").querySelector("p").textContent, all: document.getElementById("upStatus").textContent, mine: document.getElementById("mineList").textContent, mineShown: !document.getElementById("mineBox").classList.contains("hidden"), url: document.getElementById("upUrl").value })');
  const hdr = call.headers || {};
  const ct = Object.keys(hdr).find((k) => k.toLowerCase() === 'content-type');
  const hk = Object.keys(hdr).find((k) => k.toLowerCase() === 'x-aiu-host-key');
  contrast.push(await evaluate('window.__probe.contrast()'));
  await shot('submit-' + vp + '-sent');
  check(G, 'e13 mocked send hits POST https://aiu-dj-worker.musicman12091.workers.dev/submit with JSON {url,name,pin,blurb}, no host key',
    sent.length === 1 && call.url === 'https://aiu-dj-worker.musicman12091.workers.dev/submit' && ct && /application\/json/.test(hdr[ct]) && !hk &&
    body && body.url === suno[0] && body.name === 'Sam' && body.pin === '1234' && body.blurb === 'Listen for the bridge' && Object.keys(body).length === 4,
    { posts: sent.length, url: call.url, contentType: ct && hdr[ct], hostKeyHeader: !!hk, body: body && Object.assign({}, body, { pin: body.pin ? '••••' : body.pin }) });
  check(G, 'e14 success shows "Sent! Your track is in the queue." and lists the song under Your requests',
    okView.title === 'Sent! Your track is in the queue.' && okView.status === 'theme-ok' && okView.mineShown && /Mock Song/.test(okView.mine) && okView.url === '', okView);

  // (d) mocked failures: plain words, no codes or developer terms
  const failView = async (mode) => {
    mockMode.submit = mode;
    phase = G + '/mock-failure';
    await setUrl(suno[1]);
    await sleep(80);
    await click('#upSend');
    await until('document.getElementById("upStatus").className === "theme-err"', 4000);
    return evaluate('({ status: document.getElementById("upStatus").className, text: document.getElementById("upStatus").textContent })');
  };
  const f409 = await failView('fail409');
  const f500 = await failView('fail500');
  const fOdd = await failView('failOdd');
  mockMode.submit = 'ok';
  phase = G;
  const plain = (v) => v.status === 'theme-err' && v.text.length > 10 && !/json|payload|backend|endpoint|\b[45]\d\d\b|\{|error|undefined|null/i.test(v.text);
  contrast.push(await evaluate('window.__probe.contrast()'));
  check(G, 'e15 mocked failures (409 duplicate, 500 non-JSON, unknown error) show plain error text',
    plain(f409) && /already waiting/.test(f409.text) && plain(f500) && plain(fOdd), { dup: f409.text, server: f500.text, unknown: fOdd.text });
  jargon = await evaluate(jargonExpr);
  check(G, 'e16 no visible JSON / payload / backend after send + failures', jargon.length === 0, jargon.length ? jargon : 'none');

  // Unload releases a preview URL
  await S('DOM.setFileInputFiles', { nodeId, files: [resolve(repo, 'scratch/fixtures/tone.wav')] });
  await sleep(200);
  phase = G + '/probe-revoked-fetch';
  const unload = await evaluate('(async () => { const src = document.getElementById("upPreview").getAttribute("src"); window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false })); const gone = await fetch(src).then(() => false, () => true); return { had: /^blob:/.test(src), live: window.__submitPage.liveObjectUrls, revoked: gone }; })()');
  await sleep(50);
  phase = G;
  check(G, 'e17 pagehide/unload revokes the preview object URL', unload.had && unload.live === 0 && unload.revoked, unload);

  const all = contrast.reduce((a, c) => ({ checked: a.checked + c.checked, min: Math.min(a.min, c.min), minAt: c.min < a.min ? c.minAt : a.minAt, failures: a.failures.concat(c.failures) }), { checked: 0, min: 99, minAt: '', failures: [] });
  check(G, 'f WCAG AA text contrast across idle, coming-soon, error, file, sent and failure states', all.failures.length === 0, { textNodesChecked: all.checked, minRatio: all.min, minAt: all.minAt, failures: all.failures.slice(0, 6) });
  // Expected, test-made noise listed separately: the test's own fetch() of a revoked blob: URL, and
  // Chrome's network log line for each deliberately failing mocked /submit (409, 500, 400).
  const probeOnly = errors.slice(errBefore).filter((e) => (/probe-revoked-fetch$/.test(e.phase) && /blob:/.test(e.text)) ||
    (/mock-failure$/.test(e.phase) && e.kind === 'log.network' && /status of (409|500|400) .*workers\.dev\/submit$/.test(e.text)));
  const mine = errors.slice(errBefore).filter((e) => probeOnly.indexOf(e) === -1);
  check(G, 'a 0 console errors / 0 page errors', mine.length === 0, mine.length ? mine.slice(0, 5) : 'console=0 page=0 (expected test-made lines: ' + probeOnly.length + ' = revoked-blob probes + 3 mocked-failure network logs)');
}


// ---------- v5.1 Forged Obsidian & Kintsugi Gold + Chat-Share + Setlist/Suno Bridge + Stage Focus ----------
async function v51KintsugiScenario(vp) {
  const G = 'v51-kintsugi/' + vp;
  phase = G;
  if (vp === 'mobile') {
    await S('Emulation.setDeviceMetricsOverride', { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true });
  } else {
    await S('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
  }
  const errBefore = errors.length;
  await navigate(BASE + 'index.html');
  await evaluate('localStorage.clear(); true');
  await navigate(BASE + 'index.html');
  await sleep(600);
  await installProbes();

  // (1) Verify CSS texture loads (HTTP 200, relative ./assets/obsidian-bg.webp), zero backdrop-filter, pointer-events:none on decorative SVGs
  const visualAudit = await evaluate(`(async () => {
    const bodyStyle = getComputedStyle(document.body);
    const hdrStyle = getComputedStyle(document.querySelector('header'));
    const bgImg = bodyStyle.backgroundImage || '';
    const texRes = await fetch('./assets/obsidian-bg.webp');
    const svgs = [...document.querySelectorAll('svg.kintsugi-corner')];
    const svgBad = svgs.filter((s) => getComputedStyle(s).pointerEvents !== 'none' || s.getAttribute('aria-hidden') !== 'true');
    const copyIdleDisabled = document.getElementById('btnCopyChatLink').disabled;
    const swText = await (await fetch('./sw.js')).text();
    const badSub = (s) => s.includes('"/assets/') || s.includes("'/assets/") || s.includes('(/assets/'); const hasLeadingAssets = badSub(swText) || badSub(document.documentElement.innerHTML);
    return {
      bgHasObsidian: bgImg.includes('obsidian-bg.webp'),
      texStatus: texRes.status,
      texType: texRes.headers.get('content-type') || '',
      hdrBackdrop: hdrStyle.backdropFilter || hdrStyle.webkitBackdropFilter || 'none',
      svgCount: svgs.length,
      svgBadCount: svgBad.length,
      copyIdleDisabled,
      swHasV6: swText.includes('aiu-beta-deck-shell-v8'),
      swHasTex: swText.includes('./assets/obsidian-bg.webp'),
      hasLeadingAssets
    };
  })()`);
  check(G, 'v1 obsidian texture 200 OK, zero backdrop-filter, pointer-events:none on all kintsugi SVGs, sw v8, 0 leading /assets/',
    visualAudit.bgHasObsidian && visualAudit.texStatus === 200 && visualAudit.hdrBackdrop === 'none' &&
    visualAudit.svgCount === 8 && visualAudit.svgBadCount === 0 && visualAudit.copyIdleDisabled === true &&
    visualAudit.swHasV6 && visualAudit.swHasTex && !visualAudit.hasLeadingAssets, visualAudit);

  // (2) Test SEND TO SUNO PLAYLIST empty guard when 0 played tracks
  await evaluate('document.getElementById("historyDrawer").open = true; true');
  await click('#tabPlayed');
  await sleep(150);
  await click('#btnSendSunoPlaylist');
  await sleep(150);
  const emptyGuardToast = await evaluate('document.getElementById("deckToast").textContent.trim()');
  check(G, 'v2 SEND TO SUNO PLAYLIST empty guard shows exact toast',
    emptyGuardToast === 'No played Suno tracks to export yet', { toast: emptyGuardToast });
  const bridgeEmpty = await evaluate('({ copyAll: document.getElementById("btnCopyAllPlayed").disabled, requeue: document.getElementById("btnRequeueAllPlayed").disabled, writes: window.__aiuDeck.persistWrites() })');
  check(G, 'v2b PLAYED Bridge empty guards: Copy All Links + Re-queue All disabled with 0 played',
    bridgeEmpty.copyAll === true && bridgeEmpty.requeue === true, bridgeEmpty);
  // EXPORT SETLIST disabled while played.length === 0 (fresh deck)
  const expEmpty = `(async () => {
    const b = document.getElementById('btnExportSetlist');
    const played = window.__aiuDeck.getState().tracks.filter((t) => t.status === 'played').length;
    b.dataset.lastCopied = '';
    b.click();
    await new Promise((r) => setTimeout(r, 60));
    return { played, disabled: b.disabled, lastCopied: b.dataset.lastCopied || '', text: b.textContent.trim(), cursor: getComputedStyle(b).cursor };
  })()`;
  const expIdle = await evaluate(expEmpty);
  check(G, 'e1 EXPORT SETLIST disabled when played.length === 0 and cannot export',
    expIdle.played === 0 && expIdle.disabled === true && expIdle.lastCopied === '' && expIdle.text !== 'COPIED ✓', expIdle);
  mkdirSync(resolve(repo, 'scratch/after-v51'), { recursive: true });
  await evaluate('document.getElementById("btnExportSetlist").scrollIntoView({ block: "center" }); true');
  await sleep(60);
  const expShot = await S('Page.captureScreenshot', { format: 'png' });
  writeFileSync(resolve(repo, 'scratch/after-v51/after-' + vp + '-export-disabled.png'), Buffer.from(expShot.data, 'base64'));
  await evaluate('document.getElementById("historyDrawer").open = false; true');

  // (3) Seed Suno track + Local .mp3 track so we can test COPY CHAT LINK, PLAYED export/Suno bridge, and STAGE OVERLAY with live <audio>
  const sunoUuid = '33333333-4444-4555-8666-777777777777';
  await evaluate(`(() => {
    const inp = document.getElementById('inputSunoUrl');
    inp.value = 'https://suno.com/song/${sunoUuid}';
    document.getElementById('addLinkForm').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    return true;
  })()`);
  await sleep(700);
  const docNode = await S('DOM.getDocument', { depth: 1 });
  const fileInput = await S('DOM.querySelector', { nodeId: docNode.root.nodeId, selector: '#inputHostAudioFiles' });
  await S('DOM.setFileInputFiles', { nodeId: fileInput.nodeId, files: [resolve(repo, 'scratch/fixtures/tone.mp3')] });
  await sleep(600);

  // Play first track (Suno)
  await click('#btnAdvanceNext');
  await sleep(400);

  // Test COPY CHAT LINK on Suno track: enabled, sets data-last-copied, flashes COPIED ✓ in 24k gold
  await click('#btnCopyChatLink');
  await sleep(120);
  const copySuno = await evaluate(`(() => {
    const b = document.getElementById('btnCopyChatLink');
    return {
      disabled: b.disabled,
      text: b.textContent.trim(),
      isCopied: b.classList.contains('is-copied'),
      lastCopied: b.dataset.lastCopied || ''
    };
  })()`);
  check(G, 'v3 COPY CHAT LINK enabled on Suno track, copies the canonical https://suno.com/song/<uuid>, flashes COPIED ✓',
    !copySuno.disabled && copySuno.text === 'COPIED ✓' && copySuno.isCopied &&
    copySuno.lastCopied === 'https://suno.com/song/' + sunoUuid, copySuno);

  // Capture AFTER main deck screenshot (with Now Playing + Up Next + Obsidian/Kintsugi styling)
  mkdirSync(resolve(repo, 'scratch/after-v51'), { recursive: true });
  await evaluate('window.scrollTo(0, 0)');
  await sleep(150);
  const mainShot = await S('Page.captureScreenshot', { format: 'png' });
  writeFileSync(resolve(repo, 'scratch/after-v51/after-' + vp + '.png'), Buffer.from(mainShot.data, 'base64'));

  // One track is playing but nothing is played yet: EXPORT SETLIST stays disabled
  const expPlaying = await evaluate('(() => ({ played: window.__aiuDeck.getState().tracks.filter((t) => t.status === "played").length, disabled: document.getElementById("btnExportSetlist").disabled }))()');
  check(G, 'e2 EXPORT SETLIST still disabled while a track plays but none is played',
    expPlaying.played !== 0 || expPlaying.disabled === true, expPlaying);

  // Advance to local .mp3 (moves Suno track into Played!)
  await click('#btnAdvanceNext');
  await sleep(500);
  const expAfterPlayed = await evaluate('(() => ({ played: window.__aiuDeck.getState().tracks.filter((t) => t.status === "played").length, disabled: document.getElementById("btnExportSetlist").disabled }))()');
  check(G, 'e3 EXPORT SETLIST enabled after a track has been played',
    expAfterPlayed.played >= 1 && expAfterPlayed.disabled === false, expAfterPlayed);
  await sleep(500);

  // COPY CHAT LINK on local .mp3: no shareable link, so the button is disabled and copies nothing new
  const copyLocal = await evaluate('(() => { const b = document.getElementById("btnCopyChatLink"); const before = b.dataset.lastCopied || ""; b.click(); return { disabled: b.disabled, before, after: b.dataset.lastCopied || "" }; })()');
  check(G, 'v4 COPY CHAT LINK disabled on local audio (no blob:/file: link ever copied)',
    copyLocal.disabled === true && copyLocal.after === copyLocal.before && !/blob:|file:/.test(copyLocal.after), copyLocal);

  // Reload keeps played history and the enabled state
  await navigate(BASE + 'index.html');
  await sleep(300);
  await installProbes();
  const expReload = await evaluate('(() => ({ played: window.__aiuDeck.getState().tracks.filter((t) => t.status === "played").length, disabled: document.getElementById("btnExportSetlist").disabled }))()');
  check(G, 'e4 EXPORT SETLIST stays enabled after reload with played history',
    expReload.played >= 1 && expReload.disabled === false, expReload);

  // Wait out the 1.5s Suno button cooldown from v2, then test Played Drawer: EXPORT SETLIST + SEND TO SUNO PLAYLIST sync fallback
  await sleep(1600);
  await evaluate('document.getElementById("historyDrawer").open = true; true');
  await click('#tabPlayed');
  await sleep(150);
  const drawerContrast = await evaluate('window.__probe.contrast()');
  await click('#btnExportSetlist');
  await sleep(150);
  const exportRes = await evaluate(`(() => {
    const b = document.getElementById('btnExportSetlist');
    return { text: b.textContent.trim(), isCopied: b.classList.contains('is-copied'), lastCopied: b.dataset.lastCopied || '' };
  })()`);
  check(G, 'v5 EXPORT SETLIST copies Discord setlist + flashes COPIED ✓',
    exportRes.text === 'COPIED ✓' && exportRes.isCopied && exportRes.lastCopied.includes(sunoUuid), exportRes);

  await click('#btnSendSunoPlaylist');
  await sleep(150);
  const fallbackToast = await evaluate('document.getElementById("deckToast").textContent.trim()');
  check(G, 'v6 SEND TO SUNO PLAYLIST without extension shows sync fallback toast',
    fallbackToast === 'Local Suno Bridge extension not detected — setlist copied to clipboard', { toast: fallbackToast });
  await evaluate('document.getElementById("historyDrawer").open = false; true');

  // (4) STAGE FOCUS: Zone B collapses (CSS only), 0 mobile overflow, scoped Esc, live <audio>/Suno DOM identity preserved
  await evaluate('window.__v51AudioRef = document.getElementById("nativeAudioPlayer"); window.__v51SunoRef = document.getElementById("sunoEmbedFrame"); true');
  await click('#btnStageFocus');
  await sleep(300);
  await settle('#rightPlaylistRail');
  const overlayShot = await S('Page.captureScreenshot', { format: 'png' });
  writeFileSync(resolve(repo, 'scratch/after-v51/after-' + vp + '-focus.png'), Buffer.from(overlayShot.data, 'base64'));
  const overlayContrast = await evaluate('window.__probe.contrast()');

  const overlayState = await evaluate(`(() => {
    const on = document.body.classList.contains('stage-focus');
    const b = document.getElementById('rightPlaylistRail');
    const cs = getComputedStyle(b);
    const overflow = document.documentElement.scrollWidth - window.innerWidth;
    const sameAudio = document.getElementById('nativeAudioPlayer') === window.__v51AudioRef;
    const sameSuno = document.getElementById('sunoEmbedFrame') === window.__v51SunoRef;
    return { on, zoneBOpacity: cs.opacity, zoneBPointer: cs.pointerEvents, zoneBInert: b.inert, overflow, sameAudio, sameSuno };
  })()`);
  check(G, 'v7 STAGE FOCUS collapses Zone B (opacity 0, pointer-events none, inert), 0 horizontal overflow, playback DOM identity preserved',
    overlayState.on && overlayState.zoneBOpacity === '0' && overlayState.zoneBPointer === 'none' && overlayState.zoneBInert && overlayState.overflow <= 0 && overlayState.sameAudio && overlayState.sameSuno, overlayState);

  // Scoped Esc: focus inside a text field keeps Stage Focus; Esc outside inputs exits it
  await evaluate('(() => { const i = document.createElement("input"); i.type = "text"; i.id = "__escProbe"; i.style.cssText = "position:fixed;top:0;left:0;z-index:99"; document.body.appendChild(i); i.focus(); return true; })()');
  await S('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(100);
  const stillOverlayWithDrawer = await evaluate('document.body.classList.contains("stage-focus")');
  await evaluate('document.getElementById("__escProbe").remove(); if (document.activeElement) document.activeElement.blur(); true');
  await S('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(300);
  await settle('#rightPlaylistRail');
  const exitedOnCleanEsc = await evaluate('!document.body.classList.contains("stage-focus") && document.getElementById("nativeAudioPlayer") === window.__v51AudioRef && getComputedStyle(document.getElementById("rightPlaylistRail")).opacity === "1"');
  check(G, 'v8 scoped Esc ignores text fields and exits Stage Focus cleanly outside inputs, preserving <audio> DOM',
    stillOverlayWithDrawer && exitedOnCleanEsc, { stillFocusedWhileTyping: stillOverlayWithDrawer, exitedOnCleanEsc });

  // Contrast audit across main, drawer, and overlay states
  const mainContrast = await evaluate('window.__probe.contrast()');
  const allC = [mainContrast, drawerContrast, overlayContrast].reduce(
    (a, c) => ({ checked: a.checked + c.checked, min: Math.min(a.min, c.min), minAt: c.min < a.min ? c.minAt : a.minAt, failures: a.failures.concat(c.failures) }),
    { checked: 0, min: 99, minAt: '', failures: [] }
  );
  check(G, 'v9 WCAG AA >= 4.5:1 across kintsugi main, Played drawer, and Stage Focus',
    allC.failures.length === 0, { textNodesChecked: allC.checked, minRatio: allC.min, minAt: allC.minAt, failures: allC.failures.slice(0, 6) });

  // Clear played (tap twice) disables EXPORT SETLIST again; confirmed Reset + reload stays disabled
  await evaluate('document.getElementById("historyDrawer").open = true; true');
  await click('#tabPlayed');
  await click('#btnClearPlayed');
  await click('#btnClearPlayed');
  await sleep(150);
  const expCleared = await evaluate('(() => ({ played: window.__aiuDeck.getState().tracks.filter((t) => t.status === "played").length, disabled: document.getElementById("btnClearPlayed") && document.getElementById("btnExportSetlist").disabled }))()');
  check(G, 'e5 EXPORT SETLIST disabled again after played history is cleared',
    expCleared.played === 0 && expCleared.disabled === true, expCleared);
  await evaluate('document.getElementById("historyDrawer").open = false; true');
  await click('#btnReset');
  await click('#btnResetConfirm');
  await sleep(150);
  await navigate(BASE + 'index.html');
  await sleep(300);
  const expReset = await evaluate('(() => ({ played: window.__aiuDeck.getState().tracks.filter((t) => t.status === "played").length, disabled: document.getElementById("btnExportSetlist").disabled }))()');
  check(G, 'e6 EXPORT SETLIST disabled after confirmed Reset and reload',
    expReset.played === 0 && expReset.disabled === true, expReset);

  const mine = errors.slice(errBefore);
  check(G, 'a 0 console errors / 0 page errors / 0 404s in v51KintsugiScenario', mine.length === 0, mine.length ? mine.slice(0, 5) : 'console=0 page=0');
}

// ---------- ALPHA v5.1: Obsidian & Kintsugi edge rails over the ZUR stage (ZUR's own page, same origin) ----------
const ALPHA_MIN = 6.1;
const STAGE_BRIGHT = [219, 219, 219]; // brightest ZUR pixel (guardNeon luma cap 0.86) painted behind the zones
// The deck's default stage src: the sibling folder on 127.0.0.1:8765, the absolute fallback on any other port.
const ZUR_FALLBACK = 'https://musicman12091.github.io/aiu-zur-visualizer/';
const ZUR_DEFAULT = PORT === 8765 ? '../aiu-zur-visualizer/' : ZUR_FALLBACK;
const ZUR_STAGE_ORIGIN = PORT === 8765 ? ORIGIN : ZUR_ORIGIN;
const ZUR_ALLOW = 'autoplay; microphone; display-capture; fullscreen; screen-wake-lock';
const HUD_SHIFT = 'matrix(1, 0, 0, 1, 418, 28)'; // translate3d(418px, 28px, 0)
// DECK_ZUR=real (default with DECK_GPU=d3d11) also runs the alpha-zur scenarios against the real sibling ZUR repo.
const ZUR_REAL = (process.env.DECK_ZUR || (GPU_MODE === 'd3d11' ? 'real' : 'stub')).toLowerCase() === 'real';
const alphaDir = resolve(repo, 'scratch/alpha');
mkdirSync(alphaDir, { recursive: true });
async function alphaViewport(vp) {
  if (vp === 'mobile') {
    await S('Emulation.setDeviceMetricsOverride', { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true });
    await S('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  } else {
    await S('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
    await S('Emulation.setTouchEmulationEnabled', { enabled: false });
  }
}
async function alphaShot(name) {
  const r = await S('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(alphaDir, name + '.png'), Buffer.from(r.data, 'base64'));
}
const mergeContrast = (list) => list.reduce((a, c) => ({ checked: a.checked + c.checked, min: Math.min(a.min, c.min), minAt: c.min < a.min ? c.minAt : a.minAt, failures: a.failures.concat(c.failures) }), { checked: 0, min: 99, minAt: '', failures: [] });
const contrastExpr = (stage) => 'window.__probe.contrast(' + ALPHA_MIN + (stage ? ', ' + JSON.stringify(stage) : '') + ')';
const pressKey = async (key, code, vk, text) => {
  await S('Input.dispatchKeyEvent', Object.assign({ type: 'keyDown', key, code, windowsVirtualKeyCode: vk }, text ? { text } : {}));
  await S('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk });
};
// Real pointer input at a viewport point: it lands on whatever is there (a rail, or the stage frame).
async function clickAt(x, y) {
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await S('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
  }
}
// The rails' CSS transitions run on the compositor: the main thread only sees their progress when it
// produces frames, so a computed style read after a plain sleep can still show the first frame. This
// drives frames until the element has no running transition and returns the time that took (-1: never).
const settle = (sel) => evaluate(`(async () => {
  const el = document.querySelector(${JSON.stringify(sel)}); const t0 = performance.now(); let quiet = 0;
  while (performance.now() - t0 < 2500) {
    await new Promise((r) => requestAnimationFrame(r));
    quiet = el.getAnimations().length === 0 ? quiet + 1 : 0;
    if (quiet >= 2) return Math.round(performance.now() - t0);
  }
  return -1;
})()`);
// A click on the stage leaves keyboard focus in the frame; this gives it back to the deck document.
const focusDeck = () => evaluate('(() => { const a = document.activeElement; if (a && a !== document.body && a.blur) a.blur(); window.focus(); return document.activeElement === document.body; })()');
// Zone A nodes whose identity must survive every stage / HUD / focus change (nothing unmounts or reloads).
const setAlphaRefs = () => evaluate(`window.__alphaRefs = { rail: document.getElementById('leftPlayerRail'), suno: document.getElementById('sunoEmbedFrame'), audio: document.getElementById('nativeAudioPlayer'), cueFrame: document.getElementById('sunoPreCueFrame'), cue: document.getElementById('preCueSlot'), queue: document.getElementById('queueListContainer'), hist: document.getElementById('historyListContainer'), add: document.getElementById('addTrackSection'), sunoSrc: document.getElementById('sunoEmbedFrame').getAttribute('src'), stageSrc: document.getElementById('zur-stage-frame').getAttribute('src') }; true`);
// Rails: geometry, skin, pointer-events, fit and clipping.
const RAILS_EXPR = `(() => {
  const q = (s) => document.querySelector(s);
  const box = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), r: Math.round(r.right), b: Math.round(r.bottom) }; };
  const vw = document.documentElement.clientWidth, vh = innerHeight;
  const left = q('#leftPlayerRail'), right = q('#rightPlaylistRail'), frame = q('#zur-stage-frame');
  const cl = getComputedStyle(left), cr = getComputedStyle(right);
  const L = box(left), Rt = box(right);
  const mid = document.elementFromPoint(vw / 2, vh / 2);
  // Controls the Left Player must show without scrolling from 900px up.
  const must = ['#btnStageToggle', '#btnZurHud', '#btnStageFocus', '#btnReset', '#preCueSlot', '#btnAutoToggle', '#btnPauseResume', '#btnAdvanceNext', '#btnCopyChatLink', '#inputSunoUrl', '#btnFetchAndSubmit', '#btnChooseAudio'];
  const player = ['#embedWrap', '#youtubeWrap', '#nativeAudioPlayer'].filter((s) => q(s).getClientRects().length > 0);
  const outOfView = must.concat(player).filter((s) => { const el = q(s); if (!el || !el.getClientRects().length) return true; const b = el.getBoundingClientRect(); return b.left < 0 || b.top < 0 || b.right > vw + 0.5 || b.bottom > vh + 0.5; });
  // Clipping: a control that leaves its rail, or a button whose label does not fit its box.
  const clipped = [];
  for (const rail of [left, right]) {
    const rb = rail.getBoundingClientRect();
    for (const el of rail.querySelectorAll('button, a, input, audio, iframe, h1, h2')) {
      if (!el.getClientRects().length) continue;
      const b = el.getBoundingClientRect();
      const name = el.id || el.getAttribute('data-action') || el.tagName.toLowerCase();
      if (b.left < rb.left - 0.5 || b.right > rb.right + 0.5) clipped.push(name + ' leaves its rail');
      else if (el.tagName === 'BUTTON' && el.scrollWidth > el.clientWidth + 1) clipped.push(name + ' label ' + el.scrollWidth + '>' + el.clientWidth);
    }
  }
  return { vw, vh, left: L, right: Rt, player,
    leftCss: { position: cl.position, maxHeight: cl.maxHeight, transform: cl.transform, pointer: cl.pointerEvents, bg: cl.backgroundColor, seam: cl.borderTopWidth + ' ' + cl.borderTopColor, backdrop: cl.backdropFilter, gap: cl.rowGap, overflowY: left.scrollHeight - left.clientHeight },
    rightCss: { position: cr.position, maxHeight: cr.maxHeight, transform: cr.transform, pointer: cr.pointerEvents, bg: cr.backgroundColor, seam: cr.borderTopWidth + ' ' + cr.borderTopColor, backdrop: cr.backdropFilter, opacity: cr.opacity },
    shellPointer: getComputedStyle(q('#deckMain')).pointerEvents, framePointer: getComputedStyle(frame).pointerEvents,
    centre: mid ? (mid.id || mid.tagName.toLowerCase()) : null,
    overlap: !(L.r <= Rt.x || Rt.r <= L.x || L.b <= Rt.y || Rt.b <= L.y),
    topBar: !!q('body > header, .deck-header'), gridMain: /grid/.test(getComputedStyle(q('#deckMain')).display),
    overflowX: document.documentElement.scrollWidth - vw, outOfView, clipped };
})()`;
function railsOk(vp, g) {
  const seam = '1px rgba(212, 175, 55, 0.24)';
  const common = g.leftCss.bg === 'rgba(8, 9, 13, 0.86)' && g.rightCss.bg === 'rgba(8, 9, 13, 0.78)' && g.leftCss.seam === seam && g.rightCss.seam === seam &&
    g.leftCss.backdrop === 'none' && g.rightCss.backdrop === 'none' && g.leftCss.gap === '8px' &&
    g.shellPointer === 'none' && g.leftCss.pointer === 'auto' && g.rightCss.pointer === 'auto' && g.framePointer === 'auto' &&
    !g.overlap && !g.topBar && !g.gridMain && g.overflowX <= 0 && g.clipped.length === 0;
  if (vp === 'mobile') {
    // Stacked: each rail calc(100vw - 24px) wide, 12px in, the Playlist below the Player.
    return common && g.leftCss.position !== 'fixed' && g.rightCss.position !== 'fixed' && g.left.x === 12 && g.right.x === 12 &&
      g.left.w === g.vw - 24 && g.right.w === g.vw - 24 && g.right.y >= g.left.b;
  }
  return common && g.leftCss.position === 'fixed' && g.rightCss.position === 'fixed' &&
    g.left.x === 12 && g.left.y === 12 && g.left.w === 304 && g.right.r === g.vw - 12 && g.right.y === 12 && g.right.w === 304 &&
    g.leftCss.maxHeight === (g.vh - 24) + 'px' && g.rightCss.maxHeight === (g.vh - 24) + 'px' && g.left.b <= g.vh - 12 && g.right.b <= g.vh - 12 &&
    g.leftCss.overflowY <= 0 && g.outOfView.length === 0 && g.centre === 'zur-stage-frame';
}
const railsLabel = (vp) => vp === 'mobile'
  ? 'rails stack below 900px: each calc(100vw - 24px) wide, 0 overlap, 0 clipping, 0 horizontal overflow; shell pointer-events none, rails auto'
  : 'edge rails: Left Player fixed left 12 / top 12 / 304px, Right Playlist fixed right 12 / top 12 / 304px, max-height calc(100vh - 24px), 8px gaps, smoked obsidian + 1px seam, no top bar / grid; every Left Player control in view without scrolling; shell pointer-events none, rails auto, screen centre hits #zur-stage-frame; 0 overlap, 0 clipping';
// ZUR's HUD as the deck sees it, the Left Player's place, and Zone A DOM identity.
const HUD_EXPR = `(() => {
  const frame = document.getElementById('zur-stage-frame'); const left = document.getElementById('leftPlayerRail');
  let hud = 'x-origin';
  try {
    const d = frame.contentDocument;
    if (d) {
      const p = d.querySelector('.control-hud');
      const r = p ? p.getBoundingClientRect() : null;
      hud = p ? { shown: p.getClientRects().length > 0, hidden: p.classList.contains('is-hidden'), rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)], embed: d.documentElement.dataset.embed || '', profile: d.documentElement.dataset.profile || '' } : 'no-hud';
    }
  } catch (e) { hud = 'x-origin'; }
  const r = left.getBoundingClientRect(); const z = window.__aiuDeck.zur(); const R = window.__alphaRefs;
  const sameDom = !!R && R.rail === left && R.suno === document.getElementById('sunoEmbedFrame') && R.audio === document.getElementById('nativeAudioPlayer') && R.cueFrame === document.getElementById('sunoPreCueFrame') &&
    R.cue === document.getElementById('preCueSlot') && R.add === document.getElementById('addTrackSection') && R.suno.isConnected && R.audio.isConnected && R.suno.getAttribute('src') === R.sunoSrc && frame.getAttribute('src') === R.stageSrc;
  const midX = document.documentElement.clientWidth >= 900 ? Math.round((Math.max(316, Math.round(r.right)) + document.documentElement.clientWidth - 316) / 2) : Math.round(document.documentElement.clientWidth / 2);
  const mid = document.elementFromPoint(midX, innerHeight / 2);
  return { hud, open: z.hudOpen, same: z.sameOrigin, watching: z.watching, bodyOpen: document.body.classList.contains('zur-hud-open'), pressed: document.getElementById('btnZurHud').getAttribute('aria-pressed'),
    transform: getComputedStyle(left).transform, at: [Math.round(r.left), Math.round(r.top)], maxHeight: getComputedStyle(left).maxHeight, sameDom, centre: mid ? (mid.id || mid.tagName.toLowerCase()) : null };
})()`;
// Same-origin stage: ZUR's .control-hud is hidden once on frame load, then followed by a MutationObserver.
// A real click on the stage (>= 900px: the gap between the rails is free) or the ZUR HUD pill opens it, and the
// Left Player moves by translate3d(418px, 28px, 0); closing brings it back. Below 900px nothing shifts.
async function zurHudChecks(G, vp, tag, shotName) {
  const wide = vp !== 'mobile';
  const size = await evaluate('({ w: document.documentElement.clientWidth, h: innerHeight })');
  const cx = wide ? Math.round((734 + size.w - 316) / 2) : Math.round(size.w / 2), cy = Math.round(size.h / 2);
  const hudSeen = (s) => !!s.hud && typeof s.hud === 'object';
  const closed = (s) => hudSeen(s) && !s.hud.shown && s.hud.hidden && !s.open && !s.bodyOpen && s.pressed === 'false' && s.transform === 'none' && s.sameDom === true && (!wide || (s.at[0] === 12 && s.at[1] === 12));
  const opened = (s) => hudSeen(s) && s.hud.shown && !s.hud.hidden && s.open && s.bodyOpen && s.pressed === 'true' && s.sameDom === true &&
    (wide ? s.transform === HUD_SHIFT && s.at[0] === 12 + 418 && s.at[1] === 12 + 28 && s.maxHeight === (size.h - 52) + 'px' : s.transform === 'none');
  // After an input: wait for the deck to see the HUD state, let the Left Player's transition finish, sample.
  const sample = async (open) => {
    const t0 = Date.now();
    const seen = await until('window.__aiuDeck.zur().hudOpen === ' + open, 2500);
    const seenMs = Date.now() - t0;
    const settleMs = await settle('#leftPlayerRail');
    return Object.assign(await evaluate(HUD_EXPR), { seen, seenMs, settleMs });
  };
  const timely = (s) => s.seen && s.seenMs < 1000 && s.settleMs >= 0 && s.settleMs < 1000;
  const boot = await evaluate(HUD_EXPR);
  check(G, tag + '1 same-origin stage: ZUR .control-hud collapsed on frame load (stage boots clean), MutationObserver attached, Left Player at rest',
    boot.same && boot.watching && closed(boot) && boot.hud.embed === '', boot);
  if (wide) {
    await clickAt(cx, cy);
    const o1 = await sample(true);
    if (shotName) await alphaShot(shotName);
    await clickAt(cx, cy);
    const c1 = await sample(false);
    check(G, tag + '2 centre click reaches #zur-stage-frame and toggles ZUR HUD; Left Player shifts by translate3d(418px, 28px, 0) and returns to (0, 0); Zone A DOM identity === true',
      boot.centre === 'zur-stage-frame' && opened(o1) && timely(o1) && o1.centre === 'zur-stage-frame' && closed(c1) && timely(c1), { open: o1, closed: c1 });
  }
  await click('#btnZurHud');
  const o2 = await sample(true);
  if (shotName && !wide) await alphaShot(shotName);
  await click('#btnZurHud');
  const c2 = await sample(false);
  check(G, tag + '3 ZUR HUD pill works ZUR\'s own HUD toggle (' + (wide ? 'Left Player shifts and returns' : 'no shift below 900px') + '); Zone A DOM identity === true',
    opened(o2) && timely(o2) && closed(c2) && timely(c2), { open: o2, closed: c2 });
  await focusDeck();
  await evaluate('window.scrollTo(0, 0); true');
}
const AUDIT_EXPR = `(async () => {
  const nonNone = [];
  for (const el of document.querySelectorAll('*')) {
    const cs = getComputedStyle(el);
    const v = cs.backdropFilter || cs.webkitBackdropFilter || 'none';
    if (v !== 'none') nonNone.push(el.tagName.toLowerCase() + (el.id ? '#' + el.id : ''));
  }
  const urls = new Set();
  const walk = (rules, base) => {
    for (const r of rules) {
      if (r.cssRules) walk(r.cssRules, base);
      const t = r.style ? r.style.cssText : '';
      for (const m of t.matchAll(/url\\(\\s*["']?([^"')]+)["']?\\s*\\)/g)) if (!/^data:/.test(m[1])) urls.add(new URL(m[1], base).href);
    }
  };
  for (const sh of document.styleSheets) { try { walk(sh.cssRules, sh.href || location.href); } catch (e) { /* cross-origin sheet */ } }
  const fetched = [];
  for (const u of urls) { const r = await fetch(u, { cache: 'no-store' }); fetched.push({ url: u.replace(location.origin, ''), status: r.status }); }
  const svgs = [...document.querySelectorAll('svg')];
  const html = getComputedStyle(document.documentElement);
  const body = getComputedStyle(document.body);
  let idb = 'n/a';
  try { idb = indexedDB.databases ? (await indexedDB.databases()).map((d) => d.name).join(',') || 'none' : 'n/a'; } catch (e) { idb = 'error'; }
  return {
    backdropNonNone: nonNone, headerBackdrop: getComputedStyle(document.querySelector('header')).backdropFilter,
    urls: fetched, svgCount: svgs.length,
    svgBad: svgs.filter((s) => getComputedStyle(s).pointerEvents !== 'none' || s.getAttribute('aria-hidden') !== 'true').length,
    htmlBg: html.backgroundColor, bodyBg: body.backgroundColor, bodyImage: body.backgroundImage.slice(0, 120),
    nums: body.fontVariantNumeric, overflow: document.documentElement.scrollWidth - innerWidth, idb
  };
})()`;
const HIT_EXPR = (sel) => `(() => {
  const el = document.querySelector(${JSON.stringify(sel)});
  if (!el) return 'missing';
  el.scrollIntoView({ block: 'center' });
  const r = el.getBoundingClientRect();
  const t = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(r.height / 2, 18));
  return !!t && (t === el || el.contains(t));
})()`;
const ZONE_A_TARGETS = ['#btnStageToggle', '#btnZurHud', '#btnStageFocus', '#btnAdvanceNext', '#btnCopyChatLink', '#embedWrap', '#preCueSlot', '#nativeAudioPlayer', '#inputSunoUrl', '#btnChooseAudio'];
async function zoneAHits() {
  // #nativeAudioPlayer only shows for local files; unhide it for the probe so its stacking is measured too.
  await evaluate('document.getElementById("nativeAudioPlayer").classList.remove("hidden"); true');
  const out = {};
  for (const sel of ZONE_A_TARGETS) out[sel] = await evaluate(HIT_EXPR(sel));
  await evaluate('document.getElementById("nativeAudioPlayer").classList.add("hidden"); window.scrollTo(0, 0); true');
  return out;
}
const COPY_SPY = `(() => {
  window.__copyRec = [];
  try {
    Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: function (t) { window.__copyRec.push(['writeText', String(t)]); return Promise.resolve(); } });
  } catch (e) { window.__copyRec.push(['spy-failed', String(e)]); }
  const ex = document.execCommand.bind(document);
  document.execCommand = function (c) {
    const a = document.activeElement;
    if (c === 'copy') window.__copyRec.push(['execCommand', a && 'value' in a ? a.value : String(getSelection())]);
    return ex.apply(document, arguments);
  };
  return true;
})()`;
const SYNC_COPY = (sel) => `(() => {
  window.__copyRec.length = 0;
  const b = document.querySelector(${JSON.stringify(sel)});
  if (!b) return { missing: true };
  const disabled = b.disabled;
  b.click();
  return { disabled, rec: window.__copyRec.slice(), text: b.textContent.trim(), copied: b.classList.contains('is-copied'), last: b.dataset.lastCopied || '' };
})()`;
const syncCopyOk = (r, url) => r && !r.missing && !r.disabled && /^https?:\/\//.test(url) && r.last === url && r.text === 'COPIED ✓' && r.copied &&
  r.rec.some((x) => x[0] === 'writeText' && x[1] === url) && r.rec.some((x) => x[0] === 'execCommand' && x[1] === url);

async function alphaDeckScenario(vp) {
  const G = 'alpha-deck/' + vp;
  phase = G + '/load';
  await alphaViewport(vp);
  await seed(); // N-1: v5.x deck state + legacy list keys + unrelated keys, written before this build loads
  const seeded = seedState();
  const expectIds = seeded.tracks.filter((t) => t.status !== 'incoming').map((t) => t.id + ':' + t.status);
  const errBefore = errors.length;
  const zurErrBefore = zurFrameErrors.length;
  const zurBefore = zurLoads.length;
  const badBefore = badResponses.length;
  await navigate(BASE + 'index.html');
  await sleep(ZUR_LIVE ? 5000 : 1000);
  await installProbes();
  await setAlphaRefs();
  const contrast = [];
  const bright = [];

  // N-1 state intact (localStorage; the deck keeps nothing in IndexedDB)
  const n1Expr = '(() => { const s = window.__aiuDeck.getState(); return { ids: s.tracks.map((t) => t.id + ":" + t.status), np: s.nowPlaying && s.nowPlaying.id, legacy: ' + JSON.stringify(Object.keys(LEGACY)) + '.map((k) => localStorage.getItem(k)), keep: ' + JSON.stringify(Object.keys(KEEP)) + '.map((k) => localStorage.getItem(k)), auto: window.__aiuDeck.autoNext(), autoKey: localStorage.getItem("aiu_beta_auto_next_v2") }; })()';
  const n1ok = (n) => JSON.stringify(n.ids) === JSON.stringify(expectIds) && n.np === 'trk_seed_0' &&
    n.legacy.every((v, i) => v === LEGACY[Object.keys(LEGACY)[i]]) && n.keep.every((v, i) => v === KEEP[Object.keys(KEEP)[i]]) && n.auto === false && n.autoKey === null;
  const n1 = await evaluate(n1Expr);
  const frames0 = await evaluate('[...document.querySelectorAll("iframe")].map((f) => f.id + "=" + f.getAttribute("src"))');
  check(G, 'n1 N-1 queue / history / legacy keys restored intact; Auto-Next OFF (aiu_beta_auto_next_v2 unset); no autoplay on load',
    n1ok(n1) && frames0.every((s) => !/autoplay=1/.test(s)) && embedLoads.every((e) => !/autoplay=1/.test(e.url) || !e.phase.startsWith(G)), { ids: n1.ids, auto: n1.auto, frames: frames0 });

  // Stage frame + zones + palette
  const stage = await evaluate(`(() => {
    const f = document.getElementById('zur-stage-frame'); const cs = getComputedStyle(f); const r = f.getBoundingClientRect();
    const za = getComputedStyle(document.getElementById('leftPlayerRail'));
    const zb = getComputedStyle(document.getElementById('rightPlaylistRail'));
    let doc = 'x-origin';
    try { const d = f.contentDocument; doc = d ? d.location.href : 'x-origin'; } catch (e) { doc = 'x-origin'; }
    return { src: f.getAttribute('src'), allow: f.getAttribute('allow'), ariaHidden: f.getAttribute('aria-hidden'), doc, position: cs.position, z: cs.zIndex, pointer: cs.pointerEvents,
      rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)], vw: document.documentElement.clientWidth, vh: document.documentElement.clientHeight, visibility: cs.visibility,
      zoneA: { zone: document.getElementById('leftPlayerRail').dataset.zone, z: za.zIndex, bg: za.backgroundColor, seam: za.borderTopColor, seamW: za.borderTopWidth, bevel: /inset/.test(za.boxShadow) },
      zoneB: { zone: document.getElementById('rightPlaylistRail').dataset.zone, z: zb.zIndex, bg: zb.backgroundColor, seam: zb.borderTopColor, seamW: zb.borderTopWidth, bevel: /inset/.test(zb.boxShadow) },
      pillsShown: document.getElementById('zurPills').getClientRects().length + [...document.querySelectorAll('#zurPills *')].filter((e) => e.getClientRects().length).length,
      helpers: typeof window.__aiuDeck.sendZurCommand };
  })()`);
  check(G, 's1 ZUR stage iframe: ZUR\'s own page (no #embed=stage), same origin on 127.0.0.1:8765, allow="' + ZUR_ALLOW + '", fixed inset 0, z-index 0, takes pointer input',
    stage.src === ZUR_DEFAULT && !/embed=stage/.test(stage.src + stage.doc) && (PORT !== 8765 || stage.doc.startsWith(ZUR_LOCAL)) && stage.allow === ZUR_ALLOW && stage.ariaHidden === null &&
    stage.position === 'fixed' && stage.z === '0' && stage.pointer === 'auto' &&
    stage.rect[0] === 0 && stage.rect[1] === 0 && stage.rect[2] === stage.vw && stage.rect[3] === stage.vh && stage.visibility === 'visible' && zurLoads.length > zurBefore,
    Object.assign({}, stage, { zoneA: undefined, zoneB: undefined, zurRequests: zurLoads.length - zurBefore }));
  check(G, 's2 Zone A = Left Player z 20 rgba(8,9,13,0.86) / Zone B = Right Playlist z 15 rgba(8,9,13,0.78), 1px rgba(212,175,55,0.24) Kintsugi seams, inset bevel',
    stage.zoneA.zone === 'A' && stage.zoneB.zone === 'B' && stage.zoneA.z === '20' && stage.zoneA.bg === 'rgba(8, 9, 13, 0.86)' && stage.zoneB.z === '15' && stage.zoneB.bg === 'rgba(8, 9, 13, 0.78)' &&
    stage.zoneA.seam === 'rgba(212, 175, 55, 0.24)' && stage.zoneB.seam === 'rgba(212, 175, 55, 0.24)' && stage.zoneA.seamW === '1px' && stage.zoneB.seamW === '1px' && stage.zoneA.bevel && stage.zoneB.bevel,
    { zoneA: stage.zoneA, zoneB: stage.zoneB });
  check(G, 's2b STAGE / CHILL / CLUB / CHAOS / NEXT LOOK / HOLD pills are not rendered; the zur:command helper stays', stage.pillsShown === 0 && stage.helpers === 'function', { rendered: stage.pillsShown, sendZurCommand: stage.helpers });

  const audit = await evaluate(AUDIT_EXPR);
  check(G, 's3 zero blur (every element backdropFilter === "none"), html/body #050608, tabular-nums, every CSS url() 200, decorative SVGs inert, 0 horizontal overflow',
    audit.backdropNonNone.length === 0 && audit.headerBackdrop === 'none' && audit.htmlBg === 'rgb(5, 6, 8)' && audit.bodyBg === 'rgb(5, 6, 8)' &&
    /tabular-nums/.test(audit.nums) && audit.urls.length > 0 && audit.urls.every((u) => u.status === 200) && audit.svgCount >= 8 && audit.svgBad === 0 && audit.overflow <= 0,
    audit);

  // Edge rails + click-through centre. Measured with the Suno player, then with #nativeAudioPlayer in its place.
  const rails = await evaluate(RAILS_EXPR);
  await evaluate('document.getElementById("embedWrap").classList.add("hidden"); document.getElementById("nativeAudioPlayer").classList.remove("hidden"); true');
  const railsAudio = await evaluate(RAILS_EXPR);
  await evaluate('document.getElementById("embedWrap").classList.remove("hidden"); document.getElementById("nativeAudioPlayer").classList.add("hidden"); true');
  check(G, 'r1 ' + railsLabel(vp), railsOk(vp, rails) && railsOk(vp, railsAudio) && rails.player.join() === '#embedWrap' && railsAudio.player.join() === '#nativeAudioPlayer',
    Object.assign({}, rails, { withNativeAudio: { left: railsAudio.left, overflowY: railsAudio.leftCss.overflowY, outOfView: railsAudio.outOfView, clipped: railsAudio.clipped } }));
  const gpu = await evaluate(`(() => { try { const c = document.createElement('canvas'); const gl = c.getContext('webgl2') || c.getContext('webgl'); if (!gl) return 'no-webgl'; const ext = gl.getExtension('WEBGL_debug_renderer_info'); return String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)); } catch (e) { return 'error: ' + e.message; } })()`);
  check(G, 'g GPU path ' + (GPU_MODE === 'd3d11' ? 'ANGLE Direct3D 11' : 'software (--disable-gpu)'), GPU_MODE === 'd3d11' ? /D3D11/i.test(gpu) : true, { renderer: gpu });

  contrast.push(await evaluate(contrastExpr()));
  bright.push(await evaluate(contrastExpr(STAGE_BRIGHT)));
  await evaluate('window.scrollTo(0, 0); true');
  await sleep(ZUR_LIVE ? 1500 : 100);
  await alphaShot('alpha-' + vp + '-stage');

  // Zone A stays clickable over the stage
  const hitsMain = await zoneAHits();
  check(G, 'z1 Zone A (header pills, Suno embed, #nativeAudioPlayer, Up Next, transport, paste-add bar) receives pointer hits above the stage',
    Object.values(hitsMain).every((v) => v === true), hitsMain);

  // ZUR's native HUD in the same-origin stage frame (stub with ZUR's HUD contract)
  phase = G + '/hud';
  await zurHudChecks(G, vp, 'h', null);

  // zur:command bridge (its pills are hidden, the helper stays): requestId, 250 ms cooldown, targetOrigin = new URL(frame.src).origin
  phase = G + '/zur';
  const pills = await evaluate(`(async () => {
    window.__zurAcks.length = 0;
    const send = window.__aiuDeck.sendZurCommand;
    const before = window.__aiuDeck.zur();
    const first = send('setMode', 'chill');
    const second = send('setMode', 'club'); // inside 250 ms: dropped by the deck, mirroring the ZUR guard
    const mid = window.__aiuDeck.zur();
    await new Promise((r) => setTimeout(r, 320));
    send('nextLook');
    send('hold', true);
    await new Promise((r) => setTimeout(r, 450));
    const after = window.__aiuDeck.zur();
    const out = { acks: window.__zurAcks.map((a) => ({ from: a.from, deckOrigin: a.deckOrigin, type: a.data && a.data.type, action: a.data && a.data.action, value: a.data && a.data.value, requestId: a.data && a.data.requestId })),
      dropped: mid.dropped - before.dropped, sent: after.sent - before.sent, last: after.last, first: !!first, second: second };
    send('hold', false); // release the hold again
    return out;
  })()`);
  const ids = pills.acks.map((a) => a.requestId);
  const pillsOk = pills.sent === 3 && pills.dropped === 1 && pills.first && pills.second === null && pills.last && pills.last.targetOrigin === ZUR_STAGE_ORIGIN &&
    pills.acks.length === 3 && pills.acks.map((a) => a.action).join() === 'setMode,nextLook,hold' && pills.acks[0].value === 'chill' && pills.acks[2].value === true &&
    pills.acks.every((a) => a.type === 'zur:command' && a.from === ZUR_STAGE_ORIGIN && a.deckOrigin === ORIGIN && typeof a.requestId === 'string' && a.requestId.length > 8) && new Set(ids).size === 3;
  check(G, 'p1 sendZurCommand posts { type: "zur:command", action, value, requestId } to new URL(frame.src).origin; 2nd setMode inside 250 ms dropped; requestIds unique',
    pillsOk, pills);
  phase = G;

  // COPY CHAT LINK: synchronous writeText + execCommand inside the click, canonical https:// link, 1.4 s COPIED
  await evaluate(COPY_SPY);
  const npUrl = 'https://suno.com/song/' + U(0);
  const cNp = await evaluate(SYNC_COPY('#btnCopyChatLink'));
  const qRow = await evaluate('(() => { const b = document.querySelector("#queueListContainer [data-action=copy-link]"); const t = b && window.__aiuDeck.getState().tracks.find((x) => x.id === b.dataset.id); return t ? window.__aiuDeck.getCanonicalShareUrl(t) : ""; })()');
  const cQueue = await evaluate(SYNC_COPY('#queueListContainer [data-action="copy-link"]'));
  await evaluate('document.getElementById("historyDrawer").open = true; true');
  await click('#tabPlayed');
  await sleep(150);
  const pRow = await evaluate('(() => { const b = document.querySelector("#historyListContainer [data-action=copy-link]"); const t = b && window.__aiuDeck.getState().tracks.find((x) => x.id === b.dataset.id); return t ? window.__aiuDeck.getCanonicalShareUrl(t) : ""; })()');
  const cPlayed = await evaluate(SYNC_COPY('#historyListContainer [data-action="copy-link"]'));
  check(G, 'c1 COPY CHAT LINK on Now Playing / queue row / played row copies ^https?:// synchronously (clipboard.writeText + execCommand in the click)',
    syncCopyOk(cNp, npUrl) && syncCopyOk(cQueue, qRow) && syncCopyOk(cPlayed, pRow), { nowPlaying: cNp, queue: cQueue, played: cPlayed });
  await sleep(1550);
  const reverted = await evaluate('(() => { const b = document.getElementById("btnCopyChatLink"); return { text: b.textContent.trim(), copied: b.classList.contains("is-copied") }; })()');
  check(G, 'c2 COPIED flash reverts after 1.4 s', reverted.text === 'Copy Chat Link' && !reverted.copied, reverted);
  contrast.push(await evaluate(contrastExpr()));
  bright.push(await evaluate(contrastExpr(STAGE_BRIGHT)));
  await evaluate('document.getElementById("historyDrawer").scrollIntoView({ block: "center" }); true');
  await alphaShot('alpha-' + vp + '-played-drawer');

  // Stage Focus via H: the Right Playlist (Zone B) slides right with transform / opacity / pointer-events; nothing unmounts
  await setAlphaRefs();
  await focusDeck();
  await evaluate('window.scrollTo(0, 0); true');
  await pressKey('h', 'KeyH', 72, 'h');
  await sleep(350);
  await settle('#rightPlaylistRail');
  const focusExpr = `(() => {
    const z = ['rightPlaylistRail'].map((id) => { const el = document.getElementById(id); const cs = getComputedStyle(el); const r = el.getBoundingClientRect(); return { id, opacity: cs.opacity, pointer: cs.pointerEvents, transform: cs.transform, display: cs.display, visibility: cs.visibility, inert: el.inert, connected: el.isConnected, left: Math.round(r.left) }; });
    const R = window.__alphaRefs;
    const left = document.getElementById('leftPlayerRail'); const lcs = getComputedStyle(left);
    const same = R.rail === left && R.suno === document.getElementById('sunoEmbedFrame') && R.audio === document.getElementById('nativeAudioPlayer') && R.cueFrame === document.getElementById('sunoPreCueFrame') &&
      R.cue === document.getElementById('preCueSlot') && R.queue === document.getElementById('queueListContainer') && R.hist === document.getElementById('historyListContainer') &&
      R.add === document.getElementById('addTrackSection') && R.suno.getAttribute('src') === R.sunoSrc && document.getElementById('zur-stage-frame').getAttribute('src') === R.stageSrc;
    return { on: document.body.classList.contains('stage-focus'), pressed: document.getElementById('btnStageFocus').getAttribute('aria-pressed'), zones: z, sameDom: same,
      leftPlayer: { opacity: lcs.opacity, pointer: lcs.pointerEvents, transform: lcs.transform, inert: left.inert }, vw: document.documentElement.clientWidth, overflow: document.documentElement.scrollWidth - innerWidth };
  })()`;
  const focus = await evaluate(focusExpr);
  check(G, 'f1 H slides the Right Playlist (Zone B) off to the right (opacity 0, transform, pointer-events none, inert, still mounted, past the viewport edge); Left Player stays put; Zone A / stage DOM identity unchanged; 0 horizontal overflow',
    focus.on && focus.pressed === 'true' && focus.zones.every((z) => z.opacity === '0' && z.pointer === 'none' && z.transform !== 'none' && z.display !== 'none' && z.inert && z.connected && z.left >= focus.vw) &&
    focus.leftPlayer.opacity === '1' && focus.leftPlayer.pointer === 'auto' && focus.leftPlayer.transform === 'none' && !focus.leftPlayer.inert && focus.sameDom && focus.overflow <= 0,
    focus);
  const hitsFocus = await zoneAHits();
  check(G, 'f2 Zone A stays clickable in Stage Focus', Object.values(hitsFocus).every((v) => v === true), hitsFocus);
  contrast.push(await evaluate(contrastExpr()));
  bright.push(await evaluate(contrastExpr(STAGE_BRIGHT)));
  await evaluate('window.scrollTo(0, 0); true');
  await sleep(ZUR_LIVE ? 800 : 50);
  await alphaShot('alpha-' + vp + '-focus');
  await pressKey('h', 'KeyH', 72, 'h');
  await sleep(300);
  await settle('#rightPlaylistRail');
  const unfocused = await evaluate(focusExpr);
  // H inside a text field types "h" and leaves Stage Focus alone; Esc leaves Stage Focus outside inputs
  await evaluate('(() => { const i = document.getElementById("inputSunoUrl"); i.value = ""; i.focus(); return true; })()');
  await pressKey('h', 'KeyH', 72, 'h');
  await sleep(150);
  const typed = await evaluate('({ value: document.getElementById("inputSunoUrl").value, focus: document.body.classList.contains("stage-focus") })');
  await evaluate('(() => { const i = document.getElementById("inputSunoUrl"); i.value = ""; i.blur(); return true; })()');
  await click('#btnStageFocus');
  await sleep(100);
  await evaluate('if (document.activeElement) document.activeElement.blur(); true');
  await pressKey('Escape', 'Escape', 27);
  await sleep(300);
  await settle('#rightPlaylistRail');
  const afterEsc = await evaluate(focusExpr);
  check(G, 'f3 H toggles back; H while typing only types; Esc exits Stage Focus; Right Playlist restored (opacity 1, no transform, not inert)',
    !unfocused.on && unfocused.zones.every((z) => z.opacity === '1' && !z.inert) && typed.value === 'h' && !typed.focus && !afterEsc.on && afterEsc.zones.every((z) => z.opacity === '1' && z.pointer !== 'none' && z.transform === 'none' && !z.inert) && afterEsc.sameDom,
    { unfocused: unfocused.on, typed, escExited: !afterEsc.on, zones: afterEsc.zones });

  const n1b = await evaluate(n1Expr);
  check(G, 'n2 N-1 queue still intact after focus / pill / copy actions (copies never write the deck state)', n1ok(n1b), { ids: n1b.ids });

  // PLAYED Bridge: Copy All (https:// only, deduped) + atomic re-queue (one deck-state write, empty / dup guards)
  const bridge = await evaluate(`(() => {
    window.__copyRec.length = 0;
    const all = document.getElementById('btnCopyAllPlayed');
    const allDisabled = all.disabled;
    all.click();
    const rec = window.__copyRec.slice();
    const copied = (rec.find((r) => r[0] === 'writeText') || [])[1] || '';
    const execCopied = (rec.find((r) => r[0] === 'execCommand') || [])[1] || '';
    const queued = () => window.__aiuDeck.getState().tracks.filter((t) => t.status === 'queued').map((t) => t.songUuid);
    const w0 = window.__aiuDeck.persistWrites(); const q0 = queued();
    document.getElementById('btnRequeueAllPlayed').click();
    const w1 = window.__aiuDeck.persistWrites(); const q1 = queued();
    document.getElementById('btnRequeueAllPlayed').click();
    const w2 = window.__aiuDeck.persistWrites(); const q2 = queued();
    return { allDisabled, copied, execCopied, w0, w1, w2, q0: q0.length, q1, q2: q2.length, toast: document.getElementById('deckToast').textContent.trim() };
  })()`);
  const lines = bridge.copied.split('\n');
  const expectLines = ['https://suno.com/song/' + U(4), 'https://suno.com/song/' + U(5)];
  check(G, 'b1 PLAYED Bridge Copy All copies only https:// links, oldest first, deduped (sync writeText + execCommand)',
    !bridge.allDisabled && JSON.stringify(lines) === JSON.stringify(expectLines) && bridge.execCopied === bridge.copied && lines.every((l) => /^https:\/\//.test(l)) && new Set(lines).size === lines.length,
    { lines });
  check(G, 'b2 Re-queue All appends deduped Played songs in ONE deck-state write; a second press is guarded (0 writes, 0 dupes)',
    bridge.w1 - bridge.w0 === 1 && bridge.q1.length === bridge.q0 + 2 && bridge.q1.slice(-2).join() === [U(4), U(5)].join() && bridge.w2 === bridge.w1 && bridge.q2 === bridge.q1.length && /already queued/.test(bridge.toast),
    { writes: [bridge.w0, bridge.w1, bridge.w2], queued: [bridge.q0, bridge.q1.length, bridge.q2], toast: bridge.toast });
  await evaluate('document.getElementById("historyDrawer").open = false; true');

  // Stage OFF -> about:blank (remembered), Stage ON -> ZUR again. The HUD is opened first: Stage OFF must bring the Left Player back.
  await evaluate('window.scrollTo(0, 0); true');
  await click('#btnZurHud');
  await sleep(300);
  await settle('#leftPlayerRail');
  const hudBeforeOff = await evaluate(HUD_EXPR);
  await click('#btnStageToggle');
  await sleep(300);
  await settle('#leftPlayerRail');
  const offExpr = `(() => ({ src: document.getElementById('zur-stage-frame').getAttribute('src'), off: document.body.classList.contains('stage-off'), pressed: document.getElementById('btnStageToggle').getAttribute('aria-pressed'), label: document.getElementById('btnStageToggle').textContent.trim(), pillsDisabled: [...document.querySelectorAll('#zurPills .zur-pill')].every((b) => b.disabled), hudDisabled: document.getElementById('btnZurHud').disabled, hudOpen: document.body.classList.contains('zur-hud-open') || window.__aiuDeck.zur().hudOpen, leftTransform: getComputedStyle(document.getElementById('leftPlayerRail')).transform, key: localStorage.getItem('aiu_beta_zur_stage_v1'), visibility: getComputedStyle(document.getElementById('zur-stage-frame')).visibility, framePointer: getComputedStyle(document.getElementById('zur-stage-frame')).pointerEvents, send: window.__aiuDeck.sendZurCommand('nextLook') }))()`;
  const off = await evaluate(offExpr);
  contrast.push(await evaluate(contrastExpr()));
  await evaluate('window.scrollTo(0, 0); true');
  await alphaShot('alpha-' + vp + '-stage-off');
  await navigate(BASE + 'index.html');
  await sleep(700);
  await installProbes();
  const offReload = await evaluate(offExpr);
  await click('#btnStageToggle');
  await sleep(300);
  const on = await evaluate(offExpr);
  await sleep(500);
  const onHud = await evaluate(HUD_EXPR);
  check(G, 's4 Stage OFF loads about:blank (frame hidden and click-inert, ZUR HUD pill disabled, HUD state cleared, Left Player back at rest, no postMessage), survives reload; Stage ON restores the ZUR page with its HUD collapsed again',
    hudBeforeOff.open && hudBeforeOff.bodyOpen &&
    off.src === 'about:blank' && off.off && off.pressed === 'false' && off.label === 'Stage: OFF' && off.pillsDisabled && off.hudDisabled && !off.hudOpen && off.leftTransform === 'none' &&
    off.key === 'off' && off.visibility === 'hidden' && off.framePointer === 'none' && off.send === null &&
    offReload.src === 'about:blank' && offReload.off && offReload.hudDisabled && on.src === ZUR_DEFAULT && !on.off && on.key === 'on' && !on.pillsDisabled && !on.hudDisabled &&
    onHud.same && onHud.watching && !onHud.open && !onHud.bodyOpen && onHud.hud && onHud.hud.hidden === true && onHud.transform === 'none',
    { hudOpenBeforeOff: hudBeforeOff.open, off, offReload: offReload.src, on: on.src, onHud });

  // ?zurUrl= override (local origin allowed), a cross-origin stage, and rejection of a non-https override
  phase = G + '/override';
  const localStage = ORIGIN + '/aiu-dj-player-beta/__seed';
  await navigate(BASE + 'index.html?zurUrl=' + encodeURIComponent(localStage));
  await sleep(600);
  await installProbes();
  const ov = await evaluate('(() => { const src = document.getElementById("zur-stage-frame").getAttribute("src"); const sent = window.__aiuDeck.sendZurCommand("nextLook"); return { src, targetOrigin: sent && sent.targetOrigin }; })()');
  // Cross-origin stage (the absolute fallback URL): ZUR's HUD cannot be read, so the ZUR HUD pill moves the Left Player itself.
  await navigate(BASE + 'index.html?zurUrl=' + encodeURIComponent(ZUR_FALLBACK));
  await sleep(700);
  await installProbes();
  await setAlphaRefs();
  const x0 = await evaluate(HUD_EXPR);
  const xSrc = await evaluate('(() => { const src = document.getElementById("zur-stage-frame").getAttribute("src"); const sent = window.__aiuDeck.sendZurCommand("nextLook"); return { src, targetOrigin: sent && sent.targetOrigin }; })()');
  await click('#btnZurHud');
  await sleep(200);
  await settle('#leftPlayerRail');
  const x1 = await evaluate(HUD_EXPR);
  await click('#btnZurHud');
  await sleep(200);
  await settle('#leftPlayerRail');
  const x2 = await evaluate(HUD_EXPR);
  await navigate(BASE + 'index.html?zurUrl=' + encodeURIComponent('http://evil.example/stage'));
  await sleep(500);
  const ovBad = await evaluate('document.getElementById("zur-stage-frame").getAttribute("src")');
  check(G, 's5 ?zurUrl= override loads as given (no #embed=stage) and posts to its own origin; non-https overrides fall back to the default stage',
    ov.src === localStage && ov.targetOrigin === ORIGIN && xSrc.src === ZUR_FALLBACK && xSrc.targetOrigin === ZUR_ORIGIN && ovBad === ZUR_DEFAULT, { override: ov, crossOrigin: xSrc, rejected: ovBad });
  check(G, 's6 cross-origin stage: ZUR HUD pill toggles the Left Player shift itself (' + (vp === 'mobile' ? 'state only below 900px' : 'translate3d(418px, 28px, 0) and back') + '); Zone A DOM identity === true',
    x0.hud === 'x-origin' && !x0.same && !x0.watching && !x0.open && x0.transform === 'none' &&
    x1.open && x1.bodyOpen && x1.pressed === 'true' && x1.transform === (vp === 'mobile' ? 'none' : HUD_SHIFT) && x1.sameDom === true &&
    !x2.open && !x2.bodyOpen && x2.pressed === 'false' && x2.transform === 'none' && x2.sameDom === true, { boot: x0, open: x1, closed: x2 });
  phase = G;
  await navigate(BASE + 'index.html');
  await sleep(500);
  await installProbes();

  const all = mergeContrast(contrast);
  check(G, 'w1 text contrast >= 6.1:1 on every visible text node (stage, Played drawer, focus, stage off)',
    all.failures.length === 0, { textNodesChecked: all.checked, minRatio: all.min, minAt: all.minAt, failures: all.failures.slice(0, 6) });
  const allBright = mergeContrast(bright);
  check(G, 'w2 text contrast >= 6.1:1 even with the brightest ZUR pixel (#DBDBDB) behind the alpha zones',
    allBright.failures.length === 0, { textNodesChecked: allBright.checked, minRatio: allBright.min, minAt: allBright.minAt, failures: allBright.failures.slice(0, 6) });
  const mine = errors.slice(errBefore);
  const bad = badResponses.slice(badBefore);
  check(G, 'a 0 console errors / 0 page errors / 0 404s on index.html', mine.length === 0 && bad.length === 0, mine.length || bad.length ? mine.slice(0, 5).concat(bad.slice(0, 5)) : 'console=0 page=0 404=0');
  const zurErr = zurFrameErrors.slice(zurErrBefore);
  check(G, 'a2 ZUR stage frame errors (' + (ZUR_LIVE ? 'live stage, reported' : 'stub') + ')', ZUR_LIVE ? true : zurErr.length === 0, zurErr.length ? zurErr.slice(0, 5) : 'none');
}

// The real sibling ZUR repo in the stage frame (same origin, served by the local server): boot, rails,
// HUD toggle + Left Player shift, and 0 errors / 0 HTTP >= 400 across the deck and every ZUR file.
async function alphaZurRealScenario(vp) {
  const G = 'alpha-zur/' + vp;
  phase = G;
  await alphaViewport(vp);
  await seed();
  const errBefore = errors.length;
  const zurErrBefore = zurFrameErrors.length;
  const zurBefore = zurLoads.length;
  const badBefore = badResponses.length;
  zurLocalMode = 'real';
  try {
    const t0 = Date.now();
    // ZUR compiles its shaders on the page's main thread (same origin): allow a long load.
    const loaded = cdp.waitFor((m) => m.sessionId === sid && m.method === 'Page.loadEventFired', 90000, 'load deck + real ZUR');
    await S('Page.navigate', { url: BASE + 'index.html' });
    await loaded;
    const attached = await until('(() => { const z = window.__aiuDeck && window.__aiuDeck.zur(); return !!z && z.sameOrigin && z.watching; })()', 60000);
    await sleep(2500);
    const bootMs = Date.now() - t0;
    await installProbes();
    await setAlphaRefs();
    const info = await evaluate(`(() => {
      const f = document.getElementById('zur-stage-frame'); let d = null;
      try { d = f.contentDocument; } catch (e) { d = null; }
      if (!d) return { doc: 'x-origin' };
      const c = d.querySelector('canvas');
      return { doc: d.location.href, src: f.getAttribute('src'), canvas: c ? [c.width, c.height] : null, embed: d.documentElement.dataset.embed || '', profile: d.documentElement.dataset.profile || '',
        huds: d.querySelectorAll('.control-hud').length, hide: !!d.getElementById('btn-hide-hud'), stage: !!d.getElementById('stage') };
    })()`);
    const zurFiles = zurLoads.slice(zurBefore).length;
    check(G, 'z0 real ZUR page in #zur-stage-frame: same origin from the local server, no #embed=stage, canvas + one .control-hud built, deck attached to it',
      attached && info.src === ZUR_DEFAULT && String(info.doc).startsWith(ZUR_LOCAL) && !/embed=stage/.test(String(info.doc)) && info.embed === '' && !!info.canvas && info.huds === 1 && info.hide && info.stage && zurFiles > 1,
      Object.assign({ bootMs, zurFiles }, info));
    const gpu = await evaluate(`(() => { try { const c = document.createElement('canvas'); const gl = c.getContext('webgl2') || c.getContext('webgl'); if (!gl) return 'no-webgl'; const ext = gl.getExtension('WEBGL_debug_renderer_info'); return String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)); } catch (e) { return 'error: ' + e.message; } })()`);
    check(G, 'g GPU path ' + (GPU_MODE === 'd3d11' ? 'ANGLE Direct3D 11' : 'software (--disable-gpu)'), GPU_MODE === 'd3d11' ? /D3D11/i.test(gpu) : true, { renderer: gpu });
    const rails = await evaluate(RAILS_EXPR);
    check(G, 'r1 ' + railsLabel(vp), railsOk(vp, rails), rails);
    const audit = await evaluate(AUDIT_EXPR);
    check(G, 's3 zero blur over the real stage (every deck element backdropFilter === "none"), 0 horizontal overflow',
      audit.backdropNonNone.length === 0 && audit.headerBackdrop === 'none' && audit.overflow <= 0, { backdropNonNone: audit.backdropNonNone, headerBackdrop: audit.headerBackdrop, overflow: audit.overflow });
    const contrast = [await evaluate(contrastExpr())];
    const bright = [await evaluate(contrastExpr(STAGE_BRIGHT))];
    await alphaShot('alpha-zur-' + vp + '-idle');
    await zurHudChecks(G, vp, 'h', 'alpha-zur-' + vp + '-hud-open');
    // Where ZUR's HUD really sits, against the shifted Left Player (reported, not gated).
    await click('#btnZurHud');
    await sleep(300);
    await settle('#leftPlayerRail');
    const geo = await evaluate(HUD_EXPR);
    contrast.push(await evaluate(contrastExpr()));
    bright.push(await evaluate(contrastExpr(STAGE_BRIGHT)));
    await click('#btnZurHud');
    await sleep(300);
    await settle('#leftPlayerRail');
    await focusDeck();
    log('INFO ' + G + ' · real ZUR HUD rect [x, y, w, h] = ' + JSON.stringify(geo.hud && geo.hud.rect) + ' (' + (geo.hud && geo.hud.profile) + ' profile); Left Player at ' + JSON.stringify(geo.at) + ' while it is open');
    const all = mergeContrast(contrast);
    check(G, 'w1 text contrast >= 6.1:1 on every visible deck text node (HUD closed and open)',
      all.failures.length === 0, { textNodesChecked: all.checked, minRatio: all.min, minAt: all.minAt, failures: all.failures.slice(0, 6) });
    const allBright = mergeContrast(bright);
    check(G, 'w2 text contrast >= 6.1:1 even with the brightest ZUR pixel (#DBDBDB) behind the rails',
      allBright.failures.length === 0, { textNodesChecked: allBright.checked, minRatio: allBright.min, minAt: allBright.minAt, failures: allBright.failures.slice(0, 6) });
    const keys = await evaluate('(() => { const s = window.__aiuDeck.getState(); return { tracks: s.tracks.length, np: s.nowPlaying && s.nowPlaying.id, deckKey: !!localStorage.getItem("aiu_beta_a57_dj_deck_v2"), keep: localStorage.getItem("unrelated_app_key") }; })()');
    check(G, 'n deck state untouched by the same-origin ZUR page (queue, Now Playing, unrelated keys)', keys.tracks === seedState().tracks.filter((t) => t.status !== 'incoming').length && keys.np === 'trk_seed_0' && keys.deckKey && keys.keep === 'keep-me', keys);
    await sleep(400);
    const mine = errors.slice(errBefore);
    const zurErr = zurFrameErrors.slice(zurErrBefore);
    const bad = badResponses.slice(badBefore);
    check(G, 'a 0 console errors / 0 page errors / 0 HTTP >= 400 (deck page and every real ZUR file)', mine.length === 0 && zurErr.length === 0 && bad.length === 0,
      mine.length || zurErr.length || bad.length ? { deck: mine.slice(0, 5), zur: zurErr.slice(0, 5), http: bad.slice(0, 8) } : 'console=0 page=0 http>=400: 0 (' + zurFiles + ' ZUR requests)');
  } finally {
    zurLocalMode = 'stub';
    // Leave the ZUR page before the next scenario so its GPU work stops.
    try { await navigate(BASE + '__seed'); } catch (err) { /* the next scenario navigates again */ }
  }
}

async function alphaSubmitScenario(vp) {
  const G = 'alpha-submit/' + vp;
  phase = G;
  await alphaViewport(vp);
  await navigate(BASE + '__seed');
  await evaluate('localStorage.clear(); true');
  const errBefore = errors.length;
  await navigate(BASE + 'submit.html');
  await sleep(700);
  await installProbes();
  const audit = await evaluate(AUDIT_EXPR);
  const noStage = await evaluate('!document.getElementById("zur-stage-frame") && !document.querySelector("iframe")');
  check(G, 's1 solid #050608 (no image), zero blur (header backdropFilter none), every CSS url() 200, no stage frame, 0 overflow',
    audit.htmlBg === 'rgb(5, 6, 8)' && audit.bodyBg === 'rgb(5, 6, 8)' && audit.bodyImage === 'none' && audit.backdropNonNone.length === 0 && audit.headerBackdrop === 'none' &&
    audit.urls.every((u) => u.status === 200) && noStage && audit.overflow <= 0, Object.assign({ noStage }, audit));
  const contrast = [await evaluate(contrastExpr())];
  await alphaShot('alpha-submit-' + vp);
  await evaluate('(() => { const el = document.getElementById("upUrl"); el.value = "https://evil.example/song/x"; el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()');
  await sleep(100);
  contrast.push(await evaluate(contrastExpr()));
  await evaluate('(() => { const el = document.getElementById("upUrl"); el.value = "https://suno.com/song/3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b"; el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()');
  await sleep(100);
  contrast.push(await evaluate(contrastExpr()));
  const all = mergeContrast(contrast);
  check(G, 'w text contrast >= 6.1:1 (idle, error, ready-to-send)', all.failures.length === 0, { textNodesChecked: all.checked, minRatio: all.min, minAt: all.minAt, failures: all.failures.slice(0, 6) });
  const mine = errors.slice(errBefore);
  check(G, 'a 0 console errors / 0 page errors / 0 404s on submit.html', mine.length === 0, mine.length ? mine.slice(0, 5) : 'console=0 page=0 404=0');
}

// ---------- palette matrix ----------
function paletteMatrix() {
  const surfaces = { '#14060A': 'surface-0', '#240A12': 'surface-1', '#330E1A': 'surface-2' };
  const rows = [];
  for (const [bg, name] of Object.entries(surfaces)) {
    rows.push(['#F8F1E5 body text on ' + name, ratio(hex('#F8F1E5'), hex(bg)), 7]);
    rows.push(['#D4C2B8 muted text on ' + name, ratio(hex('#D4C2B8'), hex(bg)), 4.5]);
    rows.push(['#F5C451 gold on ' + name, ratio(hex('#F5C451'), hex(bg)), 4.5]);
    rows.push(['#93C5FD link on ' + name, ratio(hex('#93C5FD'), hex(bg)), 4.5]);
    rows.push(['#3B82F6 focus ring vs ' + name + ' (non-text)', ratio(hex('#3B82F6'), hex(bg)), 3]);
  }
  rows.push(['#FFFFFF on crimson #C81E3A', ratio(hex('#FFFFFF'), hex('#C81E3A')), 4.5]);
  rows.push(['#FFFFFF on crimson hover #A3182F', ratio(hex('#FFFFFF'), hex('#A3182F')), 4.5]);
  rows.push(['#FFFFFF on blue #2563EB', ratio(hex('#FFFFFF'), hex('#2563EB')), 4.5]);
  rows.push(['#FFFFFF on blue hover #1D4ED8', ratio(hex('#FFFFFF'), hex('#1D4ED8')), 4.5]);
  rows.push(['#14060A on gold #F5C451', ratio(hex('#14060A'), hex('#F5C451')), 4.5]);
  rows.push(['#14060A on gold #EAB308', ratio(hex('#14060A'), hex('#EAB308')), 4.5]);
  rows.push(['gold #F5C451 on surface-1 #240A12 (runtime pill)', ratio(hex('#F5C451'), hex('#240A12')), 4.5]);
  rows.push(['v5.1 #FFFFFF on blood crimson core #9E0B1A', ratio(hex('#FFFFFF'), hex('#9E0B1A')), 6.1]);
  rows.push(['v5.1 #FFFFFF on blood crimson top #B80D1E', ratio(hex('#FFFFFF'), hex('#B80D1E')), 6.1]);
  rows.push(['v5.1 #040405 on 24k gold #D4AF37', ratio(hex('#040405'), hex('#D4AF37')), 4.5]);
  rows.push(['v5.1 24k gold #F3D078 on obsidian #040405', ratio(hex('#F3D078'), hex('#040405')), 4.5]);
  // ALPHA v5.1: zone tints composited over the #050608 page, and over the brightest ZUR pixel (#DBDBDB).
  const over = (top, a, under) => top.map((v, i) => v * a + under[i] * (1 - a));
  const page = hex('#050608');
  const bright = [219, 219, 219];
  const zoneA = (u) => over([11, 13, 19], 0.86, u);
  const zoneB = (u) => over([8, 9, 13], 0.78, u);
  rows.push(['ALPHA ink #F5F2EB on Zone A / page', ratio(hex('#F5F2EB'), zoneA(page)), 6.1]);
  rows.push(['ALPHA muted #CFCAC0 on Zone B / page', ratio(hex('#CFCAC0'), zoneB(page)), 6.1]);
  rows.push(['ALPHA floor muted #C8C3B8 on Zone B / page', ratio(hex('#C8C3B8'), zoneB(page)), 6.1]);
  rows.push(['ALPHA muted #CFCAC0 on Zone B / brightest stage', ratio(hex('#CFCAC0'), zoneB(bright)), 6.1]);
  rows.push(['ALPHA gold #F3CF7A on Zone B / brightest stage', ratio(hex('#F3CF7A'), zoneB(bright)), 6.1]);
  rows.push(['ALPHA #090A0F on gold #D4AF37', ratio(hex('#090A0F'), hex('#D4AF37')), 6.1]);
  rows.push(['ALPHA #090A0F on gold #F3CF7A', ratio(hex('#090A0F'), hex('#F3CF7A')), 6.1]);
  rows.push(['ALPHA #FFFFFF on crimson #9E0B1A', ratio(hex('#FFFFFF'), hex('#9E0B1A')), 6.1]);
  rows.push(['ALPHA guest Send #FFFFFF on #A8172F', ratio(hex('#FFFFFF'), hex('#A8172F')), 6.1]);
  for (const [label, r, need] of rows) check('palette', label + ' = ' + r.toFixed(2) + ':1 (need ' + need + ')', r >= need);
}

// ---------- main ----------
const HARD_STOP_MS = Number(process.env.DECK_HARD_STOP_MS) || 230000;
const hardStop = setTimeout(() => { console.log('HARD STOP at ' + Math.round(HARD_STOP_MS / 1000) + 's'); shutdown(124); }, HARD_STOP_MS);
try {
  paletteMatrix();
  cdp = new CDP(await wsUrl());
  await cdp.open();
  await setupPage();
  log('chrome ready');
  for (const vp of ['desktop', 'mobile']) {
    if (ONLY !== 'alpha') {
      await deckScenario(vp);
      await hostDropperScenario(vp);
      await v5AfterpartyScenario(vp);
      await v51KintsugiScenario(vp);
      await submitScenario(vp);
    }
    await alphaDeckScenario(vp);
    await alphaSubmitScenario(vp);
    if (ZUR_REAL) await alphaZurRealScenario(vp);
  }
} catch (err) {
  check('harness', 'run completed', false, String(err && err.stack || err).slice(0, 600));
}
clearTimeout(hardStop);
await sleep(300);
const leaked = [...outbound.entries()].filter(([id]) => !pausedIds.has(id)).map(([, v]) => v);
check('network', '0 leaked outbound requests (' + outbound.size + ' non-local requests seen, all intercepted; ' + workerCalls.length + ' mocked Worker, ' + externalBlocked.length + ' blocked third-party, ' + zurLoads.filter((z) => !z.local).length + ' github.io ZUR stage ' + (ZUR_LIVE ? 'live' : 'stubbed') + ', ' + zurLoads.filter((z) => z.local === 'stub').length + ' local ZUR stubbed, ' + zurLoads.filter((z) => z.local === 'real').length + ' local ZUR files served)', leaked.length === 0, leaked.length ? leaked.slice(0, 8) : 'leaked=0');
const failed = results.filter((r) => !r.pass);
writeFileSync(resolve(repo, 'scratch/verify-results.json'), JSON.stringify({ at: new Date().toISOString(), gpu: GPU_MODE, only: ONLY || 'all', zurLive: ZUR_LIVE, zurReal: ZUR_REAL, results, errors, zurFrameErrors, badResponses, zurLoads, embedLoads, workerCalls: workerCalls.map((c) => Object.assign({}, c, { body: c.body && c.body.replace(/"pin":"\d{4}"/, '"pin":"••••"') })), externalBlocked, outbound: [...outbound.values()] }, null, 2));
log('SUMMARY ' + (results.length - failed.length) + '/' + results.length + ' passed; errors=' + errors.length + '; worker calls=' + workerCalls.length + ' (mocked); third-party=' + externalBlocked.length + ' (blocked)');
shutdown(failed.length ? 1 : 0);
