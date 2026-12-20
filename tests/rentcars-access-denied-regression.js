const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawnSync, spawn } = require("node:child_process");
const { chromium } = require("playwright");
const { yaml } = require("../node_modules/playwright-core/lib/utilsBundle");
const { RentCarsScraper } = require("../src/rentcars/scraper");
const { mergePayloads } = require("../src/rentcars/mergeResults");
const { buildDailyNotification } = require("../src/rentcars/dailyNotification");
const { classifyDailyRuns, decideCompletedRunRecovery, enrichRunJobEvidence } = require("../src/rentcars/watchdog");

const ROOT = path.resolve(__dirname, "..");

function response(status) {
  return { status: () => status };
}

function scraperWithStatuses(statuses) {
  const visited = [];
  let onResponse = () => {};
  const mainFrame = {};
  const page = {
    mainFrame: () => mainFrame,
    goto: async (url) => { visited.push(url); return response(statuses[visited.length - 1] ?? 200); },
    setDefaultTimeout() {}, setDefaultNavigationTimeout() {}, on(_event, handler) { onResponse = handler; }, url: () => visited.at(-1)
  };
  const scraper = new RentCarsScraper({ baseUrl: "https://rentcars.pl", speedMode: "fast", timeoutMs: 1000,
    transmission: "any", pickupDate: "2027-01-12", dropoffDate: "2027-01-15", pickupTime: "10:00", dropoffTime: "10:00" });
  const calls = { form: 0, waits: 0 };
  scraper.configureContext = async () => {};
  scraper.acceptCookies = async () => {};
  scraper.dismissObstructiveOverlays = async () => {};
  scraper.captureFailureArtifacts = async () => {};
  scraper.fillSearchForm = async () => { calls.form++; };
  scraper.submitSearch = async () => {};
  scraper.waitForResults = async () => { calls.waits++; };
  scraper.waitForCollectorOffers = async () => {};
  scraper.collectOffersFromCurrentPage = async () => [{ provider: "A", totalPrice: 200, currency: "PLN",
    priceMode: "insurance", priceVerified: true, transmission: "automatic" }];
  scraper.loadAdditionalResultPages = async () => ({ mmCoverageComplete: true, rankingCoverageComplete: true });
  const browser = { newContext: async () => ({ newPage: async () => page, close: async () => {} }) };
  const emitNavigation = (status) => onResponse({ status: () => status, frame: () => mainFrame,
    request: () => ({ isNavigationRequest: () => true }), url: () => "", headers: () => ({}) });
  return { scraper, browser, visited, calls, emitNavigation };
}

const target = { requestedLocation: "Krakow", location: "Kraków, Lotnisko-Balice", value: "2",
  sortOrder: "price_insurance", priceMode: "insurance" };

test("a missing direct search page goes straight to the form without waiting for results on it", async () => {
  const fixture = scraperWithStatuses([404, 200]);
  const outcome = await fixture.scraper.runSingleLocation(fixture.browser, target);
  assert.equal(outcome.ok, true);
  assert.equal(fixture.calls.form, 1);
  assert.equal(fixture.calls.waits, 1);
});

for (const status of [403, 429]) {
  test(`HTTP ${status} ends the check after one request`, async () => {
    const fixture = scraperWithStatuses([status]);
    const outcome = await fixture.scraper.runSingleLocation(fixture.browser, target);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.error.accessDenied, true);
    assert.match(outcome.error.message, new RegExp(`HTTP ${status}`));
    assert.equal(fixture.visited.length, 1);
    assert.equal(fixture.calls.form, 0);
  });
}

async function runWithOutcomes(t, outcomeFor) {
  t.mock.method(chromium, "launch", async () => ({ close: async () => {} }));
  t.mock.method(console, "log", () => {});
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rentcars-denied-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const scraper = new RentCarsScraper({ artifactsDir: directory, locationConcurrency: 1, sortOrders: ["price_insurance"] });
  scraper.resolveLocationSearchTargets = async () => [{ location: "A", value: "1" }, { location: "B", value: "2" }];
  const calls = { A: 0, B: 0 };
  scraper.runSingleLocation = async (_browser, { location }) => outcomeFor(location, ++calls[location]);
  return { result: await scraper.run(), calls };
}

const denied = () => ({ ok: false, error: Object.assign(new Error("RentCars.pl denied access (HTTP 403)."), { accessDenied: true }) });
const success = () => {
  const offer = { provider: "A", totalPrice: 100, currency: "PLN" };
  return { ok: true, results: [offer], cheapest: offer, mmCoverageComplete: true, rankingCoverageComplete: true };
};

test("a fully denied scenario is not retried, a single denial next to successes is", async (t) => {
  const blocked = await runWithOutcomes(t, denied);
  assert.deepEqual(blocked.calls, { A: 1, B: 1 });
  assert.equal(blocked.result.accessDenied, true);
  t.mock.restoreAll();
  const transient = await runWithOutcomes(t, (location, call) => location === "B" && call === 1 ? denied() : success());
  assert.deepEqual(transient.calls, { A: 1, B: 2 });
  assert.equal(transient.result.accessDenied, false);
  assert.equal(transient.result.successfulCheckCount, 2);
});

const timeout = () => ({ ok: false, error: new Error("page.goto: Timeout 30000ms exceeded.") });

test("a refusal next to timeouts still retries, and a refusal of every retry stops the run", async (t) => {
  const recovered = await runWithOutcomes(t, (location, call) => call > 1 ? success() : location === "A" ? denied() : timeout());
  assert.deepEqual(recovered.calls, { A: 2, B: 2 });
  assert.equal(recovered.result.accessDenied, false);
  t.mock.restoreAll();
  const late = await runWithOutcomes(t, (_location, call) => call === 1 ? timeout() : denied());
  assert.deepEqual(late.calls, { A: 2, B: 2 });
  assert.equal(late.result.accessDenied, true);
});

test("a refused form submission is reported as a refusal, not a timeout", async () => {
  const fixture = scraperWithStatuses([404, 200]);
  fixture.scraper.submitSearch = async () => {
    fixture.emitNavigation(403);
    throw new Error("Search submission timed out waiting for RentCars.pl results.");
  };
  const outcome = await fixture.scraper.runSingleLocation(fixture.browser, target);
  assert.equal(outcome.error.accessDenied, true);
});

test("safe mode returns to the home page after a missing direct search page", async () => {
  const fixture = scraperWithStatuses([200, 404, 200]);
  fixture.scraper.config.speedMode = "safe";
  assert.equal((await fixture.scraper.runSingleLocation(fixture.browser, target)).ok, true);
  assert.equal(fixture.visited.at(-1), "https://rentcars.pl");
});

test("the runner stops after the first denied scenario and marks the JSON", async (t) => {
  let requests = 0;
  const server = http.createServer((_request, reply) => { requests++; reply.writeHead(403).end("<h1>403 Forbidden</h1>"); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rentcars-denied-run-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const output = path.join(directory, "result.json");
  const child = spawn(process.execPath, ["src/rentcars/run.js", "--config", "rentcars.config.example.json",
    `--base-url=http://127.0.0.1:${server.address().port}/`, "--locations=Krakow,Katowice", "--start-dates=2027-01-12,2027-01-13",
    "--durations-days=2,3", "--speed-mode=fast", `--artifacts-dir=${directory}`, "--output-json", output], { cwd: ROOT });
  let log = "";
  child.stdout.on("data", (chunk) => { log += chunk; });
  child.stderr.on("data", (chunk) => { log += chunk; });
  const code = await new Promise((resolve) => child.on("close", resolve));
  if (/Executable doesn't exist/.test(log)) return t.skip("Chromium is not installed");
  assert.equal(code, 21, log);
  const payload = JSON.parse(fs.readFileSync(output, "utf8"));
  assert.equal(payload.access_denied, true);
  assert.equal(payload.completed_scenario_count, 1);
  assert.equal(payload.expected_scenario_count, 4);
  assert.equal(requests, 2, "one request per airport of the first scenario");
});

test("Telegram names the refusal instead of implying that MM offers may be missing", () => {
  const part = { access_denied: true, expected_scenario_count: 2, expected_check_count: 2, scenarios: [{
    scenario_id: "2027-01-12-2", start_date: "2027-01-12", rental_days: 2, expected_check_count: 1,
    successful_check_count: 0, failed_check_count: 1, errors: [{ location: "A", error: "HTTP 403" }], results: [] }] };
  const merged = mergePayloads([{ file: "a.json", payload: part }]);
  assert.equal(merged.access_denied, true);
  const retried = mergePayloads([
    { file: "parts/rentcars-part-001-attempt-1/a.json", payload: part },
    { file: "parts/rentcars-part-001-attempt-2/a.json", payload: { ...part, access_denied: false } }
  ]);
  assert.equal(retried.access_denied, false, "an earlier refusal must not block recovery of a later attempt");
  const firstAttempt = [{ file: "parts/rentcars-part-001-attempt-1/a.json", payload: part }];
  assert.equal(mergePayloads(firstAttempt, { runAttempt: "1" }).access_denied, true);
  assert.equal(mergePayloads(firstAttempt, { runAttempt: "2" }).access_denied, false, "attempt 2 produced no JSON");
  const text = buildDailyNotification(merged, { expectedStartDates: "2027-01-12", expectedDurations: "2" });
  assert.match(text, /RentCars\.pl odrzuca robota/);
  assert.doesNotMatch(text, /ALERT MM/);
});

test("the watchdog does not restart a run that RentCars.pl denied", async () => {
  const daily = yaml.parse(fs.readFileSync(path.join(ROOT, ".github/workflows/rentcars-daily.yml"), "utf8"));
  const stepNames = daily.jobs.merge.steps.map((step) => step.name);
  const stepName = "Stop retries when RentCars.pl denies access";
  assert.ok(stepNames.indexOf(stepName) > stepNames.indexOf("Upload merged RentCars.pl results"));
  const step = daily.jobs.merge.steps[stepNames.indexOf(stepName)];
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rentcars-denied-step-"));
  const runStep = (payload) => {
    fs.mkdirSync(path.join(directory, "output"), { recursive: true });
    fs.writeFileSync(path.join(directory, "output/rentcars-results-latest.json"), JSON.stringify(payload));
    return spawnSync("bash", ["-ec", step.run], { cwd: directory }).status;
  };
  assert.equal(runStep({ access_denied: true, run_status: "partial" }), 1);
  assert.equal(runStep({ access_denied: false, run_status: "partial" }), 0);
  assert.equal(runStep({ access_denied: true, run_status: "complete" }), 0);
  fs.rmSync(directory, { recursive: true, force: true });

  const now = "2026-12-20T13:10:00Z";
  const decide = async (stepConclusion, notifyConclusion = "success") => {
    const run = { id: 7, event: "schedule", status: "completed", conclusion: "failure", run_attempt: 1,
      created_at: "2026-12-20T09:17:47Z", head_branch: "main", jobs_url: "https://api.test/jobs",
      head_repository: { full_name: "o/r" }, repository: { full_name: "o/r" } };
    const jobs = [{ name: "Scrape chunk 001", conclusion: "failure" },
      { name: "Merge RentCars.pl report", conclusion: "failure", steps: [{ name: stepName, conclusion: stepConclusion }] },
      { name: "Notify Telegram about RentCars.pl run", conclusion: notifyConclusion }];
    const [enriched] = await enrichRunJobEvidence([run], { token: "t",
      fetchImpl: async () => ({ ok: true, json: async () => ({ total_count: jobs.length, jobs }) }) });
    const options = { repository: "o/r", defaultBranch: "main", now };
    return [decideCompletedRunRecovery(enriched, [enriched], options).action, classifyDailyRuns([enriched], options).action];
  };
  assert.deepEqual(await decide("failure"), ["none", "none"]);
  assert.deepEqual(await decide("failure", "failure"), ["reporting_failed", "reporting_failed"]);
  assert.deepEqual(await decide("success"), ["rerun", "rerun"]);
});
