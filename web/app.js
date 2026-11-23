"use strict";
// MEGAzine BBS — terminal client. Talks to the board server at API.

// ---------------------------------------------------------------- config
const API = (((document.querySelector('meta[name="bbs-api"]') || {}).content) || "").replace(/^\/\*.*\*\/$/, "").replace(/\/$/, "");
const PHONE = "1-716-555-2455";
// Modems the caller can dial with. cps = characters per second over the line (bps / 10).
const MODEMS = [
  { id: "300",   label: "300 baud",       year: 1980, cps: 30,   hs: "bell103", connect: "CONNECT 300" },
  { id: "1200",  label: "1200 baud",      year: 1984, cps: 120,  hs: "v22",     connect: "CONNECT 1200" },
  { id: "2400",  label: "2400 baud",      year: 1986, cps: 240,  hs: "v22",     connect: "CONNECT 2400/ARQ" },
  { id: "9600",  label: "9600 baud",      year: 1990, cps: 960,  hs: "v32",     connect: "CONNECT 9600/ARQ/V32/LAPM" },
  { id: "14400", label: "14.4k",          year: 1992, cps: 1440, hs: "v32bis",  connect: "CONNECT 14400/ARQ/V32BIS/LAPM/V42BIS" },
  { id: "28800", label: "28.8k",          year: 1994, cps: 2880, hs: "v34",     connect: "CONNECT 28800/ARQ/V34/LAPM/V42BIS" },
  { id: "33600", label: "33.6k",          year: 1996, cps: 3360, hs: "v34",     connect: "CONNECT 33600/ARQ/V34/LAPM/V42BIS" },
  { id: "56000", label: "56k",            year: 1998, cps: 5300, hs: "v90",     connect: "CONNECT 53333/ARQ/V90/LAPM/V42BIS" },
  { id: "eth",   label: "Ethernet (telnet)", year: 1999, cps: 100000, telnet: true },
];
let MODEM = MODEMS[4];
try { const m = MODEMS.find(x => x.id === localStorage.getItem("tankz-modem")); if (m) MODEM = m; } catch (e) {}
const LOCAL_CPS = 6000;            // the terminal program itself, before you're connected
let CPS = LOCAL_CPS;
const IDLE_LIMIT_MIN = 5;
const ART = /*__ART__*/null;

// ---------------------------------------------------------------- dom
const $ = id => document.getElementById(id);
const scr = $("scr"), scroll = $("scroll"), crt = $("crt"), kbd = $("kbd"), picker = $("picker");
const stMode = $("st-mode"), stNode = $("st-node"), stTime = $("st-time"), stUser = $("st-user");
const bSnd = $("b-snd"), bHang = $("b-hang"), keysEl = $("keys"), stPage = $("st-page");
const live = document.createElement("span");
scr.appendChild(live);

// ---------------------------------------------------------------- fit 80 columns
let charRatio = 0.5;
function measure() {
  const p = document.createElement("span");
  p.style.cssText = "position:absolute;visibility:hidden;white-space:pre;font-size:100px;font-family:" + getComputedStyle(scr).fontFamily;
  p.textContent = "M".repeat(80);
  document.body.appendChild(p);
  charRatio = p.getBoundingClientRect().width / 100;
  p.remove();
}
function fit() {
  const w = scroll.clientWidth - 2 * parseFloat(getComputedStyle(scroll).paddingLeft) - 2;
  const cap = document.body.classList.contains("full") ? 44 : 26;   // bigger letters when full screen
  scr.style.fontSize = Math.max(6, Math.min(cap, w / charRatio)).toFixed(2) + "px";
}
measure(); fit();
if (document.fonts) document.fonts.load("20px VT323").then(() => { measure(); fit(); }).catch(() => {});
new ResizeObserver(fit).observe(scroll);

// ---------------------------------------------------------------- abortable session plumbing
class Hangup extends Error {}
class BoardError extends Error {}
const pending = new Set();
function track(executor) {
  return new Promise((res, rej) => {
    const entry = { rej };
    pending.add(entry);
    executor(v => { pending.delete(entry); res(v); }, e => { pending.delete(entry); rej(e); }, entry);
  });
}
function sleep(ms) {
  return track((res, rej, entry) => { const t = setTimeout(res, ms); entry.cancel = () => clearTimeout(t); });
}

// ---------------------------------------------------------------- terminal output
let Q = [], drainers = [], running = false, fast = false, lastT = 0;
let curNode = null, curCls = "", gen = 0, fg = 7, bg = 0;

function parse(str) {
  const ops = [];
  let buf = "";
  const flush = () => { if (buf) { ops.push({ text: buf, fg, bg }); buf = ""; } };
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "|" && /\d\d/.test(str.substr(i + 1, 2))) {
      flush();
      const n = +str.substr(i + 1, 2);
      if (n < 16) fg = n; else if (n < 24) bg = n - 16;
      i += 2; continue;
    }
    if (ch === "{" && str[i + 2] === "}" && str[i + 1] !== undefined) {
      flush(); ops.push({ hk: str[i + 1].toUpperCase(), fg, bg }); i += 2; continue;
    }
    buf += ch;
  }
  flush();
  return ops;
}
function cls() { Q.push({ cls: true }); }
function kick() { if (!running) { running = true; lastT = performance.now(); requestAnimationFrame(step); } }
function out(str) {
  Q.push(...parse(str));
  kick();
  return track((res, rej, entry) => drainers.push({ res, entry }));
}
function outNow(str) { for (const op of parse(str)) appendOp(op); scrollDown(); }
function appendText(text, f, b) {
  const c = "f" + f + (b ? " b" + b : "");
  if (curNode && curCls === c && curNode.parentNode && curNode.parentNode.nextSibling === live) {
    curNode.appendData(text);
  } else {
    const s = document.createElement("span");
    s.className = c;
    curNode = document.createTextNode(text);
    s.appendChild(curNode);
    scr.insertBefore(s, live);
    curCls = c;
  }
}
function appendOp(op) {
  if (op.cls) { while (scr.firstChild !== live) scr.removeChild(scr.firstChild); curNode = null; return 0; }
  if (op.el) { scr.insertBefore(op.el, live); curNode = null; return 1; }
  if (op.hk) {
    const s = document.createElement("span");
    s.className = "hk" + (op.bg ? " b" + op.bg : ""); s.dataset.k = op.hk; s.dataset.g = gen; s.setAttribute("role", "button");
    s.innerHTML = '<span class="br">[</span><span class="k"></span><span class="br">]</span>';
    s.querySelector(".k").textContent = op.hk;
    scr.insertBefore(s, live); curNode = null;
    return 3;
  }
  appendText(op.text, op.fg, op.bg);
  return op.text.length;
}
function step(t) {
  let budget = fast ? 1e9 : Math.max(1, Math.round((t - lastT) / 1000 * CPS));
  lastT = t;
  while (budget > 0 && Q.length) {
    const op = Q[0];
    if (op.text !== undefined && op.text.length > budget) {
      appendText(op.text.slice(0, budget), op.fg, op.bg);
      op.text = op.text.slice(budget); budget = 0;
    } else { budget -= appendOp(op); Q.shift(); }
  }
  while (scr.childNodes.length > 4000) scr.removeChild(scr.firstChild);
  scrollDown();
  if (Q.length) requestAnimationFrame(step);
  else {
    running = false; fast = false;
    const d = drainers; drainers = [];
    d.forEach(x => { pending.delete(x.entry); x.res(); });
    if (want) Promise.resolve().then(drainTypeahead);
  }
}
function scrollDown() { scroll.scrollTop = scroll.scrollHeight; }
function outEl(cssClass) {
  const s = document.createElement("span"); s.className = cssClass || "f7";
  Q.push({ el: s }); kick();
  return track((res, rej, entry) => drainers.push({ res: () => res(s), entry })).then(() => s);
}

// ---------------------------------------------------------------- input
let want = null, lastInput = Date.now();
function renderLive() {
  live.textContent = "";
  if (want && want.type === "line" && want.prompt) {
    const pr = document.createElement("span"); pr.className = "prompt"; pr.textContent = want.prompt;
    live.appendChild(pr);
  }
  if (want && want.type === "line") {
    const t = document.createElement("span"); t.className = "f15";
    t.textContent = want.mask ? "*".repeat(want.buf.length) : want.buf;
    live.appendChild(t);
  }
  const c = document.createElement("span"); c.className = "cur"; c.textContent = "_";
  live.appendChild(c);
  scrollDown();
  updateKeys();
}
function updateKeys() {
  keysEl.textContent = "";
  const add = (k, label, fn) => {
    const b = document.createElement("button"); b.type = "button";
    if (k) { const kb = document.createElement("b"); kb.textContent = k; b.appendChild(kb); }
    b.appendChild(document.createTextNode(label));
    b.addEventListener("click", fn); keysEl.appendChild(b);
  };
  if (want && want.type === "line") { add("", "Tap to type", () => kbd.focus()); add("", "ENTER", () => feed("\r")); }
  else if (want && !want.keys) add("", "Continue", () => feed(" "));
  else if (want) {
    const seen = new Set();
    scr.querySelectorAll(".hk:not(.stale)").forEach(h => {
      const k = h.dataset.k;
      if (+h.dataset.g !== gen || seen.has(k) || !want.keys.has(k)) return;
      seen.add(k);
      let txt = "", n = h.nextSibling;
      while (n && n !== live && !(n.classList && n.classList.contains("hk")) && txt.length < 60) { txt += n.textContent; n = n.nextSibling; }
      const label = (txt.split(/\s{2,}|\n/).map(x => x.trim()).filter(Boolean)[0] || "").slice(0, 24);
      add(k, label, () => feed(k));
    });
  }
  keysEl.hidden = !keysEl.children.length;
}
renderLive();
function staleHotkeys() { gen++; scr.querySelectorAll(".hk:not(.stale)").forEach(h => h.classList.add("stale")); }
function readKey(keys, opts = {}) {
  return track((res, rej, entry) => {
    want = { type: "key", keys: keys ? new Set(keys.toUpperCase().split("")) : null, enter: opts.enter, sync: opts.sync, res: k => { staleHotkeys(); res(k); }, entry };
    renderLive();
    drainTypeahead();
  });
}
function anyKey(msg) {
  return out(msg || "\n|08[|07press any key|08]").then(() => readKey(null)).then(() => outNow("\n"));
}
function readLine(opts = {}) {
  return track((res, rej, entry) => {
    want = { type: "line", buf: opts.value || "", max: opts.max || 40, mask: !!opts.mask, upper: !!opts.upper, prompt: opts.prompt || "", noEcho: !!opts.noEcho, res, entry };
    renderLive();
    if (!matchMedia("(pointer: coarse)").matches) kbd.focus({ preventScroll: true });
    drainTypeahead();
  });
}
// Keys typed while text is still scrolling (or the board is thinking) are kept, like a real typeahead buffer.
let typeahead = [];
function drainTypeahead() { while (typeahead.length && want && !running) feed(typeahead.shift(), true); }
function feed(ch, fromBuffer) {
  if (!fromBuffer) { lastInput = Date.now(); A.ensure(); }
  if (running || !want) {
    if (running) fast = true;
    if (!fromBuffer && typeahead.length < 64) typeahead.push(ch);
    return;
  }
  const w = want;
  if (w.type === "key") {
    const k = ch === "\r" ? "\r" : ch.toUpperCase();
    if (!w.keys || w.keys.has(k) || (k === "\r" && w.enter)) {
      const final = k === "\r" && w.enter ? w.enter : k;
      // Some keys must act inside the keypress itself (browsers only open a file picker from a real gesture).
      if (w.sync && w.sync[final]) { if (fromBuffer) return; w.sync[final](); }
      want = null; renderLive(); w.res(final);
    }
    return;
  }
  if (ch === "\r") { want = null; if (!w.noEcho) outNow("|15" + (w.mask ? "*".repeat(w.buf.length) : esc(w.buf)) + "|07\n"); renderLive(); w.res(w.buf); return; }
  if (ch === "\b") { w.buf = w.buf.slice(0, -1); renderLive(); return; }
  if (ch === "\x1b") return;
  if (ch.length === 1 && ch >= " " && w.buf.length < w.max) { w.buf += w.upper ? ch.toUpperCase() : ch; renderLive(); }
}
document.addEventListener("keydown", e => {
  if (e.altKey && e.key === "Enter") { e.preventDefault(); toggleFull(); return; }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.target && e.target.tagName === "BUTTON" && (e.key === "Enter" || e.key === " ")) return;
  if (e.key === "Enter") { e.preventDefault(); feed("\r"); }
  else if (e.key === "Backspace") { e.preventDefault(); feed("\b"); }
  else if (e.key === "Escape") { feed("\x1b"); }
  else if (e.key && e.key.length === 1) { e.preventDefault(); feed(e.key); }
});
kbd.addEventListener("input", () => { const v = kbd.value; kbd.value = ""; for (const ch of v) feed(ch); });
crt.addEventListener("click", e => {
  const hk = e.target.closest(".hk");
  if (hk && !hk.classList.contains("stale") && +hk.dataset.g === gen) { feed(hk.dataset.k); return; }
  if (want && want.type === "key" && !want.keys) { feed(" "); return; }
  if (running) fast = true;
  kbd.focus({ preventScroll: true });
});

// Text helpers. esc(): plain text, no colors. uc(): user text, pipe colors |00-|15 allowed.
function esc(s) { return String(s ?? "").replace(/\|/g, "!").replace(/[{}]/g, "").replace(/[\x00-\x09\x0b-\x1f]/g, ""); }
function uc(s) { return String(s ?? "").replace(/\|(?!(0\d|1[0-5]))/g, "!").replace(/[{}]/g, "").replace(/[\x00-\x09\x0b-\x1f]/g, "") + "|07"; }
function pad(s, n) { s = String(s); return s.length >= n ? s.slice(0, n) : s + " ".repeat(n - s.length); }
function lpad(s, n) { s = String(s); return s.length >= n ? s : " ".repeat(n - s.length) + s; }
function K(bytes) { return Math.ceil((bytes || 0) / 1024).toLocaleString("en-US") + "K"; }
function d8(ms) { if (!ms) return "--/--/--"; const d = new Date(ms); return String(d.getMonth() + 1).padStart(2, "0") + "/" + String(d.getDate()).padStart(2, "0") + "/" + String(d.getFullYear()).slice(-2); }
function hm(ms) { const d = new Date(ms); let h = d.getHours(); const ap = h >= 12 ? "pm" : "am"; h = h % 12 || 12; return h + ":" + String(d.getMinutes()).padStart(2, "0") + ap; }
function wrap(s, n = 76) {
  return String(s).split("\n").map(par => {
    const words = par.split(" "), lines = []; let l = "";
    for (const w of words) { if ((l + " " + w).trim().length > n && l) { lines.push(l); l = w; } else l = l ? l + " " + w : w; }
    lines.push(l); return lines.join("\n");
  }).join("\n");
}
function rule(c, ch, n) { return "|" + String(c).padStart(2, "0") + (ch || "-").repeat(n || 78) + "|07\n"; }
async function art(name) { await out(ART[name].join("\n") + "\n|07"); }

// ---------------------------------------------------------------- audio (modem noises)
const A = {
  ctx: null, master: null, on: true,
  // Called from every key press and tap. Safari only lets audio start inside a real gesture,
  // parks it as "interrupted" after calls or app switches, and mutes it with the iPhone's
  // silent switch unless the page asks to be treated as media playback.
  ensure() {
    if (!this.ctx) {
      try {
        if (navigator.audioSession) navigator.audioSession.type = "playback";
      } catch (e) {}
      try {
        this.ctx = new (window.AudioContext || window.webkitAudioContext)();
        this.master = this.ctx.createGain(); this.master.gain.value = 0.12; this.master.connect(this.ctx.destination);
      } catch (e) { this.ctx = null; }
    }
    if (this.ctx && this.ctx.state !== "running") {
      this.ctx.resume().catch(() => {});
      // A silent one-sample buffer, started inside the gesture, is what finally unlocks older Safari.
      try {
        const b = this.ctx.createBuffer(1, 1, this.ctx.sampleRate), src = this.ctx.createBufferSource();
        src.buffer = b; src.connect(this.ctx.destination); src.start(0);
      } catch (e) {}
    }
  },
  ready() { return this.on && this.ctx && this.ctx.state === "running"; },
  cut() { if (this.ctx && this.master) { this.master.disconnect(); this.master = this.ctx.createGain(); this.master.gain.value = 0.12; this.master.connect(this.ctx.destination); } },
  tone(freqs, at, dur, vol = 0.5) {
    const c = this.ctx, t = c.currentTime + at, g = c.createGain();
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(vol, t + 0.01);
    g.gain.setValueAtTime(vol, t + dur - 0.015); g.gain.linearRampToValueAtTime(0, t + dur);
    g.connect(this.master);
    freqs.forEach(f => { const o = c.createOscillator(); o.frequency.value = f; o.connect(g); o.start(t); o.stop(t + dur + 0.05); });
  },
  noise(at, dur, freq, q, vol) {
    const c = this.ctx, t = c.currentTime + at, len = Math.ceil(c.sampleRate * dur);
    const buf = c.createBuffer(1, len, c.sampleRate), d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    const s = c.createBufferSource(); s.buffer = buf;
    const f = c.createBiquadFilter(); f.type = "bandpass"; f.frequency.value = freq; f.Q.value = q;
    const g = c.createGain(); g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(vol, t + 0.03); g.gain.setValueAtTime(vol, t + dur - 0.05); g.gain.linearRampToValueAtTime(0, t + dur);
    s.connect(f); f.connect(g); g.connect(this.master); s.start(t); s.stop(t + dur + 0.05);
  },
  async play(fn, dur) { if (this.ready()) fn(); await sleep(dur * 1000); },
  dialTone() { return this.play(() => this.tone([350, 440], 0, 0.7, 0.35), 0.75); },
  dtmf(num) {
    const R = [697, 770, 852, 941], C = [1209, 1336, 1477];
    const map = { 1: [0, 0], 2: [0, 1], 3: [0, 2], 4: [1, 0], 5: [1, 1], 6: [1, 2], 7: [2, 0], 8: [2, 1], 9: [2, 2], 0: [3, 1] };
    const digits = num.replace(/\D/g, "").split("");
    return this.play(() => digits.forEach((d, i) => this.tone([R[map[d][0]], C[map[d][1]]], i * 0.14, 0.08, 0.4)), digits.length * 0.14 + 0.2);
  },
  ring() { return this.play(() => this.tone([440, 480], 0, 1.1, 0.3), 2.1); },
  busy() { return this.play(() => { for (let i = 0; i < 4; i++) this.tone([480, 620], i, 0.5, 0.3); }, 4); },
  // Each modem standard has its own song. Durations roughly match the real thing.
  handshake(kind) {
    const T = (f, at, d, v) => this.tone(f, at, d, v), N = (at, d, f, q, v) => this.noise(at, d, f, q, v);
    const songs = {
      bell103: [1.8, () => { T([2225], 0, 1.0, 0.35); T([1270], 1.0, 0.8, 0.3); T([2225], 1.0, 0.8, 0.2); }],
      v22: [2.6, () => { T([2100], 0, 0.9, 0.35); T([2250], 1.0, 0.4, 0.3); N(1.4, 1.2, 1500, 0.9, 0.8); }],
      v32: [3.3, () => { T([2100], 0, 1.0, 0.35); T([1800], 1.1, 0.3, 0.3); T([600, 3000], 1.45, 0.3, 0.25); N(1.8, 1.5, 1800, 0.7, 0.9); }],
      v32bis: [4.0, () => {
        T([2100], 0, 1.0, 0.35); T([1375, 2002], 1.1, 0.35, 0.3);
        T([980], 1.5, 0.12, 0.3); T([1650], 1.65, 0.12, 0.3); T([980], 1.8, 0.12, 0.3);
        T([2250, 1200], 2.0, 0.45, 0.28); N(2.5, 1.4, 1800, 0.7, 0.9); N(2.6, 1.2, 600, 1.5, 0.5);
      }],
      v34: [5.0, () => {
        for (let i = 0; i < 3; i++) T([2100], i * 0.45, 0.4, 0.35);
        T([1200], 1.4, 0.15, 0.3); T([2400], 1.55, 0.15, 0.3); T([1200], 1.7, 0.15, 0.3); T([2400], 1.85, 0.15, 0.3);
        T([450, 1050, 1650, 2250, 2850, 3450], 2.1, 0.5, 0.18);
        N(2.7, 2.3, 1800, 0.6, 0.9); N(2.8, 2.0, 700, 1.4, 0.5);
      }],
      v90: [6.4, () => {
        for (let i = 0; i < 3; i++) T([2100], i * 0.45, 0.4, 0.35);
        T([1200], 1.4, 0.15, 0.3); T([2400], 1.55, 0.15, 0.3);
        T([450, 1050, 1650, 2250, 2850, 3450], 1.8, 0.5, 0.18);
        N(2.4, 1.6, 1800, 0.6, 0.9);
        T([1000], 4.0, 0.25, 0.35); T([700], 4.3, 0.25, 0.35);
        N(4.6, 1.7, 2600, 0.5, 0.9); N(4.7, 1.5, 400, 1.2, 0.6);
      }],
    };
    const [dur, fn] = songs[kind] || songs.v32bis;
    return this.play(fn, dur);
  },
};
try { if (localStorage.getItem("tankz-snd") === "off") A.on = false; } catch (e) {}
// Any tap or click anywhere counts as a gesture that can wake the audio, not only typed keys.
["pointerdown", "touchend"].forEach(ev => document.addEventListener(ev, () => A.ensure(), { passive: true }));
document.addEventListener("visibilitychange", () => { if (!document.hidden && A.ctx && A.ctx.state !== "running") A.ctx.resume().catch(() => {}); });
function paintSnd() { bSnd.innerHTML = 'SND <span class="on">' + (A.on ? "ON" : "OFF") + "</span>"; }
paintSnd();
// Full screen. Uses the real Fullscreen API where the browser has one (desktop, Android,
// iPad); iPhone Safari doesn't, so there it fills the window instead. Added to the Home
// Screen, the board also opens with no browser chrome at all.
const bFull = $("b-full");
const fsEl = () => document.fullscreenElement || document.webkitFullscreenElement;
const canFs = !!(document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen);
function paintFull() {
  const on = document.body.classList.contains("full");
  bFull.innerHTML = on ? 'FULL <span class="on">ON</span>' : "FULL";
  bFull.setAttribute("aria-pressed", String(on));
}
async function toggleFull() {
  const on = document.body.classList.contains("full");
  if (on) {
    document.body.classList.remove("full");
    if (fsEl()) { try { await (document.exitFullscreen ? document.exitFullscreen() : document.webkitExitFullscreen()); } catch (e) {} }
  } else {
    document.body.classList.add("full");
    if (canFs) {
      const de = document.documentElement;
      try { await (de.requestFullscreen ? de.requestFullscreen({ navigationUI: "hide" }) : de.webkitRequestFullscreen()); } catch (e) {}
    }
  }
  paintFull();
  setTimeout(() => { measure(); fit(); scrollDown(); }, 60);
}
// Leaving real full screen with Esc (or the browser's own controls) also leaves our layout.
["fullscreenchange", "webkitfullscreenchange"].forEach(ev => document.addEventListener(ev, () => {
  if (!fsEl() && canFs && document.body.classList.contains("full")) { document.body.classList.remove("full"); paintFull(); setTimeout(fit, 60); }
}));
bFull.addEventListener("click", toggleFull);
if (window.matchMedia("(display-mode: standalone), (display-mode: fullscreen)").matches || navigator.standalone) {
  document.body.classList.add("full"); bFull.hidden = true;
}
paintFull();

bSnd.addEventListener("click", () => {
  A.on = !A.on; A.ensure(); if (!A.on) A.cut(); paintSnd();
  try { localStorage.setItem("tankz-snd", A.on ? "on" : "off"); } catch (e) {}
});

// ---------------------------------------------------------------- the board connection
let token = null, myNode = 0, LINES = 1, TIME_MIN = 60, INFO = null;
let state = "offline", onlineAt = 0;
let S = null;             // session: { user, eliteOk, unread }
let curAct = "Logging in", sentAct = "";

function rawFetch(path, opts) {
  return track((res, rej, entry) => {
    const ctl = new AbortController();
    entry.cancel = () => ctl.abort();
    fetch(API + "/api/" + path, { method: "POST", signal: ctl.signal, ...opts }).then(res, rej);
  });
}
async function api(path, body) {
  let r, data;
  try {
    r = await rawFetch(path, { headers: { "content-type": "application/json", ...(token ? { "x-line": token } : {}) }, body: JSON.stringify(body || {}) });
  } catch (e) {
    if (e instanceof Hangup) throw e;
    throw new BoardError("Line noise. The board didn't answer.");
  }
  try { data = await r.json(); } catch (e) { throw new BoardError("Garbled response from the board (" + r.status + ")."); }
  if (data.carrier === false) { dropCarrier(data.error && data.error !== "NO CARRIER" ? "|12*** " + esc(data.error) : null); throw new Hangup(); }
  if (!r.ok) throw new BoardError(data.error || "The board said no (" + r.status + ").");
  return data;
}
function act(s) { curAct = s; beat(); }
let lastBeat = 0;
function beat(force) {
  if (state !== "online" || !token) return;
  const every = S && S.user && S.user.sysop ? 8000 : 20000;
  if (!force && curAct === sentAct && Date.now() - lastBeat < every) return;
  sentAct = curAct; lastBeat = Date.now();
  const tk = token;
  fetch(API + "/api/beat", { method: "POST", headers: { "content-type": "application/json", "x-line": tk }, body: JSON.stringify({ act: curAct }) })
    .then(r => r.json()).then(d => {
      if (d.carrier === false && token === tk) dropCarrier("|12*** The board hung up on you.");
      else if (typeof d.pages === "number") showPages(d.pages);
    }).catch(() => {});
}
// SysOp only: flash the status bar and beep when callers page.
let pagesShown = 0;
function showPages(n) {
  stPage.hidden = !n;
  if (n) stPage.textContent = "PAGE! " + n + " caller" + (n > 1 ? "s" : "") + " [!]";
  if (n > pagesShown && A.ready()) { for (let i = 0; i < 3; i++) A.tone([1200, 1600], i * 0.3, 0.15, 0.25); }
  pagesShown = n;
}
async function guard(fn) {
  try { await fn(); }
  catch (e) {
    if (e instanceof BoardError) { await out("\n|12" + esc(e.message) + "|07\n"); await anyKey(); }
    else throw e;
  }
}

// ---------------------------------------------------------------- session control
let flowId = 0;
function run(fn) {
  const id = ++flowId;
  fn().catch(e => {
    if (e instanceof Hangup) return;
    console.error(e);
    if (id === flowId) dropCarrier("|12*** " + esc(e.message || "Line noise. Carrier lost."));
  });
}
function abortAll() {
  Q = []; running = false; fast = false; drainers = []; typeahead = [];
  want = null; renderLive();
  for (const p of [...pending]) { if (p.cancel) p.cancel(); p.rej(new Hangup()); }
  pending.clear();
  A.cut();
}
function setMode(m) {
  state = m;
  stMode.textContent = m === "online" ? "ONLINE" : m === "dialing" ? "DIALING" : "OFFLINE";
  bHang.hidden = m === "offline";
  if (m === "online") { onlineAt = Date.now(); lastInput = Date.now(); }
  stNode.textContent = m === "online" ? (myNode === 0 ? "LOCAL" : "NODE " + myNode) : "NODE --";
  if (m !== "online") { stUser.textContent = "ANSI-BBS"; showPages(0); CPS = LOCAL_CPS; }
  paintSpeed();
}
function paintSpeed() {
  const sp = $("st-speed");
  if (sp) sp.textContent = myNode === 0 && state === "online" ? "LOCAL CON" : MODEM.telnet ? "TELNET" : MODEM.id + " N81";
}
paintSpeed();
function releaseLine() {
  if (!token) return;
  const tk = token; token = null;
  try { fetch(API + "/api/hangup", { method: "POST", keepalive: true, headers: { "x-line": tk } }).catch(() => {}); } catch (e) {}
}
function dropCarrier(msg) {
  if (state === "offline") return;
  abortAll(); releaseLine(); setMode("offline"); S = null;
  run(async () => {
    if (msg) outNow("\n" + msg + "\n");
    outNow("\n|15NO CARRIER\n");
    await sleep(900);
    await dialer();
  });
}
bHang.addEventListener("click", () => dropCarrier("|08+++ ATH0"));
setInterval(() => {
  if (state !== "online") { stTime.textContent = "00:00:00"; return; }
  const s = Math.floor((Date.now() - onlineAt) / 1000);
  stTime.textContent = [s / 3600, (s % 3600) / 60, s % 60].map(x => String(Math.floor(x)).padStart(2, "0")).join(":");
  if (myNode === 0) beat();
  else if (s >= TIME_MIN * 60) dropCarrier("|12*** Your " + TIME_MIN + " minutes are up. Give somebody else a turn on the line.");
  else if (Date.now() - lastInput > IDLE_LIMIT_MIN * 60000 && !running) dropCarrier("|12*** Inactivity timeout. Don't hog the line.");
  else beat();
}, 1000);
function timeLeft() { return Math.max(0, TIME_MIN - Math.floor((Date.now() - onlineAt) / 60000)); }
window.addEventListener("pagehide", releaseLine);

// ================================================================= DIALER
// ------------------------------------------------------------ the terminal program (Q-Slodem 4.51)
// A full-width row on the blue screen: pads to 80 columns so the background fills the line.
const vis = str => str.replace(/\|\d\d/g, "").length;
function blue(content, bg = 17) { return "|" + bg + content + " ".repeat(Math.max(0, 80 - vis(content))) + "|16\n"; }
function boxRow(inner) { return blue("|11 ||07" + inner + " ".repeat(Math.max(0, 76 - vis(inner))) + "|11| "); }

let splashed = false;
async function splash() {
  if (splashed) return;
  splashed = true;
  cls();
  const day = Math.floor((Date.now() - Date.UTC(1996, 0, 1)) / 86400000) + 1;
  const title = ART.qterm.map(l => boxRow(" ".repeat(14) + "|14" + l)).join("");
  const nag = text => boxRow("    |20|15 " + text + " ".repeat(Math.max(0, 66 - text.length)) + " |17");
  await out(
    blue("|11 ." + "=".repeat(76) + ". ") +
    title +
    boxRow(" ".repeat(56) + "|15Version 4.51") +
    boxRow("          |15The Professional Communications Program for the IBM PC") +
    boxRow("   |07Copyright (c) 1989-1996 Glue Stick Software.   All Rights Reserved.") +
    boxRow("") +
    nag("U N R E G I S T E R E D    E V A L U A T I O N    C O P Y") +
    nag("") +
    nag("This is day " + day.toLocaleString("en-US") + " of your 30-day evaluation period.") +
    nag("Please register: you get the printed manual and the warm feeling") +
    nag("of supporting shareware.") +
    blue("|11 '" + "=".repeat(76) + "' ")
  );
  const init = [
    ["Loading configuration", "QSLODEM.CFG"],
    ["Reading dialing directory", "QSLODEM.FON (3 entries)"],
    MODEM.telnet ? ["Loading packet driver", "OK"] : ["Initializing COM2: " + MODEM.id + " N81", "OK"],
    MODEM.telnet ? ["Attaching TCP/IP stack", "OK"] : ["Sending init string ATZ&F1&C1&D2", "OK"],
  ];
  for (const [label, res] of init) {
    const line = "|07  " + label + " |08" + ".".repeat(Math.max(2, 52 - label.length)) + " ";
    await sleep(220);
    await out(blue(line + (res === "OK" ? "|10" : "|15") + res));
  }
  await out(blue("                        |15Press any key to continue..."));
  const k = readKey(null); k.catch(() => {});
  await Promise.race([k, sleep(6000)]);
  if (want) { want = null; renderLive(); }
}

async function dialer() {
  setMode("offline");
  while (true) {
    cls();
    const now = new Date();
    const stamp = String(now.getMonth() + 1).padStart(2, "0") + "/" + String(now.getDate()).padStart(2, "0") + "/" + String(now.getFullYear()).slice(-2) + "  " + hm(now.getTime());
    const rule80 = blue("|11 " + "=".repeat(78) + " ");
    const head = "|15 Q-Slodem Dialing Directory: |14QSLODEM.FON";
    const entry = (n, name, num, baud, last, hl) => {
      const txt = "  " + lpad(n, 2) + "  " + pad(name, 28) + " " + pad(num, 17) + "  " + pad(baud, 7) + " " + last;
      return hl ? blue("|00" + txt, 19) : blue("|07" + txt);
    };
    await out(
      blue(head + " ".repeat(Math.max(1, 79 - vis(head) - stamp.length)) + "|07" + stamp) +
      rule80 +
      blue("|11  ##  " + pad("Name", 28) + " " + pad("Number", 17) + "  " + pad("Baud", 7) + " Last call") +
      blue("|03  --  " + "-".repeat(28) + " " + "-".repeat(17) + "  " + "-".repeat(7) + " ---------") +
      entry(1, "MEGAzine BBS", PHONE, MODEM.telnet ? "telnet" : MODEM.id, "today", true) +
      entry(2, "The Grease Trap", "[unlisted]", "2400", "06/12/96", false) +
      entry(3, "Mom's House (voice!)", "do not dial", "--", "never", false) +
      blue("") +
      rule80 +
      blue("|07  MEGAzine BBS is a real board with real phone lines. When they're all in") +
      blue("|07  use you get a |12busy signal|07. Try again, or let auto-redial keep trying.") +
      rule80 +
      blue("|07 {D} Dial  {A} Auto-redial  {S} Modem: |15" + pad(MODEM.telnet ? "Ethernet" : MODEM.label, 9) + "|07 {L} Local console  {?} About") +
      rule80 +
      "\n|08 Command: |07"
    );
    const k = await readKey("DA?LS");
    if (k === "S") { await pickModem(); continue; }
    if (k === "?") { await about(); continue; }
    if (k === "L") { if (await localConsole()) return lobby(); continue; }
    if (k === "D") { if (await dial()) return board(); await anyKey("\n|08[|07press any key to return to the directory|08]"); continue; }
    if (k === "A") {
      for (let tries = 1; tries <= 12; tries++) {
        outNow("\n|08Auto-redial attempt " + tries + " of 12\n");
        if (await dial()) return board();
        if (state === "nodial") break;
        outNow("|08Waiting 20 seconds before the next try. Any key cancels.\n");
        const keyP = readKey(null); keyP.catch(() => {});
        const r = await Promise.race([sleep(20000).then(() => null), keyP]);
        if (r) break;
        want = null; renderLive();
      }
      continue;
    }
  }
}

async function pickModem() {
  cls();
  await out("|15 Modem setup\n" + rule(8) + "|08 #  Modem                Era    Speed        3 MB download\n");
  for (let i = 0; i < MODEMS.length; i++) {
    const m = MODEMS[i];
    const secs = 3 * 1048576 / m.cps;
    const t = m.telnet ? "a blink" : secs >= 3600 ? (secs / 3600).toFixed(1) + " hours" : Math.round(secs / 60) + " min";
    await out((m === MODEM ? "|14" : "|07") + " {" + (i + 1) + "} " + pad(m.label, 20) + "|08" + lpad(m.year, 4) + "   " +
      pad(m.telnet ? "10 Mbit+" : m.cps.toLocaleString("en-US") + " cps", 12) + " |07" + t + (m === MODEM ? " |14<- current" : "") + "\n");
  }
  await out("\n|08 Slower modems print the screens and send files at their real speed. Tap the\n screen or press a key while text is scrolling to fast-forward.\n\n|07Pick a modem: |15");
  const k = await readKey("123456789", { enter: String(MODEMS.indexOf(MODEM) + 1) });
  MODEM = MODEMS[+k - 1];
  try { localStorage.setItem("tankz-modem", MODEM.id); } catch (e) {}
  paintSpeed();
}

// The SysOp sitting at the board's own keyboard: no modem, no phone line, no time limit.
async function localConsole() {
  cls();
  await out("|14 Local console\n" + rule(6) + "|07 For the SysOp at the board itself. Doesn't tie up a phone line, so you can\n wait here for pages while callers dial in.\n\n|07SysOp handle: |15");
  const handle = (await readLine({ max: 30 })).trim();
  if (!handle) return false;
  await out("|07Password: ");
  const password = await readLine({ max: 64, mask: true });
  let d;
  try {
    const r = await rawFetch("local", { headers: { "content-type": "application/json" }, body: JSON.stringify({ handle, password }) });
    d = await r.json();
  } catch (e) { if (e instanceof Hangup) throw e; d = { error: "The board isn't answering." }; }
  if (!d.token) { await out("|12" + esc(d.error || "No.") + "\n"); await anyKey(); return false; }
  token = d.token; myNode = 0; CPS = 100000;
  try { INFO = await api("info"); LINES = INFO.lines; } catch (e) { if (e instanceof Hangup) throw e; }
  S = { user: d.user, eliteOk: true, unread: d.unread, lastCall: d.lastCall };
  setMode("online");
  await out("|10Local login OK.|07 Callers can still dial in on " + LINES + " line" + (LINES > 1 ? "s" : "") + ".\n");
  beat(true);
  return true;
}

async function about() {
  cls();
  await out(
    "|15 About MEGAzine BBS\n" + rule(8) +
    "|07 A real dial-up style BBS. Make an account, post in the message bases,\n" +
    " and trade files. Downloads cost credit; you earn credit by uploading.\n" +
    " Uploads are checked by the SysOp before they go live.\n\n" +
    " There are only a few phone lines, so calls are time-limited and idle\n" +
    " callers get hung up on after |15" + IDLE_LIMIT_MIN + "|07 minutes.\n\n" +
    " Tap any |14[key]|07 on screen, or type. Tap the screen to bring up a keyboard.\n" +
    " Tapping while text is scrolling speeds it up.\n"
  );
  await anyKey();
}

async function dial() {
  setMode("dialing");
  outNow("\n");
  let result = null, failed = null, settled = false;
  const call = () => rawFetch("dial", { headers: { "content-type": "application/json" }, body: JSON.stringify({ modem: MODEM.id }) })
    .then(r => r.json()).then(d => { result = d; }).catch(e => { failed = e; }).finally(() => { settled = true; });
  if (MODEM.telnet) {
    await out("|07telnet bbs.megazine.org\n|08Trying bbs.megazine.org...\n");
    await call();
    if (!result || result.error) { await out("|12telnet: connect to host: Connection timed out\n"); setMode("offline"); state = "nodial"; return false; }
    if (result.busy) { await out("|12telnet: All " + result.lines + " node" + (result.lines > 1 ? "s are" : " is") + " busy. Connection refused.\n"); setMode("offline"); return false; }
    token = result.token; myNode = result.node; LINES = result.lines; TIME_MIN = result.timeMin;
    await out("|07Connected to bbs.megazine.org.\nEscape character is '^]'.\n");
    CPS = MODEM.cps;
    setMode("online");
    await sleep(300);
    return true;
  }
  await out("|07ATZ\n"); await sleep(250);
  await out("|15OK\n"); await sleep(300);
  await out("|07ATDT" + PHONE + "\n");
  await A.dialTone();
  await A.dtmf(PHONE);
  call();
  let rings = 0;
  while ((rings < 2 || !settled) && rings < 6) { await A.ring(); rings++; }
  if (!result || result.error) {
    await out("|12NO DIALTONE\n|08The board isn't answering. It may not be installed yet, or the line is down.\n");
    setMode("offline"); state = "nodial";
    return false;
  }
  if (result.busy) {
    await out("|12BUSY\n");
    await A.busy();
    setMode("offline");
    return false;
  }
  token = result.token; myNode = result.node; LINES = result.lines; TIME_MIN = result.timeMin;
  if (myNode > 1) await out("|08(line " + (myNode - 1 === 1 ? "1 is" : "1-" + (myNode - 1) + " are") + " busy, rolling over to line " + myNode + ")\n");
  await A.handshake(MODEM.hs);
  await out("|15" + MODEM.connect + "\n");
  CPS = MODEM.cps;
  setMode("online");
  await sleep(400);
  return true;
}

// ================================================================= LOGIN
async function board() {
  cls();
  await out("|08Detecting ANSI... |10yes\n|08Emulation: |07ANSI-BBS  |08Node: |07" + myNode + " of " + LINES + "\n\n");
  try { INFO = await api("info"); } catch (e) { if (e instanceof Hangup) throw e; INFO = null; }
  await art("logo_main");
  const d = new Date();
  await out("\n" + rule(8) + "|07   StapleWare BBS v0.99|08ß|07  |08*|07  Nodes: |15" + LINES + "|07  |08*|07  " +
    d.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" }) + "\n" + rule(8));
  if (INFO) {
    await out("|08   Users |15" + INFO.users + "   |08Files |15" + INFO.files + " |08(" + K(INFO.bytes) + ")   |08Messages |15" + INFO.posts +
      "   |08Calls |15" + INFO.callers +
      (INFO.diskFree != null ? "   |08Free |15" + K(INFO.diskFree) : "") + "\n\n");
  }
  await art("zine");
  if (INFO && INFO.fresh) await out("\n|14 Fresh install. |07The first account created becomes the |15SysOp|07.\n");
  for (let tries = 0; tries < 6 && !S; tries++) {
    await out("\n|07Enter your handle, or |14NEW|07: |15");
    const h = (await readLine({ max: 30 })).trim();
    if (!h) continue;
    if (h.toUpperCase() === "NEW") { await guard(newUser); continue; }
    await out("|07Password: ");
    const p = await readLine({ max: 64, mask: true });
    let r;
    try { r = await api("login", { handle: h, password: p }); }
    catch (e) { if (e instanceof BoardError) { await out("|12" + esc(e.message) + "\n"); continue; } throw e; }
    if (r.backdoor) return cesspoolGate();
    S = r;
  }
  if (!S) { await out("|12Goodbye.\n"); return dropCarrier(); }
  return lobby();
}

async function newUser() {
  act("New user signup");
  cls();
  const ru = INFO ? INFO.rules : { mainRatio: 5, startCredit: 2097152 };
  await out("|11 New User Application\n" + rule(3) +
    "|07 Pick a handle (what everyone sees) and a password. New users start\n" +
    " with |15" + K(ru.startCredit) + "|07 of download credit and earn |15" + ru.mainRatio + "x|07 credit for every\n" +
    " byte they upload once the SysOp validates it.\n" +
    (INFO && INFO.requireValidation ? "\n|07 New accounts are checked by the SysOp. Until yours is validated you can\n look around, but you can't post, upload or download.\n" : "") +
    "\n|08 Don't reuse a password from anywhere else. This is a BBS, not a bank.\n\n");
  await out("|07Handle (2-20 characters): |15");
  const handle = (await readLine({ max: 20 })).trim();
  if (!handle) return;
  await out("|07Password: ");
  const p1 = await readLine({ max: 64, mask: true });
  await out("|07Password again: ");
  const p2 = await readLine({ max: 64, mask: true });
  if (p1 !== p2) { await out("|12Passwords don't match. Start over.\n"); return; }
  await out("|07City, State: |15");
  const location = (await readLine({ max: 30 })).trim();
  let app = "";
  if (INFO && INFO.requireValidation && !INFO.fresh) {
    await out("\n|11 A couple of questions for the SysOp:\n|07How did you hear about MEGAzine BBS?\n|07> |15");
    const heard = (await readLine({ max: 70 })).trim();
    await out("|07What are you into? (games, ANSI art, music, modems...)\n|07> |15");
    const into = (await readLine({ max: 70 })).trim();
    app = "Heard about us: " + (heard || "(no answer)") + "\nInto: " + (into || "(no answer)");
  }
  const r = await api("newuser", { handle, password: p1, location, app });
  S = r;
  await out("\n|10Account created. Welcome to the tank, |15" + esc(r.user.handle) + "|10.\n");
  if (r.pendingValidation) await out("|14Your account is waiting for SysOp validation.|07 You'll get e-mail here when it's done.\n|07Look around in the meantime. Call back tomorrow.\n");
  if (r.sysop) await out("|14You're the first caller ever. You are now the |15SysOp|14 (access level 255).\n|07Use |14[!]|07 on the main menu for the SysOp console.\n");
  await anyKey();
}

// ================================================================= MAINSTREAM SIDE
function refreshStatus() { if (S) stUser.textContent = S.user.handle.toUpperCase().slice(0, 16); }
async function refreshMe() { const r = await api("me"); S.user = r.user; S.unread = r.unread; refreshStatus(); return r; }

async function lobby() {
  refreshStatus();
  act("Reading bulletins");
  await out("\n|10Welcome, |15" + esc(S.user.handle) + "|10!  |07This is call |15#" + S.user.calls + "|07 for you.\n");
  if (S.lastCall) await out("|08Last on " + d8(S.lastCall) + " at " + hm(S.lastCall) + ".\n");
  await out(S.unread ? "|14You have " + S.unread + " new e-mail message" + (S.unread > 1 ? "s" : "") + ".\n" : "|08No new mail.\n");
  if (!S.user.validated) await out("|12Your account hasn't been validated yet.|07 You can read, but not post, upload or download.\n");
  if (S.user.sysop) {
    try {
      const [q, nu, ap] = await Promise.all([api("sysop/queue"), api("sysop/newusers"), api("sysop/apps")]);
      const bits = [];
      if (nu.rows.length) bits.push(nu.rows.length + " new user" + (nu.rows.length > 1 ? "s" : ""));
      if (q.rows.length) bits.push(q.rows.length + " upload" + (q.rows.length > 1 ? "s" : ""));
      if (ap.rows.length) bits.push(ap.rows.length + " Septic Tank application" + (ap.rows.length > 1 ? "s" : ""));
      if (bits.length) await out("|14SysOp: " + bits.join(", ") + " waiting. |07Press |14[!]|07 on the main menu.\n");
    } catch (e) { if (e instanceof Hangup) throw e; }
  }
  await sleep(300);
  await guard(() => oneliners(true));
  return mainMenu();
}

async function mainMenu() {
  while (true) {
    act("Main menu");
    cls();
    const u = S.user;
    await out(
      "|09.----------------------------------------------------------------------------.\n" +
      "|09|  |11T H E   S E P T I C   T A N K Z    |03// |07main menu" + " ".repeat(27) + "|09|\n" +
      "|09'----------------------------------------------------------------------------'\n\n" +
      "|07   {M} Message Bases        {F} File Areas           {E} E-mail" + (S.unread ? " |14(" + S.unread + " new)" : "") + "\n" +
      "|07   {B} Bulletins            {D} Door Games           {O} One-Liners\n" +
      "|07   {T} Teleconference       {P} Page the SysOp       {C} Comment to SysOp\n" +
      "|07   {W} Who's Online         {L} Last Callers         {U} User List\n" +
      "|07   {Y} Your Stats           {G} Goodbye (log off)\n" +
      (u.sysop ? "|07   {!} |14SysOp Console\n" : "") + "\n" +
      "|08[|07" + esc(u.handle) + "|08] |03Main |08(|07" + (u.validated ? "credit " + K(u.credit_main) : "|12unvalidated|07") + ", " + timeLeft() + "m left|08) |15Command: |07"
    );
    const k = await readKey("MFEBDOWLUYCGTP" + (u.sysop ? "!" : ""));
    if (k === "M") await guard(() => messageBases("main"));
    else if (k === "F") await guard(() => fileAreas("main"));
    else if (k === "E") await guard(email);
    else if (k === "B") await bulletins();
    else if (k === "D") await doors();
    else if (k === "O") await guard(() => oneliners(false));
    else if (k === "W") await guard(whoScreen);
    else if (k === "L") await guard(() => lastCallers("main"));
    else if (k === "U") await guard(userList);
    else if (k === "Y") await guard(yourStats);
    else if (k === "C") await guard(() => composePost({ id: 5, name: "SysOp Feedback" }, null, "SysOp"));
    else if (k === "T") await guard(() => chatRoom("tele", "Teleconference"));
    else if (k === "P") await guard(pageSysop);
    else if (k === "!") await guard(sysopConsole);
    else if (k === "G") { if (await goodbye()) return; }
  }
}

async function goodbye() {
  await out("\n|07Log off? {Y} Yes  {N} No |15");
  const k = await readKey("YN");
  if (k === "N") return false;
  cls();
  await art(S.eliteOk ? "toilet" : "stapler");
  await out("\n|08Time online: |07" + stTime.textContent + "   |08Downloads: |07" + S.user.dl_files + "   |08Uploads: |07" + S.user.ul_files + "\n\n");
  await sleep(1200);
  dropCarrier("|08+++ ATH0");
  return true;
}

async function whoScreen() {
  act("Who's online");
  const r = await api("who");
  cls();
  await out("|11 Who's Online\n" + rule(3) + "|08 Node  Handle                 Doing\n|08 ----  ---------------------  ------------------------------\n");
  for (let n = 1; n <= r.lines; n++) {
    const u = r.nodes.find(x => x.node === n);
    if (u) await out("|15 " + lpad(n, 3) + "   |14" + pad(esc(u.handle), 22) + " |07" + esc(u.activity) + (u.you ? " |08(you)" : "") + "\n");
    else await out("|08 " + lpad(n, 3) + "   " + pad("-- waiting for caller --", 22) + "\n");
  }
  const loc = r.nodes.find(x => x.local);
  if (loc) await out("|12 LCL   |14" + pad(esc(loc.handle), 22) + " |07" + esc(loc.activity) + (loc.you ? " |08(you)" : " |08(SysOp is at the board)") + "\n");
  await anyKey();
}

async function yourStats() {
  act("Checking stats");
  const r = await refreshMe();
  const u = r.user, ru = r.rules;
  cls();
  await out(
    "|11 Your Stats\n" + rule(3) +
    "|07 Handle ............ |15" + esc(u.handle) + "\n" +
    "|07 From .............. |15" + esc(u.location || "(somewhere)") + "\n" +
    "|07 Access level ...... |15" + u.level + (u.sysop ? " (SysOp)" : u.validated ? "" : " (waiting for validation)") + "\n" +
    "|07 Member since ...... |15" + d8(u.created_at) + "\n" +
    "|07 Calls ............. |15" + u.calls + "\n" +
    "|07 Messages posted ... |15" + u.posts + "\n\n" +
    "|07 Uploaded .......... |15" + u.ul_files + " file(s), " + K(u.ul_bytes) + "\n" +
    "|07 Downloaded ........ |15" + u.dl_files + " file(s), " + K(u.dl_bytes) + "\n" +
    "|07 U/D ratio ......... |15" + (u.dl_bytes ? (u.ul_bytes / u.dl_bytes).toFixed(2) : u.ul_bytes ? "all up, no down" : "--") + "\n\n" +
    "|07 Download credit ... |14" + K(u.credit_main) + "|07  (earn " + ru.mainRatio + "x what you upload)\n" +
    (S.eliteOk ? "|07 Septic Tank credit |13" + K(u.credit_elite) + "|07  (earn " + ru.eliteRatio + "x what you upload there)\n" : "") +
    "|07 Max upload ........ |15" + K(ru.maxUpload) + " per file, " + K(ru.dailyUpload) + " per day\n" +
    "|07 Time left ......... |15" + timeLeft() + " minutes\n"
  );
  await anyKey();
}

async function userList() {
  act("User list");
  const r = await api("userlist");
  await pager("|11 User List  |08(" + r.rows.length + " users)\n" + rule(3) +
    "|08 Handle               From                      Calls   UL   DL  Last on\n",
    r.rows.map(u => "|14 " + pad(esc(u.handle), 20) + " |07" + pad(esc(u.location), 25) + lpad(u.calls, 6) + lpad(u.ul_files, 5) + lpad(u.dl_files, 5) + "  |08" + d8(u.last_call)));
}

// Shows rows a screenful at a time.
async function pager(header, rows, per = 15) {
  for (let i = 0; ; i += per) {
    cls();
    await out(header + (rows.length ? rows.slice(i, i + per).join("\n") + "\n" : "|08 (nothing here yet)\n"));
    if (i + per >= rows.length) { await anyKey(); return; }
    await out("\n|07More? {Y} Yes  {N} No |15");
    if ((await readKey("YN", { enter: "Y" })) === "N") { outNow("\n"); return; }
  }
}

// ---------------------------------------------------------------- bulletins
function bulletinList() {
  const ru = INFO ? INFO.rules : { mainRatio: 5, eliteRatio: 3, startCredit: 2097152, maxUpload: 52428800 };
  return [
    ["Board rules", [
      "1. Be decent. Lamers, flamers and narcs get deleted without ceremony.",
      "2. No ALL CAPS in the message bases. We can hear you fine.",
      "3. There are only |15" + LINES + "|07 phone line" + (LINES > 1 ? "s" : "") + ". Log off when you're done.",
      "4. Upload something now and then. Leeches get recycled.",
      "5. No viruses, no trojans, nothing illegal, nothing you don't have the",
      "   right to share. Uploads are checked by hand before they go live.",
    ]],
    ["How ratios work here", [
      "New users start with |15" + K(ru.startCredit) + "|07 of download credit.",
      "Every byte you upload earns |15" + ru.mainRatio + "|07 bytes of credit once the SysOp validates it.",
      "Files marked |10FREE|07 cost nothing. Reading text files on-line is always free.",
      "Max upload: |15" + K(ru.maxUpload) + "|07 per file.",
      "",
      "Check |14[Y] Your Stats|07 on the main menu any time.",
    ]],
    ["Why is the line always busy?", [
      "Because this board has " + LINES + " phone line" + (LINES > 1 ? "s" : "") + ". If you get a busy signal, try again",
      "in a few minutes, or use auto-redial from your terminal's dialing",
      "directory. Calls are capped at " + TIME_MIN + " minutes and idle callers get dropped.",
    ]],
    ["Zine facts (the SysOp insists)", [
      "* A zine is anything self-published with a photocopier, a glue stick",
      "  and nerve. MEGAzine is one sheet of paper with a QR code on it.",
      "* The QR code leads to the collection: weird apps, demos, music, paint.",
      "* New issue every month. Back issues stay up at |11megazine.org|07.",
      "* Want in? Post in the |14megaZINE Submissions|07 message base.",
      "* Do not feed the photocopier floppy disks. You know who you are.",
    ]],
  ];
}
async function bulletins() {
  const B = bulletinList();
  while (true) {
    act("Reading bulletins");
    cls();
    await out("|11 Bulletins\n" + rule(3));
    for (let i = 0; i < B.length; i++) await out("|07   {" + (i + 1) + "} " + B[i][0] + "\n");
    await out("\n|07   {Q} Back to main menu\n\n|08Read which bulletin? |07");
    const k = await readKey("1234Q");
    if (k === "Q") return;
    const b = B[+k - 1];
    cls();
    await out("|14 Bulletin #" + k + ": |15" + b[0] + "\n" + rule(8) + "|07 " + b[1].join("\n|07 ") + "\n");
    await anyKey();
  }
}

// ---------------------------------------------------------------- one-liners & callers
async function oneliners(atLogin) {
  act("One-liners");
  const r = await api("oneliners");
  if (!atLogin) cls();
  await out("\n|13 -=[ |15The One-Liner Wall |13]=-\n" + rule(5));
  if (!r.rows.length) await out("|08 Nobody's written on the wall yet. Be the first.\n");
  for (const x of r.rows) await out("|14 " + pad(esc(x.handle), 16) + "|07" + uc(x.text) + "\n");
  await out(rule(5) + "|07Add a one-liner? {Y} Yes  {N} No |15");
  const k = await readKey("YN", { enter: "N" });
  if (k === "Y") {
    await out("\n|08(pipe codes like |07!12|08 for color work here)\n|07> |15");
    const t = (await readLine({ max: 60 })).trim();
    if (t) { await api("oneliners", { text: t }); await out("|10Scrawled on the wall.\n"); await sleep(400); }
  } else outNow("\n");
}
async function lastCallers(side) {
  act("Last callers");
  const r = await api("callers", { side });
  cls();
  await out((side === "elite" ? "|13" : "|11") + " Last Callers\n" + rule(side === "elite" ? 5 : 3) + "|08 Handle                 Node   When\n|08 ---------------------  ----   ------------------\n");
  if (!r.rows.length) await out("|08 Nobody yet.\n");
  for (const c of r.rows) await out("|14 " + pad(esc(c.handle), 22) + " |07" + lpad(c.node, 4) + "   |07" + d8(c.at) + " " + hm(c.at) + "\n");
  await anyKey();
}

// ---------------------------------------------------------------- message bases
async function messageBases(side) {
  const elite = side === "elite";
  while (true) {
    act(elite ? "Lurking" : "Message bases");
    const r = await api("bases", { side });
    cls();
    await out((elite ? "|13" : "|11") + " Message Bases\n" + rule(elite ? 5 : 3));
    for (let i = 0; i < r.rows.length; i++) {
      const b = r.rows[i];
      await out("|07   {" + (i + 1) + "} " + pad(b.name, 26) + "|08" + lpad(b.msgs, 4) + " msgs" + (b.last ? "   last " + d8(b.last) : "") + "\n");
    }
    await out("\n|07   {Q} Back\n\n|08Which base? |07");
    const k = await readKey("123456789".slice(0, r.rows.length) + "Q");
    if (k === "Q") return;
    await guard(() => readBase(r.rows[+k - 1], elite));
  }
}
async function readBase(base, elite) {
  act(elite ? "Lurking" : "Reading " + base.name);
  let posts = (await api("posts", { base: base.id })).rows;
  let i = posts.length - 1;
  while (true) {
    cls();
    await out((elite ? "|13 " : "|11 ") + base.name + "  |08(" + posts.length + " message" + (posts.length === 1 ? "" : "s") + ")\n" + rule(elite ? 5 : 3));
    if (i < 0) await out("|08 No messages yet. Start something.\n");
    else {
      const p = posts[i];
      await out(
        "|08 Msg  |15#" + (i + 1) + " of " + posts.length + "\n" +
        "|08 From |14" + esc(p.from_handle) + "\n" +
        "|08 To   |07" + esc(p.to_handle) + "\n" +
        "|08 Subj |15" + esc(p.subj) + "\n" +
        "|08 Date |07" + d8(p.at) + " " + hm(p.at) + "\n" + rule(8) +
        "|07 " + wrap(p.body, 76).split("\n").map(l => uc(l)).join("\n|07 ") + "\n" + rule(8)
      );
    }
    await out("|07{N} Next  {P} Prev  {R} Reply  {E} Enter new" + (S.user.sysop && i >= 0 ? "  {K} Kill" : "") + "  {Q} Quit |15");
    const k = await readKey("NPREQ" + (S.user.sysop ? "K" : ""), { enter: "N" });
    if (k === "Q") return;
    if (k === "N" && i < posts.length - 1) i++;
    if (k === "P" && i > 0) i--;
    if (k === "K" && i >= 0 && posts[i].id) {
      await api("sysop/delpost", { id: posts[i].id });
      posts.splice(i, 1); i = Math.min(i, posts.length - 1);
    }
    if (k === "E" || (k === "R" && i >= 0)) {
      const np = await composePost(base, k === "R" ? posts[i] : null);
      if (np) { posts = (await api("posts", { base: base.id })).rows; i = posts.length - 1; }
    }
  }
}
async function editor() {
  await out("|08Enter your message. |07/S|08 on a line by itself saves, |07/A|08 aborts. 40 lines max.\n" + rule(8, "-", 76));
  const lines = [];
  while (lines.length < 40) {
    await out("|08" + lpad(lines.length + 1, 2) + ": |07");
    const l = await readLine({ max: 74 });
    if (l.trim().toUpperCase() === "/A") { await out("|12Aborted.\n"); await sleep(400); return null; }
    if (l.trim().toUpperCase() === "/S") break;
    lines.push(l);
  }
  if (!lines.join("").trim()) { await out("|12Empty message. Not saved.\n"); await sleep(500); return null; }
  return lines.join("\n");
}
async function composePost(base, reply, toWho) {
  act("Writing a message");
  outNow("\n");
  let subj = reply ? ("Re: " + String(reply.subj || "").replace(/^Re: /, "")).slice(0, 40) : "";
  const to = reply ? reply.from_handle : (toWho || "All");
  if (!reply) {
    if (toWho) await out("|14Message to the SysOp\n");
    await out("|07Subject: |15");
    subj = (await readLine({ max: 40 })).trim();
    if (!subj) return null;
  }
  const body = await editor();
  if (!body) return null;
  const r = await api("post", { base: base.id, to, subj, body });
  await out("|10Message saved.\n"); await sleep(500);
  return r.post;
}

// ---------------------------------------------------------------- e-mail
async function email() {
  while (true) {
    act("Reading e-mail");
    const r = await api("inbox");
    cls();
    await out("|11 E-mail\n" + rule(3) + "|08 #  From                 Subject                          Date\n");
    const rows = r.rows.slice(0, 9);
    if (!rows.length) await out("|08 Your mailbox is empty.\n");
    for (let i = 0; i < rows.length; i++) {
      const m = rows[i];
      await out((m.read ? "|07" : "|14") + " {" + (i + 1) + "} " + pad(esc(m.from_handle), 20) + " " + pad(esc(m.subj), 32) + " |08" + d8(m.at) + (m.read ? "" : " |14NEW") + "\n");
    }
    await out("\n|07 {S} Send mail  {Q} Back\n\n|08Read which? |07");
    const k = await readKey("123456789".slice(0, rows.length) + "SQ");
    if (k === "Q") { S.unread = r.rows.filter(m => !m.read).length; return; }
    if (k === "S") { await guard(() => sendMail()); continue; }
    const m = rows[+k - 1];
    if (!m.read) await api("mailread", { id: m.id });
    cls();
    await out("|08 From |14" + esc(m.from_handle) + "\n|08 Subj |15" + esc(m.subj) + "\n|08 Date |07" + d8(m.at) + " " + hm(m.at) + "\n" + rule(8) +
      "|07 " + wrap(m.body, 76).split("\n").map(l => uc(l)).join("\n|07 ") + "\n" + rule(8) +
      "|07{R} Reply  {D} Delete  {Q} Back |15");
    const a = await readKey("RDQ", { enter: "Q" });
    if (a === "R") await guard(() => sendMail(m.from_handle, "Re: " + m.subj.replace(/^Re: /, "")));
    if (a === "D") await api("maildel", { id: m.id });
  }
}
async function sendMail(to, subj) {
  act("Writing e-mail");
  outNow("\n");
  if (!to) { await out("|07To (handle): |15"); to = (await readLine({ max: 20 })).trim(); if (!to) return; }
  if (!subj) { await out("|07Subject: |15"); subj = (await readLine({ max: 40 })).trim(); if (!subj) return; }
  else await out("|07Subject: |15" + esc(subj).slice(0, 40) + "\n");
  const body = await editor();
  if (!body) return;
  const r = await api("mailsend", { to, subj: subj.slice(0, 40), body });
  await out("|10Mail sent to " + esc(r.to) + ".\n"); await sleep(500);
}

// ---------------------------------------------------------------- file areas
async function fileAreas(side) {
  const elite = side === "elite", c = elite ? 5 : 3, hc = elite ? "|13" : "|11";
  while (true) {
    act(elite ? "Lurking" : "Browsing files");
    const r = await api("areas", { side });
    cls();
    await out(hc + " File Areas\n" + rule(c));
    for (let i = 0; i < r.rows.length; i++) {
      const a = r.rows[i];
      await out("|07   {" + (i + 1) + "} " + pad(a.name, 18) + "|08" + lpad(a.files, 4) + " files " + lpad(K(a.bytes), 9) + "   " + pad(a.descr, 34) + "\n");
    }
    await out("\n|07   {Q} Back\n\n|08Which area? |07");
    const k = await readKey("123456789".slice(0, r.rows.length) + "Q");
    if (k === "Q") return;
    await guard(() => listFiles(r.rows[+k - 1], side));
  }
}
async function listFiles(area, side) {
  const elite = side === "elite", c = elite ? 5 : 3, hc = elite ? "|13 " : "|11 ";
  let page = 0;
  while (true) {
    const r = await api("files", { area: area.id });
    const files = r.rows, pages = Math.max(1, Math.ceil(files.length / 9));
    page = Math.min(page, pages - 1);
    const slice = files.slice(page * 9, page * 9 + 9);
    cls();
    await out(hc + area.name + "  |08page " + (page + 1) + " of " + pages + "   |07credit: " + (elite ? "|13" : "|14") + K(elite ? S.user.credit_elite : S.user.credit_main) + "\n" + rule(c) +
      "|08 #   Filename                   Size     Date   DLs  Description\n");
    if (!files.length) await out("|08 No files here yet. Be the first to upload one.\n");
    for (let i = 0; i < slice.length; i++) {
      const f = slice[i];
      await out("|15 {" + (i + 1) + "} |14" + pad(f.filename, 24) + "|07" + lpad(K(f.size), 9) + " |08" + d8(f.uploaded_at) + lpad(f.downloads, 5) + "  " +
        (f.free ? "|10FREE |07" : "|07") + esc(f.descr).slice(0, f.free ? 22 : 27) + "\n");
    }
    const pics = files.filter(f => f.image);
    await out("\n|07{U} Upload here" + (pics.length ? "  {G} Picture viewer (" + pics.length + ")" : "") + (pages > 1 ? "  {N} Next page  {P} Prev page" : "") + "  {Q} Back\n|08Pick a file: |07");
    const k = await readKey("123456789".slice(0, slice.length) + "UQ" + (pages > 1 ? "NP" : "") + (pics.length ? "G" : ""));
    if (k === "Q") return;
    if (k === "G") { await pictureViewer(pics, 0); continue; }
    if (k === "N") { page = (page + 1) % pages; continue; }
    if (k === "P") { page = (page + pages - 1) % pages; continue; }
    if (k === "U") { await guard(() => uploadFile(area, side)); continue; }
    await guard(() => fileMenu(slice[+k - 1], side, files));
  }
}
async function fileMenu(f, side, all) {
  const elite = side === "elite";
  const credit = elite ? S.user.credit_elite : S.user.credit_main;
  const cost = f.free || S.user.sysop ? 0 : f.size;
  cls();
  await out((elite ? "|13" : "|11") + " " + f.filename + "\n" + rule(elite ? 5 : 3) +
    "|07 Description .. |15" + esc(f.descr) + "\n" +
    "|07 Size ......... |15" + K(f.size) + " |08(" + f.size.toLocaleString("en-US") + " bytes)\n" +
    "|07 Uploaded by .. |14" + esc(f.uploader) + "|07 on " + d8(f.uploaded_at) + "\n" +
    "|07 Downloads .... |15" + f.downloads + "\n" +
    "|07 Cost ......... " + (cost ? "|15" + K(cost) + "|07 of your |15" + K(credit) + "|07 credit" : "|10FREE") + "\n" +
    "|07 Est. time .... |15" + xferTime(f.size) + "|08 at " + MODEM.label + "\n\n" +
    "|07{D} Download" + (f.viewable || f.image ? "  {V} " + (f.image ? "Look at it (free)" : "View on-line (free)") : "") + "  {Q} Back |15");
  const k = await readKey("DQ" + (f.viewable || f.image ? "V" : ""));
  if (k === "V" && f.image) { const pics = (all || [f]).filter(x => x.image); return pictureViewer(pics, Math.max(0, pics.indexOf(f))); }
  if (k === "V") return viewFile(f);
  if (k === "D") return download(f, side);
}

// ---------------------------------------------------------------- picture viewer
// The board stays a BBS, except here: pictures open in a modern pop-up you can flip through
// (arrow keys, swipe, the dots, or the buttons). Esc, X or a click outside closes it.
const pixUrls = new Map();   // file id -> inline link (good for 30 minutes)
async function pixUrl(f) {
  const hit = pixUrls.get(f.id);
  if (hit && Date.now() - hit.at < 25 * 60_000) return hit.url;
  const r = await api("imgurl", { id: f.id });
  const url = API + r.url;
  pixUrls.set(f.id, { url, at: Date.now() });
  return url;
}
function pictureViewer(files, start) {
  if (!files.length) return Promise.resolve();
  act("Looking at pictures");
  let el = document.getElementById("pix");
  if (!el) {
    el = document.createElement("div"); el.id = "pix"; el.setAttribute("role", "dialog"); el.setAttribute("aria-label", "Picture viewer");
    el.innerHTML = '<div class="count"></div><button class="x" aria-label="Close">&#x2715;</button>' +
      '<button class="prev" aria-label="Previous">&#x2039;</button><button class="next" aria-label="Next">&#x203A;</button>' +
      '<figure><img alt=""><figcaption></figcaption></figure><div class="strip"></div>';
    document.body.appendChild(el);
  }
  const img = el.querySelector("img"), cap = el.querySelector("figcaption"), count = el.querySelector(".count"), strip = el.querySelector(".strip");
  let i = start, done, seq = 0;
  strip.innerHTML = files.length > 1 ? files.map((_, n) => '<i data-n="' + n + '"></i>').join("") : "";
  const show = async () => {
    const f = files[i], my = ++seq;
    count.textContent = files.length > 1 ? (i + 1) + " / " + files.length : "";
    cap.innerHTML = ""; const b = document.createElement("b"); b.textContent = f.filename; cap.appendChild(b);
    const sub = document.createElement("span"); sub.textContent = "  " + (f.descr || "") + "  ·  uploaded by " + f.uploader;
    cap.appendChild(document.createElement("br")); cap.appendChild(sub);
    strip.querySelectorAll("i").forEach((d, n) => d.classList.toggle("cur", n === i));
    img.classList.add("loading");
    try {
      const url = await pixUrl(f);
      if (my !== seq) return;
      img.onload = () => { if (my === seq) img.classList.remove("loading"); };
      img.onerror = () => { if (my === seq) { img.classList.remove("loading"); sub.textContent = "  Couldn't load this one."; sub.className = "err"; } };
      img.src = url; img.alt = f.descr || f.filename;
      // Warm up the neighbors so flipping feels instant.
      for (const n of [i + 1, i - 1]) { const g = files[(n + files.length) % files.length]; if (g !== f) pixUrl(g).then(u => { const pre = new Image(); pre.src = u; }).catch(() => {}); }
    } catch (e) { if (my === seq) { img.classList.remove("loading"); sub.textContent = "  " + (e.message || "Line noise."); } }
  };
  const go = d => { i = (i + d + files.length) % files.length; show(); };
  const close = () => { el.classList.remove("on"); document.removeEventListener("keydown", onKey, true); img.removeAttribute("src"); done(); };
  const onKey = e => {
    e.stopPropagation(); e.preventDefault();
    if (e.key === "ArrowRight" || e.key === " " || e.key === "n" || e.key === "N") go(1);
    else if (e.key === "ArrowLeft" || e.key === "p" || e.key === "P") go(-1);
    else if (e.key === "Escape" || e.key === "q" || e.key === "Q" || e.key === "Enter") close();
  };
  el.querySelector(".x").onclick = close;
  el.querySelector(".prev").onclick = e => { e.stopPropagation(); go(-1); };
  el.querySelector(".next").onclick = e => { e.stopPropagation(); go(1); };
  el.querySelector(".prev").style.display = el.querySelector(".next").style.display = files.length > 1 ? "" : "none";
  strip.onclick = e => { const n = e.target.dataset && e.target.dataset.n; if (n !== undefined) { e.stopPropagation(); i = +n; show(); } };
  el.onclick = e => { if (e.target === el) close(); };
  let x0 = null;
  el.ontouchstart = e => { x0 = e.touches[0].clientX; };
  el.ontouchend = e => { if (x0 === null) return; const dx = e.changedTouches[0].clientX - x0; x0 = null; if (Math.abs(dx) > 40) go(dx < 0 ? 1 : -1); };
  document.addEventListener("keydown", onKey, true);
  el.classList.add("on");
  show();
  return track((res, rej, entry) => { done = res; entry.cancel = () => { el.classList.remove("on"); document.removeEventListener("keydown", onKey, true); }; });
}

// CP437 for the upper half, so ANSI art from the era renders right.
const CP437 = "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ";
function decodeBytes(b64) {
  const bin = atob(b64), bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch (e) { let s = ""; for (const x of bytes) s += x < 128 ? String.fromCharCode(x) : CP437[x - 128]; return s; }
}
// Render ANSI art (or plain text) the way ANSI.SYS would: an 80-column screen with cursor
// movement, colors and auto-wrap, then turn each screen row into a line of pipe codes.
function ansiToRows(text) {
  const W = 80, MAXROWS = 3000, map = [0, 4, 2, 6, 1, 5, 3, 7];
  const rows = [];
  let r = 0, c = 0, fg = 7, bold = false, bg = 0, saved = [0, 0], wrapPending = false;
  const put = ch => {
    if (wrapPending) { r++; c = 0; wrapPending = false; }
    if (r >= MAXROWS) return;
    while (rows.length <= r) rows.push([]);
    rows[r][c] = { ch, f: (bold ? 8 : 0) + fg, b: bg };
    if (c === W - 1) wrapPending = true; else c++;
  };
  const end = text.indexOf("\x1a");            // SAUCE record and anything after it isn't art
  if (end >= 0) text = text.slice(0, end);
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\x1b" && text[i + 1] === "[") {
      let j = i + 2, params = "";
      while (j < text.length && /[\d;?=]/.test(text[j])) params += text[j++];
      const cmd = text[j]; i = j;
      const ps = params.replace(/[?=]/g, "").split(";").map(x => (x === "" ? NaN : +x));
      const n = Number.isNaN(ps[0]) ? 1 : Math.max(1, ps[0]);
      if (cmd === "m") {
        for (const x of (params === "" ? [0] : ps.map(v => (Number.isNaN(v) ? 0 : v)))) {
          if (x === 0) { fg = 7; bold = false; bg = 0; }
          else if (x === 1) bold = true;
          else if (x === 22) bold = false;
          else if (x >= 30 && x <= 37) fg = map[x - 30];
          else if (x === 39) fg = 7;
          else if (x >= 40 && x <= 47) bg = map[x - 40];
          else if (x === 49) bg = 0;
        }
      } else if (cmd === "C") { c = Math.min(W - 1, c + n); wrapPending = false; }
      else if (cmd === "D") { c = Math.max(0, c - n); wrapPending = false; }
      else if (cmd === "A") { r = Math.max(0, r - n); wrapPending = false; }
      else if (cmd === "B") { r = Math.min(MAXROWS - 1, r + n); wrapPending = false; }
      else if (cmd === "H" || cmd === "f") {
        r = Math.min(MAXROWS - 1, (Number.isNaN(ps[0]) ? 1 : ps[0]) - 1); c = Math.min(W - 1, (Number.isNaN(ps[1]) ? 1 : ps[1]) - 1);
        r = Math.max(0, r); c = Math.max(0, c); wrapPending = false;
      } else if (cmd === "s") saved = [r, c];
      else if (cmd === "u") { [r, c] = saved; wrapPending = false; }
      // J (clear), K (erase line), h/l (modes) and anything else: nothing to draw.
      continue;
    }
    if (ch === "\r") { c = 0; wrapPending = false; continue; }
    if (ch === "\n") { r++; c = 0; wrapPending = false; continue; }
    if (ch === "\t") { const to = Math.min(W, (Math.floor(c / 8) + 1) * 8); while (c < to && !wrapPending) put(" "); continue; }
    if (ch < " " || ch === "\x7f") continue;
    put(ch);
  }
  // Rows of cells -> pipe-code strings. "|" and "{x}" would be read as codes, so swap them.
  const two = n => String(n).padStart(2, "0");
  return rows.map(row => {
    let last = row.length;
    while (last > 0 && (!row[last - 1] || (row[last - 1].ch === " " && row[last - 1].b === 0))) last--;
    let out = "", cf = -1, cb = -1;
    for (let k = 0; k < last; k++) {
      const cell = row[k] || { ch: " ", f: 7, b: 0 };
      if (cell.b !== cb) { out += "|" + (16 + cell.b); cb = cell.b; }
      if (cell.f !== cf) { out += "|" + two(cell.f); cf = cell.f; }
      out += cell.ch === "|" ? "¦" : cell.ch === "{" ? "(" : cell.ch === "}" ? ")" : cell.ch;
    }
    return out + "|16|07";
  });
}
async function viewFile(f) {
  act("Reading " + f.filename);
  const r = await api("view", { id: f.id });
  const lines = ansiToRows(decodeBytes(r.b64));
  while (lines.length && lines[lines.length - 1] === "|16|07") lines.pop();
  // Art needs the real PC font: the board's VT323 has no block characters, and fallback fonts
  // are a different width, so blocks drift out of line. Switch for the viewer, then back.
  const art = /\.(ans|ice|diz|nfo|asc)$/i.test(f.filename) || lines.some(l => /[\u2580-\u259f]/.test(l));
  if (art) await artMode(true);
  try { await pager("|15 " + f.filename + "\n" + rule(8), lines, art ? 24 : 20); }
  finally { if (art) await artMode(false); }
}
async function artMode(on) {
  if (on && document.fonts) { try { await document.fonts.load('16px "IBM VGA"'); } catch (e) {} }
  cls(); await out("");
  scr.classList.toggle("art", on); measure(); fit();
}
async function download(f, side) {
  act("Downloading " + f.filename);
  const r = await api("download", { id: f.id });
  if (r.ratio === false) {
    await out("\n\n|12 RATIO CHECK FAILED.|07 This file costs |15" + K(r.cost) + "|07 and you have |15" + K(r.credit) + "|07.\n" +
      (side === "elite" ? " |08Upload something to the Septic Tank first, leech. Ratio down here is 1:" + (INFO ? INFO.rules.eliteRatio : 3) + ".\n"
        : " |08Upload a file and you'll earn " + (INFO ? INFO.rules.mainRatio : 5) + "x its size in credit once it's validated.\n"));
    return anyKey();
  }
  if (side === "elite") S.user.credit_elite = r.credit; else S.user.credit_main = r.credit;
  await out("\n\n|07Protocol: {Z} Zmodem  {Y} Ymodem-G  {X} Xmodem-1K |15");
  const p = await readKey("ZYX", { enter: "Z" });
  const proto = { Z: "Zmodem", Y: "Ymodem-G", X: "Xmodem-1K" }[p];
  outNow("\n|11 " + proto + " send: |15" + f.filename + "  |08(" + f.size.toLocaleString("en-US") + " bytes)\n");
  const bar = await outEl("f7");
  // The real file arrives at broadband speed; the meter runs at your modem's speed (capped at 90 s).
  const lineCps = Math.min(CPS, MODEM.cps);
  const dur = Math.min(90000, Math.max(600, f.size / lineCps * 1000)), t0 = Date.now();
  let skipped = false;
  if (dur > 5000) outNow("|08 (any key skips the wait)\n");
  const skipKey = readKey(null); skipKey.then(() => { skipped = true; }).catch(() => {});
  while (true) {
    const pr = skipped ? 1 : Math.min(1, (Date.now() - t0) / dur);
    drawBar(bar, pr, f.size, Math.round(lineCps * (0.94 + Math.random() * 0.05)));
    if (pr >= 1) break;
    await sleep(100);
  }
  if (want && !skipped) { want = null; renderLive(); }
  const a = document.createElement("a");
  a.href = API + r.url; a.download = f.filename; a.rel = "noopener";
  document.body.appendChild(a); a.click(); a.remove();
  await out("|10 Transfer complete.|07 Your browser is saving |15" + f.filename + "|07.\n" +
    (r.cost ? "|08 " + K(r.cost) + " deducted. Credit left: " + K(r.credit) + "\n" : "|08 Free file. No credit used.\n") +
    "|08 If it didn't start, call back within 10 minutes and the same link works.\n");
  await anyKey();
}
function xferTime(bytes) {
  const secs = bytes / Math.min(CPS, MODEM.cps);
  if (secs < 60) return Math.max(1, Math.round(secs)) + " sec";
  if (secs < 3600) return Math.round(secs / 60) + " min";
  return (secs / 3600).toFixed(1) + " hours";
}
function drawBar(bar, pr, size, cps) {
  const n = Math.round(pr * 40);
  bar.textContent = " [" + "#".repeat(n) + ".".repeat(40 - n) + "] " + lpad(Math.round(pr * 100), 3) + "%  " + cps.toLocaleString("en-US") + " cps  " + K(pr * size) + "\n";
  scrollDown();
}
// Resolves with the file the caller picks (or null). The picker itself is opened by the keypress.
function waitForPick() {
  picker.value = "";
  return track((res, rej, entry) => {
    const done = v => { picker.onchange = null; picker.oncancel = null; res(v); };
    picker.onchange = () => done(picker.files && picker.files[0] || null);
    picker.oncancel = () => done(null);
    entry.cancel = () => { picker.onchange = null; picker.oncancel = null; };
  });
}
async function uploadFile(area, side) {
  const elite = side === "elite";
  const ru = INFO ? INFO.rules : { mainRatio: 5, eliteRatio: 3, maxUpload: 52428800 };
  act("Uploading");
  cls();
  await out((elite ? "|13" : "|11") + " Upload to " + area.name + "\n" + rule(elite ? 5 : 3) +
    "|07 Max |15" + K(ru.maxUpload) + "|07 per file. Uploads wait for the SysOp to validate them.\n" +
    " Once approved you earn |15" + (elite ? ru.eliteRatio : ru.mainRatio) + "x|07 the file's size in " + (elite ? "Septic Tank" : "download") + " credit.\n" +
    " |08Only upload things you have the right to share. No viruses.\n\n" +
    "|07Description (one line): |15");
  const descr = (await readLine({ max: 50 })).trim();
  if (!descr) return;
  await out("\n|07{S} Start upload (pick a file)   {Q} Cancel |15");
  const picked = waitForPick();
  picked.catch(() => {});
  if ((await readKey("SQ", { enter: "S", sync: { S: () => picker.click() } })) === "Q") { picker.onchange = picker.oncancel = null; return; }
  outNow("\n|08Waiting for your Zmodem upload... |07(any key cancels)\n");
  const cancelKey = readKey(null); cancelKey.catch(() => {});
  const file = await Promise.race([picked, cancelKey.then(() => null)]);
  if (want) { want = null; renderLive(); }
  if (!file) { await out("|12Upload cancelled.\n"); await sleep(600); return; }
  if (file.size > ru.maxUpload) { await out("|12Too big. The limit is " + K(ru.maxUpload) + ".\n"); return anyKey(); }
  await out("|11 Zmodem receive: |15" + esc(file.name) + "  |08(" + file.size.toLocaleString("en-US") + " bytes)\n");
  const bar = await outEl("f7");
  const t0 = Date.now();
  const result = await track((res, rej, entry) => {
    const xhr = new XMLHttpRequest();
    entry.cancel = () => xhr.abort();
    xhr.open("POST", API + "/api/upload");
    xhr.setRequestHeader("x-line", token);
    xhr.setRequestHeader("x-area", String(area.id));
    xhr.setRequestHeader("x-filename", encodeURIComponent(file.name));
    xhr.setRequestHeader("x-desc", encodeURIComponent(descr));
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.upload.onprogress = e => { if (e.lengthComputable) drawBar(bar, e.loaded / e.total, file.size, Math.round(e.loaded / Math.max(0.1, (Date.now() - t0) / 1000))); };
    xhr.onload = () => { let d; try { d = JSON.parse(xhr.responseText); } catch (e) { d = { error: "Garbled response (" + xhr.status + ")." }; } res({ status: xhr.status, d }); };
    xhr.onerror = () => res({ status: 0, d: { error: "Line noise. Transfer aborted." } });
    xhr.send(file);
  });
  if (result.d.carrier === false) { dropCarrier("|12*** " + esc(result.d.error || "NO CARRIER")); throw new Hangup(); }
  if (result.status !== 200) throw new BoardError(result.d.error || "Upload failed.");
  drawBar(bar, 1, file.size, Math.round(file.size / Math.max(0.1, (Date.now() - t0) / 1000)));
  if (result.d.pending)
    await out("|10 Got it: |15" + result.d.filename + "|10.|07 It's in the validation queue.\n" +
      " |08You'll get " + K(result.d.size * (elite ? ru.eliteRatio : ru.mainRatio)) + " of credit when the SysOp approves it. Thanks, d00d.\n");
  else await out("|10 Uploaded |15" + result.d.filename + "|10. SysOp uploads go live right away.\n");
  await anyKey();
}

// ---------------------------------------------------------------- doors
// The door list. Each game lives in its own file under web/doors/ and registers itself in DOOR.
const DOOR_LIST = [
  { sec: "SHARED WORLDS |08one world everyone plays, a few turns a day" },
  { k: "1", id: "usurper", name: "Usurper", what: "dungeon crawler, by Jakob Dangarden", exe: "USURPER.EXE" },
  { k: "2", id: "reddrain", name: "Legend of the Red Drain", what: "forest fights, slay the drain dragon", exe: "REDDRAIN.EXE" },
  { k: "3", id: "tradewipes", name: "Trade Wipes 2002", what: "space trading and conquest", exe: "TW2002.EXE" },
  { k: "4", id: "barren", name: "Barren Drains Elite", what: "build an empire, crush the neighbors", exe: "BDE.EXE" },
  { sec: "CLASSIC ADVENTURES |08the real games" },
  { k: "5", id: "zork1", name: "Zork I", what: "The Great Underground Empire (1980)", exe: "ZORK1.DAT" },
  { k: "6", id: "zork2", name: "Zork II", what: "The Wizard of Frobozz (1981)", exe: "ZORK2.DAT" },
  { k: "7", id: "zork3", name: "Zork III", what: "The Dungeon Master (1982)", exe: "ZORK3.DAT" },
  { k: "8", id: "advent", name: "Colossal Cave Adventure", what: "Crowther & Woods, where it began", exe: "ADVENT.EXE" },
  { sec: "BASIC CLASSICS |08from the back of Creative Computing" },
  { k: "9", id: "wumpus", name: "Hunt the Wumpus", what: "caves, bats, pits, one wumpus", exe: "WUMPUS.BAS" },
  { k: "A", id: "trek", name: "Deep Space Patrol", what: "after the 1971 Star Trek game", exe: "PATROL.BAS" },
  { k: "B", id: "hammurabi", name: "Hammurabi", what: "rule Sumeria for ten years", exe: "HAMURABI.BAS" },
  { k: "C", id: "lander", name: "Lunar Lander", what: "don't make a new crater", exe: "LANDER.BAS" },
  { sec: "HOMEGROWN" },
  { k: "M", id: "chairquest", name: "ChairQuest", what: "Matt Crump: survive a year as Chair", exe: "CHAIRQST.EXE" },
  { k: "E", id: "escape", name: "Escape the Tank", what: "text adventure by the SysOp", exe: "ESCAPE.EXE" },
];
async function doors() {
  if (!DOOR.escape) DOOR.escape = adventure;
  while (true) {
    act("Door games");
    cls();
    let menu = "|11 Door Games\n" + rule(3);
    for (const d of DOOR_LIST) {
      if (d.sec) { menu += "|03 " + d.sec + "\n"; continue; }
      const open = typeof DOOR[d.id] === "function";
      menu += "|07   {" + d.k + "} " + (open ? "|15" : "|08") + pad(d.name, 25) + (open ? "|07" : "|08") + pad(d.what, 38) + (open ? "" : "|08closed") + "\n";
    }
    menu += "\n|07   {H} High scores   {Q} Back\n\n|08Open which door? |07";
    await out(menu);
    const keys = DOOR_LIST.filter(d => d.k).map(d => d.k).join("") + "HQ";
    const k = await readKey(keys);
    if (k === "Q") return;
    if (k === "H") { await guard(doorScores); continue; }
    const d = DOOR_LIST.find(x => x.k === k);
    await out("\n|08Writing DOOR.SYS... loading " + d.exe + "... ");
    if (typeof DOOR[d.id] !== "function") { await out("|12Door closed.|07 The SysOp is still configuring it.\n"); await anyKey(); continue; }
    await sleep(500);
    act("Playing " + d.name);
    try { await DOOR[d.id](); }
    catch (e) {
      if (e instanceof Hangup) throw e;
      if (!(e instanceof BoardError)) console.error(e);
      await out("\n|12" + esc(e.message || "The door crashed.") + "|07\n"); await anyKey();
    }
    staleHotkeys();
  }
}
// High scores for the single-player doors (the shared worlds keep their own rankings).
async function doorScores() {
  const games = DOOR_LIST.filter(d => d.k && !["usurper", "reddrain", "tradewipes", "barren"].includes(d.id));
  cls();
  await out("|11 High Scores\n" + rule(3));
  const r = await api("door/score/top", { games: games.map(g => g.id) });
  for (const g of games) {
    const rows = r.top[g.id] || [];
    if (!rows.length) continue;
    await out("|15 " + g.name + "\n");
    for (const [i, x] of rows.slice(0, 3).entries())
      await out("|08   " + (i + 1) + ". |14" + pad(esc(x.handle), 20) + " |15" + lpad(x.score, 7) + " |08" + esc(x.detail || "").slice(0, 36) + "\n");
  }
  if (!Object.values(r.top).some(v => v.length)) await out("|08 Nobody has finished anything yet.\n");
  await anyKey();
}

const ROOMS = {
  bowl: { name: "Toilet Bowl", desc: "You are a rubber duck, bobbing in a toilet bowl. Somebody just leaned on the handle. The water is starting to swirl.", exits: { down: "pipe" } },
  pipe: { name: "Sewer Pipe", desc: "A four-inch cast iron pipe slopes away into the dark. It smells like 1958. Back up the way you came is too slippery.", exits: { east: "inlet" }, items: ["wrench"] },
  inlet: { name: "Inlet Tee", desc: "The pipe drops into a cavern. Below you is a big concrete tank. A tee fitting points straight down into it.", exits: { west: "pipe", down: "scum" } },
  scum: { name: "Scum Layer", desc: "You float on a crust of grease and mystery. A concrete baffle wall blocks the way east above the surface, but there's a gap down below.", exits: { up: "inlet", down: "effluent" } },
  effluent: { name: "Effluent Layer", desc: "Murky, but clearer than you'd hope. Light leaks from the gap under the baffle to the east. Below is darkness and something thick.", exits: { up: "scum", east: "outlet", down: "sludge" } },
  sludge: { name: "Sludge Layer", desc: "Thick, dark, ancient. Things settle here and are never seen again. Except, maybe, by you.", exits: { up: "effluent" }, items: ["ring"] },
  outlet: { name: "Outlet Tee", desc: "You're under the outlet tee. A pipe leads up and out toward the leach field. Daylight, somewhere.", exits: { west: "effluent", up: "field" } },
  field: { name: "Leach Field", desc: "You pop out of a distribution pipe into wet grass under a blue sky. A sprinkler ticks somewhere. You are free.", exits: {} },
};
const ITEMS = { wrench: "a heavy pipe wrench", ring: "a gold wedding ring" };
async function adventure() {
  act("Playing Escape the Tank");
  cls();
  await out("|14 E S C A P E   T H E   T A N K\n|08 a text adventure by ThE PLuMBeR - type HELP for commands\n" + rule(6));
  const roomItems = {}; for (const k in ROOMS) roomItems[k] = (ROOMS[k].items || []).slice();
  let here = "bowl", inv = [], moves = 0, score = 0;
  const look = async () => {
    const r = ROOMS[here];
    await out("\n|15" + r.name + "\n|07" + wrap(r.desc) + "\n");
    for (const it of roomItems[here]) await out("|07You see " + ITEMS[it] + " here.\n");
    const ex = Object.keys(r.exits);
    await out("|08Exits: " + (ex.length ? ex.join(", ") : "none") + "\n");
  };
  await look();
  while (true) {
    await out("\n|14> |15");
    const raw = (await readLine({ max: 40 })).trim().toLowerCase();
    if (!raw) continue;
    moves++;
    let [verb, ...rest] = raw.split(/\s+/); const noun = rest.join(" ").replace(/^(the|a|an) /, "");
    const dirs = { n: "north", s: "south", e: "east", w: "west", u: "up", d: "down" };
    if (dirs[verb]) verb = dirs[verb];
    if (verb === "go" && noun) verb = dirs[noun] || noun;
    if (["north", "south", "east", "west", "up", "down"].includes(verb)) {
      const heavy = inv.includes("wrench");
      if (here === "scum" && verb === "down" && !heavy) { await out("|07You dive. You're a rubber duck. You bob right back up.\n"); continue; }
      if (here === "outlet" && verb === "up" && heavy) { await out("|07You try to rise, but the wrench holds you down like an anchor.\n"); continue; }
      if (here === "scum" && verb === "east") { await out("|07The baffle wall is in the way up here.\n"); continue; }
      const to = ROOMS[here].exits[verb];
      if (!to) { await out("|07You can't go that way.\n"); continue; }
      here = to; await look();
      if (here === "field") {
        score += 50; if (inv.includes("ring")) score += 50;
        await out("\n|10*** You escaped the tank in " + moves + " moves. Score: " + score + " of 100. ***\n");
        if (!inv.includes("ring")) await out("|08Rumor has it something valuable sank to the bottom...\n");
        return anyKey();
      }
      continue;
    }
    if (verb === "look" || verb === "l") { await look(); continue; }
    if (verb === "inventory" || verb === "i" || verb === "inv") { await out("|07You carry: " + (inv.length ? inv.map(i => ITEMS[i]).join(", ") : "nothing. You're a duck.") + "\n"); continue; }
    if (verb === "take" || verb === "get") {
      const it = Object.keys(ITEMS).find(k => noun.includes(k));
      if (!it || !roomItems[here].includes(it)) { await out("|07You don't see that here.\n"); continue; }
      roomItems[here] = roomItems[here].filter(x => x !== it); inv.push(it);
      await out("|07Taken. " + (it === "wrench" ? "It's heavy. You ride a little lower in the water." : "Someone's going to be very happy. Or very embarrassed.") + "\n");
      continue;
    }
    if (verb === "drop") {
      const it = inv.find(k => noun.includes(k));
      if (!it) { await out("|07You don't have that.\n"); continue; }
      inv = inv.filter(x => x !== it); roomItems[here].push(it);
      await out("|07Dropped. " + (it === "wrench" ? "You feel buoyant again." : "") + "\n");
      continue;
    }
    if (verb === "help" || verb === "?") { await out("|07Commands: LOOK, N/S/E/W/UP/DOWN, TAKE <thing>, DROP <thing>, INVENTORY, QUIT\n"); continue; }
    if (verb === "quack") { await out("|07Quack. It echoes off the concrete.\n"); continue; }
    if (verb === "quit" || verb === "q") { await out("|07You give up and wait for the pump truck.\n"); await sleep(600); return; }
    await out("|07I don't know how to \"" + esc(verb) + "\".\n");
  }
}

// ================================================================= LIVE CHAT
// One screen for every kind of chat: lines arrive above your input line while you type.
async function chatRoom(room, title, opts = {}) {
  act(opts.act || "Teleconference");
  const hc = room === "pool" ? "|13" : opts.private ? "|12" : "|11";
  cls();
  await out(hc + " " + title + "\n" + rule(room === "pool" ? 5 : opts.private ? 4 : 3) +
    "|08 Type and press Enter to talk. |07/Q|08 leaves, |07/W|08 shows who's here. Pipe codes (|07!12|08) add color.\n\n");
  let lastId = 0, members = [], stopped = false, polling = false, misses = 0, timer = null;
  const tk = token;
  const show = m => {
    if (m.kind === "join") outNow("|08*** " + esc(m.handle) + " joined" + "|07\n");
    else if (m.kind === "leave") outNow("|08*** " + esc(m.handle) + " left" + "|07\n");
    else {
      const mine = S && m.handle === S.user.handle;
      outNow((mine ? "|14" : opts.private ? "|12" : "|11") + "<" + esc(m.handle) + "> |07" + uc(m.text) + "\n");
    }
  };
  const poll = async () => {
    if (token !== tk || state !== "online") { stopped = true; clearInterval(timer); }
    if (stopped || polling) return;
    polling = true;
    try {
      const r = await api("chat/poll", { room, after: lastId });
      if (stopped) return;
      for (const m of r.msgs) { if (m.id > lastId) { show(m); lastId = m.id; } }
      const before = members.join(",");
      members = r.members;
      if (opts.onMembers) opts.onMembers(members, before);
      misses = 0;
    } catch (e) { if (++misses === 3) outNow("|12*** Line noise. Chat messages may be delayed.|07\n"); }
    finally { polling = false; }
  };
  await poll();
  if (!lastId) outNow("|08 (quiet in here)|07\n");
  outNow("|08 Here now: |07" + members.map(esc).join(", ") + "\n");
  timer = setInterval(poll, 1500);
  try {
    while (true) {
      const text = (await readLine({ max: 200, prompt: "> ", noEcho: true })).trim();
      if (!text) continue;
      if (/^\/(q|quit|x|exit)$/i.test(text)) break;
      if (/^\/(w|who)$/i.test(text)) { outNow("|08*** Here now: |07" + members.map(esc).join(", ") + "\n"); continue; }
      try { await api("chat/say", { room, text }); }
      catch (e) { if (e instanceof BoardError) outNow("|12*** " + esc(e.message) + "|07\n"); else throw e; }
      poll();
    }
  } finally {
    stopped = true; clearInterval(timer);
  }
  try { await api("chat/leave"); } catch (e) { if (e instanceof Hangup) throw e; }
}

async function pageSysop() {
  act("Paging the SysOp");
  await out("\n|07Why are you paging the SysOp? |15");
  const reason = (await readLine({ max: 60 })).trim();
  if (!reason) return;
  const pg = await api("chat/page", { reason });
  await out("|08Paging the SysOp");
  let answered = false;
  for (let i = 0; i < 15 && !answered; i++) {
    if (A.ready()) { A.tone([1200], 0, 0.12, 0.2); A.tone([1600], 0.15, 0.12, 0.2); }
    await out("|08.");
    await sleep(2000);
    answered = (await api("chat/pagestatus", { id: pg.id })).answered;
  }
  if (!answered) {
    await out("\n|07" + (pg.sysopOnline ? "The SysOp is busy." : "The SysOp is asleep in the recliner.") + " Leave a comment instead? {Y} Yes  {N} No |15");
    if ((await readKey("YN")) === "Y") await composePost({ id: 5, name: "SysOp Feedback" }, null, "SysOp");
    return;
  }
  outNow("\n|10*** The SysOp answered! ***|07\n");
  if (A.ready()) A.tone([880, 1320], 0, 0.3, 0.25);
  await sleep(700);
  await chatRoom("page:" + pg.id, "Chat with the SysOp", { private: true, act: "Chatting with the SysOp" });
}

async function answerPage(rows) {
  if (!rows.length) { await out("\n|08Nobody's paging right now.\n"); await anyKey(); return; }
  cls();
  await out("|12 Callers paging you\n" + rule(4));
  const sl = rows.slice(0, 9);
  for (let i = 0; i < sl.length; i++) {
    const p = sl[i];
    await out("|07 {" + (i + 1) + "} |14" + pad(esc(p.handle), 20) + "|08node " + p.node + "  " + hm(p.at) + "  |07" + esc(p.reason) + "\n");
  }
  await out("\n|07{Q} Back\n|08Answer which? |07");
  const k = await readKey("123456789".slice(0, sl.length) + "Q");
  if (k === "Q") return;
  const r = await api("chat/answer", { id: sl[+k - 1].id });
  showPages(Math.max(0, rows.length - 1));
  await chatRoom(r.room, "Chat with " + r.handle, { private: true, act: "Chatting with a caller" });
}

// ================================================================= SYSOP CONSOLE
async function sysopConsole() {
  while (true) {
    act("Main menu");
    const [q, ap, nu, pg, nt, en] = await Promise.all([api("sysop/queue"), api("sysop/apps"), api("sysop/newusers"), api("chat/pages"), api("sysop/notify"), api("sysop/enroll")]);
    showPages(pg.rows.length);
    cls();
    await out("|14 SysOp Console\n" + rule(6) +
      "|07   {P} Answer a page        " + (pg.rows.length ? "|12" + pg.rows.length + " caller" + (pg.rows.length > 1 ? "s" : "") + " paging!" : "|08nobody paging") + "\n" +
      "|07   {N} New users            " + (nu.rows.length ? "|14" + nu.rows.length + " waiting" : "|08none waiting") + "\n" +
      "|07   {V} Validate uploads     " + (q.rows.length ? "|14" + q.rows.length + " waiting" : "|08queue empty") + "\n" +
      "|07   {A} Septic Tank apps     " + (ap.rows.length ? "|14" + ap.rows.length + " open" : "|08none") + "\n" +
      "|07   {U} Users\n" +
      "|07   {S} Secret entry (show or change)\n" +
      "|07   {W} Who's online / kick a caller\n" +
      "|07   {L} Phone lines              |08" + LINES + " line" + (LINES > 1 ? "s" : "") + " installed\n" +
      "|07   {O} Notify me (Slack/Telegram) " + (nt.slackOn || nt.tgOn ? "|10on" : "|08off") + "\n" +
      "|07   {E} Open enrollment          " + (en.on ? "|10ON|08, new users skip validation" : "|08off, new users wait for you") + "\n" +
      "|07   {D} File drive (your computer)\n" +
      "|07   {Q} Back\n\n" +
      "|08 Usage stats dashboard: |07" + ((API || location.origin) + "/sysop/").replace(/^https?:\/\//, "") + "\n\n|08Command: |07");
    const k = await readKey("PNVAUSWLOEDQ");
    if (k === "Q") return;
    if (k === "P") await guard(() => answerPage(pg.rows));
    if (k === "N") await guard(newUsersAdmin);
    if (k === "V") await guard(validateQueue);
    if (k === "A") await guard(applications);
    if (k === "U") await guard(usersAdmin);
    if (k === "S") await guard(secretAdmin);
    if (k === "W") await guard(kickAdmin);
    if (k === "L") await guard(phoneLinesAdmin);
    if (k === "O") await guard(notifyAdmin);
    if (k === "D") await guard(driveAdmin);
    if (k === "E") {
      const r = await api("sysop/enroll", { on: !en.on });
      await out("\n" + (r.on ? "|10Open enrollment is ON.|07 New callers get full access right away (you still get a ping)." : "|14Open enrollment is OFF.|07 New callers wait for your validation again.") + "\n");
      await anyKey();
    }
  }
}
// The file drive: the board's files kept on the SysOp's own computer (fileserver/ in the repo).
function MB(b) { b = b || 0; return b >= 1073741824 ? (b / 1073741824).toFixed(1) + " GB" : Math.round(b / 1048576).toLocaleString("en-US") + " MB"; }
async function driveAdmin() {
  while (true) {
    const r = await api("sysop/drive");
    const on = r.kind === "http", up = r.drive && r.drive.ok;
    cls();
    await out("|14 File drive\n" + rule(6) +
      wrap("|07Shared files can live on your own computer instead of Cloudflare: a small file server there, reached through a Cloudflare Tunnel. Setup is in |15fileserver/README.md|07 in the BBS repo.") + "\n\n" +
      "|07 Board stores files in  " + (on ? "|10the drive" : "|14Cloudflare KV" + (r.hasUrl ? "|08 (switch FILE_STORE to \"http\" when the drive is up)" : "")) + "\n" +
      "|07 Drive                  " + (!r.hasUrl ? "|08not set up (no FILE_SERVER_URL)" :
        up ? "|10on-line|07 at " + esc(r.host) + "|08, " + MB(r.drive.free) + " free, " + r.drive.files + " files" + (r.drive.fetching ? ", " + r.drive.fetching + " downloading" : "")
           : "|12off-line|07 at " + esc(r.host) + "|08 (" + esc(r.drive.error) + ")") + "\n\n" +
      "|07 Uploads on the drive   |15" + r.onDrive.n + "|08  " + MB(r.onDrive.b) + "\n" +
      "|07 Uploads still in KV    " + (r.inKv.n ? "|14" : "|15") + r.inKv.n + "|08  " + MB(r.inKv.b) + "\n" +
      "|07 Linked from outside    " + (r.linked.n ? "|14" : "|15") + r.linked.n + "|08  " + MB(r.linked.b) + "\n" +
      "|07 Brought home           |15" + r.home.n + "|08  " + MB(r.home.b) + "\n\n" +
      (on && up ? (r.inKv.n ? "|07   {M} Move the KV uploads onto the drive\n" : "") +
                  (r.linked.n ? "|07   {H} Bring the linked files home (the drive downloads them)\n" : "") : "") +
      "|07   {R} Refresh   {Q} Back\n\n|08Command: |07");
    const k = await readKey("RQ" + (on && up ? (r.inKv.n ? "M" : "") + (r.linked.n ? "H" : "") : ""));
    if (k === "Q") return;
    if (k === "M") {
      await out("\n");
      while (true) {
        const m = await api("sysop/drive", { op: "move" });
        await out("|08 moved " + m.moved + ", " + m.left + " to go\n");
        for (const e of m.errors) await out("|12 " + esc(e) + "\n");
        if (!m.left || (!m.moved && m.errors.length)) break;
      }
      await out("|10Done.|07 The KV copies stay as a back-up; the board reads them only if the drive is missing a file.\n");
      await anyKey();
    }
    if (k === "H") {
      await out("\n|08 The drive downloads each file from its home, a few at a time. Big ones take a while.\n");
      let quiet = 0;
      while (true) {
        const h = await api("sysop/drive", { op: "home" });
        await out("|08 home " + h.done + " more, " + h.running + " downloading, " + h.left + " left\n");
        if (!h.left) break;
        if (!h.done && !h.running) { for (const e of h.errors) await out("|12 " + esc(e) + "\n"); break; }
        quiet = h.done ? 0 : quiet + 1;
        if (quiet > 60) { await out("|14Still going. Come back to this screen later and press {H} again.\n"); break; }
        await sleep(5000);
      }
      await out("|10Done for now.|07 Each file remembers where it came from, so if the drive is off-line the board fetches it from there.\n");
      await anyKey();
    }
  }
}
// SysOp notifications: a Slack channel (incoming webhook) and/or a Telegram bot.
async function notifyAdmin() {
  while (true) {
    const r = await api("sysop/notify");
    cls();
    await out("|14 Notify me\n" + rule(6) +
      wrap("|07When new users sign up, files are uploaded or someone applies to the Septic Tank, the board posts to Slack and/or Telegram. The first one goes right away; anything else within the hour is bundled into one summary. Pages go right away, but only when you're not on the board. Messages only say how many things are waiting (and who's paging), never passwords or files.") + "\n\n" +
      "|07 Slack     " + (r.slackOn ? "|10ON" : "|08off") + "\n" +
      "|07 Telegram  " + (r.tgOn ? "|10ON|07 via @" + esc(r.bot) : r.hasToken ? "|14half set up|07 (bot @" + esc(r.bot) + ")" : "|08off") + "\n\n" +
      "|07   {S} Slack setup   {G} Telegram setup" + (r.slackOn || r.tgOn ? "   {T} Send a test" : "") + "   {Q} Back\n\n|08Command: |07");
    const k = await readKey("SGQ" + (r.slackOn || r.tgOn ? "T" : ""));
    if (k === "Q") return;
    if (k === "T") { await api("sysop/notify", { op: "test" }); await out("|10Sent.\n"); await anyKey(); }
    if (k === "S") await guard(() => slackSetup(r));
    if (k === "G") await guard(telegramSetup);
  }
}
async function slackSetup(r) {
  cls();
  await out("|14 Slack\n" + rule(6) +
    "|07 1. Go to |15api.slack.com/apps|07 > |15Create New App|07 > |15From scratch|07. Name it\n" +
    "|07    \"MEGAzine BBS\" and pick your workspace.\n" +
    "|07 2. Under |15Incoming Webhooks|07, switch it on, then |15Add New Webhook|07. Pick a\n" +
    "|07    channel (a private one like #megazine-bbs is good) and allow it.\n" +
    "|07 3. Copy the webhook URL (https://hooks.slack.com/services/...) and paste it\n" +
    "|07    below. The board posts a hello to check it.\n" +
    "|07 4. In Slack, set that channel's notifications to |15All new messages|07 so your\n" +
    "|07    phone buzzes for it.\n\n" +
    "|08 Status: " + (r.slackOn ? "|10ON|08. Paste a new URL to replace it, a single - to turn Slack off," : "off.") + "\n" +
    "|08 or leave it blank to go back.\n\n|08Webhook URL: |07");
  const v = (await readLine({ max: 120, mask: true })).trim();
  if (!v) return;
  if (v === "-") { await api("sysop/notify", { op: "slack", hook: "" }); return; }
  await out("|08Posting a hello... |07");
  await api("sysop/notify", { op: "slack", hook: v });
  await out("|10Done. Check the channel.\n"); await anyKey();
}
async function telegramSetup() {
  while (true) {
    const r = await api("sysop/notify");
    cls();
    await out("|14 Telegram\n" + rule(6));
    if (r.tgOn) {
      await out("|07 Status: |10ON|07, messaging " + esc(r.name || "you") + " through |15@" + esc(r.bot || "your bot") + "\n\n" +
        "|07   {X} Turn Telegram off   {Q} Back\n\n|08Command: |07");
      const k = await readKey("XQ");
      if (k === "Q") return;
      await api("sysop/notify", { op: "off" });
      continue;
    }
    if (!r.hasToken) {
      await out("|07 1. In Telegram, open a chat with |15@BotFather|07 and send |15/newbot|07. Pick any name\n" +
        "|07    and a username ending in \"bot\". BotFather replies with a token like\n" +
        "|07    |15123456789:ABCdef...|07\n" +
        "|07 2. Press {K} here and paste that token.\n\n" +
        "|07   {K} Paste bot token   {Q} Back\n\n|08Command: |07");
      const k = await readKey("KQ");
      if (k === "Q") return;
      await out("\n|08Bot token: |07");
      const tok = (await readLine({ max: 80, mask: true })).trim();
      if (tok) { await out("|08Checking with Telegram... |07"); await api("sysop/notify", { op: "token", token: tok }); }
      continue;
    }
    await out("|07 Your bot is |15@" + esc(r.bot) + "|07.\n\n" +
      "|07 3. In Telegram, search for |15@" + esc(r.bot) + "|07, open it and tap |15Start|07.\n" +
      "|07 4. Press {F} here so the board can find you.\n\n" +
      "|07   {F} Find me   {K} Different bot token   {X} Start over   {Q} Back\n\n|08Command: |07");
    const k = await readKey("FKXQ");
    if (k === "Q") return;
    if (k === "F") { await out("|08Looking... |07"); await api("sysop/notify", { op: "find" }); await out("|10Found you. Check Telegram for a hello.\n"); await anyKey(); }
    if (k === "X") await api("sysop/notify", { op: "off" });
    if (k === "K") {
      await out("\n|08Bot token: |07");
      const tok = (await readLine({ max: 80, mask: true })).trim();
      if (tok) await api("sysop/notify", { op: "token", token: tok });
    }
  }
}
async function newUsersAdmin() {
  const rows = (await api("sysop/newusers")).rows;
  for (let i = 0; i < rows.length; i++) {
    const u = rows[i];
    cls();
    await out("|14 New user " + (i + 1) + " of " + rows.length + "\n" + rule(6) +
      "|07 Handle ....... |14" + esc(u.handle) + "\n" +
      "|07 From ......... |15" + esc(u.location || "(didn't say)") + "\n" +
      "|07 Signed up .... |15" + d8(u.created_at) + " " + hm(u.created_at) + "|07, " + u.calls + " call" + (u.calls === 1 ? "" : "s") + " so far\n" + rule(8) +
      "|07 " + (u.app ? wrap(u.app, 76).split("\n").map(esc).join("\n|07 ") : "|08(no application answers)") + "\n" + rule(8) +
      "|07{V} Validate  {D} Delete account  {S} Skip  {F} Shred all  {Q} Quit |15");
    const k = await readKey("VDSFQ");
    if (k === "Q") return;
    if (k === "F") {
      await out("\n|12Delete all " + rows.length + " waiting accounts for good? {Y} Yes  {N} No |15");
      if ((await readKey("YN")) === "N") { i--; continue; }
      const r = await api("sysop/purgenew");
      await out("\n|12Shredded " + r.flushed + " account" + (r.flushed === 1 ? "" : "s") + ".\n"); await anyKey();
      return;
    }
    if (k === "S") continue;
    if (k === "D") {
      await out("\n|12Delete " + esc(u.handle) + " for good? {Y} Yes  {N} No |15");
      if ((await readKey("YN")) === "N") continue;
      await api("sysop/validateuser", { id: u.id, approve: false });
      await out("\n|12Shredded.\n");
    } else {
      const r = await api("sysop/validateuser", { id: u.id, approve: true });
      await out("\n|10Validated. |14" + esc(u.handle) + "|10 got " + K(r.credited) + " of credit and an e-mail.\n");
    }
    await sleep(600);
  }
  if (!rows.length) { await out("\n|08Nobody waiting.\n"); await anyKey(); }
}
async function validateQueue() {
  const q = (await api("sysop/queue")).rows;
  for (let i = 0; i < q.length; i++) {
    const f = q[i];
    cls();
    await out("|14 Validate " + (i + 1) + " of " + q.length + "\n" + rule(6) +
      "|07 File ......... |15" + esc(f.filename) + "\n" +
      "|07 Area ......... |15" + esc(f.area) + (f.side === "elite" ? " |13(Septic Tank)" : "") + "\n" +
      "|07 Size ......... |15" + K(f.size) + "\n" +
      "|07 Uploader ..... |14" + esc(f.uploader) + "|07 on " + d8(f.uploaded_at) + " " + hm(f.uploaded_at) + "\n" +
      "|07 Description .. |15" + esc(f.descr) + "\n\n" +
      "|07{A} Approve  {F} Approve as FREE  {R} Reject & delete  {D} Download to check  {S} Skip  {Q} Quit |15");
    let k;
    while (true) {
      k = await readKey("AFRDSQ");
      if (k !== "D") break;
      const r = await api("sysop/fileget", { id: f.id });
      const a = document.createElement("a"); a.href = API + r.url; a.download = r.filename; document.body.appendChild(a); a.click(); a.remove();
      await out("\n|08Downloading for inspection... then choose: |07");
    }
    if (k === "Q") return;
    if (k === "S") continue;
    if (k === "R") { await api("sysop/validate", { id: f.id, action: "reject" }); await out("\n|12Rejected.\n"); }
    else {
      const r = await api("sysop/validate", { id: f.id, action: "approve", free: k === "F" });
      await out("\n|10Approved. |14" + esc(r.uploader) + "|10 earned " + K(r.credited) + " of credit.\n");
    }
    await sleep(600);
  }
  if (!q.length) { await out("\n|08Nothing waiting.\n"); await anyKey(); }
}
async function applications() {
  const rows = (await api("sysop/apps")).rows;
  for (const a of rows) {
    cls();
    await out("|13 Septic Tank application\n" + rule(5) +
      "|07 Handle ... |14" + esc(a.handle) + "|07   calls " + a.calls + ", uploads " + a.ul_files + ", applied " + d8(a.at) + "\n" + rule(8) +
      "|07 " + wrap(a.text, 76).split("\n").map(esc).join("\n|07 ") + "\n" + rule(8) +
      "|07{A} Approve  {D} Deny  {S} Skip  {Q} Quit |15");
    const k = await readKey("ADSQ");
    if (k === "Q") return;
    if (k === "S") continue;
    await api("sysop/decide", { id: a.id, approve: k === "A" });
    await out("\n|10Done. They've been sent an e-mail.\n"); await sleep(600);
  }
  if (!rows.length) { await out("\n|08No open applications.\n"); await anyKey(); }
}
async function usersAdmin() {
  let page = 0;
  while (true) {
    const rows = (await api("sysop/users")).rows;
    const pages = Math.max(1, Math.ceil(rows.length / 9)); page = Math.min(page, pages - 1);
    const sl = rows.slice(page * 9, page * 9 + 9);
    cls();
    await out("|14 Users  |08page " + (page + 1) + " of " + pages + "\n" + rule(6) + "|08 #   Handle               Lvl  Flags  UL files  Main credit  Pool credit\n");
    for (let i = 0; i < sl.length; i++) {
      const u = sl[i];
      await out("|07 {" + (i + 1) + "} |14" + pad(esc(u.handle), 20) + " |07" + lpad(u.level, 3) + "  " + pad((u.elite ? "E" : "") + (u.banned ? "B" : "") + (u.sysop ? "S" : ""), 5) +
        lpad(u.ul_files, 9) + lpad(K(u.credit_main), 13) + lpad(K(u.credit_elite), 13) + "\n");
    }
    await out("\n|08 Flags: E elite, B banned, S sysop\n|07{N} Next  {P} Prev  {Q} Back |15");
    const k = await readKey("123456789".slice(0, sl.length) + "NPQ");
    if (k === "Q") return;
    if (k === "N") { page = (page + 1) % pages; continue; }
    if (k === "P") { page = (page + pages - 1) % pages; continue; }
    const u = sl[+k - 1];
    await out("\n\n|14" + esc(u.handle) + ": |07{E} " + (u.elite ? "Revoke" : "Grant") + " Septic Tank  {B} " + (u.banned ? "Unban" : "Ban") +
      "  {C} Add main credit\n|07   {X} Add Tank credit  {S} " + (u.sysop ? "Remove co-SysOp" : "Make co-SysOp") + "  {Q} Back |15");
    const a = await readKey("EBCXSQ");
    if (a === "S") {
      await out("\n|12" + (u.sysop ? "Take away " + esc(u.handle) + "'s SysOp powers?" : "Give " + esc(u.handle) + " full SysOp powers (validation, users, lines, everything)?") + " {Y} Yes  {N} No |15");
      if ((await readKey("YN")) === "Y") { await api("sysop/setuser", { id: u.id, level: u.sysop ? 10 : 255 }); await out("\n|10Done.|07\n"); await sleep(700); }
    }
    if (a === "E") await api("sysop/setuser", { id: u.id, elite: !u.elite });
    if (a === "B") await api("sysop/setuser", { id: u.id, banned: !u.banned });
    if (a === "C" || a === "X") {
      await out("\n|07How many K to add (negative to take away): |15");
      const n = parseInt(await readLine({ max: 8 }), 10);
      if (Number.isFinite(n)) await api("sysop/setuser", { id: u.id, [a === "C" ? "addMain" : "addElite"]: n * 1024 });
    }
  }
}
async function secretAdmin() {
  const cur = await api("sysop/secret", {});
  cls();
  await out("|14 Secret entry\n" + rule(6) +
    "|07 At the normal login prompt, this handle and password open the door to\n the Septic Tank's login screen:\n\n" +
    "|07   Handle ..... |13" + esc(cur.word) + "\n|07   Password ... |13" + esc(cur.pass) + "\n\n" +
    "|08 Only users with Septic Tank access (you grant it) can log in past that door.\n\n" +
    "|07{C} Change it  {Q} Back |15");
  if ((await readKey("CQ")) === "Q") return;
  await out("\n|07New secret handle: |15");
  const word = (await readLine({ max: 20 })).trim();
  await out("|07New secret password: |15");
  const pass = (await readLine({ max: 30 })).trim();
  if (!word || !pass) return;
  await api("sysop/secret", { word, pass });
  await out("|10Changed.\n"); await sleep(600);
}
async function phoneLinesAdmin() {
  cls();
  await out("|14 Phone lines\n" + rule(6) +
    "|07 MEGAzine BBS has |15" + LINES + "|07 line" + (LINES > 1 ? "s" : "") + " in its hunt group. Callers who find line 1\n" +
    " busy roll over to the next free line. Each extra line means one more caller\n online at a time (and more people in the Teleconference).\n\n" +
    "|07 How many lines do you want? |08(1-8)|07 |15");
  const n = parseInt(await readLine({ max: 1 }), 10);
  if (!(n >= 1 && n <= 8) || n === LINES) return;
  const r = await api("sysop/lines", { count: n });
  const was = LINES; LINES = r.lines;
  if (r.lines > was) {
    await out("\n|08Calling NYNEX business office");
    for (let i = 0; i < 4; i++) { await sleep(350); await out("|08."); }
    await out("\n|08A guy in a van shows up three to five business days later");
    for (let i = 0; i < 4; i++) { await sleep(350); await out("|08."); }
    await out("\n|10*** " + (r.lines - was) + " new line" + (r.lines - was > 1 ? "s" : "") + " installed. MEGAzine BBS is now a " + r.lines + "-line board. ***\n");
    if (A.ready()) A.tone([350, 440], 0, 0.6, 0.3);
  } else {
    await out("\n|12*** Line" + (was - r.lines > 1 ? "s " + (r.lines + 1) + "-" + was : " " + was) + " disconnected.|07 Anyone on " + (was - r.lines > 1 ? "them" : "it") + " finishes their call. Now " + r.lines + " line" + (r.lines > 1 ? "s" : "") + ".\n");
  }
  await anyKey();
}
async function kickAdmin() {
  const r = await api("who");
  cls();
  await out("|14 Lines\n" + rule(6));
  for (let n = 1; n <= r.lines; n++) {
    const u = r.nodes.find(x => x.node === n);
    await out("|07 {" + n + "} " + (u ? "|14" + pad(esc(u.handle), 20) + " |07" + esc(u.activity) + (u.you ? " |08(you)" : "") : "|08-- free --") + "\n");
  }
  await out("\n|08Kick which node? |07{Q} back |15");
  const k = await readKey("123456789".slice(0, r.lines) + "Q");
  if (k === "Q") return;
  await api("sysop/kick", { node: +k });
  await out("\n|10Node " + k + " hung up.\n"); await sleep(600);
}

// ================================================================= THE SEPTIC TANK (elite side)
async function cesspoolGate() {
  act("Logging in");
  await out("\n|08Verifying");
  for (let i = 0; i < 5; i++) { await sleep(240); await out("."); }
  cls();
  for (let i = 0; i < 12; i++) await out("|0" + (i % 2 ? 5 : 4) + "#".repeat(10 + ((i * 37) % 60)) + "\n");
  cls();
  await art("logo_elite");
  await out("\n|05 the septic tank |08// |13members only|08. one wrong answer and you're off the line.\n\n|05 handle: |15");
  const handle = (await readLine({ max: 30 })).trim();
  await out("|05 passwd: ");
  const password = await readLine({ max: 64, mask: true });
  const r = await api("login", { handle, password, elite: true });
  if (r.notElite) {
    S = { user: r.user, eliteOk: false, unread: 0 };
    await out("\n|12 You're not on the list, |15" + esc(r.user.handle) + "|12.\n\n|07 Apply for access? {Y} Yes  {N} No |15");
    if ((await readKey("YN")) === "N") { await out("\n|08 Didn't think so.\n"); await sleep(800); return dropCarrier(); }
    act("Logging in");
    const qs = ["What groups are you in, or who are your affils?", "What will you upload?", "Who vouches for you?"];
    const answers = [];
    for (const q of qs) { await out("\n\n|13 " + q + "\n|05 > |15"); answers.push((await readLine({ max: 70 })).trim()); }
    await api("apply", { text: qs.map((q, i) => q + "\n  " + (answers[i] || "(no answer)")).join("\n") });
    await out("\n|13 Application filed. |08Don't call us. We'll call you.\n");
    await sleep(1200);
    return dropCarrier();
  }
  S = r;
  return cesspool();
}

async function cesspool() {
  refreshStatus();
  act("Lurking");
  cls();
  await art("logo_elite");
  await out("\n|13      ACCESS GRANTED |08:: |12NODE " + myNode + " |08:: |05welcome to the bottom of the tank, |15" + esc(S.user.handle) + "\n");
  await out("|08      ratio 1:" + (INFO ? INFO.rules.eliteRatio : 3) + " |05:: |08no lamers |05:: |08no narcs |05:: |08no viruses\n\n");
  await art("tank");
  if (S.unread) await out("|14      You have " + S.unread + " new e-mail.\n");
  await sleep(700);
  while (true) {
    act("Lurking");
    cls();
    const u = S.user;
    await out(
      "|05.--=[ |13THE SEPTIC TANK |05]=------------------------------------------=[ |13ELiTE |05]=--.\n\n" +
      "|07   {F} File Areas             {M} Message Bases        {E} E-mail" + (S.unread ? " |14(" + S.unread + ")" : "") + "\n" +
      "|07   {C} Top Couriers           {L} Last Callers         {W} Who's Online\n" +
      "|07   {T} Teleconference         {Y} Your Stats           {X} Back to the lamer side\n" +
      (u.sysop ? "|07   {!} |14SysOp Console\n" : "") +
      "|07   {G} Goodbye\n\n" +
      "|05[|13" + esc(u.handle) + "|05] |08credit: |15" + K(u.credit_elite) + " |08tl: |15" + timeLeft() + "m |12CMD|08> |07"
    );
    const k = await readKey("FMECLWYXGT" + (u.sysop ? "!" : ""));
    if (k === "F") await guard(() => fileAreas("elite"));
    else if (k === "M") await guard(() => messageBases("elite"));
    else if (k === "E") await guard(email);
    else if (k === "C") await guard(couriers);
    else if (k === "T") await guard(() => chatRoom("pool", "Septic Tank Teleconference"));
    else if (k === "L") await guard(() => lastCallers("elite"));
    else if (k === "W") await guard(whoScreen);
    else if (k === "Y") await guard(yourStats);
    else if (k === "!") await guard(sysopConsole);
    else if (k === "X") return mainMenu();
    else if (k === "G") { if (await goodbye()) return; }
  }
}
async function couriers() {
  act("Lurking");
  const r = await api("couriers");
  cls();
  await out("|13 Top Couriers\n" + rule(5) + "|08 #   Handle               Uploaded     Files\n");
  if (!r.rows.length) await out("|08 Nobody's uploaded anything. Be the first courier.\n");
  for (let i = 0; i < r.rows.length; i++) {
    const c = r.rows[i];
    await out("|15 " + lpad(i + 1, 2) + "  |14" + pad(esc(c.handle), 20) + "|07" + lpad(K(c.ul_bytes), 9) + lpad(c.ul_files, 10) + "\n");
  }
  await anyKey();
}

// ---------------------------------------------------------------- door games (web/doors/*.js)
/*__DOORS__*/

// ---------------------------------------------------------------- boot
run(async () => { await splash(); await dialer(); });
