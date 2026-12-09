import { mkdirSync, writeFileSync } from "node:fs";
import { chromium } from "playwright";

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : def;
};

const base = arg("base", "http://localhost:3000");
const runs = Number(arg("runs", 40));
const warmup = Number(arg("warmup", 3));
const rounds = Number(arg("rounds", 3));
const cache = arg("cache", "false");
// payload=true downloads and parses the full query result (the real visitor cost).
// payload=false downloads only the small Sprint 1 summary.
const payload = arg("payload", "true");
const profile = arg("profile", "slow-4g");
const cpuRate = Number(arg("cpu", 4));

const paths = ["direct", "sdk"];
const queries = ["simple", "complex"];

// Common DevTools network presets (throughput in bytes/sec)
const NETWORK_PROFILES = {
  // Matches the DebugBear baseline device (100 Mbps, 2 ms RTT, 1x CPU)
  baseline: {
    offline: false,
    latency: 2, // ms
    downloadThroughput: (100 * 1024 * 1024) / 8, // 100 Mbps
    uploadThroughput: (100 * 1024 * 1024) / 8,
  },
  none: {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  },
  "fast-4g": {
    offline: false,
    latency: 40, // ms
    downloadThroughput: (9 * 1024 * 1024) / 8, // 9 Mbps
    uploadThroughput: (1.5 * 1024 * 1024) / 8, // 1.5 Mbps
  },
  "slow-4g": {
    offline: false,
    latency: 150, // ms
    downloadThroughput: (1.6 * 1024 * 1024) / 8, // 1.6 Mbps
    uploadThroughput: (750 * 1024) / 8, // 750 Kbps
  },
  "slow-3g": {
    offline: false,
    latency: 400, // ms
    downloadThroughput: (400 * 1024) / 8, // 400 Kbps
    uploadThroughput: (400 * 1024) / 8,
  },
};

if (
  !Number.isInteger(runs) || runs < 1 ||
  !Number.isInteger(warmup) || warmup < 0 ||
  !Number.isInteger(rounds) || rounds < 1 ||
  !Number.isFinite(cpuRate) || cpuRate < 1
) {
  throw new Error("Invalid benchmark configuration");
}

if (cache !== "true" && cache !== "false") {
  throw new Error(`Invalid --cache "${cache}" (use true or false)`);
}

if (payload !== "true" && payload !== "false") {
  throw new Error(`Invalid --payload "${payload}" (use true or false)`);
}

if (!(profile in NETWORK_PROFILES)) {
  throw new Error(
    `Invalid --profile "${profile}" (use ${Object.keys(NETWORK_PROFILES).join(", ")})`
  );
}

const sleep = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[
    Math.min(
      sorted.length - 1,
      Math.ceil((p / 100) * sorted.length) - 1
    )
  ];
}

function stats(values) {
  if (!values.length) return null;

  return {
    min: Math.min(...values),
    median: percentile(values, 50),
    p95: percentile(values, 95),
    max: Math.max(...values),
    mean: values.reduce((a, b) => a + b, 0) / values.length,
  };
}

const browser = await chromium.launch({ headless: true });

try {
  const context = await browser.newContext();
  const page = await context.newPage();

  // Attach CDP session (Chromium only) for DevTools-equivalent throttling
  const cdp = await context.newCDPSession(page);

  await cdp.send("Network.enable");
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  await cdp.send("Network.emulateNetworkConditions", NETWORK_PROFILES[profile]);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpuRate });

  // Navigate to the app origin so relative fetch() calls run inside the throttled browser
  await page.goto(base, { waitUntil: "networkidle" });

  async function once(path, query) {
    return page.evaluate(
      async ({ path, query, cache, payload }) => {
        const url = `/api/bench/${path}?query=${query}&cache=${cache}&payload=${payload ? 1 : 0}`;
        const absUrl = new URL(url, location.href).href;

        // Download: network time for the response body (throttled by CDP)
        const start = performance.now();
        const res = await fetch(url, { cache: "no-store" });
        const text = await res.text();
        const download = performance.now() - start;

        // Compressed bytes on the wire for this response
        const entry = performance.getEntriesByName(absUrl, "resource").at(-1);
        performance.clearResourceTimings();

        if (!res.ok) {
          let message = `HTTP ${res.status}`;
          try {
            message = JSON.parse(text).error ?? message;
          } catch {
            // non-JSON error page; keep the HTTP status message
          }
          throw new Error(message);
        }

        // Parse: JSON.parse cost in the browser (CPU throttled by CDP)
        const parseStart = performance.now();
        const body = JSON.parse(text);
        const parse = performance.now() - parseStart;

        // Guard: an old deployment ignores payload=1 and would silently return the summary
        if (payload && body.data === undefined) {
          throw new Error("Route ignored payload=1; deploy the payload change first");
        }

        return {
          upstream: body.ms,
          download,
          parse,
          total: download + parse,
          bytes: body.bytes,
          transferBytes: entry?.transferSize ?? null,
        };
      },
      { path, query, cache, payload: payload === "true" }
    );
  }

  const results = [];

  for (const query of queries) {
    const samples = {
      direct: [],
      sdk: [],
    };

    const errors = {
      direct: [],
      sdk: [],
    };

    // Warm up both implementations
    for (let i = 0; i < warmup; i++) {
      for (const path of paths) {
        try {
          await once(path, query);
        } catch (e) {
          errors[path].push(e.message);
        }
      }
    }

    // Multiple benchmark rounds
    for (let round = 0; round < rounds; round++) {
      // Alternate which implementation runs first
      const order =
        round % 2 === 0
          ? ["direct", "sdk"]
          : ["sdk", "direct"];

      for (let i = 0; i < runs; i++) {
        // Alternate request order within each round
        const iterationOrder =
          i % 2 === 0 ? order : [...order].reverse();

        for (const path of iterationOrder) {
          try {
            const result = await once(path, query);
            samples[path].push(result);
          } catch (e) {
            errors[path].push(e.message);
          }
        }

        // Small pause between iterations
        await sleep(50);
      }
    }

    for (const path of paths) {
      const entries = samples[path];

      results.push({
        path,
        query,
        expectedRuns: runs * rounds,
        successfulRuns: entries.length,
        failedRuns: errors[path].length,

        bytes: entries.length
          ? entries[0].bytes
          : null,

        bytesConsistent: entries.every(
          (r) => r.bytes === entries[0]?.bytes
        ),

        upstreamMs: stats(
          entries.map((r) => r.upstream)
        ),

        totalMs: stats(
          entries.map((r) => r.total)
        ),

        downloadMs: stats(
          entries.map((r) => r.download)
        ),

        parseMs: stats(
          entries.map((r) => r.parse)
        ),

        transferBytes: entries.length
          ? entries[0].transferBytes
          : null,

        errors: errors[path],
      });
    }
  }

  console.table(
    results.map((r) => ({
      path: r.path,
      query: r.query,
      success: r.successfulRuns,
      failed: r.failedRuns,
      bytes: r.bytes,
      upstreamMedian: r.upstreamMs?.median.toFixed(2),
      downloadMedian: r.downloadMs?.median.toFixed(2),
      parseMedian: r.parseMs?.median.toFixed(2),
      totalMedian: r.totalMs?.median.toFixed(2),
      totalP95: r.totalMs?.p95.toFixed(2),
      totalMean: r.totalMs?.mean.toFixed(2),
    }))
  );

  mkdirSync("results", { recursive: true });

  const cacheLabel = cache === "true" ? "with-cache" : "without-cache";
  const file =
    `results/${cacheLabel}-browser-bench-${profile}-cpu${cpuRate}x-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;

  writeFileSync(
    file,
    JSON.stringify(
      {
        base,
        cache: cache === "true",
        payload: payload === "true",
        profile,
        networkProfile: NETWORK_PROFILES[profile],
        cpuRate,
        runs,
        warmup,
        rounds,
        results,
      },
      null,
      2
    )
  );

  console.log(`Saved ${file}`);
} finally {
  await browser.close();
}
