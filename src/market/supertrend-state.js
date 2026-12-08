import fs from "fs";
import path from "path";
import config from "../config/index.js";
import log from "../core/logger.js";
import { ROOT } from "../core/paths.js";
import { fetchCandles, parseResolutionSeconds } from "./candles.js";
import { computeSupertrend } from "./supertrend.js";

const SCHEMA = 3;

function entryTimeframe(timeframe) {
  return String(timeframe || config.entry.timeframe || "5m").trim();
}

function barSecFor(timeframe) {
  return parseResolutionSeconds(entryTimeframe(timeframe));
}

// Path cache dibaca lazily agar test bisa mengarahkannya ke file sementara.
function cacheFile() {
  return process.env.SUPERTREND_CACHE_FILE || path.resolve(ROOT, config.supertrendCacheFile);
}

// mint -> { direction, line, closedBar, updatedAt }
const state = new Map();
// mint -> barStart saat fetch sukses terakhir (mencegah >1 fetch per bar)
const fetchedBar = new Map();
const inflight = new Set();
let loaded = false;
let loadedTimeframe = null;

function currentBarStart(now = Date.now(), barSec = barSecFor()) {
  return Math.floor(now / 1000 / barSec) * barSec;
}

// Bar candle terakhir yang sudah tutup.
function latestClosedBarStart(now = Date.now(), barSec = barSecFor()) {
  return currentBarStart(now, barSec) - barSec;
}

function load(timeframe) {
  const tf = entryTimeframe(timeframe);
  if (loaded && loadedTimeframe === tf) return;
  if (loadedTimeframe && loadedTimeframe !== tf) {
    state.clear();
    fetchedBar.clear();
  }
  loaded = true;
  loadedTimeframe = tf;
  try {
    const raw = JSON.parse(fs.readFileSync(cacheFile(), "utf8"));
    if (raw?.schema !== SCHEMA || raw?.timeframe !== tf) return; // format lama / beda timeframe dibuang
    for (const [mint, s] of Object.entries(raw?.state || {})) {
      if (s && Number.isFinite(s.line) && s.direction && Number.isFinite(s.closedBar)) state.set(mint, s);
    }
    if (state.size) log.debug(`[detail] Supertrend cache dimuat: ${state.size} mint (${tf}) dari disk`);
  } catch {
    // belum ada file cache — abaikan
  }
}

function save(timeframe) {
  const tf = entryTimeframe(timeframe);
  try {
    const file = cacheFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const obj = { schema: SCHEMA, timeframe: tf, savedAt: Date.now(), state: Object.fromEntries(state) };
    fs.writeFileSync(file, JSON.stringify(obj));
  } catch (err) {
    log.warn(`saveSupertrendCache: ${err.message}`);
  }
}

// Kembalikan state hanya jika berlaku untuk bar terakhir yang sudah tutup
// (garis dihitung dari candle final bar tersebut) dan belum basi.
export function getSupertrend(mint, now = Date.now(), { timeframe } = {}) {
  if (!mint) return null;
  const tf = entryTimeframe(timeframe);
  const barSec = barSecFor(tf);
  load(tf);
  const s = state.get(mint);
  if (!s) return null;
  if (s.closedBar !== latestClosedBarStart(now, barSec)) return null;
  const ageMin = (now - (s.updatedAt || 0)) / 60000;
  if (ageMin > config.gmgnMaxStaleMin) return null;
  return s;
}

// Fallback: garis satu bar sebelumnya, dipakai singkat saat garis bar terbaru
// belum selesai dihitung (transisi bar) agar evaluasi entry tidak terlewat.
export function getSupertrendFallback(mint, now = Date.now(), { timeframe } = {}) {
  if (!mint) return null;
  const tf = entryTimeframe(timeframe);
  const barSec = barSecFor(tf);
  load(tf);
  const s = state.get(mint);
  if (!s) return null;
  const expected = latestClosedBarStart(now, barSec);
  if (!Number.isFinite(s.closedBar) || s.closedBar < expected - barSec) return null;
  const ageMin = (now - (s.updatedAt || 0)) / 60000;
  if (ageMin > config.gmgnMaxStaleMin) return null;
  return s;
}

export function getSupertrendAny(mint, { timeframe } = {}) {
  load(timeframe);
  return state.get(mint) || null;
}

// Hitung Supertrend dari candle yang sudah TUTUP saja sesuai ENTRY_TIMEFRAME. Menolak data yang
// belum memuat bar terakhir yang tutup, supaya garis tidak dihitung dari bar
// lama / candle parsial.
export function supertrendFromClosed(candles, period, mult, now = Date.now(), timeframe) {
  if (!candles || candles.length < period + 2) return null;
  const barSec = barSecFor(timeframe);
  const cur = currentBarStart(now, barSec);
  const closed = candles.filter((c) => Math.floor(c.time / barSec) * barSec < cur);
  if (closed.length < period + 2) return null;
  const lastClosed = Math.floor(closed[closed.length - 1].time / barSec) * barSec;
  if (lastClosed !== cur - barSec) return null;
  return computeSupertrend(closed, period, mult);
}

export async function refreshSupertrend(mint, { force = false, now = Date.now(), timeframe, deps = {} } = {}) {
  if (!mint) return null;
  const tf = entryTimeframe(timeframe);
  const barSec = barSecFor(tf);
  load(tf);
  const fetchCandlesFn = deps.fetchCandles || fetchCandles;
  const bar = currentBarStart(now, barSec);
  if (!force && fetchedBar.get(mint) === bar && getSupertrend(mint, now, { timeframe: tf })) {
    return getSupertrend(mint, now, { timeframe: tf });
  }
  if (inflight.has(mint)) return null;
  inflight.add(mint);
  try {
    const candles = await fetchCandlesFn(mint, null, { resolution: tf, limit: 90, allowStale: false, priority: "entry" });
    if (!candles || candles.length < config.entry.stAtrPeriod + 2) return null;
    const st = supertrendFromClosed(candles, config.entry.stAtrPeriod, config.entry.stMultiplier, now, tf);
    if (!st) return null;
    const prev = state.get(mint);
    const s = { direction: st.direction, line: st.line, closedBar: latestClosedBarStart(now, barSec), updatedAt: now };
    state.set(mint, s);
    fetchedBar.set(mint, bar);
    save(tf);
    const changed = !prev || prev.line !== s.line || prev.direction !== s.direction;
    const msg = `Supertrend ${mint.slice(0, 8)} (${tf}): ${st.direction} line ${st.line} (closed bar ${new Date(s.closedBar * 1000)
      .toISOString()
      .slice(11, 16)} UTC)`;
    if (changed) log.info(msg);
    else log.debug(`[detail] ${msg}`);
    return s;
  } catch (err) {
    log.warn(`refreshSupertrend ${mint.slice(0, 8)}: ${err.message}`);
    return null;
  } finally {
    inflight.delete(mint);
  }
}

// Picu penyegaran di latar belakang. Retry per bar (fetchedBar dihitung per
// bar), jadi state yang sempat dihitung dari data stale tidak terkunci.
export function ensureSupertrend(mint, deps = {}) {
  if (!mint) return;
  const tf = entryTimeframe();
  const barSec = barSecFor(tf);
  load(tf);
  const bar = currentBarStart(Date.now(), barSec);
  if (fetchedBar.get(mint) === bar && getSupertrend(mint, Date.now(), { timeframe: tf })) return;
  if (inflight.has(mint)) return;
  refreshSupertrend(mint, { timeframe: tf, deps }).catch(() => {});
}

export function clearSupertrendCache() {
  state.clear();
  fetchedBar.clear();
  save();
}
