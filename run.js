// Actors War Arena - cloud live streamer.
// Xvfb (virtual screen) + Chromium (sirf game) + ffmpeg (1080x1920 30fps) -> YouTube RTMP.
// Phone ki zaroorat nahi: game ka video + game ki awaaz (music, effects, commentary) hi stream hoti hai.
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
let pw; try { pw = require("playwright-core"); } catch (_) { pw = require("playwright"); }
const { chromium } = pw;

const env = process.env;
const W = +env.VIDEO_W || 1080, H = +env.VIDEO_H || 1920, FPS = +env.VIDEO_FPS || 30;
const DISPLAY = env.DISPLAY_NUM || ":99";
const RAF_FPS = env.RAF_FPS === undefined ? 30 : +env.RAF_FPS;            // game ko stream ke fps (30) se zyada draw na karne do; 0 = band
const OUT_W = +env.OUT_W || W, OUT_H = +env.OUT_H || H;   // stream ka size (kam karo to CPU kam lagta hai: 720 x 1280)
const RS = +env.RENDER_SCALE || 0.5;                   // aadhi resolution par render (smooth), ffmpeg 1080x1920 tak upscale. 1 = poora render (bhari)
const RW = Math.round(W * RS / 2) * 2, RH = Math.round(H * RS / 2) * 2;
const DURATION_SEC = +env.DURATION_SEC || 11 * 3600;   // timer; AUTO END: iske baad final round ka winner aane tak
const HARD_CAP_SEC = +env.HARD_CAP_SEC || 0;           // 0 = koi nahi; warna itne second baad zabardasti band
const BALL_PCT = +env.BALL_PCT || 200;
const TRANS_PCT = env.TRANS_PCT === undefined ? 50 : +env.TRANS_PCT;
const MUSIC_VOL = env.MUSIC_VOL === undefined ? 15 : +env.MUSIC_VOL;
const BITRATE = env.VIDEO_KBPS || "4500";
const PRESET = env.X264_PRESET || "ultrafast";
const OUT_FILE = env.OUT_FILE || "";                   // test: file mein likho, YouTube par nahi
const RTMP = (env.STREAM_URL || "rtmp://a.rtmp.youtube.com/live2").replace(/\/$/, "") + "/" + (env.STREAM_KEY || "");
if (!OUT_FILE && !env.STREAM_KEY) { console.error("STREAM_KEY set nahi hai"); process.exit(2); }

const GAME_DIR = path.resolve(env.GAME_DIR || (fs.existsSync(path.join(__dirname, "index.html")) ? __dirname : path.join(__dirname, "..", "app", "src", "main", "assets")));
const MUSIC = path.resolve(env.MUSIC_FILE || (fs.existsSync(path.join(__dirname, "bgm.mp3")) ? path.join(__dirname, "bgm.mp3") : path.join(__dirname, "music", "bgm.mp3")));
const TTS_DIR = path.join(env.TMPDIR || "/tmp", "awa-tts");
fs.mkdirSync(TTS_DIR, { recursive: true });
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- commentary awaaz (phone TTS ki jagah): edge-tts, na ho to espeak-ng ----------
const ttsInflight = new Map();
function runProc(cmd, args, ms) {   // peeche chalne wali (non-blocking) process, kam priority par
  return new Promise(res => {
    let p; try { p = spawn("nice", ["-n", "10", cmd, ...args], { stdio: "ignore" }); } catch (_) { return res(false); }
    const t = setTimeout(() => { try { p.kill("SIGKILL"); } catch (_) {} }, ms);
    p.on("error", () => { clearTimeout(t); res(false); });
    p.on("close", code => { clearTimeout(t); res(code === 0); });
  });
}
function makeTts(text, male) {
  const key = crypto.createHash("md5").update((male ? "m:" : "f:") + text).digest("hex");
  const mp3 = path.join(TTS_DIR, key + ".mp3");
  if (fs.existsSync(mp3)) return Promise.resolve(mp3);
  if (ttsInflight.has(key)) return ttsInflight.get(key);
  const pr = (async () => {
    const voice = male ? "en-US-GuyNeural" : "en-US-JennyNeural";
    if (await runProc("edge-tts", ["--voice", voice, "--text", text, "--write-media", mp3 + ".tmp"], 20000) && fs.existsSync(mp3 + ".tmp")) { fs.renameSync(mp3 + ".tmp", mp3); return mp3; }
    const wav = path.join(TTS_DIR, key + ".wav");
    if (await runProc("espeak-ng", ["-v", male ? "en-us+m3" : "en-us+f3", "-s", "150", "-w", wav, text], 10000) && fs.existsSync(wav)) { fs.renameSync(wav, mp3); return mp3; }
    return null;
  })().finally(() => ttsInflight.delete(key));
  ttsInflight.set(key, pr);
  return pr;
}

// ---------- chhota web server: game + music + tts ----------
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/tts") {
    const f = await makeTts(u.searchParams.get("text") || "", u.searchParams.get("male") === "1");
    if (!f) { res.writeHead(500); return res.end(); }
    res.writeHead(200, { "content-type": "audio/mpeg" });
    return fs.createReadStream(f).pipe(res);
  }
  if (u.pathname === "/bgm.mp3") { res.writeHead(200, { "content-type": "audio/mpeg" }); return fs.createReadStream(MUSIC).pipe(res); }
  if (u.pathname === "/blank") { res.writeHead(200, { "content-type": "text/html" }); return res.end("<!doctype html><title>x</title>"); }
  const f = path.join(GAME_DIR, u.pathname === "/" ? "index.html" : u.pathname.replace(/\.\./g, ""));
  if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "content-type": f.endsWith(".html") ? "text/html" : "application/octet-stream" });
  fs.createReadStream(f).pipe(res);
});

// ---------- ffmpeg: x11grab video + game audio (PCM pipe) ----------
const SR = 44100, BYTES_PER_SEC = SR * 4;
let ff = null, ffWanted = false, pcmQueue = [], pcmQueued = 0, lastTick = 0, pcmTimer = null;
function pushPcm(buf) {
  pcmQueue.push(buf); pcmQueued += buf.length;
  while (pcmQueued > BYTES_PER_SEC * 2) { pcmQueued -= pcmQueue.shift().length; }   // 2 sec se zyada jama nahi
}
function pcmTick() {   // lagatar audio: game ki awaaz, warna khamoshi (YouTube ko gap pasand nahi)
  const now = Date.now();
  let need = Math.floor((now - lastTick) / 1000 * SR) * 4;
  lastTick = now;
  if (!ff || !ff.stdio[3] || !ff.stdio[3].writable) return;
  if (ff.stdio[3].writableLength > BYTES_PER_SEC / 2) return;   // ffmpeg peeche hai: audio jama mat karo (sync nahi bigadta)
  const out = Buffer.alloc(need);
  let o = 0;
  while (o < need && pcmQueue.length) {
    const c = pcmQueue[0], n = Math.min(c.length, need - o);
    c.copy(out, o, 0, n); o += n; pcmQueued -= n;
    if (n === c.length) pcmQueue.shift(); else pcmQueue[0] = c.subarray(n);
  }
  try { ff.stdio[3].write(out); } catch (_) {}
}
function startFfmpeg() {
  const args = ["-hide_banner", "-loglevel", env.FF_LOG || "warning", "-stats", "-stats_period", env.FF_STATS_PERIOD || "60",
    "-thread_queue_size", "512", "-f", "x11grab", "-framerate", String(FPS), "-video_size", `${RW}x${RH}`, "-draw_mouse", "0", "-i", DISPLAY + ".0",
    "-thread_queue_size", "512", "-f", "s16le", "-ar", String(SR), "-ac", "2", "-i", "pipe:3",
    "-vf", `scale=${OUT_W}:${OUT_H}:flags=fast_bilinear`, "-c:v", "libx264", "-preset", PRESET, "-tune", "zerolatency", "-pix_fmt", "yuv420p", "-r", String(FPS),
    "-b:v", BITRATE + "k", "-maxrate", BITRATE + "k", "-bufsize", (BITRATE * 2) + "k", "-g", String(FPS * 2), "-keyint_min", String(FPS * 2),
    "-c:a", "aac", "-b:a", "128k", "-ar", String(SR)];
  if (OUT_FILE) args.push("-t", String(env.TEST_SECONDS || 60), "-y", OUT_FILE);
  else args.push("-f", "flv", RTMP);
  ff = spawn("nice", ["-n", "-5", "ffmpeg", ...args], { stdio: ["pipe", "inherit", "inherit", "pipe"] });
  lastTick = Date.now();
  ff.stdio[3].on("error", () => {});
  ff.on("exit", code => {
    log("ffmpeg band, code", code);
    ff = null;
    if (ffWanted && !OUT_FILE) setTimeout(() => { if (ffWanted && !ff) { log("ffmpeg dobara shuru (net/YouTube reconnect)"); startFfmpeg(); } }, 3000);
  });
}
async function stopFfmpeg() {
  ffWanted = false;
  if (!ff) return;
  const p = ff;
  await new Promise(res => { p.once("exit", res); try { p.stdio[3].end(); p.stdin.write("q"); } catch (_) {} setTimeout(() => { try { p.kill("SIGKILL"); } catch (_) {} }, 8000); });
}

// ---------- page ke andar ka "phone" (AndroidLive bridge) ----------
const SHIM = `(() => {
  const dur = ${JSON.stringify(DURATION_SEC)};
  try {
    localStorage.setItem("awa_live_duration_sec", String(dur));
    localStorage.setItem("awa_live_end_mode", "auto");
    localStorage.setItem("awa_ball_size_pct", String(${BALL_PCT}));
    localStorage.setItem("awa_circle_trans_pct", String(${TRANS_PCT}));
    localStorage.removeItem("awa_live_end_at");
  } catch (_) {}
  let running = false;
  if (${RAF_FPS} > 0) { const iv = 1000 / ${RAF_FPS}; let last = -1e9; const orig = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = function (cb) { return orig(function tick(t) { if (t - last >= iv - 2) { last = t; cb(t); } else orig(tick); }); }; }
  window.AndroidLive = {
    isRecMode: () => false, isLiveEnabled: () => true, hasKey: () => true,
    isLiveRunning: () => running,
    isLockAdminActive: () => true, requestLockAdmin: () => {},
    startLive: () => { running = true; window.__nodeStart(); window.__awaCapture && window.__awaCapture(true); setTimeout(() => window.__liveEvent("connected"), 300); },
    stopLive: () => { running = false; window.__nodeEnd("stopLive"); },
    endLiveAndLock: () => { running = false; window.__nodeEnd("endLiveAndLock"); },
    getUrl: () => "rtmp://a.rtmp.youtube.com/live2", getFps: () => ${FPS}, getRes: () => 1080, getKbps: () => 0,
    setRecMode: () => {}, setLiveEnabled: () => {}, saveVideo: () => {}, save: () => true, getLastEvent: () => "", getLastStop: () => "", clearLiveLog: () => {},
    logStop: () => {}, getLiveLog: () => "", openLink: () => {}, prefetchVoice: (json, male) => { try { window.__nodePrefetch(json, !!male); } catch (_) {} },
    pushAudio: (b64) => window.__nodeAudio(b64),
    speak: (text, male) => { if (window.__awaPlayVoice) window.__awaPlayVoice("/tts?male=" + (male ? 1 : 0) + "&text=" + encodeURIComponent(text)); else if (window.__androidTtsDone) window.__androidTtsDone(); }
  };
})();`;
const FULLBLEED = `
  html,body{background:#000 !important;overflow:hidden !important}
  .stadium-backdrop{padding:0 !important;min-height:100vh !important;height:100vh !important}
  .phone-arena-frame{max-width:none !important;width:100vw !important;height:100vh !important;border-radius:0 !important;border:0 !important;box-shadow:none !important}
  *{cursor:none !important}`;

(async () => {
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + server.address().port;
  log("server", base, "game:", GAME_DIR);

  const xvfb = spawn("Xvfb", [DISPLAY, "-screen", "0", `${RW}x${RH}x24`, "-nolisten", "tcp"], { stdio: "ignore" });
  await sleep(1500);
  const scale = RW / 500;                       // Chrome ki min window width 500 CSS px hai: 500 x 889 CSS px * 2.16 = 1080x1920
  const ctx = await chromium.launchPersistentContext(path.join(env.TMPDIR || "/tmp", "awa-profile-" + process.pid), {
    executablePath: env.CHROME_PATH || undefined, headless: false, viewport: null,
    env: { ...env, DISPLAY },
    ignoreDefaultArgs: ["--enable-automation"],
    args: ["--kiosk", "--window-position=0,0", `--window-size=500,${Math.round(RH / scale)}`,
      `--force-device-scale-factor=${scale}`, "--autoplay-policy=no-user-gesture-required", "--no-sandbox",
      "--disable-infobars", "--no-first-run", "--hide-scrollbars", "--disable-session-crashed-bubble", "--noerrdialogs"]
  });
  const browser = { close: () => ctx.close() };
  const page = ctx.pages()[0] || await ctx.newPage();
  page.on("pageerror", e => log("PAGEERR", e.message));

  let ended = false, endTimer = null, startPending = false;
  const finish = async (why) => {
    if (ended) return; ended = true;
    log("AAKHRI: ", why);
    await sleep(4000);                     // aakhri frame / "Grand Champion" screen stream mein chali jaye
    await stopFfmpeg();
    clearInterval(pcmTimer);
    try { await browser.close(); } catch (_) {}
    xvfb.kill(); server.close();
    process.exit(0);
  };
  await page.exposeFunction("__nodeAudio", b64 => { if (ffWanted) pushPcm(Buffer.from(b64, "base64")); });
  await page.exposeFunction("__nodeStart", async () => {
    if (ffWanted || startPending) return;
    startPending = true;
    // Menu screen stream mein na aaye: ffmpeg tab shuru karo jab game screen sach mein dikhne lage
    const t0 = Date.now();
    while (Date.now() - t0 < 60000) {
      const gameShown = await page.evaluate(() => {
        const m = document.getElementById("menuOptionsScreen");
        return !m || getComputedStyle(m).display === "none" || m.offsetParent === null;
      }).catch(() => false);
      if (gameShown) break;
      await sleep(250);
    }
    await sleep(1500);                      // game ke pehle frames set ho jayein
    ffWanted = true; startFfmpeg(); pcmTimer = setInterval(pcmTick, 20); log("stream shuru (game screen dikh rahi hai)");
  });
  let prefetchChain = Promise.resolve();
  await page.exposeFunction("__nodePrefetch", (json, male) => {
    let list = []; try { list = JSON.parse(json); } catch (_) {}
    for (const t of list.slice(0, 40)) prefetchChain = prefetchChain.then(() => makeTts(String(t), male)).catch(() => {});
  });
  await page.exposeFunction("__nodeEnd", why => finish("game ne live band ki (" + why + ")"));
  await page.addInitScript(SHIM);

  // music ko game ki apni IndexedDB mein slot 1 (Music 1) mein rakho: loop ho kar bajta rahega
  await page.goto(base + "/blank");
  await page.evaluate(async () => {
    const blob = await (await fetch("/bgm.mp3")).blob();
    await new Promise((ok, no) => {
      const rq = indexedDB.open("awa_music", 1);
      rq.onupgradeneeded = () => { if (!rq.result.objectStoreNames.contains("tracks")) rq.result.createObjectStore("tracks"); };
      rq.onsuccess = () => { const tx = rq.result.transaction("tracks", "readwrite"); tx.objectStore("tracks").put({ name: "bgm.mp3", blob }, 0); tx.oncomplete = ok; tx.onerror = no; };
      rq.onerror = no;
    });
  });
  await page.goto(base + "/index.html");
  await page.addStyleTag({ content: FULLBLEED });
  await sleep(3000);
  const click = sel => page.evaluate(s => { const e = document.querySelector(s); if (!e) throw new Error("nahi mila: " + s); e.click(); }, sel);
  await click("#btnIntroPlay"); await sleep(1500);
  await click('.part12-count-btn[data-count="ALL"]'); await sleep(500);   // saare 200 actors
  await click("#btnPart12Auto"); await sleep(1500);                        // AUTO rounds
  await click("#btnCdTopPlay"); await sleep(1500);                         // Menu Options
  await page.evaluate(({ vol, ball, trans }) => {
    const set = (role, v) => document.querySelectorAll(`[data-role="${role}"]`).forEach(i => { i.value = String(v); i.dispatchEvent(new Event("input", { bubbles: true })); });
    set("music-vol-slider", vol); set("ball-size-slider", ball); set("circle-trans-slider", trans);
  }, { vol: MUSIC_VOL, ball: BALL_PCT, trans: TRANS_PCT });
  await sleep(500);
  await page.addStyleTag({ content: FULLBLEED });
  log("settings lagi: actors=200 ball=" + BALL_PCT + "% trans=" + TRANS_PCT + "% music=" + MUSIC_VOL + " timer=" + DURATION_SEC + "s");
  await click("#btnMoPlay");                                               // -> startLive() -> ffmpeg -> game shuru

  if (env.FPS_PROBE) setInterval(async () => { try { log("game fps:", await page.evaluate(() => new Promise(r => { let n = 0; const t0 = performance.now(); const f = () => { n++; if (performance.now() - t0 < 3000) requestAnimationFrame(f); else r(Math.round(n / 3)); }; requestAnimationFrame(f); }))); } catch (_) {} }, 8000);
  if (HARD_CAP_SEC) setTimeout(() => finish("hard cap " + HARD_CAP_SEC + "s"), HARD_CAP_SEC * 1000);
  if (OUT_FILE) setTimeout(() => finish("test khatam"), (+env.TEST_SECONDS || 60) * 1000 + 6000);
  process.on("SIGTERM", () => finish("SIGTERM"));
  process.on("SIGINT", () => finish("SIGINT"));
})().catch(e => { console.error("FATAL", e); process.exit(1); });
