#!/usr/bin/env node
//
// Pulls league data (standings, weekly scores, transactions, rosters) from
// Yahoo Fantasy and writes it to data/yahoo-league.json.
//
// Uses the same Yahoo app and the same three secrets as refresh-adp.mjs, so
// no new approval or credentials are needed.
//
// Runs on plain Node 18+ with no dependencies.
//
// Required environment variables:
//   YAHOO_CLIENT_ID, YAHOO_CLIENT_SECRET, YAHOO_REFRESH_TOKEN
// Optional:
//   YAHOO_LEAGUE_ID  numeric league id (the number in your Yahoo league URL).
//                    If unset, the script lists your NFL leagues and stops.
//                    Each new season the script follows Yahoo's renewed
//                    league by itself (see resolveLeagueKey), so this only
//                    needs setting once.
//   WEEK             weeks to fetch: a number ("5"), a range ("1-6") or a list
//                    ("2,4,6"). Default: current week and the week before it,
//                    so finished scores get their final numbers. Weeks already
//                    in the file are kept; fetched weeks are added/updated.
//   DRY_RUN          "true" to report what would change without writing
//   DEBUG_RAW        "true" to print a trimmed sample of Yahoo's raw replies
//                    (scoreboard team, lineup player) for troubleshooting
//   OUT_FILE         output path (default ./data/yahoo-league.json). Weekly
//                    lineups go in a second file beside it, yahoo-lineups.json,
//                    which the site only loads when someone opens a matchup.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname } from "node:path";

const CLIENT_ID = process.env.YAHOO_CLIENT_ID;
const CLIENT_SECRET = process.env.YAHOO_CLIENT_SECRET;
const REFRESH_TOKEN = process.env.YAHOO_REFRESH_TOKEN;
const LEAGUE_ID = String(process.env.YAHOO_LEAGUE_ID || "").trim();
const WEEK = String(process.env.WEEK || "").trim();
const DRY_RUN = String(process.env.DRY_RUN || "").toLowerCase() === "true";
// LIVE=true: light refresh for game days -- only standings, this week's scores
// and lineups. Transactions, rosters, schedule and free agents are kept as saved.
const LIVE = String(process.env.LIVE || "").toLowerCase() === "true";
const OUT_FILE = process.env.OUT_FILE || "data/yahoo-league.json";
const LINEUPS_FILE = process.env.LINEUPS_FILE || OUT_FILE.replace(/[^/\\]*$/, "yahoo-lineups.json");
const FA_FILE = process.env.FA_FILE || OUT_FILE.replace(/[^/\\]*$/, "yahoo-freeagents.json");
const DEBUG_RAW = String(process.env.DEBUG_RAW || "").toLowerCase() === "true";
// Overridable only so the script can be tested against a local stand-in.
const API_BASE = process.env.YAHOO_API_BASE || "https://fantasysports.yahooapis.com/fantasy/v2/";
const TOKEN_URL = process.env.YAHOO_TOKEN_URL || "https://api.login.yahoo.com/oauth2/get_token";

function fail(message) {
  console.error("ERROR: " + message);
  process.exit(1);
}

if (!CLIENT_ID || !CLIENT_SECRET || !REFRESH_TOKEN) {
  fail("Missing YAHOO_CLIENT_ID, YAHOO_CLIENT_SECRET or YAHOO_REFRESH_TOKEN.");
}

// ---------------------------------------------------------------------------
// Auth + requests
// ---------------------------------------------------------------------------

async function getAccessToken() {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: "Basic " + Buffer.from(CLIENT_ID + ":" + CLIENT_SECRET).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: REFRESH_TOKEN,
      redirect_uri: "oob"
    })
  });
  const text = await res.text();
  if (!res.ok) fail("Token refresh failed (" + res.status + "): " + text.slice(0, 400));
  return JSON.parse(text).access_token;
}

let TOKEN = "";

async function yahoo(path) {
  const url = API_BASE + path + (path.includes("?") ? "&" : "?") + "format=json";
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch(url, { headers: { Authorization: "Bearer " + TOKEN } });
    const text = await res.text();
    if (res.ok) {
      await new Promise(r => setTimeout(r, 150));
      return JSON.parse(text);
    }
    // 999 = Yahoo's rate limit; back off and retry. Anything else is real.
    if ((res.status === 999 || res.status === 429) && attempt < 3) {
      await new Promise(r => setTimeout(r, 1500 * attempt));
      continue;
    }
    throw new Error("HTTP " + res.status + " for " + path + ": " + text.slice(0, 300));
  }
}

// ---------------------------------------------------------------------------
// Yahoo's JSON nests everything in mixed arrays and objects (and numbered
// keys like "0", "1", "count"). These helpers avoid indexing positionally.
// ---------------------------------------------------------------------------

// Collapse a subtree into one flat object of scalar values.
function flatten(node, out = {}) {
  if (node === null || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    node.forEach(item => flatten(item, out));
    return out;
  }
  for (const [key, value] of Object.entries(node)) {
    if (value !== null && typeof value === "object") {
      if (key === "name" && typeof value.full === "string") out.name = value.full;
      else flatten(value, out);
    } else {
      out[key] = value;
    }
  }
  return out;
}

// Every value stored under `key` anywhere in the tree (not descending into a
// match, so nested duplicates are not double-counted).
function findAll(node, key, found = []) {
  if (node === null || typeof node !== "object") return found;
  if (Array.isArray(node)) {
    node.forEach(item => findAll(item, key, found));
    return found;
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === key) found.push(v);
    else findAll(v, key, found);
  }
  return found;
}

const num = v => (v === undefined || v === null || v === "" ? null : Number(v));

// A Yahoo "team" is an array: [ [meta items...], {team_points}, {team_standings}, ... ]
function readTeam(arr) {
  const meta = {};
  let points = null, projected = null, winProb = null, standing = null;
  (function walk(n) {
    if (Array.isArray(n)) return n.forEach(walk);
    if (n === null || typeof n !== "object") return;
    // Yahoo sometimes puts these side by side in one object, sometimes in
    // separate ones, so read every one that is present before moving on.
    if (n.team_points || n.team_projected_points || n.win_probability !== undefined) {
      if (n.team_points) points = num(n.team_points.total);
      if (n.team_projected_points) projected = num(n.team_projected_points.total);
      if (n.win_probability !== undefined && typeof n.win_probability !== "object") winProb = num(n.win_probability);
      return;
    }
    if (n.team_standings) { standing = n.team_standings; return; }
    if (n.managers || n.team_logos || n.roster_adds || n.clinched_playoffs !== undefined) {
      if (n.managers) {
        const m = findAll(n.managers, "nickname");
        meta.managers = m.filter(x => typeof x === "string");
      }
      if (n.team_logos) {
        const u = findAll(n.team_logos, "url").find(x => typeof x === "string");
        if (u) meta.logo = u;
      }
      return;
    }
    for (const [k, v] of Object.entries(n)) {
      if (v !== null && typeof v === "object") walk(v);
      else meta[k] = v;
    }
  })(arr);
  const t = {
    team_key: meta.team_key || null,
    team_id: num(meta.team_id),
    name: meta.name || null,
    managers: meta.managers || []
  };
  if (meta.logo) t.logo = meta.logo;
  if (points !== null) t.points = points;
  if (projected !== null) t.projected = projected;
  if (winProb !== null) t.win_probability = winProb;
  if (standing) {
    const o = standing.outcome_totals || {};
    t.rank = num(standing.rank);
    t.wins = num(o.wins);
    t.losses = num(o.losses);
    t.ties = num(o.ties);
    t.pct = o.percentage === undefined ? null : Number(o.percentage);
    t.points_for = num(standing.points_for);
    t.points_against = num(standing.points_against);
  }
  return t;
}

function readTeams(node) {
  return findAll(node, "team").filter(Array.isArray).map(readTeam).filter(t => t.team_key);
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

async function listLeagues() {
  const data = await yahoo("users;use_login=1/games;game_keys=nfl/leagues");
  return findAll(data, "league")
    .filter(Array.isArray)
    .map(l => flatten(l))
    .filter(l => l.league_key)
    .map(l => ({
      league_key: l.league_key,
      league_id: String(l.league_id),
      name: l.name,
      season: l.season,
      num_teams: num(l.num_teams),
      current_week: num(l.current_week),
      renew: typeof l.renew === "string" ? l.renew : "",
      draft_status: l.draft_status || null,
      start_date: l.start_date || null,
      is_finished: l.is_finished === 1 || l.is_finished === "1"
    }));
}

// Which Yahoo league to read. Yahoo gives each season's league a new key, and
// "nfl.l.<id>" means "league <id> in Yahoo's current NFL season", so once
// Yahoo opens a new season the old id no longer means this league. So:
//   1. If your account has a league with YAHOO_LEAGUE_ID in Yahoo's current
//      season, use it.
//   2. Otherwise, if a league in your account was renewed from the one this
//      site last read (Yahoo's "renew" link), follow it once its draft has
//      happened or its season is under two weeks away. Until then, keep
//      reading last season's finished league, so nothing on the site changes.
//   3. Otherwise keep reading the league this site last read, by its full
//      season key, never a different league.
// Game-day runs (LIVE) skip the lookup and reuse the saved key.
async function resolveLeagueKey(prior) {
  const saved = prior && prior.league && prior.league.league_key;
  if (LIVE && saved) return { key: saved, note: null };
  let leagues = [];
  try { leagues = await listLeagues(); }
  catch (err) {
    console.log("WARNING: could not list your Yahoo leagues: " + String(err.message || err).slice(0, 200));
    return { key: saved || ("nfl.l." + LEAGUE_ID), note: null };
  }
  const byId = leagues.find(l => l.league_id === LEAGUE_ID);
  if (byId) return { key: byId.league_key, note: null };
  if (saved) {
    const link = saved.replace(".l.", "_");
    const next = leagues.find(l => l.renew === link);
    if (next) {
      const start = Date.parse((next.start_date || "") + "T00:00:00Z");
      const soon = !isNaN(start) && start - Date.now() < 14 * 86400000;
      const drafted = next.draft_status && next.draft_status !== "predraft";
      if (drafted || soon) {
        return { key: next.league_key, note: "New season: following Yahoo's renewed league \"" + next.name + "\" (id " + next.league_id + ", season " + next.season + "). You can set the YAHOO_LEAGUE_ID variable to " + next.league_id + " when convenient; it is no longer required." };
      }
      console.log("Found next season's league \"" + next.name + "\" (id " + next.league_id + "), not drafted yet; still reading " + saved + ".");
    }
    return { key: saved, note: null };
  }
  return { key: "nfl.l." + LEAGUE_ID, note: null };
}

// League settings for the site's Rules page, so they never go stale:
// roster spots, scoring, waivers, trades, playoffs and the draft.
function readSettings(league) {
  const node = league[1] && league[1].settings ? league[1].settings : (league[1] || {});
  // Only the top-level plain values (draft_type, waiver_time, ...); the lists
  // below are read on their own.
  const flat = {};
  for (const o of (Array.isArray(node) ? node : [node])) {
    if (!o || typeof o !== "object") continue;
    for (const [k, v] of Object.entries(o)) if (v === null || typeof v !== "object") flat[k] = v;
  }
  const pick = k => (flat[k] === undefined || flat[k] === "" ? null : flat[k]);
  const roster = findAll(node, "roster_position")
    .map(r => ({ pos: r.position, count: num(r.count) }))
    .filter(r => r.pos && r.count);
  const cats = new Map();
  for (const st of findAll(findAll(node, "stat_categories"), "stat")) {
    if (!st || typeof st !== "object" || st.stat_id === undefined) continue;
    if (st.enabled !== undefined && String(st.enabled) !== "1") continue;
    if (String(st.is_only_display_stat || "0") === "1") continue;
    cats.set(String(st.stat_id), { name: st.name || st.display_name || ("Stat " + st.stat_id), group: st.position_type || null });
  }
  const scoring = [];
  for (const st of findAll(findAll(node, "stat_modifiers"), "stat")) {
    if (!st || typeof st !== "object" || st.stat_id === undefined) continue;
    const c = cats.get(String(st.stat_id));
    if (!c) continue;
    const bonuses = findAll(st, "bonus").map(b => ({ target: num(b.target), points: num(b.points) })).filter(b => b.target != null && b.points != null);
    scoring.push({ id: num(st.stat_id), name: c.name, group: c.group, value: num(st.value), bonuses });
  }
  const time = pick("draft_time");
  return {
    draft_type: pick("draft_type"),
    draft_time: time && /^\d+$/.test(String(time)) ? new Date(Number(time) * 1000).toISOString() : null,
    max_teams: num(pick("max_teams")),
    waiver_type: pick("waiver_type"),
    waiver_rule: pick("waiver_rule"),
    waiver_time: num(pick("waiver_time")),
    uses_faab: String(pick("uses_faab") || "") === "1",
    trade_end_date: pick("trade_end_date"),
    trade_ratify_type: pick("trade_ratify_type"),
    trade_reject_time: num(pick("trade_reject_time")),
    playoff_start_week: num(pick("playoff_start_week")),
    num_playoff_teams: num(pick("num_playoff_teams")),
    uses_playoff_reseeding: String(pick("uses_playoff_reseeding") || "") === "1",
    roster,
    scoring
  };
}

// ---------------------------------------------------------------------------
// Resources
// ---------------------------------------------------------------------------

async function getLeagueMeta(key) {
  const data = await yahoo("league/" + key + "/settings");
  const league = findAll(data, "league").find(Array.isArray) || [];
  const meta = flatten(league[0] || league);
  const settings = flatten(league[1] || {});
  let settingsOut = null;
  try { settingsOut = readSettings(league); }
  catch (err) { console.log("WARNING: could not read league settings: " + String(err.message || err).slice(0, 200)); }
  if (DEBUG_RAW) console.log("DEBUG settings: " + JSON.stringify(settingsOut).slice(0, 1500));
  return {
    id: String(meta.league_id || LEAGUE_ID),
    key,
    league_key: meta.league_key || null,
    renew: meta.renew || null,
    renewed: meta.renewed || null,
    draft_status: meta.draft_status || null,
    url: meta.url || null,
    name: meta.name || null,
    season: meta.season || null,
    num_teams: num(meta.num_teams),
    scoring_type: meta.scoring_type || null,
    current_week: num(meta.current_week),
    start_week: num(meta.start_week),
    end_week: num(meta.end_week),
    playoff_start_week: num(settings.playoff_start_week),
    num_playoff_teams: num(settings.num_playoff_teams),
    trade_end_date: settings.trade_end_date || null,
    start_date: meta.start_date || null,
    end_date: meta.end_date || null,
    is_finished: meta.is_finished === 1 || meta.is_finished === "1",
    settings: settingsOut && (settingsOut.roster.length || settingsOut.scoring.length) ? settingsOut : null
  };
}

async function getStandings(key) {
  return readTeams(await yahoo("league/" + key + "/standings"))
    .sort((a, b) => (a.rank ?? 99) - (b.rank ?? 99));
}

async function getScoreboard(key, week) {
  const data = await yahoo("league/" + key + "/scoreboard;week=" + week);
  const matchups = findAll(data, "matchup").filter(m => m && typeof m === "object");
  if (DEBUG_RAW && matchups[0]) {
    const t = findAll(matchups[0], "team").find(Array.isArray);
    console.log("DEBUG scoreboard week " + week + " first team: " + JSON.stringify(t).slice(0, 1800));
  }
  return matchups.map(m => {
    const f = {};
    for (const k of ["week", "week_start", "week_end", "status", "is_playoffs", "is_consolation", "is_tied", "winner_team_key"]) {
      if (m[k] !== undefined) f[k] = m[k];
    }
    return {
      week: num(f.week) ?? Number(week),
      status: f.status || null,
      is_playoffs: f.is_playoffs === "1" || f.is_playoffs === 1,
      is_consolation: f.is_consolation === "1" || f.is_consolation === 1,
      is_tied: f.is_tied === "1" || f.is_tied === 1,
      winner_team_key: f.winner_team_key || null,
      teams: readTeams(m)
    };
  }).filter(m => m.teams.length);
}

function parseTransactions(data) {
  const out = [];
  for (const tx of findAll(data, "transaction").filter(Array.isArray)) {
    const meta = flatten(tx[0] || {});
    const players = [];
    for (const p of findAll(tx[1] || {}, "player").filter(Array.isArray)) {
      const info = flatten(p[0] || []);
      const dataBlock = flatten(findAll(p, "transaction_data")[0] || {});
      players.push({
        name: info.name || null,
        team: info.editorial_team_abbr || null,
        pos: String(info.display_position || "").split(",")[0] || null,
        action: dataBlock.type || null,
        from: dataBlock.source_team_key || dataBlock.source_type || null,
        to: dataBlock.destination_team_key || dataBlock.destination_type || null
      });
    }
    out.push({
      id: num(meta.transaction_id),
      type: meta.type || null,
      status: meta.status || null,
      timestamp: num(meta.timestamp),
      date: meta.timestamp ? new Date(Number(meta.timestamp) * 1000).toISOString() : null,
      players
    });
  }
  return out;
}

// The league's whole transaction history, walked page by page. Serves the
// Waivers log (every add/drop this season), the Trades log and the Keeper
// Planner's "came by trade" detection. Rather than trusting a server-side
// type filter, it keeps what it needs from the full list.
async function getAllTransactions(key) {
  const all = new Map();
  const types = {};
  let seen = 0;
  for (let start = 0; start < 5000; start += 25) {
    const page = parseTransactions(await yahoo("league/" + key + "/transactions;start=" + start + ";count=25"));
    if (!page.length) break;
    seen += page.length;
    for (const t of page) {
      types[t.type || "?"] = (types[t.type || "?"] || 0) + 1;
      if (t.status === "successful") all.set(t.id, t);
    }
    if (page.length < 25) break;
  }
  console.log("Scanned " + seen + " transactions: " +
    Object.entries(types).map(([k, v]) => k + " " + v).join(", ") + ".");
  return [...all.values()].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0)).slice(0, 600);
}

async function getRoster(teamKey) {
  const data = await yahoo("team/" + teamKey + "/roster/players");
  const rows = [];
  for (const p of findAll(data, "player").filter(Array.isArray)) {
    const info = flatten(p);
    if (!info.name) continue;
    rows.push({
      name: info.name,
      team: info.editorial_team_abbr || null,
      pos: String(info.display_position || "").split(",")[0] || null,
      slot: info.position || null
    });
  }
  return rows;
}

// One team's lineup for one week, with each player's points that week.
async function getLineup(teamKey, week) {
  const data = await yahoo("team/" + teamKey + "/roster;week=" + week + "/players/stats;type=week;week=" + week);
  const rows = [];
  const players = findAll(data, "player").filter(Array.isArray);
  if (DEBUG_RAW && players[0]) console.log("DEBUG lineup " + teamKey + " week " + week + " first player: " + JSON.stringify(players[0]).slice(0, 1800));
  for (const p of players) {
    const info = flatten(p);
    if (!info.name) continue;
    rows.push({
      name: info.name,
      team: info.editorial_team_abbr || null,
      pos: String(info.display_position || "").split(",")[0] || null,
      slot: info.position || null,
      points: num(info.total)
    });
  }
  return rows;
}


// Players nobody owns (free agents and waivers), best season scorers first, one
// list per position, with how widely each is owned across Yahoo.
async function getFreeAgents(key) {
  const out = [];
  for (const pos of ["QB", "RB", "WR", "TE", "K", "DEF"]) {
    let data;
    try {
      data = await yahoo("league/" + key + "/players;status=A;position=" + pos + ";sort=PTS;sort_type=season;count=25/stats");
    } catch (err) {
      data = await yahoo("league/" + key + "/players;status=A;position=" + pos + ";count=25/stats");
    }
    const players = findAll(data, "player").filter(Array.isArray);
    if (DEBUG_RAW && players[0]) console.log("DEBUG free agent " + pos + ": " + JSON.stringify(players[0]).slice(0, 1500));
    for (const p of players) {
      const info = flatten(p);
      if (!info.name || !info.player_key) continue;
      // Injury designation is the player's own "status" item; flatten() would mix it up with keeper status.
      const own = (Array.isArray(p[0]) ? p[0] : []).find(x => x && typeof x.status === "string");
      const injury = own ? own.status : null;
      const bye = findAll(p, "bye_weeks").map(b => num(flatten(b).week)).find(x => x != null);
      out.push({
        key: info.player_key,
        name: info.name,
        team: info.editorial_team_abbr || null,
        pos: String(info.display_position || pos).split(",")[0] || pos,
        status: injury,
        bye: bye == null ? null : bye,
        points: num(info.total),
        owned: null,
        delta: null
      });
    }
  }
  // Ownership is a separate Yahoo call; a failure here only drops that column.
  try {
    for (let i = 0; i < out.length; i += 25) {
      const chunk = out.slice(i, i + 25);
      const data = await yahoo("league/" + key + "/players;player_keys=" + chunk.map(c => c.key).join(",") + "/percent_owned");
      const players = findAll(data, "player").filter(Array.isArray);
      if (DEBUG_RAW && i === 0 && players[0]) console.log("DEBUG percent_owned: " + JSON.stringify(players[0]).slice(0, 1200));
      for (const p of players) {
        const info = flatten(p);
        const row = chunk.find(c => c.key === info.player_key);
        if (row) { row.owned = num(info.value); row.delta = num(info.delta); }
      }
    }
  } catch (err) {
    console.log("WARNING: could not read ownership: " + String(err.message || err).slice(0, 200));
  }
  return out;
}

// ---------------------------------------------------------------------------

function parseWeeks(spec) {
  const out = new Set();
  for (const part of spec.split(",")) {
    const p = part.trim();
    let m;
    if ((m = p.match(/^(\d+)-(\d+)$/))) {
      const a = Number(m[1]), b = Number(m[2]);
      if (a < 1 || b < a || b > 25) fail("Bad week range: " + p);
      for (let w = a; w <= b; w++) out.add(w);
    } else if (/^\d+$/.test(p) && Number(p) >= 1 && Number(p) <= 25) {
      out.add(Number(p));
    } else {
      fail("Bad WEEK value: \"" + spec + "\" (use e.g. 5, 1-6 or 2,4,6).");
    }
  }
  return [...out].sort((a, b) => a - b);
}

function readExisting() {
  if (!existsSync(OUT_FILE)) return null;
  try { return JSON.parse(readFileSync(OUT_FILE, "utf8")); } catch { return null; }
}

async function main() {
  TOKEN = await getAccessToken();
  console.log("Authenticated with Yahoo.");

  if (!LEAGUE_ID) {
    const leagues = await listLeagues();
    console.log("YAHOO_LEAGUE_ID is not set. Your NFL leagues:");
    for (const l of leagues) {
      console.log("  id " + l.league_id + "  \"" + l.name + "\"  season " + l.season +
        "  teams " + l.num_teams + "  week " + l.current_week);
    }
    fail("Set the YAHOO_LEAGUE_ID repository variable (or the league_id input) to one of the ids above.");
  }

  const prior = readExisting();
  const pick = await resolveLeagueKey(prior);
  const key = pick.key;
  if (pick.note) console.log(pick.note);
  const league = await getLeagueMeta(key);
  if (!league.settings && prior && prior.league && prior.league.settings && prior.league.league_key === league.league_key) league.settings = prior.league.settings;
  console.log("League: " + league.name + " (season " + league.season + ", week " + league.current_week + ", key " + (league.league_key || key) + ").");

  const standings = await getStandings(key);
  console.log("Standings: " + standings.length + " teams.");
  if (!standings.length) fail("No teams came back from standings. Leaving the file untouched.");

  const current = league.current_week || 1;
  const weeks = WEEK ? parseWeeks(WEEK) : LIVE ? [current] : (current > 1 ? [current - 1, current] : [current]);
  // A new season's league starts its files fresh: last season's weeks,
  // lineups and moves must not mix into it.
  const sameLeague = prior && prior.league && (!prior.league.league_key || !league.league_key || prior.league.league_key === league.league_key);
  if (prior && !sameLeague) console.log("Different league from last time (" + prior.league.league_key + " -> " + league.league_key + "); starting its data fresh.");
  const base = sameLeague ? prior : null;
  // Copy, don't alias: merging new weeks in must not alter `prior`, or the
  // "did anything change?" comparison below would always say no.
  const scores = sameLeague && prior.scores ? JSON.parse(JSON.stringify(prior.scores)) : {};
  for (const w of weeks) {
    const matchups = await getScoreboard(key, w);
    if (matchups.length) scores[String(w)] = matchups;
    console.log("Week " + w + ": " + matchups.length + " matchups.");
  }

  // Remaining regular-season schedule (who plays whom in weeks not yet started).
  // Kept apart from `scores` so unplayed weeks never look like results. Weeks
  // already saved are reused; a failure here never blocks the rest.
  const schedule = {};
  if (LIVE && base && base.schedule) Object.assign(schedule, base.schedule);
  else try {
    const lastRegular = (league.playoff_start_week || (league.end_week ? league.end_week - 3 : 14)) - 1;
    const priorSched = base && base.schedule ? base.schedule : {};
    for (let w = current + 1; w <= lastRegular; w++) {
      if (priorSched[String(w)]) { schedule[String(w)] = priorSched[String(w)]; continue; }
      const ms = await getScoreboard(key, w);
      const games = ms.filter(m => m.teams.length === 2).map(m => [m.teams[0].team_key, m.teams[1].team_key]);
      if (games.length) schedule[String(w)] = games;
    }
    console.log("Schedule: " + Object.keys(schedule).length + " upcoming regular-season weeks.");
  } catch (err) {
    console.log("WARNING: could not read the schedule: " + String(err.message || err).slice(0, 200));
    if (base && base.schedule) Object.assign(schedule, base.schedule);
  }

  const all = LIVE && base ? [] : await getAllTransactions(key);
  const trades = LIVE && base ? (base.trades || []) : all.filter(t => t.type === "trade");
  const transactions = LIVE && base ? (base.transactions || []) : all.filter(t => t.type !== "commish");
  console.log("Transactions: " + transactions.length + " this season (commissioner moves left out), " + trades.length + " trades (" +
    trades.reduce((n, t) => n + t.players.length, 0) + " player moves).");

  // Weekly lineups with player points. Finished weeks already saved are kept;
  // a failure here never blocks the rest of the update.
  let priorLineups = null;
  try { if (existsSync(LINEUPS_FILE)) priorLineups = JSON.parse(readFileSync(LINEUPS_FILE, "utf8")).lineups; } catch { priorLineups = null; }
  if (!priorLineups && prior && prior.lineups) priorLineups = prior.lineups; // older combined file
  const lineups = priorLineups && sameLeague ? JSON.parse(JSON.stringify(priorLineups)) : {};
  for (const w of weeks) {
    const ms = scores[String(w)] || [];
    const final = ms.length && ms.every(m => m.status === "postevent");
    if (final && lineups[String(w)]) continue;
    try {
      const byTeam = {};
      for (const t of standings) byTeam[t.team_key] = await getLineup(t.team_key, w);
      if (Object.values(byTeam).some(r => r.length)) lineups[String(w)] = byTeam;
      console.log("Lineups week " + w + ": " + Object.values(byTeam).reduce((n, r) => n + r.length, 0) + " players.");
    } catch (err) {
      console.log("WARNING: could not read lineups for week " + w + ": " + String(err.message || err).slice(0, 200));
    }
  }

  const rosters = {};
  if (LIVE && base && base.rosters) Object.assign(rosters, base.rosters);
  else for (const t of standings) rosters[t.team_key] = await getRoster(t.team_key);
  console.log("Rosters: " + Object.keys(rosters).length + " teams, " +
    Object.values(rosters).reduce((n, r) => n + r.length, 0) + " players.");

  let freeAgents = null;
  if (!LIVE) try {
    freeAgents = await getFreeAgents(key);
    console.log("Free agents: " + freeAgents.length + " players (" + freeAgents.filter(p => p.owned != null).length + " with ownership).");
  } catch (err) {
    console.log("WARNING: could not read free agents: " + String(err.message || err).slice(0, 200));
  }

  const result = {
    attribution: "Fantasy data provided by Yahoo Fantasy",
    updated: new Date().toISOString(),
    league,
    standings,
    scores,
    transactions,
    trades,
    rosters,
    schedule
  };
  const lineupsDoc = { attribution: result.attribution, updated: result.updated, lineups };

  const faDoc = freeAgents ? { attribution: result.attribution, updated: result.updated, players: freeAgents } : null;
  let faSame = true;
  if (faDoc) {
    let priorFa = null;
    try { if (existsSync(FA_FILE)) priorFa = JSON.parse(readFileSync(FA_FILE, "utf8")); } catch { priorFa = null; }
    faSame = !!priorFa && JSON.stringify({ ...priorFa, updated: null }) === JSON.stringify({ ...faDoc, updated: null });
  }

  // Skip the write (and the commit) when only the timestamp would change.
  const strip = o => JSON.stringify({ ...o, updated: null });
  const priorLineupsDoc = { attribution: result.attribution, updated: null, lineups: priorLineups || {} };
  const mainSame = prior && !prior.lineups && strip(prior) === strip(result);
  const lineupsSame = strip(priorLineupsDoc) === strip({ ...lineupsDoc });
  if (mainSame && lineupsSame && faSame) {
    console.log("Nothing changed since the last run.");
    return;
  }

  const top = standings.slice(0, 3).map(t => t.rank + ". " + t.name + " (" + t.wins + "-" + t.losses + ")");
  console.log("Top of standings: " + top.join(", "));

  if (DRY_RUN) {
    console.log("DRY_RUN set -- not writing " + OUT_FILE + ".");
    return;
  }
  mkdirSync(dirname(OUT_FILE), { recursive: true });
  writeFileSync(OUT_FILE, JSON.stringify(result, null, 2) + "\n", "utf8");
  writeFileSync(LINEUPS_FILE, JSON.stringify(lineupsDoc) + "\n", "utf8");
  if (faDoc) writeFileSync(FA_FILE, JSON.stringify(faDoc) + "\n", "utf8");
  console.log("Wrote " + OUT_FILE + ", " + LINEUPS_FILE + (faDoc ? " and " + FA_FILE : "") + ".");
}

main().catch(err => fail(err && err.stack ? err.stack : String(err)));
