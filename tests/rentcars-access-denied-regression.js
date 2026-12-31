const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawnSync, spawn } = require("node:child_process");
const { chromium } = require("playwright");
const { yaml } = require("../node_modules/playwright-core/lib/utilsBundle");
const { RentCarsScraper, shouldRetryLocationOutcome } = require("../src/rentcars/scraper");
const { mergePayloads } = require("../src/rentcars/mergeResults");
const { buildDailyNotification } = require("../src/rentcars/dailyNotification");
const { classifyDailyRuns, decideCompletedRunRecovery, enrichRunJobEvidence } = require("../src/rentcars/watchdog");

const ROOT = path.resolve(__dirname, "..");

function response(status) {
  return { status: () => status };
}

function scraperWithStatuses(statuses) {
  const visited = [];
  const mainFrame = {};
  const request = ({ navigation = true, frame = mainFrame } = {}) => ({
    isNavigationRequest: () => navigation, frame: () => frame
  });
  const failRequest = (options) => page.emit("requestfailed", request(options));
  const emitResponse = (status, options) => page.emit("response", {
    status: () => status, frame: request(options).frame, request: () => request(options),
    url: () => "", headers: () => ({})
  });
  const button = {
    first() { return this; }, filter() { return this; }, isVisible: async () => true,
    click: async () => emitResponse(200)
  };
  const page = Object.assign(new EventEmitter(), {
    locator: () => button, getByRole: () => button,
    mainFrame: () => mainFrame,
    goto: async (url) => { visited.push(url); return response(statuses[visited.length - 1] ?? 200); },
    setDefaultTimeout() {}, setDefaultNavigationTimeout() {}, url: () => visited.at(-1)
  });
  const scraper = new RentCarsScraper({ baseUrl: "https://rentcars.pl", speedMode: "fast", timeoutMs: 1000,
    transmission: "any", pickupDate: "2027-01-12", dropoffDate: "2027-01-15", pickupTime: "10:00", dropoffTime: "10:00" });
  const calls = { form: 0, waits: 0 };
  scraper.acceptCookies = async () => {};
  scraper.dismissObstructiveOverlays = async () => {};
  scraper.captureFailureArtifacts = async () => {};
  scraper.fillSearchForm = async () => { calls.form++; };
  scraper.hasPickupLocationValidationError = async () => false;
  scraper.looksLikeSearchPage = async () => true;
  scraper.waitForResults = async () => { calls.waits++; };
  scraper.waitForCollectorOffers = async () => {};
  scraper.collectOffersFromCurrentPage = async () => [{ provider: "A", totalPrice: 200, currency: "PLN",
    priceMode: "insurance", priceVerified: true, transmission: "automatic" }];
  scraper.findLoadMoreControl = async () => null;
  const browser = { newContext: async () => ({ newPage: async () => page, close: async () => {} }) };
  return { scraper, browser, visited, calls, emitResponse, failRequest, button, page };
}

const target = { requestedLocation: "Krakow", location: "Kraków, Lotnisko-Balice", value: "2",
  sortOrder: "price_insurance", priceMode: "insurance" };

test("the scraper goes straight to the homepage form without probing dead /search/<uuid> URLs", async () => {
  const fixture = scraperWithStatuses([200]);
  const outcome = await fixture.scraper.runSingleLocation(fixture.browser, target);
  assert.equal(outcome.ok, true);
  assert.deepEqual(fixture.visited, ["https://rentcars.pl"]);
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

  for (const delay of [0, 250]) {
    test(`HTTP ${status} received ${delay} ms after submit stops polling immediately`, async (t) => {
      t.mock.timers.enable({ apis: ["Date"] });
      const { scraper, browser, page, button, emitResponse, calls } = scraperWithStatuses([200]);
      scraper.looksLikeSearchPage = async () => false;
      let elapsed = 0;
      button.click = t.mock.fn(async () => {
        if (!delay) await emitResponse(status);
      });
      page.waitForTimeout = async (ms) => {
        elapsed += ms;
        t.mock.timers.tick(ms);
        if (elapsed === delay) await emitResponse(status);
      };
      const outcome = await scraper.runSingleLocation(browser, target);
      assert.equal(outcome.error.accessDenied, true);
      assert.match(outcome.error.message, new RegExp(`HTTP ${status}`));
      assert.equal(shouldRetryLocationOutcome(outcome), false);
      assert.equal(button.click.mock.callCount(), 1);
      assert.equal(elapsed, delay);
      assert.equal(calls.waits, 0);
    });
  }
}

function scraperWithPager(t, onClick) {
  const fixture = scraperWithStatuses([200]);
  const { scraper, page, emitResponse } = fixture;
  const click = t.mock.fn(async () => onClick(emitResponse));
  page.waitForLoadState = async () => {};
  scraper.findLoadMoreControl = async () => click.mock.callCount() ? null : { locator: { click }, href: "/next" };
  scraper.captureResultPageSignature = async () => String(click.mock.callCount());
  t.mock.method(scraper, "waitForAdditionalResultEvidence");
  return { ...fixture, click };
}

function useResultPolling({ scraper, page }, { loading, result }) {
  delete scraper.waitForResults;
  page.waitForLoadState = async () => {};
  page.getByText = () => ({ first: () => ({ isVisible: loading }) });
  const locator = page.locator;
  page.locator = (selector) => selector === ".car-search-result-item"
    ? { first: () => ({ isVisible: result }) }
    : locator(selector);
}

function resultWaits(t, pager = false) {
  t.mock.timers.enable({ apis: ["Date"] });
  const fixture = pager ? scraperWithPager(t, async () => {}) : scraperWithStatuses([200]);
  const { scraper, page, click } = fixture;
  const firstPage = () => pager && !click.mock.callCount();
  useResultPolling(fixture, { loading: async () => false, result: async () => firstPage() });
  delete scraper.waitForCollectorOffers;
  scraper.captureResultPageSignature = async () => firstPage() ? '["MM"]' : "[]";
  scraper.collectOffersFromCurrentPage = async () => firstPage() ? [{
    provider: "MM Cars Rental", totalPrice: 200, currency: "PLN", priceMode: "insurance",
    priceVerified: true, transmission: "automatic"
  }] : [];
  const waits = [];
  const tick = (ms) => {
    t.mock.timers.tick(ms);
    waits.push(ms);
    fixture.onWait?.(ms);
  };
  page.waitForTimeout = async (ms) => tick(ms);
  t.mock.method(global, "setTimeout", (callback, ms) => {
    tick(ms);
    return setImmediate(callback);
  });
  fixture.waits = waits;
  return fixture;
}

for (const pager of [false, true]) {
  for (const late of [false, true]) {
    test(`main navigation failure during ${pager ? "pagination" : "search"} stops ${late ? "network" : "result"} polling`, async (t) => {
      const fixture = resultWaits(t, pager);
      const { scraper, browser, page, failRequest, waits } = fixture;
      const trigger = late ? (pager ? 100 : 300) : 400;
      fixture.onWait = (ms) => {
        if (ms !== trigger) return;
        failRequest();
        page.evaluate = async () => "chrome-error://chromewebdata/";
      };
      const outcome = await scraper.runSingleLocation(browser, target);
      assert.deepEqual(waits, [...(pager ? [600] : []), ...(late ? [...Array(20).fill(400), 1000] : []), trigger]);
      assert.equal(outcome.ok, pager);
      assert.equal(shouldRetryLocationOutcome(outcome), !pager);
      if (pager) {
        assert.deepEqual(outcome.results.map(row => row.totalPrice), [200]);
        assert.equal(outcome.mmCoverageComplete, true);
        assert.equal(outcome.rankingCoverageComplete, false);
      }
      assert.equal(page.listenerCount("response"), 0);
      assert.equal(page.listenerCount("requestfailed"), 0);
    });
  }

  test(`a failed ${pager ? "next page" : "search"} keeps both pending JSON prices`, async (t) => {
    const fixture = resultWaits(t, pager);
    const { scraper, browser, page, failRequest } = fixture;
    const reads = [Promise.withResolvers(), Promise.withResolvers()];
    let polls = 0;
    fixture.onWait = (ms) => {
      if (ms !== 400) return;
      if (++polls === 1) {
        for (const read of reads) page.emit("response", {
          request: () => ({ isNavigationRequest: () => false }), url: () => "https://rentcars.test/api",
          headers: () => ({ "content-type": "application/json" }), json: () => read.promise
        });
        failRequest();
        page.evaluate = async () => "chrome-error://chromewebdata/";
      }
      if (polls === 2) reads[0].resolve([{ providerName: "A", protectedPrice: 181, transmission: "Automatic" }]);
      if (polls === 4) reads[1].resolve([{ providerName: "B", protectedPrice: 172, transmission: "Automatic" }]);
    };
    const outcome = await scraper.runSingleLocation(browser, target);
    assert.deepEqual(outcome.results?.map(row => row.totalPrice), pager ? [172, 181, 200] : [172, 181]);
    assert.equal(polls, 4);
  });
}

test("iframe, resource and detached frame failures keep the full waits", async (t) => {
  const fixture = resultWaits(t);
  const { scraper, browser, page, failRequest, waits } = fixture;
  page.evaluate = t.mock.fn(async () => "chrome-error://chromewebdata/");
  fixture.onWait = () => {
    if (waits.length !== 1) return;
    failRequest({ navigation: false });
    failRequest({ frame: {} });
    page.emit("requestfailed", { isNavigationRequest: () => true, frame() { throw new Error("detached"); } });
  };
  await scraper.runSingleLocation(browser, target);
  assert.equal(page.evaluate.mock.callCount(), 0);
  assert.deepEqual(waits, [...Array(20).fill(400), 1000, ...Array(17).fill(300)]);
});

test("an interrupted navigation without a confirmed error document keeps the full waits", async (t) => {
  const fixture = resultWaits(t);
  const { scraper, browser, page, failRequest, waits } = fixture;
  fixture.onWait = () => { if (waits.length === 1) failRequest(); };
  page.evaluate = async () => {
    if (waits.length === 1) throw new Error("Execution context was destroyed");
    return "https://example.test/?next=chrome-error://chromewebdata/";
  };
  await scraper.runSingleLocation(browser, target);
  assert.deepEqual(waits, [...Array(20).fill(400), 1000, ...Array(17).fill(300)]);
});

test("a refusal during the error document check still takes priority over a retry", async (t) => {
  const fixture = resultWaits(t);
  const { scraper, browser, page, failRequest, emitResponse, waits } = fixture;
  fixture.onWait = () => failRequest();
  page.evaluate = async () => {
    emitResponse(429);
    return "chrome-error://chromewebdata/";
  };
  const outcome = await scraper.runSingleLocation(browser, target);
  assert.equal(outcome.error.accessDenied, true);
  assert.equal(shouldRetryLocationOutcome(outcome), false);
  assert.deepEqual(waits, [400]);
});

for (const [status, loading] of [[403, true], [429, false]]) {
  test(`late HTTP ${status} stops polling ${loading ? "the loading screen" : "for offers"}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    const fixture = scraperWithStatuses([200]);
    const { scraper, browser, page, emitResponse } = fixture;
    useResultPolling(fixture, { loading: async () => loading, result: async () => false });
    page.waitForTimeout = t.mock.fn(async (ms) => {
      t.mock.timers.tick(ms);
      await emitResponse(status);
    });
    t.mock.method(scraper, "waitForCollectorOffers");
    const outcome = await scraper.runSingleLocation(browser, target);
    assert.equal(outcome.error.accessDenied, true);
    assert.match(outcome.error.message, new RegExp(`HTTP ${status}`));
    assert.equal(shouldRetryLocationOutcome(outcome), false);
    assert.equal(page.waitForTimeout.mock.callCount(), 1);
    assert.equal(scraper.waitForCollectorOffers.mock.callCount(), 0);
  });
}

test("a refusal while the next page settles skips waiting for further evidence", async (t) => {
  const fixture = scraperWithPager(t, async () => {});
  const { scraper, browser, page, emitResponse, click } = fixture;
  useResultPolling(fixture, { loading: async () => false, result: async () => true });
  page.waitForTimeout = async () => {
    if (click.mock.callCount()) await emitResponse(429);
  };
  const outcome = await scraper.runSingleLocation(browser, target);
  assert.equal(outcome.error.accessDenied, true);
  assert.equal(click.mock.callCount(), 1);
  assert.equal(scraper.waitForAdditionalResultEvidence.mock.callCount(), 0);
});

test("delayed offers still settle after a successful navigation and unrelated refusals", async (t) => {
  const fixture = scraperWithStatuses([200]);
  const { scraper, browser, page, emitResponse } = fixture;
  const waits = [];
  useResultPolling(fixture, { loading: async () => false, result: async () => waits.length >= 2 });
  page.waitForTimeout = async (ms) => {
    waits.push(ms);
    await emitResponse(200);
    await emitResponse(403, { navigation: false });
    await emitResponse(429, { frame: {} });
    if (waits.length === 1) {
      t.mock.method(page, "mainFrame", () => { throw new Error("Frame detached"); }, { times: 1 });
      await emitResponse(403);
    }
  };
  const outcome = await scraper.runSingleLocation(browser, target);
  assert.equal(outcome.ok, true);
  assert.deepEqual(waits, [400, 400, 600]);
  assert.deepEqual(outcome.results.map(row => row.totalPrice), [200]);
});

for (const [status, clickFails] of [[403, false], [429, false], [429, true]]) {
  test(`HTTP ${status} on load more stops before ${clickFails ? "retrying a failed click" : "waiting for results"}`, async (t) => {
    const { scraper, browser, click, calls, visited } = scraperWithPager(t, async (emitResponse) => {
      await emitResponse(status);
      if (clickFails) throw new Error("Click failed during navigation");
    });
    const outcome = await scraper.runSingleLocation(browser, target);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.error.accessDenied, true);
    assert.match(outcome.error.message, new RegExp(`HTTP ${status}`));
    assert.equal(shouldRetryLocationOutcome(outcome), false);
    assert.equal(click.mock.callCount(), 1);
    assert.deepEqual(visited, ["https://rentcars.pl"]);
    assert.equal(calls.waits, 1);
    assert.equal(scraper.waitForAdditionalResultEvidence.mock.callCount(), 0);
  });
}

test("a refusal during load more takes priority over a failed click and prevents fallback navigation", async (t) => {
  const { scraper, browser, page, emitResponse, visited, calls } = scraperWithPager(t, async () => {
    throw new Error("Click failed during navigation");
  });
  page.evaluate = async () => {
    await emitResponse(429);
    return "chrome-error://chromewebdata/";
  };
  const outcome = await scraper.runSingleLocation(browser, target);
  assert.equal(outcome.error.accessDenied, true);
  assert.match(outcome.error.message, /HTTP 429/);
  assert.deepEqual(visited, ["https://rentcars.pl"]);
  assert.equal(calls.waits, 1);
});

test("Chromium's error document on load more keeps partial offers without waiting or retrying", async (t) => {
  const { scraper, browser, page, click, calls, visited } = scraperWithPager(t, async () => {});
  page.evaluate = async () => "chrome-error://chromewebdata/";
  scraper.collectOffersFromCurrentPage = async () => [{ provider: "MM Cars Rental", totalPrice: 200,
    currency: "PLN", priceMode: "insurance", priceVerified: true, transmission: "automatic" }];
  const outcome = await scraper.runSingleLocation(browser, target);
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.results.map(row => row.totalPrice), [200]);
  assert.equal(outcome.rankingCoverageComplete, false);
  assert.equal(outcome.mmCoverageComplete, true);
  assert.equal(click.mock.callCount(), 1);
  assert.deepEqual(visited, ["https://rentcars.pl"]);
  assert.equal(calls.waits, 1);
  assert.equal(scraper.waitForAdditionalResultEvidence.mock.callCount(), 0);
});

test("a denied subresource or iframe still allows load more to wait for results", async (t) => {
  const { scraper, browser, page, calls, visited } = scraperWithPager(t, async (emitResponse) => {
    await emitResponse(403, { navigation: false });
    await emitResponse(429, { frame: {} });
  });
  page.evaluate = async () => { throw new Error("Execution context was destroyed"); };
  const outcome = await scraper.runSingleLocation(browser, target);
  assert.equal(outcome.ok, true);
  assert.deepEqual(visited, ["https://rentcars.pl"]);
  assert.equal(calls.waits, 2);
  assert.equal(scraper.waitForAdditionalResultEvidence.mock.callCount(), 1);
});

test("Chromium's error document ends the search immediately and allows a retry", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { scraper, browser, page, button, calls } = scraperWithStatuses([200]);
  scraper.looksLikeSearchPage = async () => false;
  button.click = t.mock.fn();
  page.evaluate = async () => "chrome-error://chromewebdata/";
  page.waitForTimeout = t.mock.fn(async (ms) => t.mock.timers.tick(ms));

  const outcome = await scraper.runSingleLocation(browser, target);
  assert.equal(outcome.ok, false);
  assert.match(outcome.error.message, /navigation/i);
  assert.equal(shouldRetryLocationOutcome(outcome), true);
  assert.equal(button.click.mock.callCount(), 1);
  assert.equal(page.waitForTimeout.mock.callCount(), 0);
  assert.equal(calls.waits, 0);
});

test("a refusal received while checking the error document takes precedence", async () => {
  const { scraper, browser, page, emitResponse } = scraperWithStatuses([200]);
  scraper.looksLikeSearchPage = async () => false;
  page.evaluate = async () => {
    await emitResponse(429);
    return "chrome-error://chromewebdata/";
  };
  const outcome = await scraper.runSingleLocation(browser, target);
  assert.equal(outcome.error.accessDenied, true);
  assert.match(outcome.error.message, /HTTP 429/);
  assert.equal(shouldRetryLocationOutcome(outcome), false);
});

test("a temporary execution context loss and a slow document allow delayed results", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { scraper, browser, page, button, calls } = scraperWithStatuses([200]);
  let polls = 0;
  button.click = t.mock.fn();
  scraper.looksLikeSearchPage = async () => polls === 2;
  page.evaluate = t.mock.fn(async () => {
    if (!polls) throw new Error("Execution context was destroyed");
    return "https://example.test/?next=chrome-error://chromewebdata/";
  });
  page.waitForTimeout = async (ms) => { polls++; t.mock.timers.tick(ms); };

  const outcome = await scraper.runSingleLocation(browser, target);
  assert.equal(outcome.ok, true);
  assert.equal(button.click.mock.callCount(), 1);
  assert.equal(page.evaluate.mock.callCount(), 2);
  assert.equal(calls.waits, 1);
});

test("a denied subresource or iframe does not stop a successful form submission", async () => {
  const { scraper, browser, button, emitResponse, calls } = scraperWithStatuses([200]);
  button.click = async () => {
    await emitResponse(200);
    await emitResponse(403, { navigation: false });
    await emitResponse(429, { frame: {} });
  };
  const outcome = await scraper.runSingleLocation(browser, target);
  assert.equal(outcome.ok, true);
  assert.equal(calls.waits, 1);
});

async function runWithOutcomes(t, outcomeFor) {
  t.mock.method(global, "setTimeout", (callback) => { setImmediate(callback); return 0; });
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

test("any HTTP 403 immediately stops remaining airports without retrying or fabricating successes", async (t) => {
  const blocked = await runWithOutcomes(t, denied);
  assert.deepEqual(blocked.calls, { A: 1, B: 0 });
  assert.equal(blocked.result.accessDenied, true);
  assert.equal(blocked.result.successfulCheckCount, 0);
  assert.equal(blocked.result.failedCheckCount, 1);
  assert.equal(blocked.result.skippedCheckCount, 1);
  assert.equal(blocked.result.expectedTargets[0].status, "failed");
  assert.equal(blocked.result.expectedTargets[1].status, "skipped");
  t.mock.restoreAll();

  const partialDenied = await runWithOutcomes(t, (location) => location === "A" ? success() : denied());
  assert.deepEqual(partialDenied.calls, { A: 1, B: 1 });
  assert.equal(partialDenied.result.accessDenied, true);
  assert.equal(partialDenied.result.successfulCheckCount, 1);
  assert.equal(partialDenied.result.failedCheckCount, 1);

  const { buildScenarioPayload } = require("../src/rentcars/run");
  const scenarioPayload = buildScenarioPayload({
    config: { sortOrders: ["price_insurance"] },
    scenarioConfig: { pickupDate: "2027-01-12", pickupTime: "10:00", dropoffDate: "2027-01-14", dropoffTime: "10:00", baseUrl: "https://rentcars.pl" },
    durationDays: 2,
    results: blocked.result.results,
    failures: blocked.result.failures,
    expectedTargets: blocked.result.expectedTargets,
    successfulCheckCount: blocked.result.successfulCheckCount
  });
  assert.equal(scenarioPayload.successful_check_count, 0);
  assert.equal(scenarioPayload.failed_check_count, 1);
  assert.equal(scenarioPayload.missing_check_count, 1);
  assert.equal(scenarioPayload.run_status, "partial");

  const merged = mergePayloads([{ file: "a.json", payload: { access_denied: true, expected_scenario_count: 1, expected_check_count: 2, scenarios: [scenarioPayload] } }]);
  assert.equal(merged.successful_check_count, 0);
  assert.equal(merged.failed_check_count, 1);
  assert.equal(merged.missing_check_count, 1);
});

const timeout = () => ({ ok: false, error: new Error("page.goto: Timeout 30000ms exceeded.") });

test("a refusal during retry immediately stops without further retries, and sequential mode reuses one browser context", async (t) => {
  const late = await runWithOutcomes(t, (_location, call) => call === 1 ? timeout() : denied());
  assert.deepEqual(late.calls, { A: 2, B: 1 });
  assert.equal(late.result.accessDenied, true);
  t.mock.restoreAll();

  let contextsCreated = 0;
  const contextOptions = [];
  const sharedBrowser = {
    newContext: async (opts) => {
      contextsCreated += 1;
      contextOptions.push(opts);
      return {
        addCookies: async () => {},
        route: async () => {},
        newPage: async () => ({
          mainFrame: () => ({}),
          goto: async () => response(200),
          setDefaultTimeout() {}, setDefaultNavigationTimeout() {}, on() {}, close: async () => {}, url: () => "https://rentcars.pl"
        }),
        close: async () => {}
      };
    },
    close: async () => {}
  };
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rentcars-shared-ctx-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const scraper = new RentCarsScraper({
    baseUrl: "https://rentcars.pl", speedMode: "fast", timeoutMs: 1000, transmission: "any",
    locationConcurrency: 1, sortOrders: ["price_insurance"], artifactsDir: directory,
    pickupDate: "2027-01-12", dropoffDate: "2027-01-14", pickupTime: "10:00", dropoffTime: "10:00"
  });
  scraper.resolveLocationSearchTargets = async () => [{ location: "A", value: "1" }, { location: "B", value: "2" }];
  scraper.acceptCookies = async () => {};
  scraper.dismissObstructiveOverlays = async () => {};
  scraper.fillSearchForm = async () => {};
  scraper.submitSearch = async () => {};
  scraper.waitForResults = async () => {};
  scraper.waitForCollectorOffers = async () => {};
  scraper.collectOffersFromCurrentPage = async () => [{ provider: "A", totalPrice: 200, currency: "PLN", priceMode: "insurance", priceVerified: true, transmission: "automatic" }];
  scraper.loadAdditionalResultPages = async () => ({ mmCoverageComplete: true, rankingCoverageComplete: true });
  const runResult = await scraper.run({ browser: sharedBrowser });
  assert.equal(runResult.successfulCheckCount, 2);
  assert.equal(contextsCreated, 1, "sequential checks must reuse a single BrowserContext (PHPSESSID)");
  assert.equal(contextOptions[0].locale, "pl-PL");
  assert.equal(contextOptions[0].userAgent, "MMCarsRental-PriceMonitor/1.0");
});

test("a refused form submission is reported as a refusal, not a timeout", async () => {
  const fixture = scraperWithStatuses([200]);
  fixture.scraper.submitSearch = async () => {
    fixture.emitResponse(403);
    throw new Error("Search submission timed out waiting for RentCars.pl results.");
  };
  const outcome = await fixture.scraper.runSingleLocation(fixture.browser, target);
  assert.equal(outcome.error.accessDenied, true);
});

test("safe mode loads the home page directly once without probing /search", async () => {
  const fixture = scraperWithStatuses([200]);
  fixture.scraper.config.speedMode = "safe";
  assert.equal((await fixture.scraper.runSingleLocation(fixture.browser, target)).ok, true);
  assert.deepEqual(fixture.visited, ["https://rentcars.pl"]);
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
