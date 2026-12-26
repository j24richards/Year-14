#!/usr/bin/env node
//
// Says whether NFL games are on right now (or start soon), so the
// "Live scores (game days)" workflow runs on every day the NFL plays:
// Sundays, Monday and Thursday nights, and also Thanksgiving, Christmas,
// Saturdays and any other day games are scheduled.
//
// Reads ESPN's public NFL scoreboard (the same one the site already uses for
// matchups and weather). No key or login is needed.
//
// Exit codes:
//   0  games are on, or one kicks off within LEAD_MINUTES
//   3  no games in that window, or the fantasy season is over
// Always prints one line saying why.
//
// If ESPN can't be read, fixed game-day hours decide instead (UTC): Sunday
// from 13:00, Thursday to Saturday from 17:00, and 00:00-05:00 the night
// after each of those days and after Monday. That covers every usual NFL
// game slot, so scores still update.
//
// Optional environment variables (mostly for testing):
//   ESPN_SCOREBOARD_URL  where to read the scoreboard (a file path works too)
//   LEAD_MINUTES         start this long before kickoff (default 75)
//   TAIL_MINUTES         keep going this long after kickoff (default 255:
//                        a game runs about 3 hours 15 minutes, plus time for
//                        Yahoo's late stat fixes)
//   TEST_NOW             pretend it is this time (ISO), for tests
//   LEAGUE_FILE          the site's Yahoo data file (default data/yahoo-league.json),
//                        read only to stop after the fantasy season ends

import { readFileSync, existsSync } from "node:fs";

const SOURCE = process.env.ESPN_SCOREBOARD_URL || "https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard";
const LEAD = Number(process.env.LEAD_MINUTES || 75) * 60000;
const TAIL = Number(process.env.TAIL_MINUTES || 255) * 60000;
const NOW = process.env.TEST_NOW ? Date.parse(process.env.TEST_NOW) : Date.now();
const LEAGUE_FILE = process.env.LEAGUE_FILE || "data/yahoo-league.json";

function say(code, line) {
  console.log(line);
  process.exit(code);
}

// Fallback when the schedule can't be read.
function fixedHours(ms) {
  const d = new Date(ms), day = d.getUTCDay(), h = d.getUTCHours(); // 0 = Sunday
  if (day === 0) return h >= 13 || h < 5;
  if (day >= 4) return h >= 17 || h < 5;                            // Thu, Fri, Sat
  if (day === 1 || day === 2) return h < 5;                         // Sun night, Mon night
  return false;
}

function fallback(why) {
  const on = fixedHours(NOW);
  say(on ? 0 : 3, why + " Using fixed game-day hours: " + (on ? "inside them." : "outside them."));
}

function et(ms) {
  return new Date(ms).toLocaleString("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", minute: "2-digit" }) + " ET";
}

// After the last fantasy week (Yahoo's league end date) there is nothing to
// keep live, even though the NFL keeps playing (Week 18, playoffs).
try {
  if (existsSync(LEAGUE_FILE)) {
    const league = JSON.parse(readFileSync(LEAGUE_FILE, "utf8")).league || {};
    if (league.is_finished) say(3, "The fantasy season is finished; no live scores needed.");
    if (league.end_date) {
      const end = Date.parse(league.end_date + "T12:00:00Z") + 24 * 3600000; // through the next morning
      if (!isNaN(end) && NOW > end) say(3, "The fantasy season ended " + league.end_date + "; no live scores needed.");
    }
  }
} catch { /* the data file is only a hint */ }

let data;
try {
  if (/^https?:/i.test(SOURCE)) {
    const res = await fetch(SOURCE, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error("HTTP " + res.status);
    data = await res.json();
  } else {
    data = JSON.parse(readFileSync(SOURCE, "utf8"));
  }
} catch (err) {
  fallback("Could not read the NFL schedule (" + String(err && err.message || err).slice(0, 120) + ").");
}

if (data && data.season && Number(data.season.type) === 3) say(3, "NFL playoffs; the fantasy season is over.");

const games = (data && data.events || []).map(e => ({
  name: e.shortName || e.name || "game",
  start: Date.parse(e.date),
  state: e.status && e.status.type && e.status.type.state
})).filter(g => !isNaN(g.start));

if (!games.length) fallback("The NFL scoreboard listed no games.");

const live = games.filter(g => g.state === "in");
if (live.length) say(0, "Games on now: " + live.map(g => g.name).join(", ") + ".");

const soon = games.filter(g => g.start - NOW <= LEAD && NOW - g.start <= TAIL);
if (soon.length) {
  const g = soon.sort((a, b) => a.start - b.start)[0];
  say(0, (g.start > NOW ? "Kickoff soon: " : "Recent game, still checking for final stats: ") + g.name + " at " + et(g.start) + ".");
}

const next = games.filter(g => g.start > NOW).sort((a, b) => a.start - b.start)[0];
say(3, "No NFL games now." + (next ? " Next: " + next.name + " at " + et(next.start) + "." : ""));
