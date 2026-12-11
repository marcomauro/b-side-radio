// ============================================
// B-SIDE Radio - Stream resilience test (Playwright, headless Chromium)
// ============================================
//
// Reproduces the mid-stream failures behind "the radio keeps cutting out":
//   1. hang   — after playback starts, a range request never gets an answer
//               (network drop). The element sits in 'waiting' forever and,
//               being never paused, the old recovery bailed on isPlaying.
//               Expected: the stall watchdog reloads the stream and playback
//               resumes on the SAME episode at (about) the same position.
//   2. error  — a range request fails with HTTP 503 mid-stream.
//               Expected: no "Puntata non disponibile", no skip to another
//               episode; playback resumes on the same episode.
//
// The audio is served in small 206 chunks so the media element keeps issuing
// range requests while it plays (a full response would be buffered at once
// and no mid-stream failure could be injected).

import { chromium } from 'playwright';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, normalize } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const CHROME = process.env.CHROME_PATH || '/opt/pw-browsers/chromium';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png'
};

// 8 kHz mono 16-bit = 16 KB/s; CHUNK bytes ~= 2 s of audio per range response.
const CHUNK = 32 * 1024;
const THROTTLE_MS = 2000;
// Chromium's WAV demuxer reads ~256 KB before it reports metadata. The head
// of the file is therefore served at full speed (as a real CDN mp3 start
// would be); throttling and fault injection apply only past it.
const HEAD_BYTES = 288 * 1024;

function makeWav(seconds = 600, sampleRate = 8000, freq = 220) {
  const n = seconds * sampleRate;
  const dataLen = n * 2;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataLen, 40);
  for (let i = 0; i < n; i++) {
    const s = Math.sin((2 * Math.PI * freq * i) / sampleRate) * 0.25 * 32767;
    buf.writeInt16LE(s | 0, 44 + i * 2);
  }
  return buf;
}
const WAV = makeWav();

function startServer() {
  const server = http.createServer(async (req, res) => {
    try {
      let path = decodeURIComponent(req.url.split('?')[0]);
      if (path === '/') path = '/index.html';
      const file = normalize(join(ROOT, path));
      if (!file.startsWith(ROOT)) { res.writeHead(403).end(); return; }
      const body = await readFile(file);
      const ext = file.slice(file.lastIndexOf('.'));
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404).end('not found');
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

let passed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log(`  ✓ ${msg}`); }
  else { throw new Error(`ASSERTION FAILED: ${msg}`); }
}

// Failure injection: 'none' | 'hang' | 'error'. Only requests past
// HEAD_BYTES are affected, i.e. genuinely mid-stream ones.
let fault = 'none';
let faultHits = 0;

async function main() {
  const { server, port } = await startServer();
  const browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--autoplay-policy=no-user-gesture-required', '--no-sandbox']
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });

  await context.addInitScript(() => {
    if (navigator.serviceWorker) {
      navigator.serviceWorker.register = () => new Promise(() => {});
    }
    // Episode mode: no section boundaries / crossfades to interfere.
    localStorage.setItem('bsideradio-mode', 'episode');
  });

  await context.route('https://media.capital.it/**', async (route) => {
    const range = route.request().headers()['range'];
    const m = /bytes=(\d+)-(\d*)/.exec(range || '');
    const start = m ? parseInt(m[1], 10) : 0;
    if (start >= HEAD_BYTES && fault !== 'none') {
      faultHits++;
      if (fault === 'hang') return;           // never answered: network drop
      await route.fulfill({ status: 503, body: '' });
      return;
    }
    // Throttle so download speed ~= playback speed (a real stream): the
    // element only ever has a few seconds buffered, so a fault bites quickly.
    if (start >= HEAD_BYTES) await new Promise((r) => setTimeout(r, THROTTLE_MS));
    const total = WAV.length;
    const reqEnd = m && m[2] ? parseInt(m[2], 10) : total - 1;
    const end = Math.min(reqEnd, start + CHUNK - 1, total - 1);
    await route.fulfill({
      status: 206,
      headers: {
        'Content-Type': 'audio/wav',
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': String(end - start + 1)
      },
      body: WAV.subarray(start, end + 1)
    });
  });

  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const dateVal = () => page.$eval('#datePicker', (el) => el.value);
  const ct = () => page.$eval('#audio', (a) => a.currentTime);
  const toastTxt = () => page.$eval('#toast', (el) => el.textContent);

  await page.goto(`http://127.0.0.1:${port}/index.html`, { waitUntil: 'load' });
  await page.waitForFunction(() => /Puntata del/.test(document.getElementById('toast').textContent));
  await page.click('#playBtn');
  // Play past the fast-served head so every further request is mid-stream.
  const headSecs = HEAD_BYTES / 16000;
  await page.waitForFunction((h) => document.getElementById('audio').currentTime > h + 2, headSecs, { timeout: 60000 });

  async function scenario(name, kind) {
    console.log(`\n[${name}] mid-stream ${kind}`);
    const date = await dateVal();
    const before = await ct();
    fault = kind;
    faultHits = 0;
    // Wait until the fault actually bites (playback stops advancing).
    await page.waitForFunction(() => {
      const a = document.getElementById('audio');
      const w = window.__ct || (window.__ct = { t: a.currentTime, n: 0 });
      if (Math.abs(a.currentTime - w.t) < 0.01) w.n++; else { w.t = a.currentTime; w.n = 0; }
      return w.n > 10;
    }, null, { polling: 200, timeout: 90000 });
    await page.evaluate(() => { delete window.__ct; });
    // While stuck the element may already be mid-reload (currentTime 0), so
    // take the stop point from the engine's saved position.
    const stoppedAt = Math.max(await ct(), await page.evaluate(async () => {
      const { Engine } = await import('./js/engine.js');
      return Engine.position.current;
    }));
    assert(faultHits > 0 && stoppedAt >= before,
      `fault injected on a mid-stream request (${faultHits}x), playback stopped at ${stoppedAt.toFixed(1)}s`);

    // Network comes back after a few seconds.
    await page.waitForTimeout(2000);
    fault = 'none';

    await page.waitForFunction((t) => document.getElementById('audio').currentTime > t + 2,
      stoppedAt, { timeout: 30000 });
    const resumed = await ct();
    assert(resumed > stoppedAt, `playback resumed and advances (${stoppedAt.toFixed(1)}s → ${resumed.toFixed(1)}s)`);
    assert(resumed < stoppedAt + 12, 'resumed where it stopped, not restarted or skipped ahead');
    assert((await dateVal()) === date, `still on the same episode (${date})`);
    assert(!/non disponibile/.test(await toastTxt()), 'no "Puntata non disponibile" warning');
    const paused = await page.$eval('#audio', (a) => a.paused);
    assert(!paused, 'radio is still playing');
  }

  await scenario('1', 'hang');
  await scenario('2', 'error');

  assert(errors.length === 0, `no uncaught page errors (${errors.length})`);

  await browser.close();
  server.close();
  console.log(`\n✅ All checks passed (${passed} assertions).`);
}

main().catch((e) => {
  console.error('\n❌', e.message);
  process.exit(1);
});
