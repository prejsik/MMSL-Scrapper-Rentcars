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

test("cookie checks preserve priority, accessible names and retries for late buttons", async (t) => {
  if (!fs.existsSync(chromium.executablePath())) return t.skip("Chromium is not installed");
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true });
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
  const browser = await chromium.launch(subject.resolveLaunchOptions());
  t.after(() => browser.close());
  const context = await subject.createBrowserContext(browser);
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

test("offers already on the page end the wait for network offers", async () => {
  const page = (visible) => ({ locator: () => ({ first: () => ({ isVisible: async () => visible }) }) });
  const empty = { getOffers: () => [] };
  let startedAt = Date.now();
  await scraper().waitForCollectorOffers(page(true), empty, 5000);
  assert.ok(Date.now() - startedAt < 1000);
  startedAt = Date.now();
  await scraper().waitForCollectorOffers(page(false), empty, 600);
  assert.ok(Date.now() - startedAt >= 600, "without results on the page the wait stays");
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
