#!/usr/bin/env node
// Claude session reader: renders a Claude Code transcript in proportional
// typography and draws it into the terminal with the Kitty graphics protocol.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { marked } from 'marked';

const PROJECTS = path.join(os.homedir(), '.claude', 'projects');
const SCALE = Number(process.env.READER_SCALE || 2);
// Usage: reader.mjs [--block REX_BLOCK_ID] [transcript.jsonl]
//   --block  follow the Claude session recorded for that Rex pane (by the agent-session hook)
//   path     show that transcript
//   neither  follow whichever session wrote most recently
const argv = process.argv.slice(2);
const bi = argv.indexOf('--block');
const anchorBlock = bi >= 0 ? argv.splice(bi, 2)[1] : null;
const argPath = argv[0];
const followLatest = !argPath;
const STATE = path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'rex', 'agent-sessions');

// The transcript of the Claude session running in the anchor pane, if one is recorded.
function anchoredSession() {
  if (!anchorBlock) return null;
  let rec; try { rec = fs.readFileSync(path.join(STATE, anchorBlock), 'utf8').split('\n'); } catch { return null; }
  if (rec[0] !== 'claude-code' || !rec[1]) return null;
  if (rec[1] === resolved.id && resolved.path) return resolved.path; // only search again when the session changes
  for (const dir of fs.readdirSync(PROJECTS)) {
    const p = path.join(PROJECTS, dir, rec[1] + '.jsonl');
    if (fs.existsSync(p)) { resolved = { id: rec[1], path: p }; return p; }
  }
  return null;
}
let resolved = { id: null, path: null };
const targetSession = () => anchoredSession() || newestSession();

// ---------- terminal ----------
const out = process.stdout;
const w = (s) => out.write(s);
const esc = '\x1b';

const THEME_FILE = path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'claude-reader', 'theme');
let light = false;
try { light = fs.readFileSync(THEME_FILE, 'utf8').trim() === 'light'; } catch {}
function saveTheme() {
  try { fs.mkdirSync(path.dirname(THEME_FILE), { recursive: true }); fs.writeFileSync(THEME_FILE, light ? 'light' : 'dark'); } catch {}
}
const CELL_CACHE = path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'claude-reader', 'cell.json');
let cachedCell = null;
try { cachedCell = JSON.parse(fs.readFileSync(CELL_CACHE, 'utf8')); } catch {}
let cell = cachedCell || { w: 8, h: 22 };
const startedAt = Date.now();
// A fresh pane reports placeholder cell sizes for about a second, until the Rex client
// attaches. During that window, trust the last size we saw over what the pane says.
const trustReply = () => !cachedCell || Date.now() - startedAt > 2000;
function saveCell() {
  try { fs.mkdirSync(path.dirname(CELL_CACHE), { recursive: true }); fs.writeFileSync(CELL_CACHE, JSON.stringify(cell)); } catch {}
}
let px = { w: 776, h: 990 };
let bg = '#272a38';
let cols = out.columns || 80, rows = out.rows || 24;

function setupTerm() {
  process.stdin.setRawMode(true);
  process.stdin.resume();
  w(`${esc}[?1049h${esc}[?25l${esc}[?1000h${esc}[?1006h`);
}
function restoreTerm() {
  w(`${esc}_Ga=d,d=A,q=2${esc}\\`);
  w(`${esc}[?1006l${esc}[?1000l${esc}[?25h${esc}[?1049l`);
  try { process.stdin.setRawMode(false); } catch {}
}

// Query helpers: send a query, collect replies from stdin for a short window.
let pendingReplies = null;
function query(seq, ms = 300) {
  return new Promise((res) => {
    let buf = '';
    pendingReplies = (d) => { buf += d; };
    w(seq);
    setTimeout(() => { pendingReplies = null; res(buf); }, ms);
  });
}
function syncSize() {
  cols = out.columns; rows = out.rows;
  px = { w: cols * cell.w, h: rows * cell.h };
}
async function measure() {
  cols = out.columns; rows = out.rows;
  const r = await query(`${esc}[14t${esc}[16t`);
  const m4 = r.match(/\x1b\[4;(\d+);(\d+)t/);
  const m6 = r.match(/\x1b\[6;(\d+);(\d+)t/);
  if (m6 && trustReply()) cell = { h: +m6[1], w: +m6[2] };
  syncSize();
}
async function queryBg() {
  const r = await query(`${esc}]11;?${esc}\\`);
  const m = r.match(/rgb:([0-9a-f]+)\/([0-9a-f]+)\/([0-9a-f]+)/i);
  if (m) bg = '#' + [m[1], m[2], m[3]].map((h) => h.slice(0, 2)).join('');
}

// ---------- transcript ----------
let file = null, offset = 0, partial = '', items = [], title = '';

function newestSession() {
  let best = null;
  for (const dir of fs.readdirSync(PROJECTS)) {
    const d = path.join(PROJECTS, dir);
    let entries; try { entries = fs.readdirSync(d); } catch { continue; }
    for (const f of entries) {
      if (!f.endsWith('.jsonl')) continue;
      const p = path.join(d, f);
      const st = fs.statSync(p);
      if (!best || st.mtimeMs > best.t) best = { p, t: st.mtimeMs };
    }
  }
  return best?.p;
}

function openFile(p) {
  file = p; offset = 0; partial = ''; items = []; title = ''; windowTurns = TURNS_STEP;
  readNew();
}

function isNoise(s) {
  const t = s.trim();
  return !t || t.startsWith('<') || t.startsWith('Caveat:');
}

function readNew() {
  let st; try { st = fs.statSync(file); } catch { return false; }
  if (st.size < offset) { offset = 0; items = []; partial = ''; }
  if (st.size === offset) return false;
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(st.size - offset);
  fs.readSync(fd, buf, 0, buf.length, offset);
  fs.closeSync(fd);
  offset = st.size;
  const lines = (partial + buf.toString('utf8')).split('\n');
  partial = lines.pop();
  for (const l of lines) {
    let o; try { o = JSON.parse(l); } catch { continue; }
    if (o.isSidechain) continue;
    if (o.type === 'ai-title' && o.aiTitle) title = o.aiTitle;
    if (o.type === 'ai-title' && o.title) title = o.title;
    const m = o.message;
    if (!m) continue;
    if (o.type === 'user' && m.role === 'user') {
      if (typeof m.content === 'string' && !isNoise(m.content)) items.push({ k: 'user', text: m.content });
      else if (Array.isArray(m.content)) {
        for (const b of m.content) if (b.type === 'text' && !isNoise(b.text)) items.push({ k: 'user', text: b.text });
      }
    } else if (o.type === 'assistant' && Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b.type === 'text' && b.text.trim()) items.push({ k: 'text', text: b.text });
        else if (b.type === 'tool_use') {
          const i = b.input || {};
          const label = i.description || i.file_path || i.pattern || i.prompt?.slice(0, 80) || i.command?.split('\n')[0]?.slice(0, 80) || '';
          items.push({ k: 'tool', name: b.name, label });
        }
      }
    }
  }
  return true;
}

// ---------- html ----------
const escHtml = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

// Only the last few exchanges are laid out, so long sessions stay quick to redraw.
// Scrolling past the top loads more.
const TURNS_STEP = 6;
let windowTurns = TURNS_STEP, hiddenCount = 0;

function windowStart() {
  let seen = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].k === 'user' && ++seen === windowTurns) return i;
  }
  return 0;
}

function buildBody() {
  const parts = [];
  const start = windowStart();
  hiddenCount = items.slice(0, start).filter((it) => it.k !== 'tool').length;
  if (hiddenCount) parts.push(`<div class="more">${hiddenCount} earlier messages · scroll up to load</div>`);
  let tools = [];
  const flushTools = () => {
    if (!tools.length) return;
    const last = tools[tools.length - 1];
    const lastTxt = `${escHtml(last.name)}${last.label ? ' · ' + escHtml(last.label) : ''}`;
    const txt = tools.length > 1 ? `${tools.length} tool calls · last: ${lastTxt}` : lastTxt;
    parts.push(`<div class="tools"><span>${txt}</span></div>`);
    tools = [];
  };
  for (const it of items.slice(start)) {
    if (it.k === 'tool') { tools.push(it); continue; }
    flushTools();
    if (it.k === 'user') parts.push(`<section class="user">${marked.parse(it.text)}</section>`);
    else parts.push(`<section class="reply">${marked.parse(it.text)}</section>`);
  }
  flushTools();
  return parts.join('\n') || '<p class="empty">Waiting for messages…</p>';
}

function css() {
  const fs_ = Math.round(cell.h * 0.78); // body size relative to the terminal's line height
  return `
  :root { ${light
    ? '--bg: #e6e3dc; --fg: #2b2b30; --strong: #111; --dim: #6f6d6a; --accent: #3554c8; --code: rgba(0,0,0,.06); --rule: rgba(0,0,0,.12);'
    : `--bg: ${bg}; --fg: #e4e6ee; --strong: #fff; --dim: #8b90a5; --accent: #9db4ff; --code: rgba(255,255,255,.06); --rule: rgba(255,255,255,.1);`} }
  * { box-sizing: border-box; }
  html, body { margin: 0; background: var(--bg); color: var(--fg); }
  body { font: ${fs_}px/1.6 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
         -webkit-font-smoothing: antialiased; text-rendering: optimizeLegibility; font-feature-settings: "kern", "liga"; }
  main { max-width: 41.5em; margin: 0 auto; padding: 1.4em 1.6em 3em; hyphens: auto; }
  p { margin: 0 0 .85em; }
  h1, h2, h3, h4 { font-family: -apple-system, "SF Pro Display", system-ui; line-height: 1.25; margin: 1.5em 0 .5em; letter-spacing: -.01em; }
  h1 { font-size: 1.45em; } h2 { font-size: 1.25em; } h3 { font-size: 1.08em; } h4 { font-size: 1em; color: var(--dim); }
  strong { font-weight: 650; color: var(--strong); }
  a { color: var(--accent); text-decoration: none; }
  ul, ol { margin: 0 0 .9em; padding-left: 1.3em; }
  li { margin: .25em 0; } li::marker { color: var(--dim); }
  code { font: .86em/1.4 Menlo, monospace; background: var(--code); padding: .1em .35em; border-radius: 4px; }
  pre { background: var(--code); padding: .8em 1em; border-radius: 8px; overflow: hidden; white-space: pre-wrap; word-break: break-word; margin: 0 0 1em; }
  pre code { background: none; padding: 0; font-size: .8em; }
  blockquote { margin: 0 0 1em; padding: 0 0 0 1em; border-left: 3px solid var(--rule); color: var(--dim); }
  table { border-collapse: collapse; margin: 0 0 1em; font-size: .9em; width: 100%; }
  th, td { text-align: left; padding: .35em .6em; border-bottom: 1px solid var(--rule); vertical-align: top; }
  th { font-weight: 600; color: var(--dim); }
  hr { border: 0; border-top: 1px solid var(--rule); margin: 1.5em 0; }
  section.user { margin: 3.2em 0 1.8em; padding-top: 1.6em; border-top: 1px solid var(--rule);
                 color: var(--dim); font-size: .88em; line-height: 1.5; }
  section.user strong { color: inherit; }
  main > section.user:first-child { margin-top: 0; padding-top: 0; border-top: 0; }
  section.user p:last-child { margin-bottom: 0; }
  section.reply { margin: 0 0 .4em; }
  .tools { display: flex; flex-direction: column; gap: .1em; margin: .2em 0 1em; font: ${Math.round(fs_ * 0.72)}px/1.4 Menlo, monospace; color: var(--dim); opacity: .75; }
  .tools span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .tools span::before { content: "⏺ "; opacity: .6; }
  .empty { color: var(--dim); }
  .more { color: var(--dim); font-size: .8em; text-align: center; padding: .4em 0 1.6em; }
  `;
}

// ---------- rendering ----------
let browser, page;
let scrollY = 0, follow = true, docH = 0, viewH = 0;
let rendering = false, dirty = false, contentDirty = true;
let imgId = 1;

async function setupBrowser() {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  page = await browser.newPage({ deviceScaleFactor: SCALE });
}

async function loadContent() {
  await page.setViewportSize({ width: px.w, height: px.h });
  await page.setContent(`<!doctype html><html><head><meta charset="utf-8"><style>${css()}</style></head><body><main>${buildBody()}</main></body></html>`);
  const m = await page.evaluate(() => {
    const replies = document.querySelectorAll('section.reply');
    const last = replies[replies.length - 1];
    return { docH: document.documentElement.scrollHeight, count: replies.length,
             top: last ? last.getBoundingClientRect().top + window.scrollY : 0 };
  });
  docH = m.docH; viewH = px.h;
  // Where the newest reply starts, with a little air above it.
  anchorTop = Math.max(0, Math.round(m.top - cell.h * 1.2));
  const total = items.filter((it) => it.k === 'text').length;
  newReply = total !== replyCount;
  replyCount = total;
}
let anchorTop = 0, replyCount = -1, newReply = false;

function maxScroll() { return Math.max(0, docH - viewH); }

function sendPng(buf) {
  const data = buf.toString('base64');
  const id = imgId === 1 ? 2 : 1;
  let s = `${esc}[H`;
  for (let i = 0; i < data.length; i += 4096) {
    const more = i + 4096 < data.length ? 1 : 0;
    const head = i === 0 ? `a=T,f=100,i=${id},q=2,C=1,c=${cols},r=${rows},m=${more}` : `m=${more}`;
    s += `${esc}_G${head};${data.slice(i, i + 4096)}${esc}\\`;
  }
  s += `${esc}_Ga=d,d=I,i=${imgId},q=2${esc}\\`;
  imgId = id;
  w(s);
}

// READER_DEBUG=1 saves the last frame and logs sizes next to this file.
function debugFrame(png) {
  fs.writeFileSync(new URL('./last-frame.png', import.meta.url), png);
  try { if (fs.statSync(new URL('./debug.log', import.meta.url)).size > 200000) fs.truncateSync(new URL('./debug.log', import.meta.url)); } catch {}
}

async function render() {
  if (rendering) { dirty = true; return; }
  rendering = true;
  try {
    do {
      dirty = false;
      if (out.columns !== cols || out.rows !== rows) { syncSize(); contentDirty = true; w(`${esc}[2J`); }
      if (contentDirty) { contentDirty = false; await loadContent(); if (keepOffset) { keepOffset(); keepOffset = null; } }
      // Following: when a new reply arrives, show it from its first line.
      if (follow && newReply) { scrollY = anchorTop; newReply = false; }
      scrollY = Math.min(Math.max(0, scrollY), maxScroll());
      await page.evaluate((y) => window.scrollTo(0, y), scrollY);
      const png = await page.screenshot({ type: 'png' });
      if (process.env.READER_DEBUG) debugFrame(png);
      if (process.env.READER_DEBUG) fs.appendFileSync(new URL('./debug.log', import.meta.url), `${new Date().toISOString()} cols=${cols} rows=${rows} cell=${cell.w}x${cell.h} px=${px.w}x${px.h} viewH=${viewH} docH=${docH}\n`);
      sendPng(png);
    } while (dirty);
  } finally { rendering = false; }
}

async function loadMore() {
  if (!hiddenCount || loadingMore) return;
  loadingMore = true;
  const before = docH;
  windowTurns += TURNS_STEP;
  contentDirty = true;
  keepOffset = () => { scrollY += docH - before; };
  await render();
  loadingMore = false;
}
let loadingMore = false, keepOffset = null;

function scrollBy(dy) {
  if (dy < 0 && scrollY <= 0 && hiddenCount) { follow = false; return loadMore(); }
  scrollY = Math.min(Math.max(0, scrollY + dy), maxScroll());
  // Reading the newest reply (anywhere from its start down) counts as following.
  follow = scrollY >= Math.min(anchorTop, maxScroll());
  render();
}

// ---------- input ----------
function onKey(d) {
  if (pendingReplies) { pendingReplies(d); return; }
  // Late or periodic cell-size replies (CSI 6;h;w t): the size a fresh pane reports
  // can be a placeholder until the Rex client attaches, so keep checking.
  d = d.replace(/\x1b\[6;(\d+);(\d+)t/g, (_, h, cw) => {
    if (!trustReply()) return '';
    if (+h !== cell.h || +cw !== cell.w) { cell = { h: +h, w: +cw }; syncSize(); contentDirty = true; w(`${esc}[2J`); render(); }
    saveCell();
    return '';
  }).replace(/\x1b\[4;\d+;\d+t/g, '').replace(/\x1b\]11;[^\x1b\x07]*(\x1b\\|\x07)/g, '');
  if (!d) return;
  const line = cell.h * 3;
  const pageAmt = viewH * 0.9;
  for (const m of d.matchAll(/\x1b\[<(\d+);\d+;\d+[Mm]/g)) {
    if (m[1] === '64') scrollBy(-line);
    if (m[1] === '65') scrollBy(line);
  }
  if (d.startsWith('\x1b[<')) return;
  if (d === 'q' || d === '\x03') return quit();
  if (d === 'j' || d === '\x1b[B') scrollBy(line);
  else if (d === 'k' || d === '\x1b[A') scrollBy(-line);
  else if (d === ' ' || d === 'f' || d === '\x1b[6~') scrollBy(pageAmt);
  else if (d === 'b' || d === '\x1b[5~') scrollBy(-pageAmt);
  else if (d === 'g') { follow = false; scrollY = 0; if (hiddenCount) { windowTurns = Infinity; contentDirty = true; } render(); }
  else if (d === 'G') { follow = true; scrollY = maxScroll(); render(); }
  else if (d === 'n') { follow = true; scrollY = anchorTop; render(); }
  else if (d === 'r') { contentDirty = true; render(); }
  else if (d === 't') { light = !light; saveTheme(); contentDirty = true; render(); }
}

let quitting = false;
async function quit() {
  if (quitting) return; quitting = true;
  restoreTerm();
  try { await browser?.close(); } catch {}
  process.exit(0);
}

// ---------- main ----------
async function main() {
  setupTerm();
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', onKey);
  process.on('SIGINT', quit); process.on('SIGTERM', quit); process.on('SIGHUP', quit);
  let resizeT, ready = false;
  out.on('resize', () => {
    w(`${esc}[16t`);
    clearTimeout(resizeT);
    resizeT = setTimeout(() => { if (ready) render(); }, 150);
  });
  await new Promise((r) => setTimeout(r, 250));
  await measure();
  await queryBg();
  await setupBrowser();
  openFile(argPath ? path.resolve(argPath) : targetSession());
  ready = true;
  await render();

  setInterval(() => { if (ready && !pendingReplies) w(`${esc}[16t`); }, 1000);
  setInterval(() => {
    if (followLatest) {
      const n = targetSession();
      if (n && n !== file) { openFile(n); follow = true; contentDirty = true; render(); return; }
    }
    if (readNew()) { contentDirty = true; render(); }
  }, 700);
}

main().catch((e) => { restoreTerm(); console.error(e); process.exit(1); });
