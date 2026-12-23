#!/usr/bin/env node

const fs = require("node:fs");
const path = require("node:path");
const { defaultLocationCities, expectedAirportCount } = require("./locations");
const { primaryRunCycleDate } = require("./watchdog");

const SLOT_PLANS = {
  night: {
    slot: "night",
    reportProfile: "morning",
    dayOffsets: [
      0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13,
      20, 27, 34, 41, 48, 55, 59
    ],
    durations: [2, 3, 5, 7, 14],
    timeout: "6h"
  },
  daytime: {
    slot: "daytime",
    reportProfile: "afternoon",
    dayOffsets: [0, 1, 2, 3, 4, 5, 6, 9, 13, 19],
    durations: [2, 3, 7],
    timeout: "2h"
  }
};

function addDaysIso(baseIsoDate, daysToAdd) {
  const date = new Date(`${baseIsoDate}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + daysToAdd);
  return date.toISOString().slice(0, 10);
}

function warsawTomorrowIso(nowMs) {
  const localDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Warsaw",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date(nowMs));
  return addDaysIso(localDate, 1);
}

function buildOvhSlotPlan(slot, options = {}) {
  const spec = SLOT_PLANS[slot];
  if (!spec) {
    throw new Error(`Unknown OVH slot: ${slot}. Expected "night" or "daytime".`);
  }
  const nowMs = options.now != null ? Date.parse(options.now) : Date.now();
  if (!Number.isFinite(nowMs)) {
    throw new Error(`Invalid timestamp: ${options.now}`);
  }
  const firstDate = slot === "night"
    ? primaryRunCycleDate(nowMs)
    : warsawTomorrowIso(nowMs);
  const startDates = options.startDates?.length
    ? [...options.startDates]
    : spec.dayOffsets.map((offset) => addDaysIso(firstDate, offset));
  const durations = options.durations?.length
    ? [...options.durations]
    : [...spec.durations];
  const locations = options.locations?.length
    ? [...options.locations]
    : defaultLocationCities();
  const sortOrders = ["price_insurance"];
  const expectedScenarioCount = startDates.length * durations.length;
  const expectedCheckCount = expectedScenarioCount * expectedAirportCount(locations) * sortOrders.length;

  return {
    slot: spec.slot,
    reportProfile: spec.reportProfile,
    firstDate,
    startDates,
    durations,
    locations,
    sortOrders,
    speedMode: "fast",
    locationConcurrency: 1,
    requestDelayMs: Number.isInteger(options.requestDelayMs) && options.requestDelayMs >= 0
      ? options.requestDelayMs
      : 2000,
    maxAdditionalResultPages: 4,
    userAgent: options.userAgent || "MMCarsRental-PriceMonitor/1.0",
    timeout: spec.timeout,
    expectedScenarioCount,
    expectedCheckCount
  };
}

function buildOvhReportMetadata(payload, { runId, reportProfile, runAttempt = 1, event = "ovh_timer" }) {
  return {
    run_id: String(runId),
    run_attempt: Number(runAttempt) || 1,
    event: String(event || "ovh_timer"),
    report_profile: String(reportProfile),
    execution_started_at: payload.execution_started_at || "",
    generated_at: payload.generated_at || "",
    run_status: payload.run_status || "",
    access_denied: payload.access_denied === true,
    completed_scenario_count: Number(payload.completed_scenario_count || 0),
    expected_scenario_count: Number(payload.expected_scenario_count || 0),
    successful_check_count: Number(payload.successful_check_count || 0),
    failed_check_count: Number(payload.failed_check_count || 0),
    missing_check_count: Number(payload.missing_check_count || 0),
    expected_check_count: Number(payload.expected_check_count || 0)
  };
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--write-meta") {
    const [, inputJson, outputMeta, reportProfile, runId] = args;
    if (!inputJson || !outputMeta || !reportProfile || !runId) {
      throw new Error("Usage: node src/rentcars/ovhPlan.js --write-meta INPUT_JSON OUTPUT_META PROFILE RUN_ID");
    }
    const payload = JSON.parse(fs.readFileSync(inputJson, "utf8"));
    const metadata = buildOvhReportMetadata(payload, { runId, reportProfile });
    fs.mkdirSync(path.dirname(path.resolve(outputMeta)), { recursive: true });
    fs.writeFileSync(outputMeta, `${JSON.stringify(metadata, null, 2)}\n`);
    return;
  }

  let slot = "";
  let printShell = false;
  let now;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--slot") {
      slot = args[++index] || "";
    } else if (args[index] === "--shell") {
      printShell = true;
    } else if (args[index] === "--now") {
      now = args[++index];
    }
  }
  const plan = buildOvhSlotPlan(slot, { now });
  if (printShell) {
    const lines = [
      `REPORT_PROFILE=${shellQuote(plan.reportProfile)}`,
      `START_DATES=${shellQuote(plan.startDates.join(","))}`,
      `DURATIONS=${shellQuote(plan.durations.join(","))}`,
      `LOCATIONS=${shellQuote(plan.locations.join(","))}`,
      `SORT_ORDERS=${shellQuote(plan.sortOrders.join(","))}`,
      `SPEED_MODE=${shellQuote(plan.speedMode)}`,
      `LOCATION_CONCURRENCY=${shellQuote(plan.locationConcurrency)}`,
      `REQUEST_DELAY_MS=${shellQuote(plan.requestDelayMs)}`,
      `MAX_ADDITIONAL_RESULT_PAGES=${shellQuote(plan.maxAdditionalResultPages)}`,
      `USER_AGENT=${shellQuote(plan.userAgent)}`,
      `RUN_TIMEOUT=${shellQuote(plan.timeout)}`,
      `EXPECTED_SCENARIOS=${shellQuote(plan.expectedScenarioCount)}`,
      `EXPECTED_CHECKS=${shellQuote(plan.expectedCheckCount)}`
    ];
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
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
  SLOT_PLANS,
  buildOvhReportMetadata,
  buildOvhSlotPlan
};
