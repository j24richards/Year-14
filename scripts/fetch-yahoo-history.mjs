#!/usr/bin/env node
//
// Pulls PAST seasons of this league from Yahoo Fantasy (weekly scores, final
// standings and draft results) and writes data/yahoo-history.json. The site's
// Rivalries, Record Book and Draft History pages read that file.
//
// It follows Yahoo's "renewed from" link back from this season's league, one
// season at a time, until Yahoo has no older season. Only seasons Yahoo marks
// as finished are saved, so this season's results only appear once Yahoo
// marks the season finished and this runs again. It starts from the league
// the site's daily update last read (data/yahoo-league.json), so it keeps
// working after Yahoo opens a new season. When nothing changed it writes
// nothing.
//
// Same Yahoo app and secrets as fetch-yahoo-league.mjs. Plain Node 18+, no
// dependencies.
//
// Required environment variables:
//   YAHOO_CLIENT_ID, YAHOO_CLIENT_SECRET, YAHOO_REFRESH_TOKEN, YAHOO_LEAGUE_ID
// Optional:
//   DRY_RUN   "true" to print what was found without writing the file
//   OUT_FILE  output path (default ./data/yahoo-history.json)
//
// Managers are matched across seasons by their Yahoo account, but the file
// only stores a short one-way code made from it, never the account id itself.

import { writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { createHash } from "node:crypto";

const CLIENT_ID = process.env.YAHOO_CLIENT_ID;
const CLIENT_SECRET = process.env.YAHOO_CLIENT_SECRET;
const REFRESH_TOKEN = process.env.YAHOO_REFRESH_TOKEN;
const LEAGUE_ID = String(process.env.YAHOO_LEAGUE_ID || "").trim();
const DRY_RUN = String(process.env.DRY_RUN || "").toLowerCase() === "true";
const OUT_FILE = process.env.OUT_FILE || "data/yahoo-history.json";
const LEAGUE_FILE = process.env.LEAGUE_FILE || "data/yahoo-league.json";
// Overridable only so the script can be tested against a local stand-in.
const API_BASE = process.env.YAHOO_API_BASE || "https://fantasysports.yahooapis.com/fantasy/v2/";
const TOKEN_URL = process.env.YAHOO_TOKEN_URL || "https://api.login.yahoo.com/oauth2/get_token";

function fail(message) { console.error("ERROR: " + message); process.exit(1); }
if (!CLIENT_ID || !CLIENT_SECRET || !REFRESH_TOKEN) fail("Missing YAHOO_CLIENT_ID, YAHOO_CLIENT_SECRET or YAHOO_REFRESH_TOKEN.");
if (!/^\d+$/.test(LEAGUE_ID)) fail("Set the YAHOO_LEAGUE_ID repository variable (the number in your Yahoo league URL).");

async function getAccessToken() {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: "Basic " + Buffer.from(CLIENT_ID + ":" + CLIENT_SECRET).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: REFRESH_TOKEN, redirect_uri: "oob" })
  });
  const text = await res.text();
  if (!res.ok) fail("Token refresh failed (" + res.status + "): " + text.slice(0, 400));
  return JSON.parse(text).access_token;
}

let TOKEN = "";
async function yahoo(path) {
  const url = API_BASE + path + (path.includes("?") ? "&" : "?") + "format=json";
  for (let attempt = 1; attempt <= 4; attempt++) {
    const res = await fetch(url, { headers: { Authorization: "Bearer " + TOKEN } });
    const text = await res.text();
    if (res.ok) { await new Promise(r => setTimeout(r, 200)); return JSON.parse(text); }
    if ((res.status === 999 || res.status === 429) && attempt < 4) { await new Promise(r => setTimeout(r, 2000 * attempt)); continue; }
    const err = new Error("HTTP " + res.status + " for " + path + ": " + text.slice(0, 300));
    err.status = res.status;
    throw err;
  }
}

// --- Yahoo JSON helpers (same approach as fetch-yahoo-league.mjs) ----------
function flatten(node, out = {}) {
  if (node === null || typeof node !== "object") return out;
  if (Array.isArray(node)) { node.forEach(item => flatten(item, out)); return out; }
  for (const [key, value] of Object.entries(node)) {
    if (value !== null && typeof value === "object") {
      if (key === "name" && typeof value.full === "string") out.name = value.full;
      else flatten(value, out);
    } else out[key] = value;
  }
  return out;
}
function findAll(node, key, found = []) {
  if (node === null || typeof node !== "object") return found;
  if (Array.isArray(node)) { node.forEach(item => findAll(item, key, found)); return found; }
  for (const [k, v] of Object.entries(node)) { if (k === key) found.push(v); else findAll(v, key, found); }
  return found;
}
const num = v => (v === undefined || v === null || v === "" ? null : Number(v));
const r2 = v => (v === null || isNaN(v) ? null : Math.round(v * 100) / 100);
const code = guid => createHash("sha256").update("yh-mgr:" + guid).digest("hex").slice(0, 12);

// A team array: meta items, team_points, team_standings, managers ...
function readTeam(arr) {
  const meta = {};
  let points = null, standing = null, managers = [];
  (function walk(n) {
    if (Array.isArray(n)) return n.forEach(walk);
    if (n === null || typeof n !== "object") return;
    if (n.team_points || n.team_projected_points || n.win_probability !== undefined) {
      if (n.team_points) points = num(n.team_points.total);
      return;
    }
    if (n.team_standings) { standing = n.team_standings; return; }
    if (n.managers) {
      managers = findAll(n.managers, "manager").filter(m => m && typeof m === "object").map(m => flatten(m));
      return;
    }
    if (n.team_logos || n.roster_adds || n.clinched_playoffs !== undefined) return;
    for (const [k, v] of Object.entries(n)) {
      if (v !== null && typeof v === "object") walk(v); else meta[k] = v;
    }
  })(arr);
  const id = num(meta.team_id);
  // The main manager (not a co-manager) decides who the team belongs to.
  const main = managers.find(m => String(m.is_comanager) !== "1") || managers[0] || {};
  const guid = typeof main.guid === "string" && /^[A-Za-z0-9]{6,}$/.test(main.guid) ? main.guid : null;
  const t = {
    key: meta.team_key || null,
    id,
    name: meta.name || null,
    mid: guid ? code(guid) : "t" + id,
    nick: typeof main.nickname === "string" && main.nickname !== "--hidden--" ? main.nickname : null
  };
  if (points !== null) t.points = points;
  if (standing) {
    const o = standing.outcome_totals || {};
    t.rank = num(standing.rank);
    t.w = num(o.wins); t.l = num(o.losses); t.t = num(o.ties);
    t.pf = r2(num(standing.points_for)); t.pa = r2(num(standing.points_against));
  }
  return t;
}
const readTeams = node => findAll(node, "team").filter(Array.isArray).map(readTeam).filter(t => t.key);

async function getMeta(key) {
  const data = await yahoo("league/" + key + "/settings");
  const league = findAll(data, "league").find(Array.isArray) || [];
  const meta = flatten(league[0] || league), settings = flatten(league[1] || {});
  return {
    key,
    name: meta.name || null,
    season: num(meta.season),
    num_teams: num(meta.num_teams),
    start_week: num(meta.start_week) || 1,
    end_week: num(meta.end_week),
    playoff_start_week: num(settings.playoff_start_week),
    num_playoff_teams: num(settings.num_playoff_teams),
    is_finished: meta.is_finished === 1 || meta.is_finished === "1",
    renew: typeof meta.renew === "string" && /^\d+_\d+$/.test(meta.renew) ? meta.renew.replace("_", ".l.") : null
  };
}

async function getScoreboard(key, week) {
  const data = await yahoo("league/" + key + "/scoreboard;week=" + week);
  return findAll(data, "matchup").filter(m => m && typeof m === "object").map(m => {
    const teams = readTeams(m);
    if (teams.length !== 2) return null;
    const flag = (m.is_consolation === "1" || m.is_consolation === 1) ? 2 : (m.is_playoffs === "1" || m.is_playoffs === 1) ? 1 : 0;
    return [Number(week), flag, teams[0].id, r2(teams[0].points ?? null), teams[1].id, r2(teams[1].points ?? null)];
  }).filter(Boolean);
}

async function getDraft(key) {
  const data = await yahoo("league/" + key + "/draftresults");
  const picks = findAll(data, "draft_result").map(d => flatten(d)).filter(d => d.player_key && d.team_key)
    .map(d => ({ pick: num(d.pick), round: num(d.round), team: num(String(d.team_key).split(".t.")[1]), player_key: d.player_key }))
    .sort((a, b) => a.pick - b.pick);
  // Names, positions and season points (this league's scoring), 25 at a time.
  const info = new Map();
  for (let i = 0; i < picks.length; i += 25) {
    const keys = picks.slice(i, i + 25).map(p => p.player_key).join(",");
    let res;
    try { res = await yahoo("league/" + key + "/players;player_keys=" + keys + "/stats"); }
    catch (e) { console.log("  could not read player stats for picks " + (i + 1) + "-" + (i + 25) + ": " + e.message.slice(0, 120)); continue; }
    for (const p of findAll(res, "player").filter(Array.isArray)) {
      const meta = flatten(p[0] || []);
      const pp = findAll(p, "player_points").find(x => x && typeof x === "object");
      info.set(meta.player_key, {
        name: meta.name || null,
        pos: String(meta.display_position || meta.primary_position || "").split(",")[0] || null,
        nfl: meta.editorial_team_abbr || null,
        pts: pp ? r2(num(pp.total)) : null
      });
    }
  }
  return picks.map(p => {
    const x = info.get(p.player_key) || {};
    return [p.pick, p.round, p.team, x.name || null, x.pos || null, x.nfl || null, x.pts ?? null];
  });
}

async function main() {
  TOKEN = await getAccessToken();
  let startKey = "nfl.l." + LEAGUE_ID;
  try {
    if (existsSync(LEAGUE_FILE)) {
      const k = JSON.parse(readFileSync(LEAGUE_FILE, "utf8")).league.league_key;
      if (typeof k === "string" && /^\d+\.l\.\d+$/.test(k)) startKey = k;
    }
  } catch { /* fall back to the id */ }
  const current = await getMeta(startKey);
  console.log("This season: " + current.season + " " + current.name + (current.is_finished ? " (finished, so it is saved too)." : " (not finished, so not saved yet)."));
  const curTeams = readTeams(await yahoo("league/" + current.key + "/teams"));
  const out = {
    attribution: "Fantasy data provided by Yahoo Fantasy",
    updated: new Date().toISOString(),
    league_name: current.name,
    current: { season: current.season, teams: curTeams.map(t => ({ id: t.id, mid: t.mid })) },
    seasons: [],
    missing: []
  };
  let key = current.is_finished ? current.key : current.renew, guard = 0;
  while (key && guard++ < 40) {
    let meta;
    try { meta = await getMeta(key); }
    catch (e) { out.missing.push({ season: null, reason: "Yahoo refused the season before the oldest one saved (" + (e.status || "error") + ")." }); console.log("Stopped at " + key + ": " + e.message.slice(0, 160)); break; }
    const label = meta.season + " " + (meta.name || "");
    if (!meta.is_finished) { out.missing.push({ season: meta.season, reason: "Yahoo does not mark this season as finished." }); key = meta.renew; continue; }
    console.log("Reading " + label + " ...");
    const s = {
      season: meta.season, name: meta.name, num_teams: meta.num_teams,
      end_week: meta.end_week, playoff_start_week: meta.playoff_start_week, num_playoff_teams: meta.num_playoff_teams,
      teams: [], games: [], draft: [], gaps: []
    };
    try {
      s.teams = readTeams(await yahoo("league/" + key + "/standings")).map(t => ({ id: t.id, name: t.name, mid: t.mid, nick: t.nick, rank: t.rank, w: t.w, l: t.l, t: t.t, pf: t.pf, pa: t.pa }))
        .sort((a, b) => (a.rank ?? 99) - (b.rank ?? 99));
    } catch (e) { s.gaps.push("standings"); console.log("  standings: " + e.message.slice(0, 160)); }
    let weeksMissing = [];
    for (let w = meta.start_week; w <= (meta.end_week || 17); w++) {
      try {
        const g = await getScoreboard(key, w);
        if (g.length) s.games.push(...g); else weeksMissing.push(w);
      } catch (e) { weeksMissing.push(w); }
    }
    if (weeksMissing.length) s.gaps.push("weeks " + weeksMissing.join(","));
    try { s.draft = await getDraft(key); if (!s.draft.length) s.gaps.push("draft"); }
    catch (e) { s.gaps.push("draft"); console.log("  draft: " + e.message.slice(0, 160)); }
    if (!s.gaps.length) delete s.gaps;
    console.log("  " + s.teams.length + " teams, " + s.games.length + " games, " + s.draft.length + " draft picks" + (s.gaps ? " (missing: " + s.gaps.join("; ") + ")" : ""));
    if (s.teams.length || s.games.length) out.seasons.push(s);
    else out.missing.push({ season: meta.season, reason: "Yahoo returned no teams or games." });
    key = meta.renew;
  }
  out.seasons.sort((a, b) => b.season - a.season);
  const years = out.seasons.map(s => s.season);
  console.log("Saved seasons: " + (years.length ? years.join(", ") : "none") + ".");
  if (out.missing.length) console.log("Not saved: " + out.missing.map(m => (m.season || "older") + " (" + m.reason + ")").join("; "));
  if (DRY_RUN) { console.log("Dry run: nothing written."); return; }
  try {
    if (existsSync(OUT_FILE)) {
      const before = JSON.parse(readFileSync(OUT_FILE, "utf8"));
      if (JSON.stringify({ ...before, updated: null }) === JSON.stringify({ ...out, updated: null })) { console.log("No change since the last run; nothing written."); return; }
    }
  } catch { /* write a fresh file */ }
  mkdirSync(dirname(OUT_FILE), { recursive: true });
  writeFileSync(OUT_FILE, JSON.stringify(out) + "\n");
  console.log("Wrote " + OUT_FILE + ".");
}

main().catch(e => fail(e.stack || e.message));
