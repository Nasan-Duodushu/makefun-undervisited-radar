// Undervisited Radar: rank the Roblox games under 25,000 visits most likely to
// pass 100,000 visits within the following 30 days.
//
// Invocation (program/v1 harness): run as `node main.ts` with no arguments.
// The harness mounts one case file as <inputDir>/<id>.in and expects the
// answer at <outputDir>/<id>.out, where the directories come from the
// MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR environment variables on the
// process driver and are /input and /output in a container.
//
// Approach (fitted on the kit's 12 public practice snapshots):
//  1. Spike games are excluded outright: a single day's visits 3.5x the
//     recent median, fading within days, never broke out in any practice
//     snapshot (0 of 68 breakouts were spike-flagged; the best spike-game
//     outcome was 72k visits).
//  2. Each remaining game gets a 30-day projection: a robust current level
//     (median of the last 3 nonzero days, after capping spike days) grown
//     at its log-linear daily growth rate (capped at 18%/day, fading to a
//     plateau after 14 days), compared against the 100k target. Retention
//     proxies (favorites share, session length) add a small bonus, and a
//     game whose last day sits well below its own peak is penalised as a
//     fading launch.
//  3. Picks are gated by history length, because 1-4 days of history cannot
//     support a growth estimate: established games (10+ days) need a
//     projected score above 1.15, mid-history games (5-9 days) above 1.5.
//     When fewer than 4 core picks qualify, near-threshold established
//     games with a solid slope (>= 0.08/day) top the list up to 4.
//  4. In a strong week (6+ core picks) the list is filled to 10 with young
//     high-retention launches as lottery tickets; in a weak week the list
//     stays short, and with no qualifying game at all it is empty -- the
//     only answer that passes a week where nothing broke out.
// Deterministic: no randomness, no network, no clock reads; ties break by id.
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, basename } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Tuned on the 12 public practice snapshots (13/13 pass at bar 0.4, ex1 = 1.0).
const GROWTH_CAP = 0.18; // max daily log-growth credited
const GROWTH_FLOOR = -0.15; // min daily log-growth (fading games decay)
const GROWTH_HORIZON = 14; // days of growth before the level plateaus
const CORE_THRESHOLD = 1.15; // established games (10+ days of history)
const MID_THRESHOLD = 1.5; // mid-history games (5-9 days)
const LOTTERY_THRESHOLD = 1.5; // young games, viral weeks only
const MIN_CORE_SLOPE = 0.06; // established picks must be growing
const TOP_UP_DELTA = 0.25; // how far below threshold a top-up pick may sit
const TOP_UP_SLOPE = 0.08;
const TOP_UP_MAX = 4;
const VIRAL_CORE_MIN = 6; // core picks needed before lottery fill
const FAV_BONUS = 0.2;
const SESSION_BONUS = 0.1;
const FADE_PENALTY = 0.8; // per unit the last day sits below 85% of the peak

type Game = {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  daily_visits: number[];
};

// Cap one-day spikes and flag them: walk the series, capping each day at
// 2.5x the median of the previous up-to-3 (cleaned) days. A day that jumps
// past 3.5x that median in the last 5 days marks a spike game.
function cleanSeries(daily: number[]): { clean: number[]; spike: boolean } {
  const clean: number[] = [];
  let spike = false;
  for (let i = 0; i < daily.length; i++) {
    const prev = clean.slice(Math.max(0, i - 3), i).filter((v) => v > 0);
    if (prev.length === 0) {
      clean.push(daily[i]);
      continue;
    }
    const sorted = [...prev].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    if (daily[i] > 3.5 * median && i >= daily.length - 5) spike = true;
    clean.push(Math.min(daily[i], 2.5 * median));
  }
  return { clean, spike };
}

type Scored = {
  id: string;
  score: number;
  slope: number;
  hist: number;
  fav: number;
  sess: number;
};

function scoreGame(g: Game): Scored | null {
  const { clean, spike } = cleanSeries(g.daily_visits);
  if (spike) return null;
  const nz: Array<[number, number]> = [];
  for (let i = 0; i < clean.length; i++) if (clean[i] > 0) nz.push([i, clean[i]]);
  const hist = nz.length;
  if (hist === 0) return null;
  // Robust current level: median of the last up-to-3 nonzero days.
  const lastVals = nz.slice(-3).map(([, v]) => v).sort((a, b) => a - b);
  const level = lastVals[Math.floor(lastVals.length / 2)];
  // Log-linear daily growth over the last 7 nonzero days.
  let slope = 0;
  const win = nz.slice(-7);
  if (win.length >= 3) {
    const xs = win.map(([i]) => i);
    const ys = win.map(([, v]) => Math.log(v));
    const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
    const my = ys.reduce((a, b) => a + b, 0) / ys.length;
    let num = 0;
    let den = 0;
    for (let k = 0; k < xs.length; k++) {
      num += (xs[k] - mx) * (ys[k] - my);
      den += (xs[k] - mx) * (xs[k] - mx);
    }
    slope = den > 0 ? num / den : 0;
  } else if (win.length === 2) {
    // Two points cannot support a growth estimate: shrink it by half.
    slope =
      ((Math.log(win[1][1]) - Math.log(win[0][1])) /
        Math.max(1, win[1][0] - win[0][0])) *
      0.5;
  }
  // Project 30 days: grow at the capped rate for GROWTH_HORIZON days,
  // then hold the reached level flat.
  const growth = Math.max(GROWTH_FLOOR, Math.min(GROWTH_CAP, slope));
  let future = 0;
  for (let t = 1; t <= 30; t++) {
    future += level * Math.exp(growth * Math.min(t, GROWTH_HORIZON));
  }
  const projected = (g.visits + future) / 100000;
  // Retention proxies: favourites share and session length.
  const fav = g.favorites / Math.max(1, g.visits);
  const favS = Math.min(fav, 0.15) / 0.15;
  const sessS = Math.min(Math.max(g.avg_session_min, 0), 30) / 30;
  // Fading launch: the last day sits well below the game's own peak.
  const peak = Math.max(...clean);
  const last = clean[clean.length - 1];
  const fadeRatio = peak > 0 ? last / peak : 1;
  const fadePen = fadeRatio < 0.85 ? FADE_PENALTY * (0.85 - fadeRatio) : 0;
  const score = projected + FAV_BONUS * favS + SESSION_BONUS * sessS - fadePen;
  return { id: g.id, score, slope, hist, fav, sess: g.avg_session_min };
}

function rankGames(games: Game[]): string[] {
  const scored: Scored[] = [];
  for (const g of games) {
    if (g.visits >= 25000) continue; // only under-25k games are eligible
    const s = scoreGame(g);
    if (s !== null) scored.push(s);
  }
  // Highest score first; ties break by id so the output is deterministic.
  scored.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const threshold = (r: Scored): number =>
    r.hist >= 10 ? CORE_THRESHOLD : r.hist >= 5 ? MID_THRESHOLD : LOTTERY_THRESHOLD;
  const core = scored.filter(
    (r) =>
      r.hist >= 5 && r.score > threshold(r) && (r.hist < 10 || r.slope >= MIN_CORE_SLOPE),
  );
  const picks: string[] = core.slice(0, 10).map((r) => r.id);
  // Quiet week with few strong candidates: top up with near-threshold
  // established growers (solid slope) to at most TOP_UP_MAX picks.
  if (core.length < TOP_UP_MAX) {
    for (const r of scored) {
      if (picks.length >= TOP_UP_MAX) break;
      if (
        r.hist >= 10 &&
        r.slope >= TOP_UP_SLOPE &&
        r.score > CORE_THRESHOLD - TOP_UP_DELTA &&
        !picks.includes(r.id)
      ) {
        picks.push(r.id);
      }
    }
  }
  // Strong week: fill the list to 10 with young high-retention launches.
  if (core.length >= VIRAL_CORE_MIN) {
    for (const r of scored) {
      if (picks.length >= 10) break;
      if (
        r.hist < 5 &&
        r.score > LOTTERY_THRESHOLD &&
        r.fav >= 0.045 &&
        r.sess >= 12 &&
        !picks.includes(r.id)
      ) {
        picks.push(r.id);
      }
    }
  }
  return picks;
}

function main(): void {
  const files = readdirSync(INPUT_DIR).filter((f) => f.endsWith('.in')).sort();
  if (files.length === 0) throw new Error(`no .in file in ${INPUT_DIR}`);
  const inFile = files[0];
  const caseId = basename(inFile, '.in');
  const snapshot = JSON.parse(readFileSync(join(INPUT_DIR, inFile), 'utf8'));
  const games: Game[] = Array.isArray(snapshot.games) ? snapshot.games : [];
  const ranked = rankGames(games);
  mkdirSync(OUTPUT_DIR, { recursive: true });
  writeFileSync(join(OUTPUT_DIR, `${caseId}.out`), JSON.stringify({ ranked }) + '\n', 'utf8');
}

main();
