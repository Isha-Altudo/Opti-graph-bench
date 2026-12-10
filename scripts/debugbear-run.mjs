import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

// Usage:
//   node scripts/debugbear-run.mjs --dry-run            # validate config and show the plan, no API calls
//   node scripts/debugbear-run.mjs --rounds 5           # run the full matrix 5 times
//
// Options: --rounds (default 5), --poll seconds (default 20), --timeout minutes (default 30),
//          --pages path (default scripts/debugbear-pages.json)

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : def;
};
const hasFlag = (name) => process.argv.includes(`--${name}`);

const rounds = Number(arg("rounds", 5));
const pollSeconds = Number(arg("poll", 20));
const timeoutMinutes = Number(arg("timeout", 30));
const pagesFile = arg("pages", "scripts/debugbear-pages.json");
const dryRun = hasFlag("dry-run");

if (!Number.isInteger(rounds) || rounds < 1) {
  throw new Error("--rounds must be a positive integer");
}
if (!Number.isFinite(pollSeconds) || pollSeconds < 5) {
  throw new Error("--poll must be at least 5 seconds");
}
if (!Number.isFinite(timeoutMinutes) || timeoutMinutes < 1) {
  throw new Error("--timeout must be at least 1 minute");
}

const API = "https://www.debugbear.com/api/v1";
// serverMs: the harness's own timing, read from the Server-Timing header on the document response.
// ttfbMinusServerMs: time to first byte not spent inside the route's Optimizely call
//                    (network round trips, Vercel routing, JSON serialisation).
const METRICS = ["ttfbMs", "downloadMs", "totalMs", "serverMs", "ttfbMinusServerMs"];

const config = JSON.parse(readFileSync(pagesFile, "utf8"));
const allPages = config.pages;

// --device baseline   (or a comma list, e.g. --device baseline,fast-4g) runs only those profiles.
const deviceFilter = arg("device", null);
const pages = deviceFilter
  ? allPages.filter((p) => deviceFilter.split(",").map((d) => d.trim()).includes(p.device))
  : allPages;
if (deviceFilter && pages.length === 0) {
  throw new Error(`--device ${deviceFilter} matched no pages in ${pagesFile}`);
}

const cellKey = (device, approach, query, cache) =>
  `${device} | ${approach} | ${query} | cache-${cache}`;

// Catch mislabeled pages before they cost quota: the name fields must match the URL.
function validatePages(list) {
  const problems = [];
  const ids = new Set();
  for (const p of list) {
    const label = p.name ?? `(unnamed page ${p.id})`;
    for (const field of ["id", "name", "approach", "query", "cache", "device", "url"]) {
      if (!p[field]) problems.push(`${label}: missing ${field}`);
    }
    if (!["direct", "sdk"].includes(p.approach)) problems.push(`${label}: approach must be direct or sdk`);
    if (!["simple", "complex"].includes(p.query)) problems.push(`${label}: query must be simple or complex`);
    if (!["on", "off"].includes(p.cache)) problems.push(`${label}: cache must be on or off`);
    if (p.url) {
      if (!p.url.includes(`/api/bench/${p.approach}?query=${p.query}&`)) {
        problems.push(`${label}: url does not match approach/query`);
      }
      const wantCache = p.cache === "on" ? "cache=true" : "cache=false";
      if (!p.url.includes(wantCache)) problems.push(`${label}: url does not match cache mode (${wantCache})`);
      if (!p.url.includes("payload=1")) problems.push(`${label}: url is missing payload=1`);
    }
    if (ids.has(p.id)) problems.push(`${label}: duplicate page id ${p.id}`);
    ids.add(p.id);
  }
  if (problems.length) {
    throw new Error(`Invalid ${pagesFile}:\n  ${problems.join("\n  ")}`);
  }
}

validatePages(pages);

// Plan: how many cells per profile. A full profile has 8 cells (2 queries x 2 approaches x 2 cache modes).
const devices = [...new Set(pages.map((p) => p.device))];
const cellCount = new Map();
for (const p of pages) {
  const key = cellKey(p.device, p.approach, p.query, p.cache);
  cellCount.set(key, (cellCount.get(key) ?? 0) + 1);
}
console.log(`Config: ${pagesFile} (project ${config.projectId}, location ${config.location})`);
console.log(`Pages: ${pages.length} across ${devices.length} profiles: ${devices.join(", ")}`);
for (const device of devices) {
  const cells = [...cellCount.keys()].filter((k) => k.startsWith(`${device} |`)).length;
  const flag = cells === 8 ? "" : `  <-- expected 8 cells, found ${cells}`;
  console.log(`  ${device}: ${cells} cells${flag}`);
}
const duplicateCells = [...cellCount].filter(([, n]) => n > 1);
if (duplicateCells.length) {
  console.log(`Warning: duplicate cells: ${duplicateCells.map(([k]) => k).join("; ")}`);
}
console.log(`Rounds: ${rounds}`);
console.log(`Tests to run: ${pages.length} pages x ${rounds} rounds = ${pages.length * rounds}`);

if (dryRun) {
  console.log("\nDry run: validation passed, no tests were triggered.");
  process.exit(0);
}

let apiKey;
function getApiKey() {
  if (apiKey) return apiKey;
  const line = readFileSync(".env", "utf8")
    .split(/\r?\n/)
    .find((l) => l.startsWith("DEBUGBEAR_API_KEY="));
  if (!line) throw new Error("DEBUGBEAR_API_KEY is missing from .env");
  apiKey = line.slice("DEBUGBEAR_API_KEY=".length).trim().replace(/^["']|["']$/g, "");
  return apiKey;
}

async function api(path, options = {}) {
  const res = await fetch(`${API}${path}`, {
    ...options,
    headers: {
      "x-api-key": getApiKey(),
      "Content-Type": "application/json",
      ...(options.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`DebugBear ${res.status} on ${path}: ${text.slice(0, 200)}`);
  }
  return JSON.parse(text);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function shuffle(items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

// Read one response header from a DebugBear request. The field layout is not
// documented here, so accept the common shapes: an array of {name, value} or a plain object.
function responseHeader(doc, wanted) {
  const candidates = [doc.responseHeaders, doc.headers?.response, doc.response?.headers];
  for (const h of candidates) {
    if (!h) continue;
    if (Array.isArray(h)) {
      const hit = h.find((x) => String(x.name ?? x.key ?? "").toLowerCase() === wanted);
      if (hit) return hit.value ?? null;
    } else if (typeof h === "object") {
      const key = Object.keys(h).find((k) => k.toLowerCase() === wanted);
      if (key) return h[key];
    }
  }
  return null;
}

// Timings for the main document request, from the DebugBear requests endpoint.
function documentTiming(requests) {
  const doc = requests.find((r) => r.resourceType === "document");
  if (!doc) return null;
  const diff = (end, start) =>
    typeof end === "number" && typeof start === "number" ? end - start : null;
  const ttfbMs = diff(doc.ttfbEnd, doc.ttfbStart);

  // Server-Timing: upstream;dur=123.45  -> the route's own Optimizely call time.
  const serverTiming = responseHeader(doc, "server-timing");
  const serverMatch = serverTiming?.match(/upstream;dur=([\d.]+)/);
  const serverMs = serverMatch ? Number(serverMatch[1]) : null;

  return {
    status: doc.status,
    dnsMs: diff(doc.dnsEnd, doc.dnsStart),
    tcpMs: diff(doc.tcpEnd, doc.tcpStart),
    sslMs: diff(doc.sslEnd, doc.sslStart),
    ttfbMs,
    downloadMs: diff(doc.downloadEnd, doc.downloadStart),
    totalMs: diff(doc.endTime, doc.startTime),
    serverMs,
    ttfbMinusServerMs: typeof ttfbMs === "number" && serverMs !== null ? ttfbMs - serverMs : null,
    serverTiming,
    transferBytes: doc.transferSize,
    resourceBytes: doc.resourceSize,
  };
}

async function triggerRound(roundNumber) {
  const order = shuffle(pages);
  const triggered = [];
  for (const page of order) {
    const res = await api(`/page/${page.id}/analyze`, {
      method: "POST",
      body: "{}",
    });
    triggered.push({
      round: roundNumber,
      orderIndex: triggered.length,
      pageId: page.id,
      name: page.name,
      approach: page.approach,
      query: page.query,
      cache: page.cache,
      device: page.device,
      analysisId: res.analysis.id,
      resultUrl: res.resultUrl,
      triggeredAt: new Date().toISOString(),
    });
  }
  return triggered;
}

async function waitForRound(runs) {
  const deadline = Date.now() + timeoutMinutes * 60_000;
  const pending = new Set(runs.map((r) => r.analysisId));

  while (pending.size > 0 && Date.now() < deadline) {
    await sleep(pollSeconds * 1000);
    for (const id of [...pending]) {
      const analysis = await api(`/analysis/${id}`);
      if (analysis.hasFinished) {
        pending.delete(id);
        const run = runs.find((r) => r.analysisId === id);
        run.finishedAt = new Date().toISOString();
        run.oneLineSummary = analysis.build?.oneLineSummary ?? null;
      }
    }
    console.log(`  waiting: ${pending.size} of ${runs.length} still running`);
  }

  for (const run of runs) {
    if (pending.has(run.analysisId)) {
      run.error = "timed out waiting for result";
      continue;
    }
    const requests = await api(`/analysis/${run.analysisId}/requests`);
    run.timing = documentTiming(requests);
    if (!run.timing) run.error = "no document request in result";
  }
}

const startedAt = new Date().toISOString();
const allRuns = [];

for (let round = 1; round <= rounds; round++) {
  console.log(`\n=== round ${round} of ${rounds}: triggering ${pages.length} pages (${new Date().toISOString()}) ===`);
  const runs = await triggerRound(round);
  await waitForRound(runs);
  allRuns.push(...runs);
}

// The server-side split only exists if the deployed route sends Server-Timing.
const withServerMs = allRuns.filter((r) => typeof r.timing?.serverMs === "number").length;
if (withServerMs === 0) {
  console.log("\nWarning: no run had a Server-Timing upstream value. Is the new route deployed, and is the header in the DebugBear response headers?");
} else if (withServerMs < allRuns.length) {
  console.log(`\nWarning: ${allRuns.length - withServerMs} of ${allRuns.length} runs had no Server-Timing value.`);
}

// Summary: median and p25-p75 per cell (profile x approach x query x cache).
const cells = new Map();
for (const run of allRuns) {
  const key = cellKey(run.device, run.approach, run.query, run.cache);
  if (!cells.has(key)) cells.set(key, []);
  cells.get(key).push(run);
}

const summary = [];
for (const [key, runs] of [...cells].sort()) {
  const ok = runs.filter((r) => r.timing);
  const row = { key, n: ok.length };
  for (const m of METRICS) {
    const values = ok.map((r) => r.timing[m]).filter((v) => typeof v === "number");
    row[m] = values.length
      ? {
          median: +percentile(values, 50).toFixed(1),
          p25: +percentile(values, 25).toFixed(1),
          p75: +percentile(values, 75).toFixed(1),
        }
      : null;
  }
  summary.push(row);
}

// Direct vs SDK per profile, query and cache mode. Positive delta = SDK slower.
const rowByKey = new Map(summary.map((r) => [r.key, r]));
const comparison = [];
for (const device of devices) {
  for (const query of ["simple", "complex"]) {
    for (const cache of ["off", "on"]) {
      const d = rowByKey.get(cellKey(device, "direct", query, cache));
      const s = rowByKey.get(cellKey(device, "sdk", query, cache));
      if (!d || !s) continue;
      const row = { device, query, cache, nDirect: d.n, nSdk: s.n };
      for (const m of METRICS) {
        row[m] =
          d[m] && s[m]
            ? {
                directMedian: d[m].median,
                sdkMedian: s[m].median,
                sdkVsDirectPct: +(((s[m].median - d[m].median) / d[m].median) * 100).toFixed(1),
              }
            : null;
      }
      comparison.push(row);
    }
  }
}

const fmt = (m) => (m ? `${m.median} [${m.p25}-${m.p75}]` : "-");
console.log("\nSummary (ms, median [p25-p75]):");
for (const row of summary) {
  console.log(
    `${row.key}  N=${row.n}  TTFB ${fmt(row.ttfbMs)}  download ${fmt(row.downloadMs)}  total ${fmt(row.totalMs)}`
  );
}

console.log("\nDirect vs SDK (SDK vs direct, % of direct median; positive = SDK slower):");
for (const row of comparison) {
  const pct = (m) => (row[m] ? `${row[m].directMedian} -> ${row[m].sdkMedian} (${row[m].sdkVsDirectPct > 0 ? "+" : ""}${row[m].sdkVsDirectPct}%)` : "-");
  console.log(
    `${row.device} ${row.query} cache-${row.cache}  N=${row.nDirect}/${row.nSdk}  TTFB ${pct("ttfbMs")}  download ${pct("downloadMs")}  total ${pct("totalMs")}`
  );
}

mkdirSync("results/debugbear", { recursive: true });
const file = `results/debugbear/debugbear-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
writeFileSync(
  file,
  JSON.stringify(
    {
      startedAt,
      finishedAt: new Date().toISOString(),
      projectId: config.projectId,
      location: config.location,
      pagesFile,
      pageCount: pages.length,
      rounds,
      pollSeconds,
      timeoutMinutes,
      runs: allRuns,
      summary,
      comparison,
    },
    null,
    2
  )
);

console.log(`\nSaved ${file}`);
