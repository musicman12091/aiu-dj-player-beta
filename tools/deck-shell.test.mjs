// THADEUS-009: visualizer removed, direct-stream warning stays off, PWA shell is wired.
// Run: node --test tools/deck-shell.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { readFileSync, existsSync } from 'node:fs';

const indexHtml = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const submitHtml = await readFile(new URL('../submit.html', import.meta.url), 'utf8');
const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
const sw = await readFile(new URL('../sw.js', import.meta.url), 'utf8');

function outsideCompiledCss(html) {
  return html.replace(/<style id="tailwind-compiled">[\s\S]*?<\/style>/, '');
}

test('host deck has no visualizer DOM, shaders, or audio-hook script', () => {
  const page = outsideCompiledCss(indexHtml);
  for (const gone of [
    'visualizerCanvas',
    'vizGL',
    'btnVizScene',
    'btnVizSync',
    'vizLabel',
    'modeBadge',
    'audio-reactivity.js',
    'getContext(\'webgl\'',
    'gl_FragColor',
    'Cyber Tunnel',
    'Sync to music',
    '<canvas'
  ]) {
    assert.equal(page.includes(gone), false, gone + ' still in the deck');
  }
  assert.match(page, /id="npTitle"/);
  assert.match(page, /id="npArtist"/);
  assert.match(page, /id="npExternalLink"/);
  assert.match(page, /id="sunoEmbedFrame"/);
  assert.match(page, /id="sunoPreCueFrame"/);
  assert.match(page, /id="preCueSlot"/);
  assert.match(page, /id="btnAdvanceNext"/);
  assert.match(page, /Play Next/);
  assert.match(page, /id="btnReloadCurrent"/);
  assert.match(page, /id="btnMarkFailed"/);
  assert.match(page, /id="btnAutoToggle"/);
  assert.match(page, /id="btnHold"/);
  assert.match(page, /id="btnPlus30"/);
  assert.match(page, /id="addLinkForm"/);
  assert.doesNotMatch(page, /data-tab="incoming"/);
  assert.match(page, /id="activePlaylistSection"/);
  assert.match(page, /id="historyDrawer"/);
  assert.match(page, /data-drawer="played"/);
  assert.match(page, /data-drawer="failed"/);
  assert.match(page, /function startEmbedFrameClock/);
  assert.match(page, /function maybeEmbedAdvance/);
});

test('direct stream stays off and the warning banner is not in the page', () => {
  assert.match(indexHtml, /const STREAM_ENABLED = false;/);
  assert.equal(indexHtml.includes('Direct stream unavailable'), false);
  assert.equal(indexHtml.includes('canPlayDirectAudio'), false);
  assert.match(indexHtml, /if \(!STREAM_ENABLED\)/);
});

test('the deck links the manifest; both pages keep the Apple web-app metas and the service worker', () => {
  assert.match(indexHtml, /<link rel="manifest" href="\.\/manifest\.json"\s*\/?>/);
  // v4.2: the guest page has no manifest link, so installing it can't open the deck.
  assert.doesNotMatch(submitHtml, /rel="manifest"/);
  for (const html of [indexHtml, submitHtml]) {
    assert.match(html, /<meta name="theme-color" content="#050608"\s*\/?>/);
    assert.match(html, /<meta name="apple-mobile-web-app-capable" content="yes"\s*\/?>/);
    assert.match(html, /<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent"\s*\/?>/);
    assert.match(html, /<meta name="apple-mobile-web-app-title" content="DJ Deck"\s*\/?>/);
    assert.match(html, /navigator\.serviceWorker\.register\('\.\/sw\.js'\)/);
  }
});

test('manifest is a standalone portrait app with installable PNG icons', () => {
  assert.equal(manifest.name, 'DJ Deck');
  assert.equal(manifest.short_name, 'DJ Deck');
  assert.equal(manifest.start_url, './index.html');
  assert.equal(manifest.scope, './');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.orientation, 'portrait');
  assert.equal(manifest.background_color, '#050608');
  assert.equal(manifest.theme_color, '#050608');
  const anyIcons = manifest.icons.filter((icon) => icon.purpose === 'any');
  assert.deepEqual(anyIcons.map((icon) => icon.sizes).sort(), ['192x192', '512x512']);
  for (const icon of manifest.icons) {
    assert.match(icon.src, /^\.\/icons\/.+\.png$/);
    assert.equal(icon.type, 'image/png');
    const png = readFileSync(new URL('../' + icon.src.slice(2), import.meta.url));
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    assert.equal(String(width) + 'x' + String(height), icon.sizes);
  }
  assert.equal(manifest.shortcuts[0].short_name, 'Submit');
  assert.equal(manifest.shortcuts[0].url, './submit.html');
  const shortcut = manifest.shortcuts[0].icons[0];
  const shortcutPng = readFileSync(new URL('../' + shortcut.src.slice(2), import.meta.url));
  assert.equal(shortcutPng.readUInt32BE(16), 192);
});

test('service worker caches the app shell and leaves the Worker and Suno alone', () => {
  assert.match(sw, /if \(url\.origin !== self\.location\.origin\) return true;/);
  assert.match(sw, /if \(networkOnly\(url\)\) return;/);
  assert.match(sw, /\\\.workers\\\.dev\$\/i\.test\(url\.hostname\)/);
  assert.match(sw, /addEventListener\('fetch'/);
  assert.equal(sw.includes('aiu-dj-worker.musicman12091.workers.dev'), false);
  assert.equal(sw.includes('suno.com'), false);
  for (const file of ['index.html', 'submit.html', 'submit-uploader.js', 'theme.css', 'deck-slots.js', 'manifest.json', 'icon-192.png', 'icon-512.png']) {
    assert.match(sw, new RegExp(file.replace('.', '\\.')));
  }
});

test('v5.2: guest page stays locked down (no AIU/Underground); host deck carries AI: UNDERGROUND + AFTERPARTY HOST DECK + ON AIR + Stage Overlay', () => {
  const visibleBits = (html) => {
    const page = outsideCompiledCss(html).replace(/<script[\s\S]*?<\/script>/g, '');
    const text = page.replace(/<[^>]+>/g, ' ');
    const attrs = [...page.matchAll(/\s(?:content|title|aria-label|placeholder|alt|value)="([^"]*)"/g)].map((m) => m[1]);
    return text + ' ' + attrs.join(' ');
  };
  // Guest submit.html stays locked down with zero AIU/Underground branding
  assert.doesNotMatch(visibleBits(submitHtml), /aiu|aui|ai:\s*underground/i);
  assert.doesNotMatch(manifest.name + ' ' + manifest.short_name + ' ' + manifest.shortcuts.map((s) => s.name + ' ' + s.short_name).join(' '), /aiu|aui|underground/i);
  // Host deck v5.2 broadcast header + new features
  const deckPage = outsideCompiledCss(indexHtml);
  assert.match(deckPage, /AI: UNDERGROUND/);
  assert.match(deckPage, /AFTERPARTY HOST DECK/);
  assert.match(deckPage, /id="onAirPill"/);
  assert.match(deckPage, /id="btnStageToggle"/);
  assert.match(deckPage, /id="btnZurHud"/);
  assert.match(deckPage, /id="btnStageFocus"/);
  assert.match(deckPage, /id="zur-stage-frame"/);
  assert.match(deckPage, /id="btnCopyChatLink"/);
  assert.match(deckPage, /id="btnExportSetlist"/);
  assert.match(deckPage, /id="btnSendSunoPlaylist"/);
  const themeCss = readFileSync(new URL('../theme.css', import.meta.url), 'utf8');
  assert.doesNotMatch(themeCss, /url\s*\(/i);
  assert.doesNotMatch(deckPage, /["'(]\/assets\//);
  assert.doesNotMatch(themeCss, /["'(]\/assets\//);
  assert.doesNotMatch(sw, /["'(]\/assets\//);
  assert.doesNotMatch(deckPage, /backdrop-blur/);
  // Routing stays relative ./; storage write keys are isolated under aiu_beta_* with read-only aiu_* fallbacks.
  assert.equal(manifest.start_url, './index.html');
  assert.equal(manifest.scope, './');
  assert.match(deckPage, /<title>DJ Deck v5\.2 BETA<\/title>/);
  assert.match(indexHtml, /const STORAGE_KEY = 'aiu_beta_a57_dj_deck_v2';/);
  assert.match(indexHtml, /const LEGACY_STORAGE_KEY = 'aiu_a57_dj_deck_v2';/);
});

test('v5.2: shared theme, reset modal, Auto-Next default OFF, sw cache v9', () => {
  for (const html of [indexHtml, submitHtml]) assert.match(html, /<link rel="stylesheet" href="\.\/theme\.css" \/>/);
  const theme = readFileSync(new URL('../theme.css', import.meta.url), 'utf8');
  for (const v of ['--surface-0: #050608', '--surface-1: #110D1B', '--surface-2: #1C1528', '--text: #F8F6FA', '--text-muted: #D6CFE2', '--crimson: #9E142B', '--indigo: #2B1E5C', '--plum: #431D61']) {
    assert.ok(theme.includes(v), v);
  }
  assert.match(indexHtml, /id="btnReset"/);
  assert.match(indexHtml, /id="resetModal"[^>]*class="hidden/);
  assert.match(indexHtml, /id="btnResetConfirm"/);
  assert.match(indexHtml, /let autoAdvance = false;/);
  assert.match(indexHtml, /autoAdvance = lsGet\(SETTINGS\.autoNext\) === 'on';/);
  assert.match(indexHtml, /a\.loop = false;/);
  assert.match(sw, /const CACHE = 'aiu-beta-deck-shell-v9';/);
  assert.match(sw, /key\.startsWith\('aiu-beta-deck-shell-'\) && key !== CACHE/);
  assert.doesNotMatch(sw, /obsidian-bg\.webp/);
});

test('v4.2: guest page has no way back to the deck and no developer wording', () => {
  // No link, redirect or manifest that leads to index.html, ./ or /.
  assert.doesNotMatch(submitHtml, /index\.html/);
  assert.doesNotMatch(submitHtml, /href="(?:\.\/|\/|\.)"/);
  assert.doesNotMatch(submitHtml, /location\.(?:href|assign|replace)\s*[=(]/);
  assert.doesNotMatch(submitHtml, /linkBackToDeck/);
  assert.doesNotMatch(submitHtml + readFileSync(new URL('../submit-uploader.js', import.meta.url), 'utf8'), /SUBMISSION_ENDPOINT/);
  const visible = outsideCompiledCss(submitHtml).replace(/<script[\s\S]*?<\/script>/g, '').replace(/<style[\s\S]*?<\/style>/g, '');
  assert.doesNotMatch(visible, /json|payload|backend|endpoint/i);
  const uploader = readFileSync(new URL('../submit-uploader.js', import.meta.url), 'utf8');
  for (const quoted of uploader.match(/'[^'\n]*'/g)) assert.doesNotMatch(quoted, /json|payload|backend|endpoint/i, quoted);
  // Send to DJ posts the existing Worker route; the hostname is untouched.
  assert.match(submitHtml, /const DEFAULT_WORKER_URL = 'https:\/\/aiu-dj-worker\.musicman12091\.workers\.dev';/);
  assert.match(submitHtml, /post\('\/submit', \{ url: link, name: creds\.name, pin: creds\.pin, blurb: \$\('upNote'\)\.value \}\)/);
  assert.match(submitHtml, /'Sent! Your track is in the queue\.'/);
  assert.match(submitHtml, /id="upSend" type="submit" class="btn-send"/);
  assert.match(submitHtml, /id="upClear" type="button" class="btn-clear"/);
  assert.match(submitHtml, /\.btn-send \{[^}]*background: var\(--crimson\); color: #FFFFFF; border: 1px solid #DE546E;/);
  assert.match(submitHtml, /\.btn-send:disabled \{[^}]*color: var\(--text-muted\);[^}]*opacity: 1;/);
  assert.match(submitHtml, /\.btn-clear \{[^}]*background: var\(--indigo\); color: var\(--text\); border: 1px solid var\(--plum-edge\);/);
  assert.match(uploader, /var LIVE = \{ suno: true, youtube: false, file: false \};/);
  assert.match(uploader, /Audio file uploads coming soon — paste a Suno link for now\./);
  assert.match(uploader, /YouTube links coming soon — paste a Suno link for now\./);
  assert.match(uploader, /URL\.revokeObjectURL\(previewUrl\)/);
});

test('v5.2 beta: relative ./ paths only (no hard-coded /aiu-dj-player-beta/ paths in the app files)', () => {
  const prodSubpath = new RegExp('/aiu-dj-' + 'player/');
  for (const [name, text] of [['index.html', indexHtml], ['submit.html', submitHtml], ['sw.js', sw], ['manifest.json', JSON.stringify(manifest)]]) {
    assert.doesNotMatch(text, /\/aiu-dj-player-beta\//, name);
    assert.doesNotMatch(text, prodSubpath, name);
  }
});

test('v5.0: deck Reset is local-only (stops players, blanks Pre-cue, revokes ObjectURLs, clears RESET_KEYS, zero remote KV calls)', () => {
  assert.match(indexHtml, /function resetDeck\(\)/);
  assert.match(indexHtml, /stopAllPlayers\(\);/);
  assert.match(indexHtml, /blankPreCueEmbed\(\);/);
  assert.match(indexHtml, /revokeObjectUrls\(\);/);
  assert.match(indexHtml, /RESET_KEYS\.forEach/);
  assert.doesNotMatch(indexHtml, /\/reset/);
  assert.doesNotMatch(indexHtml, /resetRemote/);
});

test('v4.3: host audio file dropper + YouTube player inside Suno card, mutual exclusion, ObjectURL cleanup', () => {
  const page = outsideCompiledCss(indexHtml);
  assert.match(page, /id="hostDropZone"/);
  assert.match(page, /id="inputHostAudioFiles"[^>]*multiple/);
  assert.match(page, /id="btnChooseAudio"[^>]*>\s*Drop or Choose Audio \(\.wav, \.ogg, \.mp3\)\s*<\/button>/);
  assert.match(page, /placeholder="Paste Discord chat, Suno, or YouTube link\(s\)\.\.\."/);
  assert.doesNotMatch(page, /linkSubmitPage|standalone submit page/);
  assert.match(page, /id="youtubeWrap"/);
  assert.match(page, /id="youtubeEmbedFrame"/);
  assert.match(indexHtml, /enablejsapi=1/);
  assert.match(indexHtml, /loop=0/);
  assert.match(indexHtml, /function stopAllPlayers\(\)/);
  assert.match(indexHtml, /if \(ytState === 0\) onTrackEnded\('youtube-ended'\);/);
  assert.match(indexHtml, /window\.addEventListener\('pagehide', revokeObjectUrls\);/);
  assert.match(indexHtml, /window\.addEventListener\('beforeunload', revokeObjectUrls\);/);
  assert.match(indexHtml, /const DEFAULT_WORKER_URL = 'https:\/\/aiu-dj-worker\.musicman12091\.workers\.dev';/);
});

test('v5.0: local-only PC host deck — zero guest UI, zero Pending, zero KV sync, cover art & runtimes', () => {
  const page = outsideCompiledCss(indexHtml);
  assert.doesNotMatch(page, /Copy guest link/i);
  assert.doesNotMatch(page, /submit\.html/i);
  assert.doesNotMatch(page, /id="tabPending"/);
  assert.doesNotMatch(page, /id="btnCopyGuestLink"/);
  assert.doesNotMatch(page, /Read-only \(no host key\)/);
  assert.doesNotMatch(page, /async function pushQueue/);
  assert.doesNotMatch(page, /async function pullQueue/);
  assert.doesNotMatch(page, /async function pollInbox/);
  assert.doesNotMatch(page, /async function resetRemote/);
  assert.match(page, /id="npCoverWrap"/);
  assert.match(page, /id="preCueCoverWrap"/);
  assert.match(page, /id="npRuntime"/);
  assert.match(page, /id="preCueRuntime"/);
  assert.match(page, /id="playlistTotalRuntime"/);
  assert.match(page, /function probeLocalFileDuration/);
  assert.match(page, /function swapToUpNext/);
  assert.match(page, /data-action="swap-up-next"/);
  assert.match(page, /const LOOKUP_TIMEOUT_MS = 8000;/);
});

// ---------- ALPHA v5.2: Obsidian & Kintsugi edge rails over the ZUR stage (ZUR's own page, same origin) ----------

const themeText = readFileSync(new URL('../theme.css', import.meta.url), 'utf8');
const buildTheme = readFileSync(new URL('./build-theme.mjs', import.meta.url), 'utf8');

function tailwindBlock(html) {
  const a = html.indexOf('/* tw:start */');
  const b = html.indexOf('/* tw:end */');
  return a !== -1 && b > a ? html.slice(a, b) : '';
}

test('alpha: CSS guard keeps custom CSS in theme.css, outside the generated Tailwind block', () => {
  assert.match(themeText, /\/\* alpha-v51:start \*\/[\s\S]+\/\* alpha-v51:end \*\//);
  assert.doesNotMatch(indexHtml, /<style id="kintsugi-v51">/, 'inline kintsugi block moved to theme.css');
  for (const [name, html] of [['index.html', indexHtml], ['submit.html', submitHtml]]) {
    const tw = tailwindBlock(html);
    assert.ok(tw.length > 1000, name + ' keeps its compiled Tailwind block');
    for (const custom of ['zur-stage-frame', 'zone-a', 'zone-b', 'kintsugi', 'stage-focus', 'guest-obsidian', 'alpha-v51', 'deck-shell', 'deck-rail', 'zur-hud-open']) {
      assert.equal(tw.includes(custom), false, custom + ' must not live in the generated Tailwind block of ' + name);
    }
    assert.doesNotMatch(tw, /backdrop-filter\s*:|\.backdrop-blur/, name + ' compiled CSS has no backdrop blur');
  }
  // build-theme.mjs regenerates the palette but carries the alpha block over.
  assert.match(buildTheme, /alpha-v51:start/);
  assert.match(buildTheme, /alpha-v51:end/);
});

test('alpha: zero-blur, alpha-only zones, Kintsugi seams, tabular numbers, zero CSS requests', () => {
  const alpha = themeText.slice(themeText.indexOf('/* alpha-v51:start */'));
  for (const [name, text] of [['theme.css', themeText], ['index.html', outsideCompiledCss(indexHtml)], ['submit.html', outsideCompiledCss(submitHtml)]]) {
    for (const m of text.matchAll(/backdrop-filter\s*:\s*([^;!}]+)/g)) assert.equal(m[1].trim(), 'none', name + ': backdrop-filter must be none');
    assert.doesNotMatch(text, /backdrop-blur/, name);
    const css = name === 'theme.css' ? text : [...text.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>| style="([^"]*)"/gi)].map(m => m[1] || m[2]).join('\n');
    assert.doesNotMatch(css, /\burl\s*\(/i, name);
    if (name !== 'theme.css') assert.doesNotMatch(tailwindBlock(name === 'index.html' ? indexHtml : submitHtml), /\burl\s*\(/i);
  }
  assert.match(alpha, /--ax-panel: rgba\(11, 8, 18, 0\.88\);/);
  assert.match(alpha, /--ax-seam: rgba\(186, 46, 78, 0\.42\);/);
  assert.match(alpha, /\.kintsugi-panel \{[^}]*background-color: var\(--ax-panel\);[^}]*border: 1px solid var\(--ax-seam\);/);
  assert.match(alpha, /\.zone-a \{ z-index: 20;/);
  assert.match(alpha, /\.zone-b \{ z-index: 15;/);
  assert.match(alpha, /font-variant-numeric: tabular-nums/);
  assert.match(alpha, /--ax-bevel: inset /);
  // Zone B (the Right Playlist rail) slides right with transform / opacity / pointer-events only.
  const collapse = /body\.stage-focus \.zone-b \{([^}]*)\}/.exec(alpha);
  assert.ok(collapse, 'stage-focus collapse rule');
  assert.match(collapse[1], /opacity: 0;/);
  assert.match(collapse[1], /transform: translate3d\(calc\(100% \+ 24px\), 0, 0\);/);
  assert.match(collapse[1], /pointer-events: none;/);
  assert.doesNotMatch(collapse[1], /display|visibility|height/);
});

test('v5.2: contrast over a bright ZUR frame and on solid controls', () => {
  const color = (key) => themeText.match(new RegExp('--' + key + ': #([0-9A-F]{6});'))[1].match(/../g).map(c => parseInt(c, 16));
  const luma = rgb => rgb.reduce((sum, c, i) => {
    const v = c / 255;
    return sum + [0.2126, 0.7152, 0.0722][i] * (v <= 0.04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
  }, 0);
  const panel = [11, 8, 18].map(c => .88 * c + .12 * 219);
  for (const [fg, bg] of [['text', panel], ['text-muted', panel], ['on-crimson', color('crimson')], ['on-indigo', color('indigo')], ['on-plum', color('plum')]]) {
    assert.ok((luma(color(fg)) + .05) / (luma(bg) + .05) >= 8.1, fg);
  }
});

test('v5.2: fixed broadcast bar, responsive rails and stage click-through', () => {
  const page = outsideCompiledCss(indexHtml);
  const alpha = themeText.slice(themeText.indexOf('/* alpha-v51:start */'));
  const rule = (css, selector) => {
    const at = css.indexOf('\n' + selector + ' {');
    assert.notEqual(at, -1, selector + ' rule present');
    return css.slice(at, css.indexOf('}', at));
  };
  // Outer wrapper never takes pointer input; only the rails and the stage frame do.
  assert.match(rule(alpha, '.deck-shell'), /pointer-events: none;/);
  assert.match(rule(alpha, '.deck-rail'), /pointer-events: auto;/);
  assert.match(rule(alpha, '.deck-rail'), /width: min\(100%, calc\(100vw - 24px\)\);/);
  assert.match(rule(alpha, '#zur-stage-frame'), /pointer-events: auto;/);
  assert.match(alpha, /body\.stage-off #zur-stage-frame \{ visibility: hidden; pointer-events: none; \}/);
  assert.match(rule(alpha, '#zur-stage-frame'), /top: 44px;[^}]*height: calc\(100vh - 44px\);/);
  assert.match(rule(alpha, '.deck-header'), /position: fixed;[^}]*height: 44px;[^}]*z-index: 30;[^}]*pointer-events: auto;/);
  const wideAt = alpha.indexOf('@media (min-width: 900px) {');
  assert.notEqual(wideAt, -1);
  const wide = alpha.slice(wideAt);
  assert.match(rule(wide, '  .deck-rail'), /position: fixed;[^}]*top: 56px;[^}]*max-height: calc\(100vh - 68px\);[^}]*overflow-y: auto;/);
  assert.match(wide, /left: 16px; width: clamp\(380px, 32vw, 430px\)/);
  assert.match(wide, /right: 16px; width: clamp\(380px, 33vw, 446px\)/);
  assert.match(wide, /body\.zur-hud-open \.deck-rail-left \{ transform: translate3d\(414px, 0, 0\);/);
  assert.match(wide, /width < 1280px[\s\S]*body\.zur-hud-open \.zone-b \{[^}]*pointer-events: none/);
  assert.match(wide, /min-width: 1280px[\s\S]*max-width: calc\(\(100vw - 462px\) \/ 2\)/);
  assert.doesNotMatch(alpha.slice(0, wideAt), /zur-hud-open/);
  assert.match(rule(alpha, '.deck-rail'), /gap: 10px;/);
  assert.match(rule(alpha, '.deck-transport'), /flex-wrap: nowrap;/);
  assert.match(page, /<main id="deckMain" class="deck-shell">/);
  assert.doesNotMatch(page, /<main[^>]*\b(?:lg:)?grid/);
  assert.match(page, /<body class="deck-obsidian stage-on min-h-screen /);
  assert.match(page, /<div id="leftPlayerRail" data-rail="left" data-zone="A" class="deck-rail deck-rail-left zone-a/);
  assert.match(page, /<div id="rightPlaylistRail" data-rail="right" data-zone="B" class="deck-rail deck-rail-right kintsugi-panel zone-b/);
  const leftAt = page.indexOf('id="leftPlayerRail"');
  const rightAt = page.indexOf('id="rightPlaylistRail"');
  const mainEnd = page.indexOf('</main>');
  assert.ok(leftAt !== -1 && rightAt > leftAt && mainEnd > rightAt, 'rails in order inside the shell');
  const left = page.slice(leftAt, rightAt);
  const right = page.slice(rightAt, mainEnd);
  const head = /<header id="deckHeader" class="deck-header">([\s\S]*?)<\/header>/.exec(page);
  assert.ok(head && head.index < page.indexOf('<main'));
  assert.deepEqual([...head[1].matchAll(/id="(\w+)"/g)].map(m => m[1]),
    ['onAirPill', 'statusDot', 'statusText', 'syncChip', 'btnStageToggle', 'btnZurHud', 'btnStageFocus', 'btnReset']);
  assert.match(head[1], />AIU<[\s\S]*AI: UNDERGROUND[\s\S]*AFTERPARTY HOST DECK[\s\S]*>ON AIR<[\s\S]*>v5\.2 BETA</);
  assert.match(head[1], />ZUR HUD<\/button>/);
  assert.match(head[1], />Focus \(H\)<\/button>/);
  assert.equal((left.match(/<section [^>]*kintsugi-panel/g) || []).length, 2);
  assert.match(left, /id="playbackSpeed" for="nativeAudioPlayer"/);
  const drawer = /<details id="historyDrawer"([^>]*)>([\s\S]*?)<\/details>/.exec(right);
  assert.ok(drawer);
  assert.doesNotMatch(drawer[1], /\bopen\b/);
  assert.match(drawer[2], /<summary[^>]*>[\s\S]*id="countPlayed"[\s\S]*id="countFailed"[\s\S]*DRAWER[\s\S]*<\/summary>/);
  for (const id of ['tabPlayed', 'tabFailed', 'btnCopyAllPlayed', 'btnRequeueAllPlayed', 'historyListContainer']) {
    assert.ok(drawer[2].includes('id="' + id + '"'));
  }
  for (const id of ['nowPlayingSection', 'sunoEmbedFrame', 'nativeAudioPlayer', 'preCueSlot', 'btnAutoToggle', 'btnPauseResume', 'btnAdvanceNext', 'btnCopyChatLink', 'addTrackSection', 'inputSunoUrl', 'hostDropZone']) {
    assert.ok(left.includes('id="' + id + '"'), id + ' inside the Left Player rail');
  }
  for (const id of ['activePlaylistSection', 'queueListContainer', 'historyDrawer', 'btnCopyAllPlayed', 'btnRequeueAllPlayed', 'historyListContainer']) {
    assert.ok(right.includes('id="' + id + '"'), id + ' inside the Right Playlist rail');
    assert.equal(left.includes('id="' + id + '"'), false, id + ' not in the Left Player rail');
  }
  // The pre-cue player sits outside the rails, so a moving or scrolling rail never touches it.
  assert.ok(page.indexOf('id="sunoPreCueFrame"') < page.indexOf('<main id="deckMain"'), 'pre-cue frame is a body child before the shell');
});

test('alpha: ZUR stage frame is un-merged (no #embed=stage), same-origin sibling URL, native HUD followed by MutationObserver', () => {
  const page = outsideCompiledCss(indexHtml);
  const frame = /<iframe\s+id="zur-stage-frame"[\s\S]*?><\/iframe>/.exec(page);
  assert.ok(frame, 'stage iframe present');
  assert.match(frame[0], /allow="autoplay; microphone; display-capture; fullscreen; screen-wake-lock"/);
  assert.match(frame[0], /src="about:blank"/);
  assert.match(frame[0], /data-default-src="https:\/\/musicman12091\.github\.io\/aiu-zur-visualizer\/"/);
  assert.doesNotMatch(frame[0], /aria-hidden|tabindex|embed=stage/);
  assert.match(indexHtml, /const ZUR_DEFAULT_URL = 'https:\/\/musicman12091\.github\.io\/aiu-zur-visualizer\/';/);
  assert.match(indexHtml, /const ZUR_SIBLING_URL = '\.\.\/aiu-zur-visualizer\/';/);
  assert.match(indexHtml, /const ZUR_LOCAL_PORT = '8765';/);
  assert.doesNotMatch(indexHtml, /aiu-zur-visualizer\/#embed=stage|'embed=stage'|'&embed=stage'/, 'no URL carries #embed=stage');
  // Default URL by page location: sibling folder on github.io and on 127.0.0.1:8765, absolute fallback elsewhere.
  const src = /function zurUrlFor\(loc\) \{[\s\S]*?\n      \}\r?\n/.exec(indexHtml);
  assert.ok(src, 'zurUrlFor present');
  const zurUrlFor = new Function('ZUR_SIBLING_URL', 'ZUR_DEFAULT_URL', 'ZUR_LOCAL_PORT', src[0] + '; return zurUrlFor;')('SIBLING', 'FALLBACK', '8765');
  for (const [hostname, port, want] of [
    ['musicman12091.github.io', '', 'SIBLING'],
    ['MusicMan12091.GitHub.io', '', 'SIBLING'],
    ['127.0.0.1', '8765', 'SIBLING'],
    ['localhost', '8765', 'SIBLING'],
    ['127.0.0.1', '5500', 'FALLBACK'],
    ['localhost', '', 'FALLBACK'],
    ['notgithub.io', '', 'FALLBACK'],
    ['github.io.example.com', '', 'FALLBACK'],
    ['example.com', '8765', 'FALLBACK'],
    ['', '', 'FALLBACK']
  ]) {
    assert.equal(zurUrlFor({ hostname, port }), want, hostname + ':' + port);
  }
  assert.equal(zurUrlFor(null), 'FALLBACK');
  assert.match(indexHtml, /const fallback = zurUrlFor\(location\);/);
  // ZUR's own HUD: found on frame load, collapsed once, followed by a MutationObserver. No window blur / focus.
  assert.match(indexHtml, /stageFrame\(\)\.addEventListener\('load', onZurStageLoad\);/);
  assert.match(indexHtml, /doc\.querySelector\('\.control-hud'\)/);
  assert.match(indexHtml, /watchZurHud\(doc, panel, true\);/);
  assert.match(indexHtml, /zurHud\.observer = new MutationObserver\(/);
  assert.match(indexHtml, /doc\.getElementById\('btn-hide-hud'\)/);
  assert.match(indexHtml, /document\.body\.classList\.toggle\('zur-hud-open', zur\.hudOpen\);/);
  assert.match(indexHtml, /getElementById\('btnZurHud'\)\.addEventListener\('click', toggleZurHud\);/);
  assert.doesNotMatch(indexHtml, /addEventListener\(\s*['"](?:blur|focus|focusin|focusout)['"]/);
  assert.doesNotMatch(indexHtml, /\.onblur\s*=|\.onfocus\s*=/);
  // The director pills stay in the markup for the bridge helpers, but are not shown.
  assert.match(page, /<div id="zurPills" hidden class="hidden zur-row"/);
  assert.match(indexHtml, /const ZUR_COOLDOWN_MS = 250;/);
  assert.match(indexHtml, /get\('zurUrl'\)/);
  assert.match(indexHtml, /targetOrigin = new URL\(frame\.src\)\.origin;/);
  assert.match(indexHtml, /type: 'zur:command', action: action, requestId: requestId/);
  assert.match(indexHtml, /frame\.contentWindow\.postMessage\(msg, targetOrigin\)/);
  assert.doesNotMatch(indexHtml, /postMessage\([^)]*'\*'\)[^;]*zur/i);
  assert.match(indexHtml, /const want = zur\.on \? zur\.url : 'about:blank';/);
  for (const v of ['chill', 'club', 'chaos']) assert.match(page, new RegExp('data-zur-action="setMode" data-zur-value="' + v + '"'));
  assert.match(page, /data-zur-action="nextLook"/);
  assert.match(page, /data-zur-action="hold"/);
  // Zone A (Left Player rail) keeps the players; Zone B is the Right Playlist rail only.
  const markup = page.replace(/<script[\s\S]*?<\/script>/g, '');
  assert.equal((markup.match(/data-zone="A"/g) || []).length, 1, 'one Zone A element');
  assert.equal((markup.match(/data-zone="B"/g) || []).length, 1, 'one Zone B element');
  const npStart = page.indexOf('id="nowPlayingSection"');
  const npEnd = page.indexOf('</section>', npStart);
  const np = page.slice(npStart, npEnd);
  for (const id of ['sunoEmbedFrame', 'nativeAudioPlayer', 'preCueSlot', 'btnCopyChatLink', 'zurPills']) assert.ok(np.includes('id="' + id + '"'), id + ' inside Zone A');
  // H / Esc scoped away from inputs; nothing unmounts (inert only).
  assert.match(indexHtml, /\(e\.key === 'h' \|\| e\.key === 'H'\)/);
  assert.match(indexHtml, /isTypingTarget\(document\.activeElement\)/);
  assert.match(indexHtml, /el\.setAttribute\('inert', ''\)/);
  assert.doesNotMatch(indexHtml, /stage-overlay|btnStageOverlay|overlay-rail-hidden/);
  // Decorative SVGs never take pointer input or reach assistive tech.
  for (const svg of page.match(/<svg[^>]*>/g) || []) {
    assert.match(svg, /aria-hidden="true"/, svg);
    assert.match(svg, /pointer-events:\s*none/, svg);
  }
});

test('alpha: COPY CHAT LINK is synchronous (writeText + execCommand), 1.4 s flash, on Now Playing / queue / played', () => {
  assert.match(indexHtml, /const COPY_FLASH_MS = 1400;/);
  const fn = /function copyTextSync\(text\) \{[\s\S]*?\n      \}\r?\n/.exec(indexHtml);
  assert.ok(fn, 'copyTextSync present');
  assert.match(fn[0], /navigator\.clipboard\.writeText\(text\)/);
  assert.match(fn[0], /document\.execCommand\('copy'\)/);
  assert.doesNotMatch(fn[0], /await|\.then\(/);
  assert.match(indexHtml, /data-action="copy-link"/);
  assert.match(indexHtml, /Slots\.getCanonicalShareUrl\(state\.nowPlaying\)/);
  assert.match(indexHtml, /id="btnCopyAllPlayed"/);
  assert.match(indexHtml, /id="btnRequeueAllPlayed"/);
  const requeue = /function requeueAllPlayed\(\) \{[\s\S]*?\n      \}\r?\n/.exec(indexHtml);
  assert.ok(requeue, 'requeueAllPlayed present');
  assert.equal((requeue[0].split('offerUndo')[0].match(/saveState\(/g) || []).length, 1, 'one deck-state write per re-queue');
  assert.doesNotMatch(indexHtml, /copyTextSyncBranch|flashCopiedGold/);
});

test('beta: shared-origin isolation (aiu_beta_* write keys, read-only aiu_* fallbacks, 0 zur_state_ mutations, scoped sw eviction)', () => {
  assert.match(indexHtml, /autoNext: 'aiu_beta_auto_next_v2'/);
  assert.match(indexHtml, /aiu_beta_auto_next_v2: 'aiu_auto_next_v2'/);
  assert.match(indexHtml, /let autoAdvance = false;/);
  assert.match(indexHtml, /a\.loop = false;/);
  assert.match(indexHtml, /const STORAGE_KEY = 'aiu_beta_a57_dj_deck_v2';/);
  assert.match(indexHtml, /const LEGACY_STORAGE_KEY = 'aiu_a57_dj_deck_v2';/);
  assert.match(indexHtml, /const CACHE_KEY = 'aiu_beta_resolve_cache_v2';/);
  assert.match(indexHtml, /const LEGACY_CACHE_KEY = 'aiu_resolve_cache_v2';/);
  assert.match(indexHtml, /const OLD_CACHE_KEYS = \['aiu_beta_resolve_cache_v1'\];/);
  for (const k of ['aiu_beta_a57_dj_spike_state_v1', 'aiu_beta_suno_playback_deck', 'aiu_beta_guest_requests', 'aiu_beta_submit_draft_v1']) {
    assert.ok(indexHtml.includes("'" + k + "'"), k);
  }
  for (const k of ['aiu_a57_dj_spike_state_v1', 'aiu_suno_playback_deck', 'aiu_guest_requests', 'aiu_submit_draft_v1']) {
    assert.ok(indexHtml.includes("'" + k + "'"), 'legacy fallback key ' + k);
  }
  assert.doesNotMatch(outsideCompiledCss(indexHtml).replace(/<script[\s\S]*?<\/script>/g, ''), /\ssrc="[^"]*autoplay=1/);
  assert.match(indexHtml, /stage: 'aiu_beta_zur_stage_v1'/);
  assert.match(indexHtml, /aiu_beta_zur_stage_v1: 'aiu_zur_stage_v1'/);
  const resetBlock = indexHtml.slice(indexHtml.indexOf('const RESET_KEYS'), indexHtml.indexOf('];', indexHtml.indexOf('const RESET_KEYS')));
  assert.doesNotMatch(resetBlock, /zur_stage_v1/);
  for (const prodKey of ['aiu_a57_dj_deck_v2', 'aiu_a57_dj_spike_state_v1', 'aiu_suno_playback_deck', 'aiu_guest_requests', 'aiu_submit_draft_v1']) {
    assert.equal(resetBlock.includes("'" + prodKey + "'"), false, 'RESET_KEYS must never delete production ' + prodKey);
  }
  // submit.html & submit-uploader.js write only aiu_beta_* keys with read-only aiu_* fallbacks.
  for (const k of ['aiu_beta_worker_url', 'aiu_beta_guest_name', 'aiu_beta_guest_pin', 'aiu_beta_guest_owner', 'aiu_beta_guest_requests']) {
    assert.ok(submitHtml.includes("'" + k + "'"), 'submit.html beta key ' + k);
  }
  const uploader = readFileSync(new URL('../submit-uploader.js', import.meta.url), 'utf8');
  assert.match(uploader, /var DRAFT_KEY = 'aiu_beta_submit_draft_v1';/);
  assert.match(uploader, /var LEGACY_DRAFT_KEY = 'aiu_submit_draft_v1';/);
  assert.doesNotMatch(uploader, /removeItem\(LEGACY_DRAFT_KEY\)|setItem\(LEGACY_DRAFT_KEY/);
  // Never touch ZUR zur_state_* keys.
  const slotsJs = readFileSync(new URL('../deck-slots.js', import.meta.url), 'utf8');
  for (const [name, text] of [['index.html', indexHtml], ['submit.html', submitHtml], ['submit-uploader.js', uploader], ['deck-slots.js', slotsJs], ['sw.js', sw]]) {
    assert.doesNotMatch(text, /zur_state_/, name);
  }
  // Scoped cache eviction simulation: only stale aiu-beta-deck-shell-* caches are evicted.
  const CACHE = 'aiu-beta-deck-shell-v9';
  const shouldEvict = (key) => key.startsWith('aiu-beta-deck-shell-') && key !== CACHE;
  assert.equal(shouldEvict('aiu-beta-deck-shell-v8'), true);
  assert.equal(shouldEvict('aiu-beta-deck-shell-v9'), false);
  assert.equal(shouldEvict('aiu-deck-shell-v8'), false);
  assert.equal(shouldEvict('zur-stage-cache-v1'), false);
});

test('beta: service worker bumped to aiu-beta-deck-shell-v9, relative ./ shell, every shell file exists, 0 UTF-8 BOM', () => {
  const shell = [...sw.matchAll(/'(\.\/[^']+)'/g)].map((m) => m[1]);
  assert.ok(shell.length >= 10, 'shell list parsed');
  for (const p of shell) assert.ok(existsSync(new URL('../' + p.slice(2), import.meta.url)), 'sw.js shell entry missing: ' + p);
  assert.doesNotMatch(sw, /musicman12091\.github\.io|aiu-zur-visualizer/);
  for (const rel of ['index.html', 'submit.html', 'submit-uploader.js', 'theme.css', 'deck-slots.js', 'manifest.json', 'sw.js', 'README.md']) {
    const buf = readFileSync(new URL('../' + rel, import.meta.url));
    assert.notEqual(buf.subarray(0, 3).toString('hex'), 'efbbbf', rel + ' must not have a UTF-8 BOM');
  }
  const gitignore = readFileSync(new URL('../.gitignore', import.meta.url), 'utf8');
  assert.match(gitignore, /^scratch\/\s*$/m);
  assert.match(gitignore, /^node_modules\/\s*$/m);
});
