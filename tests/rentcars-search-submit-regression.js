const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");
const { RentCarsScraper, shouldRetryLocationOutcome } = require("../src/rentcars/scraper");

function searchPage(t, { buttonAfter = 0, resultAfter = 0, clickError = null, validation = false } = {}) {
  let polls = 0;
  let clicks = 0;
  let clickedAt = null;
  const hidden = { first() { return this; }, filter() { return this; }, isVisible: async () => false };
  const button = {
    first() { return this; },
    isVisible: async () => clicks === 0 && polls >= buttonAfter,
    click: async () => { clicks++; if (clickError) throw clickError; clickedAt = polls; }
  };
  const scraper = new RentCarsScraper({ timeoutMs: 60 });
  scraper.acceptCookies = async () => {};
  scraper.dismissObstructiveOverlays = async () => {};
  scraper.looksLikeSearchPage = async () => clickedAt != null && polls - clickedAt >= resultAfter;
  scraper.hasPickupLocationValidationError = async () => validation && clicks > 0;
  const page = {
    locator: selector => selector === "#elementsubmit" ? button : hidden,
    getByRole: () => hidden,
    waitForLoadState: async () => {},
    waitForTimeout: async () => { polls++; t.mock.timers.tick(10); }
  };
  return { scraper, page, clicks: () => clicks };
}

test("search waits for a delayed button instead of treating it as absent", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const fixture = searchPage(t, { buttonAfter: 2 });
  await fixture.scraper.submitSearch(fixture.page);
  assert.equal(fixture.clicks(), 1);
});

test("search waits for delayed results after one click", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const fixture = searchPage(t, { resultAfter: 3 });
  await fixture.scraper.submitSearch(fixture.page);
  assert.equal(fixture.clicks(), 1);
});

test("search preserves click errors rather than misreporting a missing button", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const error = new Error("Click timed out: element detached");
  const fixture = searchPage(t, { clickError: error });
  await assert.rejects(fixture.scraper.submitSearch(fixture.page), error);
  assert.equal(fixture.clicks(), 1);
});

test("search distinguishes an unresponsive submission from a missing button", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const fixture = searchPage(t, { resultAfter: Infinity });
  await assert.rejects(fixture.scraper.submitSearch(fixture.page), /Search submission timed out/);
  assert.equal(fixture.clicks(), 1);
});

test("search still rejects invalid pickup and actually missing controls", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const invalid = searchPage(t, { validation: true, resultAfter: Infinity });
  await assert.rejects(invalid.scraper.submitSearch(invalid.page), /Pick-up location was not accepted/);
  const missing = searchPage(t, { buttonAfter: Infinity });
  await assert.rejects(missing.scraper.submitSearch(missing.page), /Could not find the RentCars.pl search button/);
  assert.equal(missing.clicks(), 0);
});

test("fast search keeps both initialization waits and skips only an uneventful final check", async (t) => {
  if (!fs.existsSync(chromium.executablePath())) return t.skip("Chromium is not installed");
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true });
  const scraper = new RentCarsScraper({
    baseUrl: "https://rentcars.pl", speedMode: "fast", timeoutMs: 5000,
    pickupDate: "2027-01-03", dropoffDate: "2027-01-05", pickupTime: "10:00", dropoffTime: "10:00"
  });
  const waits = [];
  const wait = page.waitForTimeout.bind(page);
  page.waitForTimeout = ms => { waits.push(ms); return wait(ms); };
  await page.setContent(`
    <form id="form-cars-search">
      <select id="pickup-location_place"><option value="2">Test</option></select>
      <select id="return-location_place"><option value="2">Test</option></select>
      <input id="pickup-date"><input id="return-date">
      <select id="time_range-time_start"><option>10:00</option></select>
      <select id="time_range-time_end"><option>10:00</option></select>
      <button id="elementsubmit">Szukaj</button>
    </form>
    <script>
      const form = document.querySelector("form");
      setTimeout(() => form.reset(), 300);
      form.onsubmit = event => {
        event.preventDefault();
        document.body.insertAdjacentHTML("beforeend", '<div class="car-search-result-item">OK</div>');
        window.submitted = document.querySelector("#pickup-date").value;
      };
    </script>`);
  await scraper.dismissObstructiveOverlays(page);
  await scraper.fillSearchForm(page, { location: "Test", value: "2" });
  await scraper.submitSearch(page);
  assert.equal(await page.evaluate(() => window.submitted), scraper.config.pickupDate);
  assert.deepEqual(waits, [200, 200, 300]);

  page.waitForTimeout = ms => { waits.push(ms); return Promise.resolve(); };

  async function expectFinalWait(setup) {
    await page.evaluate(setup);
    waits.length = 0;
    await scraper.dismissObstructiveOverlays(page, { beforeSubmit: true });
    assert.deepEqual(waits, [200]);
  }
  // A popup can appear after filling, even when both earlier checks found nothing.
  await expectFinalWait(() => document.body.insertAdjacentHTML("beforeend",
    '<div id="popupsmart-container-late" style="position:fixed;inset:0"></div>'));
  assert.equal(await page.locator("#popupsmart-container-late").count(), 0);
  await expectFinalWait(() => {
    const dialog = document.body.appendChild(document.createElement("dialog"));
    dialog.showModal();
  });
  assert.equal(await page.locator("dialog[open]").count(), 0);
  await expectFinalWait(() => { document.body.style.overflow = "hidden"; });
  assert.equal(await page.evaluate(() => document.body.style.overflow), "");
  await expectFinalWait(() => {
    document.body.insertAdjacentHTML("beforeend", '<button class="close" onclick="window.closedPopup = true">X</button>');
  });
  assert.equal(await page.evaluate(() => window.closedPopup), true);
  await page.evaluate(() => document.querySelector(".close").remove());
  await expectFinalWait(() => {
    Object.defineProperty(document, "readyState", { configurable: true, value: "interactive" });
  });
  await page.evaluate(() => { delete document.readyState; });
  await expectFinalWait(() => { document.querySelector("#elementsubmit").disabled = true; });
  await expectFinalWait(() => {
    document.querySelector("#elementsubmit").disabled = false;
    document.querySelector("#pickup-date").value = "";
  });
});

for (const outcome of ["success", "failure"]) {
  test(`session cancels the browser close timer on ${outcome}`, async (t) => {
    const close = t.mock.fn(async () => {
      if (outcome === "failure") throw new Error("Browser disconnected");
    });
    t.mock.method(chromium, "launch", async () => ({ close }));
    const session = await new RentCarsScraper({ locationConcurrency: 2 }).launchSharedSession();
    const timer = {};
    t.mock.method(global, "setTimeout", () => timer);
    const cancel = t.mock.method(global, "clearTimeout", () => {});

    await session.close();
    assert.equal(close.mock.callCount(), 1);
    assert.equal(cancel.mock.callCount(), 1);
    assert.equal(cancel.mock.calls[0].arguments[0], timer);
  });
}

test("session waits up to five seconds for an unresponsive browser", async (t) => {
  t.mock.method(chromium, "launch", async () => ({ close: () => new Promise(() => {}) }));
  const session = await new RentCarsScraper({ locationConcurrency: 2 }).launchSharedSession();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let finished = false;
  const closing = session.close().then(() => { finished = true; });
  t.mock.timers.tick(4999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false);
  t.mock.timers.tick(1);
  await closing;
});

test("Playwright navigation Timeout from failed daily runs is eligible for a local retry", () => {
  for (const message of [
    "page.goto: Timeout 30000ms exceeded.",
    "locator.click: Timeout 30000ms exceeded.",
    "Search submission timed out waiting for RentCars.pl results."
  ]) {
    assert.equal(shouldRetryLocationOutcome({ error: new Error(message) }), true, message);
  }
  assert.equal(shouldRetryLocationOutcome({ error: new Error("Unsupported configuration value.") }), false);
});

test("a navigation timeout retries only the failed airport within the same scenario", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rentcars-timeout-retry-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  t.mock.method(global, "setTimeout", (callback) => { setImmediate(callback); return 0; });
  t.mock.method(chromium, "launch", async () => ({ close: async () => {} }));
  t.mock.method(console, "log", () => {});
  const scraper = new RentCarsScraper({ artifactsDir: directory, locationConcurrency: 2,
    sortOrders: ["price_insurance"] });
  scraper.resolveLocationSearchTargets = async () => [
    { requestedLocation: "Krakow", location: "Krakow airport", value: "1" },
    { requestedLocation: "Katowice", location: "Katowice airport", value: "2" }
  ];
  const calls = { Krakow: 0, Katowice: 0 };
  scraper.runSingleLocation = async (_browser, target) => {
    calls[target.requestedLocation]++;
    if (target.requestedLocation === "Krakow" && calls.Krakow === 1) {
      return { ok: false, error: new Error("page.goto: Timeout 30000ms exceeded.") };
    }
    const offer = { provider: "Test provider", totalPrice: 100, currency: "PLN" };
    return { ok: true, results: [offer], cheapest: offer, mmCoverageComplete: true, rankingCoverageComplete: true };
  };
  const result = await scraper.run();
  assert.deepEqual(calls, { Krakow: 2, Katowice: 1 });
  assert.equal(result.successfulCheckCount, 2);
  assert.deepEqual(result.failures, []);
  assert.ok(result.expectedTargets.every((target) => target.mmCoverageComplete));
  assert.ok(result.expectedTargets.every((target) => target.rankingCoverageComplete));
});
