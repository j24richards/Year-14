#!/usr/bin/env node
//
// Opens a GitHub issue when the site stops updating, so you hear about it
// (GitHub emails you about new issues in your own repository, if your GitHub
// notifications are on), and closes it again once things work.
//
// Two checks, chosen by the workflow that runs this script:
//
//   MODE=run    After one of the update workflows finishes. A failed run
//               opens "Site alarm: <workflow> failed" with a link to the run
//               and, where the log shows it, what went wrong and how to fix
//               it. The next successful run of that workflow closes it.
//
//   MODE=fresh  Once a day. During the fantasy season, if the Yahoo data on
//               the site is more than STALE_HOURS old (default 30), opens
//               "Site alarm: league data is out of date". Closes it once the
//               data is fresh again. Does nothing in the off-season.
//
// Only one issue per alarm is ever open; repeats are skipped.
//
// Environment (set by the workflow):
//   GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_SERVER_URL
//   MODE, RUN_NAME, RUN_CONCLUSION, RUN_ID, RUN_URL   (MODE=run)
//   LEAGUE_FILE (default data/yahoo-league.json), STALE_HOURS
//   GITHUB_API (default https://api.github.com), TEST_NOW, DRY_RUN  (tests)

import { readFileSync, existsSync } from "node:fs";

const API = (process.env.GITHUB_API || "https://api.github.com").replace(/\/$/, "");
const REPO = process.env.GITHUB_REPOSITORY;
const TOKEN = process.env.GITHUB_TOKEN;
const MODE = process.env.MODE || "fresh";
const NOW = process.env.TEST_NOW ? Date.parse(process.env.TEST_NOW) : Date.now();
const STALE_HOURS = Number(process.env.STALE_HOURS || 30);
const LEAGUE_FILE = process.env.LEAGUE_FILE || "data/yahoo-league.json";
const DRY_RUN = String(process.env.DRY_RUN || "").toLowerCase() === "true";
const PREFIX = "Site alarm: ";

if (!REPO || !TOKEN) {
  console.error("GITHUB_REPOSITORY and GITHUB_TOKEN are needed.");
  process.exit(1);
}

async function gh(path, opts = {}) {
  const res = await fetch(API + path, {
    ...opts,
    headers: {
      Authorization: "Bearer " + TOKEN,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(opts.body ? { "Content-Type": "application/json" } : {})
    }
  });
  if (!res.ok) throw new Error((opts.method || "GET") + " " + path + " -> HTTP " + res.status + " " + (await res.text()).slice(0, 200));
  const type = res.headers.get("content-type") || "";
  return type.includes("json") ? res.json() : res.text();
}

async function openAlarms() {
  const list = await gh("/repos/" + REPO + "/issues?state=open&per_page=100");
  return list.filter(i => !i.pull_request && typeof i.title === "string" && i.title.startsWith(PREFIX));
}

async function raise(title, body) {
  const open = (await openAlarms()).find(i => i.title === title);
  if (open) { console.log("Already open: #" + open.number + " " + title); return; }
  if (DRY_RUN) { console.log("[dry run] would open: " + title + "\n" + body); return; }
  const made = await gh("/repos/" + REPO + "/issues", { method: "POST", body: JSON.stringify({ title, body }) });
  console.log("Opened #" + made.number + ": " + title);
}

async function clear(title, note) {
  const open = (await openAlarms()).filter(i => i.title === title);
  for (const i of open) {
    if (DRY_RUN) { console.log("[dry run] would close #" + i.number); continue; }
    await gh("/repos/" + REPO + "/issues/" + i.number + "/comments", { method: "POST", body: JSON.stringify({ body: note }) });
    await gh("/repos/" + REPO + "/issues/" + i.number, { method: "PATCH", body: JSON.stringify({ state: "closed", state_reason: "completed" }) });
    console.log("Closed #" + i.number + ": " + title);
  }
  if (!open.length) console.log("Nothing to close for: " + title);
}

function etTime(ms) {
  return new Date(ms).toLocaleString("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";
}

// What the log says went wrong, in plain words, with the fix.
const HINTS = [
  [/invalid_grant|Invalid refresh token/i,
    "Yahoo no longer accepts the saved refresh token. Make a new one with `scripts/get-yahoo-refresh-token.mjs` (steps in `scripts/README-yahoo-adp.md`, section \"Get a refresh token\"), then paste it into the `YAHOO_REFRESH_TOKEN` secret under Settings > Secrets and variables > Actions. Do the same in the other league's repository."],
  [/INVALID_CONSUMER_KEY|INVALID_CLIENT_SECRET|invalid_client/i,
    "Yahoo rejected the app's Client ID or Client Secret. Check `YAHOO_CLIENT_ID` and `YAHOO_CLIENT_SECRET` against the app's page at developer.yahoo.com."],
  [/HTTP 999|HTTP 429|rate limit/i,
    "Yahoo asked the job to slow down. This usually clears by itself on the next run."],
  [/FIREBASE_SERVICE_ACCOUNT|service account|PERMISSION_DENIED|firebase/i,
    "Firebase refused the live-scores update. Check the `FIREBASE_SERVICE_ACCOUNT` secret. The site still updates from the saved data file, just more slowly."],
  [/No teams came back|Set the YAHOO_LEAGUE_ID|league.*not found/i,
    "Yahoo didn't return the league. If a new season has started, the job may need the new league; see \"Fetch league data from Yahoo\" in the Actions tab."],
  [/Too few players|missing a position|duplicates/i,
    "The data that came back looked wrong, so nothing was saved. The next run usually works."]
];

async function logHint(runId) {
  try {
    const jobs = await gh("/repos/" + REPO + "/actions/runs/" + runId + "/jobs?per_page=20");
    const failed = (jobs.jobs || []).filter(j => j.conclusion === "failure");
    for (const j of failed) {
      const log = String(await gh("/repos/" + REPO + "/actions/jobs/" + j.id + "/logs"));
      for (const [re, text] of HINTS) if (re.test(log)) return { hint: text, lines: errorLines(log) };
      return { hint: null, lines: errorLines(log) };
    }
  } catch (err) {
    console.log("Could not read the run's log: " + String(err.message || err).slice(0, 200));
  }
  return { hint: null, lines: [] };
}

function errorLines(log) {
  return log.split(/\r?\n/)
    .map(l => l.replace(/^\S+Z\s/, ""))
    .filter(l => /ERROR|Error:|failed|refused|denied/i.test(l))
    .slice(-6)
    .map(l => l.slice(0, 240));
}

async function runMode() {
  const name = process.env.RUN_NAME || "a workflow";
  const conclusion = process.env.RUN_CONCLUSION || "";
  const url = process.env.RUN_URL || "";
  const title = PREFIX + "\"" + name + "\" failed";
  if (conclusion === "success") {
    await clear(title, "Fixed: the next run of \"" + name + "\" worked" + (url ? " (" + url + ")" : "") + ".");
    return;
  }
  if (conclusion !== "failure" && conclusion !== "timed_out") {
    console.log("Run ended as \"" + conclusion + "\"; no alarm.");
    return;
  }
  const { hint, lines } = await logHint(process.env.RUN_ID);
  const body = [
    "The automatic job **" + name + "** failed at " + etTime(NOW) + ".",
    "",
    url ? "Run: " + url : "",
    "",
    hint ? "**Likely cause and fix:** " + hint : "The log doesn't show a known cause. Open the run above and look at the step marked with a red X.",
    lines.length ? "\nLast error lines from the log:\n\n```\n" + lines.join("\n") + "\n```" : "",
    "",
    "Until it's fixed, the site keeps showing the last data it saved. This issue closes by itself after the next successful run."
  ].filter((l, i, a) => !(l === "" && a[i - 1] === "")).join("\n");
  await raise(title, body);
}

async function freshMode() {
  const title = PREFIX + "league data is out of date";
  if (!existsSync(LEAGUE_FILE)) { console.log("No league data file; nothing to check."); return; }
  const doc = JSON.parse(readFileSync(LEAGUE_FILE, "utf8"));
  const league = doc.league || {};
  const start = Date.parse((league.start_date || "") + "T00:00:00Z");
  const end = Date.parse((league.end_date || "") + "T12:00:00Z") + 36 * 3600000;
  const inSeason = !league.is_finished && !isNaN(start) && !isNaN(end) && NOW >= start - 86400000 && NOW <= end;
  if (!inSeason) {
    console.log("Not in the fantasy season (" + (league.start_date || "?") + " to " + (league.end_date || "?") + "); no freshness check.");
    await clear(title, "The season is over, so this check is off until next season.");
    return;
  }
  // The daily job only saves when something changed, so a quiet day can leave
  // the file older than it looks. A successful run counts as fresh too.
  let updated = Date.parse(doc.updated || "");
  try {
    const runs = await gh("/repos/" + REPO + "/actions/workflows/fetch-yahoo-league.yml/runs?status=success&per_page=1");
    const last = runs && runs.workflow_runs && runs.workflow_runs[0];
    const ran = last ? Date.parse(last.updated_at || last.created_at) : NaN;
    if (!isNaN(ran) && (isNaN(updated) || ran > updated)) {
      console.log("Last successful Yahoo update run: " + etTime(ran) + ".");
      updated = ran;
    }
  } catch (err) {
    console.log("Could not list recent runs; going by the data file. " + String(err.message || err).slice(0, 120));
  }
  const hours = isNaN(updated) ? Infinity : (NOW - updated) / 3600000;
  console.log("League data is " + (isFinite(hours) ? hours.toFixed(1) + " hours" : "of unknown age") + " old.");
  if (hours > STALE_HOURS) {
    await raise(title, [
      "The Yahoo data on the site was last updated " + (isFinite(hours) ? etTime(updated) + " (" + Math.round(hours) + " hours ago)" : "at an unknown time") + ".",
      "During the season it normally updates at least once a day.",
      "",
      "Check the Actions tab: look for a failed or switched-off \"Fetch league data from Yahoo\" run. A failed run usually has its own Site alarm issue with the fix.",
      "",
      "This issue closes by itself once the data is fresh again."
    ].join("\n"));
  } else {
    await clear(title, "Fixed: the league data updated again (" + etTime(updated) + ").");
  }
}

(MODE === "run" ? runMode() : freshMode()).catch(err => {
  console.error("Site alarm check failed: " + String(err && err.stack || err));
  process.exit(1);
});
