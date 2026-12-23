#!/usr/bin/env node

const fs = require("fs");
const path = require("path");
const { normalizeWhitespace, uniqueStrings, writeTextFile } = require("./utils");

function parseCsv(value) {
  if (value == null || value === "") {
    return [];
  }
  return uniqueStrings(String(value).split(","));
}

function toPositiveInteger(value) {
  const numeric = Number(value);
  return Number.isInteger(numeric) && numeric > 0 ? numeric : null;
}

function parseMergeArgs(argv) {
  const args = {
    inputDir: "downloaded-parts",
    outputJson: path.join("output", "rentcars-results-latest.json"),
    expectedScenarioCount: null,
    expectedCheckCount: null,
    startedAt: "",
    baseUrl: "",
    locations: [],
    sortOrders: [],
    help: false
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const readValue = (name) => {
      if (token.startsWith(`${name}=`)) {
        return token.slice(name.length + 1);
      }
      const nextValue = argv[index + 1];
      if (!nextValue || nextValue.startsWith("--")) {
        throw new Error(`Missing value for argument: ${name}`);
      }
      index += 1;
      return nextValue;
    };

    if (token === "--help" || token === "-h") {
      args.help = true;
    } else if (token === "--input-dir" || token.startsWith("--input-dir=")) {
      args.inputDir = readValue("--input-dir");
    } else if (token === "--output-json" || token.startsWith("--output-json=")) {
      args.outputJson = readValue("--output-json");
    } else if (token === "--expected-scenario-count" || token.startsWith("--expected-scenario-count=")) {
      args.expectedScenarioCount = toPositiveInteger(readValue("--expected-scenario-count"));
    } else if (token === "--expected-check-count" || token.startsWith("--expected-check-count=")) {
      args.expectedCheckCount = toPositiveInteger(readValue("--expected-check-count"));
    } else if (token === "--started-at" || token.startsWith("--started-at=")) {
      args.startedAt = readValue("--started-at");
    } else if (token === "--base-url" || token.startsWith("--base-url=")) {
      args.baseUrl = readValue("--base-url");
    } else if (token === "--locations" || token.startsWith("--locations=")) {
      args.locations = parseCsv(readValue("--locations"));
    } else if (token === "--sort-orders" || token.startsWith("--sort-orders=")) {
      args.sortOrders = parseCsv(readValue("--sort-orders"));
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }

  return args;
}

function findJsonFiles(inputDir) {
  const root = path.resolve(inputDir);
  if (!fs.existsSync(root)) {
    return [];
  }

  const results = [];
  const visit = (targetPath) => {
    const stat = fs.statSync(targetPath);
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(targetPath).sort()) {
        visit(path.join(targetPath, child));
      }
      return;
    }

    if (stat.isFile() && targetPath.toLowerCase().endsWith(".json")) {
      results.push(targetPath);
    }
  };

  visit(root);
  return results;
}

function readJsonPayloads(inputDir) {
  return findJsonFiles(inputDir).map((filePath) => ({
    file: filePath,
    payload: JSON.parse(fs.readFileSync(filePath, "utf8"))
  }));
}

function scenarioKey(scenario) {
  const explicit = normalizeWhitespace(scenario?.scenario_id);
  if (explicit) {
    return explicit.toLowerCase();
  }
  return [
    normalizeWhitespace(scenario?.start_date || scenario?.start_day_label || scenario?.pickup_date),
    normalizeWhitespace(scenario?.rental_days)
  ].join("|").toLowerCase();
}

function scenarioScore(scenario) {
  const results = Array.isArray(scenario?.results) ? scenario.results.length : 0;
  const locations = scenario?.top_3_by_location && typeof scenario.top_3_by_location === "object"
    ? Object.keys(scenario.top_3_by_location).length
    : 0;
  const errors = Array.isArray(scenario?.errors) ? scenario.errors.length : 0;
  return results + locations - errors;
}

function targetKey(value) {
  const location = normalizeWhitespace(value?.pickup_location || value?.location).toLowerCase();
  const sortOrder = normalizeWhitespace(value?.sort_order || "suggested").toLowerCase();
  return location ? `${location}|${sortOrder}` : "";
}

function offerKey(offer) {
  return [
    targetKey(offer),
    normalizeWhitespace(offer?.provider_name).toLowerCase(),
    normalizeWhitespace(offer?.transmission || "unknown").toLowerCase()
  ].join("|");
}

function rankOffersByProvider(offers) {
  const providers = new Map();
  for (const offer of offers) {
    const provider = normalizeWhitespace(offer?.provider_name).toLowerCase();
    if (!provider || !Number.isFinite(Number(offer?.total_price))) {
      continue;
    }
    const existing = providers.get(provider);
    if (!existing || Number(offer.total_price) < Number(existing.total_price)) {
      providers.set(provider, offer);
    }
  }
  return [...providers.values()].sort((left, right) => Number(left.total_price) - Number(right.total_price));
}

function rebuildScenarioRankings(results, sortOrders) {
  const byLocation = new Map();
  for (const result of results) {
    const location = normalizeWhitespace(result?.pickup_location || result?.location);
    if (!location) {
      continue;
    }
    if (!byLocation.has(location)) {
      byLocation.set(location, []);
    }
    byLocation.get(location).push(result);
  }

  const top3ByLocation = {};
  const cheapestByLocation = {};
  const top3PlusMmByLocation = {};
  for (const [location, locationResults] of byLocation) {
    const rankedLocationResults = [...locationResults]
      .filter((offer) => Number.isFinite(Number(offer?.total_price)))
      .sort((left, right) => Number(left.total_price) - Number(right.total_price));
    top3ByLocation[location] = {};
    for (const sortOrder of sortOrders) {
      top3ByLocation[location][sortOrder] = rankOffersByProvider(
        rankedLocationResults.filter((offer) => (offer.sort_order || "suggested") === sortOrder)
      ).slice(0, 3);
    }
    cheapestByLocation[location] = rankedLocationResults[0] || null;
    top3PlusMmByLocation[location] = {
      top_3_by_sort: top3ByLocation[location],
      mm_cars_rental: rankedLocationResults.find((offer) => (
        normalizeWhitespace(offer?.provider_name).toLowerCase().includes("mm cars rental")
      )) || null
    };
  }

  return { top3ByLocation, cheapestByLocation, top3PlusMmByLocation };
}

function mergeScenarioAttempts(left, right) {
  const attempts = [left, right];
  const base = scenarioScore(right) >= scenarioScore(left) ? right : left;
  const expectedTargets = new Map();
  const successfulTargets = new Set();
  const errors = new Map();
  const offers = new Map();
  const latestSuccessfulAttemptByTarget = new Map();

  const isTargetSuccessful = (target, attemptErrors, key) => {
    if (target?.status === "skipped" || target?.status === "failed") {
      return false;
    }
    if (target?.status === "ok") {
      return true;
    }
    return !attemptErrors.has(key);
  };

  attempts.forEach((attempt, attemptIndex) => {
    const attemptErrors = new Set((Array.isArray(attempt?.errors) ? attempt.errors : [])
      .map(targetKey)
      .filter(Boolean));
    for (const target of Array.isArray(attempt?.expected_targets) ? attempt.expected_targets : []) {
      const key = targetKey(target);
      if (key && isTargetSuccessful(target, attemptErrors, key)) {
        latestSuccessfulAttemptByTarget.set(key, attemptIndex);
      }
    }
    for (const offer of Array.isArray(attempt?.results) ? attempt.results : []) {
      const key = targetKey(offer);
      if (key) {
        latestSuccessfulAttemptByTarget.set(key, attemptIndex);
      }
    }
  });

  attempts.forEach((attempt, attemptIndex) => {
    const attemptErrors = new Set((Array.isArray(attempt?.errors) ? attempt.errors : [])
      .map(targetKey)
      .filter(Boolean));
    for (const target of Array.isArray(attempt?.expected_targets) ? attempt.expected_targets : []) {
      const key = targetKey(target);
      if (!key) {
        continue;
      }
      const successfulAttemptIndex = latestSuccessfulAttemptByTarget.get(key);
      if (successfulAttemptIndex === attemptIndex || successfulAttemptIndex === undefined) {
        expectedTargets.set(key, target);
      }
      if (isTargetSuccessful(target, attemptErrors, key)) {
        successfulTargets.add(key);
      }
    }
    for (const error of Array.isArray(attempt?.errors) ? attempt.errors : []) {
      errors.set(targetKey(error) || normalizeWhitespace(error?.error), error);
    }
    const attemptOffers = new Map();
    for (const offer of Array.isArray(attempt?.results) ? attempt.results : []) {
      const key = offerKey(offer);
      const existing = attemptOffers.get(key);
      if (!existing || Number(offer.total_price) < Number(existing.total_price)) {
        attemptOffers.set(key, offer);
      }
      const keyForTarget = targetKey(offer);
      if (keyForTarget) {
        successfulTargets.add(keyForTarget);
      }
    }
    for (const [key, offer] of attemptOffers) {
      const target = targetKey(offer);
      if (latestSuccessfulAttemptByTarget.get(target) === attemptIndex) {
        offers.set(key, offer);
      }
    }
  });

  const mergedErrors = [...errors.entries()]
    .filter(([key]) => !successfulTargets.has(key))
    .map(([, error]) => error);
  const mergedResults = [...offers.values()].sort(
    (leftOffer, rightOffer) => Number(leftOffer.total_price) - Number(rightOffer.total_price)
  );
  const mergedExpectedTargets = [...expectedTargets.values()];
  const expectedCheckCount = Math.max(
    Number(left?.expected_check_count || 0),
    Number(right?.expected_check_count || 0),
    mergedExpectedTargets.length
  );
  const successfulCheckCount = mergedExpectedTargets.length
    ? successfulTargets.size
    : Math.max(
      successfulCheckCountForScenario(left),
      successfulCheckCountForScenario(right),
      successfulTargets.size
    );
  const sortOrders = [...new Set([
    ...(Array.isArray(base?.sort_orders) ? base.sort_orders.map((entry) => entry?.order || entry) : []),
    ...mergedResults.map((offer) => offer?.sort_order || "suggested")
  ].filter(Boolean))];
  const rankings = rebuildScenarioRankings(mergedResults, sortOrders);

  const completedCheckCount = successfulCheckCount + mergedErrors.length;
  const missingCheckCount = Math.max(0, expectedCheckCount - completedCheckCount);
  const mergedRunStatus = missingCheckCount > 0
    ? "partial"
    : mergedErrors.length
      ? "complete_with_errors"
      : "complete";

  return {
    ...base,
    expected_locations: [...new Set(mergedExpectedTargets.map((target) => target.location).filter(Boolean))].sort(),
    expected_targets: mergedExpectedTargets,
    expected_check_count: expectedCheckCount,
    completed_check_count: completedCheckCount,
    successful_check_count: successfulCheckCount,
    failed_check_count: mergedErrors.length,
    missing_check_count: missingCheckCount,
    run_status: mergedRunStatus,
    results: mergedResults,
    errors: mergedErrors,
    cheapest_by_location: rankings.cheapestByLocation,
    cheapest_overall: mergedResults[0] || null,
    top_3_by_location: rankings.top3ByLocation,
    top_3_plus_mm_by_location: rankings.top3PlusMmByLocation
  };
}

function successfulCheckCountForScenario(scenario) {
  const explicit = Number(scenario?.successful_check_count);
  if (Number.isFinite(explicit) && explicit >= 0) {
    return explicit;
  }

  const successfulTargets = new Set();
  for (const result of Array.isArray(scenario?.results) ? scenario.results : []) {
    const location = normalizeWhitespace(result?.pickup_location || result?.location).toLowerCase();
    const sortOrder = normalizeWhitespace(result?.sort_order || "suggested").toLowerCase();
    if (location) {
      successfulTargets.add(`${location}|${sortOrder}`);
    }
  }
  return successfulTargets.size;
}

function sortScenarios(left, right) {
  const leftDate = normalizeWhitespace(left?.start_date || left?.start_day_label || left?.pickup_date);
  const rightDate = normalizeWhitespace(right?.start_date || right?.start_day_label || right?.pickup_date);
  const dateCompare = leftDate.localeCompare(rightDate);
  if (dateCompare !== 0) {
    return dateCompare;
  }
  return Number(left?.rental_days || 0) - Number(right?.rental_days || 0);
}

function earliestIso(values) {
  const dates = values
    .map((value) => new Date(value))
    .filter((date) => Number.isFinite(date.getTime()))
    .sort((left, right) => left.getTime() - right.getTime());
  return dates[0] ? dates[0].toISOString() : "";
}

/** The merge reads artifacts of every workflow attempt; only the newest one tells whether access is denied now. */
function isAccessDeniedInLatestAttempt(entries, runAttempt) {
  const attemptOf = (entry) => Number(/-attempt-(\d+)/.exec(entry.file || "")?.[1] || 0);
  const latest = toPositiveInteger(runAttempt) || Math.max(...entries.map(attemptOf));
  return entries.some((entry) => attemptOf(entry) === latest && entry.payload?.access_denied === true);
}

function mergePayloads(entries, options = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error("No RentCars JSON payloads found to merge.");
  }

  const normalizedEntries = entries.map((entry) => (
    entry && entry.payload ? entry : { file: "", payload: entry }
  ));
  const payloads = normalizedEntries.map((entry) => entry.payload).filter(Boolean);
  if (!payloads.length) {
    throw new Error("No valid RentCars JSON payloads found to merge.");
  }

  const firstPayload = payloads[0];
  const scenarioMap = new Map();

  for (const payload of payloads) {
    const scenarios = Array.isArray(payload.scenarios) ? payload.scenarios : [payload];
    for (const scenario of scenarios) {
      const key = scenarioKey(scenario);
      if (!key) {
        continue;
      }
      const existing = scenarioMap.get(key);
      if (!existing) {
        scenarioMap.set(key, scenario);
      } else {
        scenarioMap.set(key, mergeScenarioAttempts(existing, scenario));
      }
    }
  }

  const scenarios = [...scenarioMap.values()].sort(sortScenarios);
  const expectedFromParts = payloads.reduce((sum, payload) => {
    const expected = toPositiveInteger(payload.expected_scenario_count);
    return sum + (expected || 0);
  }, 0);
  const expectedScenarioCount = toPositiveInteger(options.expectedScenarioCount)
    || expectedFromParts
    || scenarios.length;
  const expectedChecksFromParts = payloads.reduce((sum, payload) => {
    const expected = toPositiveInteger(payload.expected_check_count);
    return sum + (expected || 0);
  }, 0);
  const expectedCheckCount = toPositiveInteger(options.expectedCheckCount)
    || expectedChecksFromParts
    || scenarios.reduce((sum, scenario) => sum + Number(scenario.expected_check_count || 0), 0);
  const successfulCheckCount = scenarios.reduce(
    (sum, scenario) => sum + successfulCheckCountForScenario(scenario),
    0
  );
  const failedCheckCount = scenarios.reduce(
    (sum, scenario) => sum + Number(scenario.failed_check_count ?? scenario.errors?.length ?? 0),
    0
  );
  const completedCheckCount = successfulCheckCount + failedCheckCount;
  const isPartial = scenarios.length < expectedScenarioCount || completedCheckCount < expectedCheckCount;
  const runStatus = isPartial
    ? "partial"
    : failedCheckCount > 0
      ? "complete_with_errors"
      : "complete";
  const startedAt = options.startedAt
    || earliestIso(payloads.map((payload) => payload.execution_started_at))
    || new Date().toISOString();
  const generatedAt = options.generatedAt || new Date().toISOString();
  const startedAtMs = new Date(startedAt).getTime();
  const executionDurationMs = Number.isFinite(startedAtMs)
    ? Math.max(0, new Date(generatedAt).getTime() - startedAtMs)
    : payloads.reduce((sum, payload) => sum + (Number(payload.execution_duration_ms) || 0), 0);

  return {
    generated_at: generatedAt,
    scraper: "rentcars",
    source_url: normalizeWhitespace(options.baseUrl) || firstPayload.source_url || "https://rentcars.pl",
    time_zone: firstPayload.time_zone || "Europe/Warsaw",
    locations: options.locations?.length ? options.locations : firstPayload.locations || [],
    sort_orders: options.sortOrders?.length ? options.sortOrders : firstPayload.sort_orders || ["price_insurance"],
    scenario_count: scenarios.length,
    expected_scenario_count: expectedScenarioCount,
    completed_scenario_count: scenarios.length,
    expected_check_count: expectedCheckCount,
    completed_check_count: completedCheckCount,
    successful_check_count: successfulCheckCount,
    failed_check_count: failedCheckCount,
    missing_check_count: Math.max(0, expectedCheckCount - completedCheckCount),
    run_status: runStatus,
    has_errors: failedCheckCount > 0,
    is_partial: isPartial,
    access_denied: isAccessDeniedInLatestAttempt(normalizedEntries, options.runAttempt),
    execution_duration_ms: executionDurationMs,
    execution_started_at: startedAt,
    chunk_count: payloads.length,
    chunks: normalizedEntries.map((entry) => ({
      file: entry.file ? path.basename(entry.file) : "",
      scenario_count: Number(entry.payload?.scenario_count ?? entry.payload?.scenarios?.length ?? 0),
      expected_scenario_count: Number(entry.payload?.expected_scenario_count ?? entry.payload?.scenarios?.length ?? 0),
      completed_scenario_count: Number(entry.payload?.completed_scenario_count ?? entry.payload?.scenarios?.length ?? 0),
      expected_check_count: Number(entry.payload?.expected_check_count || 0),
      successful_check_count: Number(entry.payload?.successful_check_count || 0),
      failed_check_count: Number(entry.payload?.failed_check_count || 0),
      run_status: entry.payload?.run_status || "",
      is_partial: Boolean(entry.payload?.is_partial),
      generated_at: entry.payload?.generated_at || ""
    })),
    scenarios
  };
}

function printHelp() {
  process.stdout.write(`Usage: node src/rentcars/mergeResults.js --input-dir downloaded-parts --output-json output/rentcars-results-latest.json

Options:
  --expected-scenario-count N
  --expected-check-count N
  --started-at ISO_DATE
  --base-url URL
  --locations CSV
  --sort-orders CSV
`);
}

function main() {
  const args = parseMergeArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const entries = readJsonPayloads(args.inputDir);
  const payload = mergePayloads(entries, { ...args, runAttempt: process.env.GITHUB_RUN_ATTEMPT });
  const targetPath = path.resolve(args.outputJson);
  writeTextFile(targetPath, `${JSON.stringify(payload, null, 2)}\n`);
  console.log(`Merged ${payload.completed_scenario_count}/${payload.expected_scenario_count} RentCars scenarios from ${payload.chunk_count} chunk file(s) into ${targetPath}`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

module.exports = {
  findJsonFiles,
  mergePayloads,
  parseMergeArgs,
  readJsonPayloads
};
