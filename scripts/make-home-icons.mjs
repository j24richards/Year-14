// Redraws the phone home-screen icons (icon-192.png, icon-512.png,
// apple-touch-icon.png) and the app name in manifest.json when the league
// number goes up.
//
// The league number follows the season: it goes up by one every August 1
// (2026 season = Year 14). index.html already redraws the crest, page name and
// tab icon by itself, but Android reads its home-screen name and icon from
// manifest.json and the PNG files, which can't change on their own. The
// "Update home-screen icon and name" workflow runs this on August 1.
//
// It does nothing while manifest.json already shows the current number, so it
// is safe to run at any time. Needs Google Chrome or Chromium (GitHub's
// ubuntu-latest runners have it); set CHROME_PATH to use a specific one.
//
//   node scripts/make-home-icons.mjs            # only if the number changed
//   LEAGUE_NUM=15 node scripts/make-home-icons.mjs   # force a number (testing)

import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync, spawn } from "child_process";
import { pathToFileURL } from "url";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");

// The digit outlines and layout constants live in index.html's Year N script,
// so the icons always match the crest drawn on the page.
const m = /var DIG = (\{[\s\S]*?\}), START = (\d+), BX = ([\d.]+), BY = ([\d.]+);/.exec(html);
if (!m) throw new Error("Couldn't find the Year N digit data in index.html");
const DIG = JSON.parse(m[1]);
const START = +m[2], BX = +m[3], BY = +m[4];

function seasonYear(now) {
  // August 1 flip, by the calendar in Eastern time.
  const p = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "numeric" }).formatToParts(now);
  const y = +p.find((x) => x.type === "year").value;
  const mo = +p.find((x) => x.type === "month").value;
  return mo >= 8 ? y : y - 1;
}
const num = process.env.LEAGUE_NUM ? parseInt(process.env.LEAGUE_NUM, 10) : Math.max(1, seasonYear(new Date()) - START);
const name = "Year " + num;

const manifestPath = path.join(ROOT, "manifest.json");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
if (!process.env.LEAGUE_NUM && manifest.short_name === name) {
  console.log(`manifest.json already says ${name}. Nothing to do.`);
  process.exit(0);
}

// Same digit layout as the page: centred on BX, scaled down if wider than 60.
function digits(s) {
  let w = 0;
  for (const c of s) w += (DIG[c] || DIG["0"]).w;
  const sc = w > 60 ? 60 / w : 1;
  let x = BX - (w * sc) / 2, out = "";
  for (const c of s) {
    const g = DIG[c] || DIG["0"];
    out += `<path transform="translate(${x.toFixed(2)} ${BY}) scale(${sc})" d="${g.d}"/>`;
    x += g.w * sc;
  }
  return out;
}

const logo = /<span class="brand-logo"[^>]*>(<svg[\s\S]*?<\/svg>)<\/span>/.exec(html);
if (!logo) throw new Error("Couldn't find the header crest (.brand-logo svg) in index.html");
const svg = logo[1].replace(/(<g class="yl-num(?:-s)?"[^>]*>)[\s\S]*?(<\/g>)/g, (_, a, b) => a + digits(String(num)) + b);

function findChrome() {
  const tries = [process.env.CHROME_PATH, "google-chrome", "google-chrome-stable", "chromium", "chromium-browser"].filter(Boolean);
  for (const c of tries) {
    try { execFileSync(c, ["--version"], { stdio: "ignore", timeout: 30000 }); return c; } catch (e) {}
  }
  throw new Error("Google Chrome or Chromium is needed to draw the icons (set CHROME_PATH)");
}
const chrome = findChrome();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "icons-"));

// Talks to headless Chrome over --remote-debugging-pipe (no npm packages needed).
function openChrome() {
  const extra = process.env.CHROME_ARGS ? process.env.CHROME_ARGS.split(" ").filter(Boolean) : [];
  const proc = spawn(chrome, ["--headless", "--disable-gpu", "--no-sandbox", "--hide-scrollbars", "--remote-debugging-pipe",
    `--user-data-dir=${path.join(tmp, "profile")}`, ...extra, "about:blank"], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  const waiting = new Map();
  let buf = "", next = 0;
  proc.stdio[4].on("data", (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf("\0")) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      const w = msg.id && waiting.get(msg.id);
      if (w) { waiting.delete(msg.id); msg.error ? w.rej(new Error(msg.error.message)) : w.res(msg.result); }
    }
  });
  proc.on("exit", () => waiting.forEach((w) => w.rej(new Error("Chrome exited"))));
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const msg = { id: ++next, method, params };
    if (sessionId) msg.sessionId = sessionId;
    waiting.set(msg.id, { res, rej });
    proc.stdio[3].write(JSON.stringify(msg) + "\0");
  });
  return { send, kill: () => proc.kill() };
}

// Navy background with the crest inset 10% on each side, like the page's own
// iPhone icon.
async function draw(cdp, size, file) {
  const page = path.join(tmp, `icon-${size}.html`);
  fs.writeFileSync(page, `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;width:${size}px;height:${size}px;overflow:hidden}
body{background:linear-gradient(153.43deg,#25324a,#0e1522)}
svg{position:absolute;left:${size * 0.1}px;top:${size * 0.1}px;width:${size * 0.8}px;height:${size * 0.8}px}
</style></head><body>${svg}</body></html>`);
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: size, height: size, deviceScaleFactor: 1, mobile: false }, sessionId);
  await cdp.send("Page.navigate", { url: pathToFileURL(page).href }, sessionId);
  for (let i = 0; i < 100; i++) {
    const r = await cdp.send("Runtime.evaluate", { expression: "document.readyState", returnByValue: true }, sessionId);
    if (r.result && r.result.value === "complete") break;
    await new Promise((ok) => setTimeout(ok, 100));
  }
  const shot = await cdp.send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: size, height: size, scale: 1 } }, sessionId);
  await cdp.send("Target.closeTarget", { targetId });
  const png = Buffer.from(shot.data, "base64");
  const w = png.readUInt32BE(16), h = png.readUInt32BE(20);
  if (w !== size || h !== size) throw new Error(`Icon came out ${w}x${h}, expected ${size}x${size}`);
  fs.writeFileSync(path.join(ROOT, file), png);
  console.log(`Drew ${file} (${size}x${size}) for ${name}`);
}

const cdp = openChrome();
const timer = setTimeout(() => { cdp.kill(); console.error("Timed out drawing the icons"); process.exit(1); }, 90000);
try {
  await draw(cdp, 192, "icon-192.png");
  await draw(cdp, 512, "icon-512.png");
  await draw(cdp, 180, "apple-touch-icon.png");
} finally {
  clearTimeout(timer);
  cdp.kill();
}

manifest.name = manifest.name.replace(/Year\s+\d+/i, name);
manifest.short_name = manifest.short_name.replace(/Year\s+\d+/i, name);
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
console.log(`manifest.json now says ${manifest.short_name}`);
fs.rmSync(tmp, { recursive: true, force: true });
