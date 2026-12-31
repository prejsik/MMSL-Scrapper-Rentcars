const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");
const { RentCarsScraper } = require("../src/rentcars/scraper");

function scraper(config = {}) {
  return new RentCarsScraper({ baseUrl: "https://rentcars.pl", speedMode: "fast", timeoutMs: 1000, headless: true,
    transmission: "any", locationConcurrency: 1, sortOrders: ["price_insurance"], ...config });
}

test("only a settled page without cookie candidates skips the ordered scan", async (t) => {
  const subject = scraper();
  const banner = t.mock.method(subject, "cookieBannerLooksVisible", async () => false);
  const probe = {
    or: () => probe,
    count: async () => 0,
    first: () => ({ isVisible: async () => false })
  };
  const page = { evaluate: async () => true, locator: () => probe, getByText: () => probe, getByRole: () => probe };
  await subject.acceptCookies(page);
  assert.equal(banner.mock.callCount(), 0);

  t.mock.method(page, "evaluate", async () => false, { times: 1 });
  await subject.acceptCookies(page);
  assert.equal(banner.mock.callCount(), 1, "a new document keeps the usual scan");

  probe.count = async () => { throw new Error("navigation"); };
  await subject.acceptCookies(page);
  assert.equal(banner.mock.callCount(), 2, "an inconclusive probe must not skip the scan");
});

let sharedBrowserPromise = null;
function getSharedBrowser() {
  if (!sharedBrowserPromise) {
    sharedBrowserPromise = chromium.launch(scraper().resolveLaunchOptions());
  }
  return sharedBrowserPromise;
}
test.after(async () => {
  if (!sharedBrowserPromise) return;
  const browser = await sharedBrowserPromise.catch(() => null);
  await browser?.close?.().catch(() => {});
});

test("cookie checks preserve priority, accessible names and retries for late buttons", async (t) => {
  if (!fs.existsSync(chromium.executablePath())) return t.skip("Chromium is not installed");
  const browser = await getSharedBrowser();
  const context = await browser.newContext({ offline: true });
  t.after(() => context.close());
  const page = await context.newPage();
  const subject = scraper();
  await page.goto("data:text/html,<body></body>");
  await page.waitForTimeout(500);
  const banner = t.mock.method(subject, "cookieBannerLooksVisible");
  const show = (html) => page.evaluate((markup) => { document.body.innerHTML = markup; }, html);
  const waits = [];
  t.mock.method(page, "waitForTimeout", async (ms) => {
    waits.push(ms);
    if (ms === 500) await show('<button id="late">Zgadzam się</button>');
  });
  await page.evaluate(() => {
    window.clicks = [];
    window.addEventListener("click", (event) => {
      window.clicks.push(event.target.id);
      document.body.replaceChildren();
    });
  });
  await show('<button>Szukaj</button><a href="#">Accept</a>');
  await subject.acceptCookies(page);
  assert.equal(banner.mock.callCount(), 0, "no individual checks on an unrelated page");

  await show('<button hidden aria-label="Accept all cookies">OK</button>');
  await subject.acceptCookies(page);
  assert.equal(banner.mock.callCount(), 1, "a hidden candidate still gets the ordered checks");
  assert.deepEqual(waits, []);

  await show('<button id="aria" aria-label="Odrzuć opcjonalne">OK</button>');
  await subject.acceptCookies(page);
  await show(`<button hidden data-testid="cookie-accept-all">OK</button><button id="lower">Continue</button>
    <button id="preferred" aria-label="Akceptuj wszystkie">OK</button>`);
  await subject.acceptCookies(page);
  await show(`<button id="lower">Accept all cookies</button>
    <button id="onetrust-accept-btn-handler">OK</button>`);
  await subject.acceptCookies(page);
  for (const signal of ['<aside id="onetrust-banner-sdk">Cookies</aside>', '<p>Consent to cookies</p>']) {
    await show(signal);
    await subject.acceptCookies(page);
  }
  assert.deepEqual(await page.evaluate(() => window.clicks), ["aria", "preferred", "onetrust-accept-btn-handler", "late", "late"]);
  assert.deepEqual(waits, [800, 800, 800, 500, 800, 500, 800]);
});

test("fast mode reuses cached scripts between checks and never requests images or fonts", async (t) => {
  if (!fs.existsSync(chromium.executablePath())) return t.skip("Chromium is not installed");
  const hits = {};
  const server = http.createServer((request, reply) => {
    const name = request.url.split("?")[0];
    hits[name] = (hits[name] || 0) + 1;
    if (name === "/app.js") {
      return reply.writeHead(200, { "content-type": "text/javascript", "cache-control": "max-age=600" }).end("window.ready = true;");
    }
    if (name !== "/") return reply.writeHead(200).end("x");
    return reply.writeHead(200, { "content-type": "text/html" }).end(`<style>@font-face{font-family:F;src:url(/f.woff2)}p{font-family:F}</style>
      <p>tekst</p><img src="/car.png?v=1"><img src="/obrazek"><script src="/app.js"></script>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const subject = scraper({ baseUrl: `http://127.0.0.1:${server.address().port}/` });
  const browser = await getSharedBrowser();
  const context = await subject.createBrowserContext(browser);
  t.after(() => context.close());
  for (let check = 0; check < 3; check += 1) {
    const page = await context.newPage();
    await subject.blockUnneededRequests(context, page);
    await page.goto(subject.config.baseUrl, { waitUntil: "load" });
    assert.equal(await page.evaluate(() => window.ready), true);
    await page.close();
  }
  assert.equal(hits["/"], 3);
  assert.equal(hits["/app.js"], 1, "the script must come from the HTTP cache after the first check");
  assert.deepEqual([hits["/car.png"], hits["/obrazek"], hits["/f.woff2"]], [undefined, undefined, undefined]);
});

test("only JavaScript files loaded as scripts skip the JSON read", async () => {
  const subject = scraper();
  for (const [path, contentType, resourceType, expectedReads] of [
    ["/app.js", "text/javascript", "script", 0],
    ["/app.mjs?v=1", "application/javascript; charset=utf-8", "script", 0],
    ["/app.js?v=1", "text/javascript", "fetch", 1],
    ["/app.mjs", "application/javascript", "xhr", 1],
    ["/app.js", "application/json", "script", 1],
    ["/app.js", "application/javascript+json", "script", 1],
    ["/app.js", "text/javascript", undefined, 1],
    ["/offers", "application/javascript", "script", 1],
    ["/offers?file=app.js", "text/javascript", "script", 1],
    ["/app.js/offers", "text/javascript", "script", 1]
  ]) {
    const collector = subject.createResponseCollector();
    let reads = 0;
    await subject.captureResponseOffers(collector, {
      url: () => `https://rentcars.test${path}`,
      headers: () => ({ "content-type": contentType }),
      request: () => ({ resourceType: () => resourceType }),
      json: async () => {
        reads += 1;
        return [{ providerName: "Test", priceWithInsurance: "129 PLN" }];
      }
    }, "A");
    const label = `${path} ${contentType} ${resourceType}`;
    assert.equal(reads, expectedReads, label);
    assert.deepEqual(collector.getOffers().map((offer) => offer.totalPrice), expectedReads ? [129] : [], label);
  }
});

test("offers already on the page end the wait for network offers", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  let sleeps = 0;
  t.mock.method(global, "setTimeout", (callback, ms) => {
    sleeps += 1;
    t.mock.timers.tick(ms);
    setImmediate(callback);
    return 0;
  });
  const page = (visible) => ({ locator: () => ({ first: () => ({ isVisible: async () => visible }) }) });
  const empty = { getOffers: () => [] };
  let startedAt = Date.now();
  await scraper().waitForCollectorOffers(page(true), empty, 5000);
  assert.equal(Date.now() - startedAt, 0);
  assert.equal(sleeps, 0);
  startedAt = Date.now();
  await scraper().waitForCollectorOffers(page(false), empty, 600);
  assert.ok(Date.now() - startedAt >= 600, "without results on the page the wait stays");
  assert.equal(sleeps, 2);
});

async function runCounting(t, outcomeFor) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rentcars-less-work-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  t.mock.method(global, "setTimeout", (callback) => { setImmediate(callback); return 0; });
  const subject = scraper({ artifactsDir: directory });
  const calls = [];
  subject.resolveLocationSearchTargets = async () => ["A", "B", "C", "D"].map((location, value) => ({ location, value: String(value) }));
  subject.runSingleLocation = async (_browser, target) => {
    calls.push(target.location);
    return outcomeFor(calls.length, target);
  };
  const result = await subject.run({ browser: {}, context: {} });
  return { calls: calls.join(""), result };
}

const failed = (message) => ({ ok: false, error: new Error(message) });
const succeeded = { ok: true, cheapest: { provider: "MM", totalPrice: 100, currency: "PLN" }, results: [] };

function dynamicLocations(t, goto) {
  const artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), "rentcars-locations-"));
  t.after(() => fs.rmSync(artifactsDir, { recursive: true, force: true }));
  const subject = scraper({ artifactsDir, locations: ["Test, Lotnisko", "Warszawa"], sortOrders: ["price", "price_insurance"] });
  const page = {
    setDefaultTimeout() {}, setDefaultNavigationTimeout() {},
    goto: t.mock.fn(goto), close: t.mock.fn(async () => {}),
    waitForSelector: t.mock.fn(async () => {}), evaluate: async () => [],
    screenshot: async () => {}, content: async () => "<p>Denied</p>"
  };
  t.mock.method(subject, "acceptCookies", async () => {});
  t.mock.method(subject, "runSingleLocation", async () => succeeded);
  const run = () => subject.run({ browser: {}, context: { newPage: async () => page } });
  return { subject, page, run };
}

for (const status of [403, 429]) {
  test(`HTTP ${status} while loading dynamic locations stops before cookie checks, selector waits and searches`, async (t) => {
    const { subject, page, run } = dynamicLocations(t, async () => ({ status: () => status }));
    const result = await run();
    assert.equal(page.goto.mock.callCount(), 1);
    assert.equal(page.close.mock.callCount(), 1);
    assert.equal(subject.acceptCookies.mock.callCount(), 0);
    assert.equal(page.waitForSelector.mock.callCount(), 0);
    assert.equal(subject.runSingleLocation.mock.callCount(), 0);
    assert.equal(result.accessDenied, true);
    assert.equal(result.successfulCheckCount, 0);
    assert.equal(result.failedCheckCount, 1);
    assert.equal(result.skippedCheckCount, 5);
    assert.deepEqual(result.expectedTargets.map(target => target.status), ["failed", "skipped", "skipped", "skipped", "skipped", "skipped"]);
    assert.equal(result.failures[0].location, "Test, Lotnisko");
    assert.equal(result.failures[0].sortOrder, "price");
    assert.equal(result.failures[0].attemptCount, 1);
    assert.match(result.failures[0].error, new RegExp(`HTTP ${status}`));
    assert.equal(fs.readFileSync(path.join(subject.config.artifactsDir, "test-lotnisko-price.html"), "utf8"), "<p>Denied</p>");
  });
}

test("other HTTP errors keep the location fallback and network errors still propagate", async (t) => {
  const { run } = dynamicLocations(t, async () => ({ status: () => 500 }));
  const result = await run();
  assert.equal(result.accessDenied, false);
  assert.equal(result.successfulCheckCount, 6);

  const offline = dynamicLocations(t, async () => { throw new Error("net::ERR_INTERNET_DISCONNECTED"); });
  await assert.rejects(offline.run(), /ERR_INTERNET_DISCONNECTED/);
  assert.equal(offline.page.close.mock.callCount(), 1);
  assert.equal(offline.subject.runSingleLocation.mock.callCount(), 0);
});

test("a term without any offers is confirmed with one location instead of repeating all of them twice", async (t) => {
  const { calls, result } = await runCounting(t, () => failed("No offers could be extracted from the results page."));
  assert.equal(calls, "ABCDA");
  assert.equal(result.failedCheckCount, 4);
});

test("when the confirming location recovers, the remaining ones are retried", async (t) => {
  const { calls, result } = await runCounting(t, (call) => (call <= 4 ? failed("No offers could be extracted from the results page.") : succeeded));
  assert.equal(calls, "ABCDABCD");
  assert.equal(result.successfulCheckCount, 4);
});

test("a confirming location that times out confirms nothing, so all locations keep their retries", async (t) => {
  const { calls } = await runCounting(t, (call) => failed(call === 5
    ? "Search submission timed out waiting for RentCars.pl results."
    : "No offers could be extracted from the results page."));
  assert.equal(calls, "ABCDABCDABCD");
});

test("partial or different failures keep the usual two retries", async (t) => {
  const partial = await runCounting(t, (_call, target) => (target.location === "A" ? succeeded : failed("No offers could be extracted from the results page.")));
  assert.equal(partial.calls, "ABCDBCDBCD");
});

test("timeouts everywhere keep the usual two retries", async (t) => {
  const timeouts = await runCounting(t, () => failed("Search submission timed out waiting for RentCars.pl results."));
  assert.equal(timeouts.calls, "ABCDABCDABCD");
});

test("cli reuses one shared browser session across scenarios and always closes it", async (t) => {
  const { runCli } = require("../src/rentcars/cli");
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  const previousExitCode = process.exitCode;
  t.after(() => { process.exitCode = previousExitCode; });
  process.exitCode = 0;

  const sessions = [];
  const receivedSessions = [];
  let closed = 0;
  let shouldThrow = false;

  class FakeScraper {
    constructor(config) { this.config = config; }
    async launchSharedSession() {
      const session = { browser: {}, context: {}, close: async () => { closed += 1; } };
      sessions.push(session);
      return session;
    }
    async run(sharedSession) {
      receivedSessions.push(sharedSession);
      if (shouldThrow) throw new Error("boom");
      return {
        results: [{ location: "Warszawa", provider: "MM Cars Rental", totalPrice: 200, currency: "PLN" }],
        failures: []
      };
    }
  }

  const config = {
    locations: ["Warszawa"],
    pickupDateOptions: ["2027-01-10", "2027-01-11"],
    pickupTime: "10:00",
    dropoffTime: "10:00",
    durationDays: [2, 3],
    sortOrders: ["price_insurance"],
    outputCsv: path.join(os.tmpdir(), "rentcars-cli-shared.csv"),
    artifactsDir: path.join(os.tmpdir(), "rentcars-cli-artifacts")
  };

  await runCli([], {
    loadConfig: () => config,
    RentCarsScraper: FakeScraper,
    printSummary: () => {},
    writeCsvReport: (targetPath) => targetPath
  });
  assert.equal(sessions.length, 1, "CLI must launch only one shared browser session");
  assert.equal(receivedSessions.length, 4);
  assert.ok(receivedSessions.every((session) => session === sessions[0]));
  assert.equal(closed, 1);
  assert.equal(process.exitCode, 0);

  shouldThrow = true;
  await runCli([], {
    loadConfig: () => config,
    RentCarsScraper: FakeScraper,
    printSummary: () => {},
    writeCsvReport: (targetPath) => targetPath
  });
  assert.equal(sessions.length, 2);
  assert.equal(closed, 2, "CLI must close the shared browser session when a scenario throws");
  assert.equal(process.exitCode, 1);
});

async function runCliScenarios(t, outcomeFor) {
  const { runCli } = require("../src/rentcars/cli");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rentcars-cli-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const previousExitCode = process.exitCode;
  t.after(() => { process.exitCode = previousExitCode; });
  process.exitCode = 0;
  t.mock.method(console, "log", () => {});
  const error = t.mock.method(console, "error", () => {});
  const close = t.mock.fn(async () => {});
  t.mock.method(RentCarsScraper.prototype, "launchSharedSession", async () => ({ close }));
  let calls = 0;
  t.mock.method(RentCarsScraper.prototype, "run", async () => outcomeFor(++calls));
  const printSummary = t.mock.fn();
  const outputCsv = path.join(directory, "offers.csv");
  await runCli([], {
    loadConfig: () => ({
      locations: ["A", "B"], pickupDateOptions: ["2027-01-10", "2027-01-11"],
      durationDays: [2, 3], sortOrders: ["price"], artifactsDir: directory, outputCsv
    }),
    printSummary
  });
  assert.equal(close.mock.callCount(), 1);
  assert.equal(printSummary.mock.callCount(), 1);
  const [results, failures] = printSummary.mock.calls[0].arguments;
  const csv = fs.readFileSync(outputCsv, "utf8").trimEnd().split("\n");
  return { calls, results, failures, csv, error, exitCode: process.exitCode };
}

test("cli stops both loops on the first denial even without offers", async (t) => {
  const run = await runCliScenarios(t, () => ({
    results: [], failures: [{ location: "A", error: "HTTP 403" }], accessDenied: true
  }));
  assert.equal(run.calls, 1);
  assert.equal(run.exitCode, 21);
  assert.equal(run.csv.length, 1, "header only");
  assert.equal(run.failures.length, 1);
  assert.match(run.error.mock.calls[0].arguments[0], /denied access.*remaining scenarios/i);
});

test("cli keeps offers and errors from earlier scenarios and the denied scenario", async (t) => {
  const run = await runCliScenarios(t, (call) => ({
    results: [{ location: "A", provider: `Provider${call}`, totalPrice: 100 * call }],
    failures: [{ location: "B", error: call === 1 ? "timeout" : "HTTP 429" }],
    accessDenied: call === 2
  }));
  assert.equal(run.calls, 2);
  assert.equal(run.exitCode, 21);
  assert.deepEqual(run.results.map(row => row.provider), ["Provider1", "Provider2"]);
  assert.deepEqual(run.failures.map(row => [row.durationDays, row.error]), [[2, "timeout"], [3, "HTTP 429"]]);
  assert.equal(run.csv.length, 3);
  assert.match(run.csv[1], /,2,2027-01-10,2027-01-12,Provider1,/);
  assert.match(run.csv[2], /,3,2027-01-10,2027-01-13,Provider2,/);
});

test("cli continues after ordinary failures and exits with 1 when no offers were found", async (t) => {
  const run = await runCliScenarios(t, () => ({
    results: [], failures: [{ location: "A", error: "timeout" }], accessDenied: false
  }));
  assert.equal(run.calls, 4);
  assert.equal(run.failures.length, 4);
  assert.equal(run.exitCode, 1);
  assert.equal(run.error.mock.callCount(), 0);
});

test("sequential mode reuses one page and CDP session per scenario, detaches listeners, and resets on failure", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rentcars-reuse-page-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  t.mock.method(console, "log", () => {});
  const events = [];
  t.mock.method(global, "setTimeout", (callback, ms) => {
    events.push(ms === 500 ? "pause" : "backoff");
    return setImmediate(callback);
  });

  const createdPages = [];
  let cdpSessions = 0;
  const makeFakePage = () => {
    const listeners = new Set();
    let closed = false;
    const page = {
      listeners,
      setDefaultTimeout() {},
      setDefaultNavigationTimeout() {},
      mainFrame: () => ({}),
      goto: async (url) => {
        if (url === "about:blank") events.push(`blank (${listeners.size} listeners)`);
        return { status: () => 200 };
      },
      on: (_event, fn) => listeners.add(fn),
      off: (_event, fn) => listeners.delete(fn),
      isClosed: () => closed,
      close: async () => { events.push("close"); closed = true; },
      screenshot: async () => {},
      content: async () => "",
      url: () => "https://rentcars.pl"
    };
    createdPages.push(page);
    return page;
  };
  const sharedContext = {
    newPage: async () => makeFakePage(),
    newCDPSession: async () => {
      cdpSessions += 1;
      return { send: async () => {} };
    },
    close: async () => {}
  };

  let shouldFailTarget = null;
  const makeSubject = () => {
    const subject = scraper({ artifactsDir: directory, requestDelayMs: 500 });
    subject.resolveLocationSearchTargets = async () => [
      { location: "A", value: "1" },
      { location: "B", value: "2" },
      { location: "C", value: "3" }
    ];
    subject.acceptCookies = async () => {};
    subject.dismissObstructiveOverlays = async () => {};
    subject.fillSearchForm = async (_page, target) => {
      events.push(target.location);
      if (target.location === shouldFailTarget) {
        shouldFailTarget = null;
        throw new Error("Could not find the RentCars.pl search button.");
      }
    };
    subject.submitSearch = async () => {};
    subject.waitForResults = async () => {};
    subject.waitForCollectorOffers = async () => {};
    subject.collectOffersFromCurrentPage = async () => [{
      provider: "MM Cars Rental",
      totalPrice: 200,
      currency: "PLN",
      priceMode: "insurance",
      priceVerified: true,
      transmission: "automatic"
    }];
    subject.loadAdditionalResultPages = async () => ({ mmCoverageComplete: true, rankingCoverageComplete: true });
    return subject;
  };

  // All 3 airports succeed -> 1 shared page, 1 CDP session, 0 leaked listeners, closed at end of scenario.
  const okResult = await makeSubject().run({ browser: {}, context: sharedContext });
  assert.equal(okResult.successfulCheckCount, 3);
  assert.equal(createdPages.length, 1);
  assert.equal(cdpSessions, 1);
  assert.equal(createdPages[0].listeners.size, 0);
  assert.equal(createdPages[0].isClosed(), true);
  assert.deepEqual(events, ["A", "blank (0 listeners)", "pause", "B", "blank (0 listeners)", "pause", "C", "close"]);

  // Target B fails once -> shared page is closed and discarded; C and retry B get a fresh page.
  events.length = 0;
  shouldFailTarget = "B";
  const retryResult = await makeSubject().run({ browser: {}, context: sharedContext });
  assert.equal(retryResult.successfulCheckCount, 3);
  assert.equal(createdPages.length, 3, "failed check must discard the shared page and allocate a clean one");
  assert.equal(cdpSessions, 3);
  assert.ok(createdPages.every((page) => page.isClosed() && page.listeners.size === 0));
  assert.deepEqual(events, ["A", "blank (0 listeners)", "pause", "B", "close", "pause", "C",
    "blank (0 listeners)", "backoff", "B", "close"]);
});

test("a failed reset discards the page even with no delay and preserves the completed check", async (t) => {
  t.mock.method(console, "log", () => {});
  const subject = scraper({ artifactsDir: os.tmpdir(), requestDelayMs: 0 });
  subject.resolveLocationSearchTargets = async () => [{ location: "A" }, { location: "B" }];
  const events = [];
  let pages = 0;
  const context = {
    async newPage() {
      const id = ++pages;
      return {
        id,
        async goto(url, options) {
          events.push([url, options.waitUntil, options.timeout]);
          throw new Error("Navigation interrupted");
        },
        async close() { events.push(`close ${id}`); }
      };
    }
  };
  subject.runSingleLocation = async (_browser, target, _context, page) => {
    events.push(`${target.location} ${page.id}`);
    return succeeded;
  };
  const result = await subject.run({ browser: {}, context });
  assert.equal(result.successfulCheckCount, 2);
  assert.deepEqual(events, ["A 1", ["about:blank", "commit", 1000], "close 1", "B 2", "close 2"]);
});
