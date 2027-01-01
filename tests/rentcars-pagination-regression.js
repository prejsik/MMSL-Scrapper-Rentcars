const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { chromium } = require("playwright");

const { RentCarsScraper } = require("../src/rentcars/scraper");
const { loadConfig } = require("../src/rentcars/config");
const path = require("node:path");

function offer(provider, transmission) {
  return {
    provider,
    totalPrice: 200,
    priceVerified: true,
    transmission
  };
}

function resultPage(initialResults = ["initial result"]) {
  let results = [...initialResults];
  return {
    url: () => "https://rentcars.pl/search/test",
    waitForLoadState: async () => {},
    locator: () => ({
      evaluateAll: async () => [...results]
    }),
    getResults: () => [...results],
    setResults: (nextResults) => {
      results = [...nextResults];
    }
  };
}

let sharedBrowser = null;
async function newOfflinePage(t) {
  sharedBrowser ||= chromium.launch();
  const page = await (await sharedBrowser).newPage({ offline: true });
  t.after(() => page.close());
  return page;
}
test.after(async () => { await (await sharedBrowser?.catch(() => null))?.close(); });

const target = {
  location: "Warszawa",
  sortOrder: "price_insurance",
  priceMode: "insurance"
};

test("location IDs skip label searches and missing IDs keep the city fallback order", async (t) => {
  if (!fs.existsSync(chromium.executablePath())) return t.skip("Chromium is not installed");
  const page = await newOfflinePage(t);
  page.waitForTimeout = async () => {};
  const scraper = new RentCarsScraper({ baseUrl: "https://rentcars.pl", pickupTime: "10:00", dropoffTime: "10:00" });
  const fields = (prefix) => `
    <select id="${prefix}-location_place">
      <option value="">Łódź</option>
      <option value="1">Port Łódź</option>
      <option value="2">Łódź, Lotnisko</option>
      <option value="2">Duplikat</option>
      <option value="3">Łódź, Dworzec</option>
      <option value="4">Łódź, Centrum</option>
      <option value="5">Łódź</option>
    </select>
    <span id="select2-${prefix}-location_place-container"></span>
    <input id="${prefix}-date">`;
  await page.setContent(`<form id="form-cars-search">${fields("pickup")}${fields("return")}
    <select id="time_range-time_start"><option>10:00</option></select>
    <select id="time_range-time_end"><option>10:00</option></select></form>`);
  await page.evaluate(() => {
    window.unrelatedReads = 0;
    for (const option of document.querySelectorAll('option[value="1"]')) {
      Object.defineProperty(option, "textContent", {
        get() { window.unrelatedReads++; return this.text; }
      });
    }
  });
  const check = async (value, expected, label) => {
    assert.equal(await scraper.fillRentCarsForm(page, { location: "lodz", value }), true);
    for (const prefix of ["pickup", "return"]) {
      assert.equal(await page.inputValue(`#${prefix}-location_place`), expected);
      assert.equal(await page.textContent(`#select2-${prefix}-location_place-container`), label);
    }
  };
  await check("2", "2", "Łódź, Lotnisko");
  assert.equal(await page.evaluate(() => window.unrelatedReads), 0);
  await check("missing", "5", "Łódź");
  for (const [remove, expected, label] of [
    ["5", "4", "Łódź, Centrum"], ["4", "3", "Łódź, Dworzec"],
    ["3", "2", "Łódź, Lotnisko"], ["2", "1", "Port Łódź"]
  ]) {
    await page.locator(`option[value="${remove}"]`).evaluateAll((options) => options.forEach((option) => option.remove()));
    await check("", expected, label);
  }
});

test("a vanished control never triggers another href lookup or implies exhaustion", async (t) => {
  const scraper = new RentCarsScraper({ maxAdditionalResultPages: 1 });
  const page = resultPage();
  const control = {
    count: async () => 1,
    isVisible: async () => true,
    evaluate: async () => { throw new Error("control disappeared"); },
    getAttribute: t.mock.fn(async () => null),
    click: t.mock.fn(async () => { throw new Error("still gone"); })
  };
  page.locator = page.getByRole = () => ({
    first: () => control,
    filter() { return this; },
    evaluateAll: async () => []
  });
  const coverage = await scraper.loadAdditionalResultPages(page, target, scraper.createResponseCollector(), []);
  assert.deepEqual(coverage, { mmCoverageComplete: false, rankingCoverageComplete: false });
  assert.equal(control.getAttribute.mock.callCount(), 0);
  assert.equal(control.click.mock.callCount(), 1);
});

test("load-more checks keep priority, ignore disabled controls and only retain usable URLs", async (t) => {
  if (!fs.existsSync(chromium.executablePath())) return t.skip("Chromium is not installed");
  const page = await newOfflinePage(t);
  const scraper = new RentCarsScraper({});
  const fallback = '<button>Show more</button><a aria-label="Pokaż więcej" href="/fallback">+</a>';
  for (const [markup, expected] of [
    ['<a href=" /next?page=2 ">+</a>', "/next?page=2"],
    ['<button disabled>+</button>', "/fallback"],
    ['<a href="/off" aria-disabled="true">+</a>', "/fallback"],
    ['<a href="/off" class="is-DISABLED">+</a>', "/fallback"],
    ['<a href="/hidden" hidden>+</a>', "/fallback"],
    ['<button>+</button>', ""],
    ['<a href=" JavaScript:void(0)">+</a>', ""],
    ['<a href="#more">+</a>', ""]
  ]) {
    await page.setContent(`${fallback}<div class="load-more">${markup}</div>`);
    const control = await scraper.findLoadMoreControl(page);
    assert.equal(control.href, expected, markup);
  }
  await page.setContent("<button disabled>Show more</button>");
  assert.equal(await scraper.findLoadMoreControl(page), null);
});

test("a replacement link appearing later still yields its URL and verified prices", async (t) => {
  if (!fs.existsSync(chromium.executablePath())) return t.skip("Chromium is not installed");
  const page = await newOfflinePage(t);
  const scraper = new RentCarsScraper({ transmission: "any", maxAdditionalResultPages: 1, timeoutMs: 5000,
    speedMode: "turbo" });
  await page.setContent(`<div class="load-more"><a href="/old">+</a></div>
    <template><div class="car-search-result-item">
      <div class="company-logo"><img title="Supplier"></div><div>Automatic</div>
      <div class="without-protection"><b class="total-price">150 PLN</b></div>
      <div class="with-protection"><b class="total-price">240 PLN</b></div>
    </div></template>`);
  const link = page.locator(".load-more a[href]").first();
  t.mock.method(page, "locator", () => ({ first: () => link }), { times: 1 });
  t.mock.method(link, "isVisible", async () => {
    await page.evaluate(() => {
      const container = document.querySelector(".load-more");
      container.replaceChildren();
      setTimeout(() => {
        const next = document.createElement("a");
        next.href = "/next";
        next.textContent = "+";
        next.onclick = (event) => {
          event.preventDefault();
          container.replaceWith(document.querySelector("template").content);
        };
        container.append(next);
      }, 200);
    });
    return true;
  });
  const find = t.mock.method(scraper, "findLoadMoreControl");
  const offers = [];
  const coverage = await scraper.loadAdditionalResultPages(page, target, scraper.createResponseCollector(), offers);
  assert.equal((await find.mock.calls[0].result).href, "/next");
  assert.equal(coverage.rankingCoverageComplete, true);
  const row = offers.find((item) => item.provider === "Supplier");
  assert.deepEqual([row.basePrice, row.protectedPrice, row.totalPrice, row.priceVerified], [150, 240, 240, true]);
});

test("default search reads past repeated MM cars until three automatic providers are found", async () => {
  const scraper = new RentCarsScraper(loadConfig([
    "--config", path.join(__dirname, "../rentcars.config.example.json")
  ]));
  const page = resultPage();
  const pages = [
    offer("MM Cars Rental", "manual"),
    offer("MM Cars Rental", "automatic"),
    offer("INTER FLEET", "automatic"),
    offer("INTER FLEET", "manual"),
    offer("GB Rent Warszawa", "automatic")
  ];
  let clicks = 0;
  scraper.findLoadMoreControl = async () => ({ locator: { click: async () => {
    page.setResults([`page ${++clicks}`]);
  } }, href: "" });
  scraper.waitForResults = async () => {};
  scraper.collectOffersFromCurrentPage = async () => [pages[clicks - 1]];
  const offers = [offer("MM Cars Rental", "automatic")];
  const coverage = await scraper.loadAdditionalResultPages(page, target, { getOffers: () => [] }, offers);
  assert.equal(clicks, 5);
  assert.deepEqual([...new Set(offers.map(row => row.provider))], ["MM Cars Rental", "INTER FLEET", "GB Rent Warszawa"]);
  assert.deepEqual(coverage, { mmCoverageComplete: true, rankingCoverageComplete: true });
});

test("a reached page limit preserves observed MM but marks unfinished competitor coverage", async () => {
  const scraper = new RentCarsScraper({ transmission: "any", maxAdditionalResultPages: 1, timeoutMs: 1000 });
  const page = resultPage();
  let clicks = 0;
  scraper.findLoadMoreControl = async () => ({ locator: { click: async () => {
    page.setResults([`page ${++clicks}`]);
  } }, href: "" });
  scraper.waitForResults = async () => {};
  scraper.collectOffersFromCurrentPage = async () => [offer("MM Cars Rental", "manual")];
  const coverage = await scraper.loadAdditionalResultPages(page, target, { getOffers: () => [] },
    [offer("MM Cars Rental", "automatic")]);
  assert.equal(clicks, 1);
  assert.deepEqual(coverage, { mmCoverageComplete: true, rankingCoverageComplete: false });
});

test("exhausted results with fewer than three providers are complete", async () => {
  const scraper = new RentCarsScraper({ transmission: "any", maxAdditionalResultPages: 10 });
  scraper.findLoadMoreControl = async () => null;
  const coverage = await scraper.loadAdditionalResultPages(resultPage(), target, { getOffers: () => [] },
    [offer("MM Cars Rental", "automatic")]);
  assert.deepEqual(coverage, { mmCoverageComplete: true, rankingCoverageComplete: true });
});

test("an oversized pagination setting cannot cause an unbounded search for competitors", async () => {
  const scraper = new RentCarsScraper({ transmission: "any", maxAdditionalResultPages: 100, timeoutMs: 1000 });
  const page = resultPage();
  let clicks = 0;
  scraper.findLoadMoreControl = async () => ({ locator: { click: async () => {
    page.setResults([`page ${++clicks}`]);
  } }, href: "" });
  scraper.waitForResults = async () => {};
  scraper.collectOffersFromCurrentPage = async () => [offer("MM Cars Rental", "automatic")];
  const coverage = await scraper.loadAdditionalResultPages(page, target, { getOffers: () => [] },
    [offer("MM Cars Rental", "automatic")]);
  assert.equal(clicks, 10);
  assert.deepEqual(coverage, { mmCoverageComplete: true, rankingCoverageComplete: false });
});

test("all-cars pagination separately fills automatic competitor and MM coverage", async () => {
  const scraper = new RentCarsScraper({
    transmission: "any",
    maxAdditionalResultPages: 1,
    timeoutMs: 1000
  });
  let clickCount = 0;
  const page = resultPage(["initial results"]);
  scraper.findLoadMoreControl = async () => ({
    locator: {
      click: async () => {
        clickCount += 1;
        page.setResults(["next results"]);
      }
    },
    href: ""
  });
  scraper.waitForResults = async () => {};
  scraper.waitForCollectorOffers = async () => {};
  scraper.collectOffersFromCurrentPage = async () => [
    offer("Automatic C", "automatic"),
    offer("MM Cars Rental", "automatic")
  ];

  const accumulatedOffers = [
    offer("MM Cars Rental", "manual"),
    offer("Manual A", "manual"),
    offer("Automatic A", "automatic"),
    offer("Automatic B", "automatic")
  ];
  const complete = await scraper.loadAdditionalResultPages(
    page,
    target,
    { getOffers: () => [] },
    accumulatedOffers
  );

  assert.deepEqual(complete, { mmCoverageComplete: true, rankingCoverageComplete: true });
  assert.equal(clickCount, 1);
  assert.equal(accumulatedOffers.at(-2).provider, "Automatic C");
  assert.equal(accumulatedOffers.at(-1).provider, "MM Cars Rental");
});

test("all-cars MM coverage stays incomplete when only manual MM is known and more pages remain", async () => {
  const scraper = new RentCarsScraper({
    transmission: "any",
    maxAdditionalResultPages: 1,
    timeoutMs: 1000
  });
  let clickCount = 0;
  const page = resultPage(["initial results"]);
  const loadMoreControl = {
    locator: {
      click: async () => {
        clickCount += 1;
        page.setResults(["next results"]);
      }
    },
    href: ""
  };
  scraper.findLoadMoreControl = async () => loadMoreControl;
  scraper.waitForResults = async () => {};
  scraper.waitForCollectorOffers = async () => {};
  scraper.collectOffersFromCurrentPage = async () => [];

  const complete = await scraper.loadAdditionalResultPages(
    page,
    target,
    { getOffers: () => [] },
    [
      offer("MM Cars Rental", "manual"),
      offer("Automatic A", "automatic"),
      offer("Automatic B", "automatic"),
      offer("Automatic C", "automatic")
    ]
  );

  assert.equal(clickCount, 1);
  assert.deepEqual(complete, { mmCoverageComplete: false, rankingCoverageComplete: true });
});

test("MM plus two other providers completes both all-cars views without another click", async () => {
  const scraper = new RentCarsScraper({
    transmission: "any",
    maxAdditionalResultPages: 1,
    timeoutMs: 1000
  });
  let loadMoreChecks = 0;
  scraper.findLoadMoreControl = async () => {
    loadMoreChecks += 1;
    return { locator: { click: async () => {} }, href: "" };
  };
  scraper.waitForResults = async () => {};
  scraper.waitForCollectorOffers = async () => {};
  scraper.collectOffersFromCurrentPage = async () => [];

  const complete = await scraper.loadAdditionalResultPages(
    resultPage(),
    target,
    { getOffers: () => [] },
    [
      offer("MM Cars Rental", "automatic"),
      offer("Automatic A", "automatic"),
      offer("Automatic B", "automatic")
    ]
  );

  assert.deepEqual(complete, { mmCoverageComplete: true, rankingCoverageComplete: true });
  assert.equal(loadMoreChecks, 0);
});

test("coverage counts only distinct valid providers in the required transmission across sources", async () => {
  for (const [transmission, required, other] of [
    ["dowolna", "automatyczna", "manual"],
    ["automatic", "automat", "manual"],
    ["manualna", "ręczna", "automatic"]
  ]) {
    const scraper = new RentCarsScraper({ transmission, maxAdditionalResultPages: 0 });
    scraper.findLoadMoreControl = async () => ({});
    const collected = [
      offer("Company A", required),
      offer("MM Cars Rental", other),
      offer("Unknown", ""),
      { ...offer("MM Service Lease Polska", required), priceMode: " Insurance ", priceVerified: "true" }
    ];
    const rows = [
      offer(" COMPANY   a ", required),
      offer("Company B", [required]),
      offer("od 100 zł za dzień", required),
      { ...offer("Cheap", required), totalPrice: 39.99 },
      { ...offer("Missing", required), totalPrice: Infinity }
    ];
    const check = () => scraper.loadAdditionalResultPages(resultPage(), target, { getOffers: () => collected }, rows);
    assert.deepEqual(await check(), { mmCoverageComplete: false, rankingCoverageComplete: false }, transmission);
    collected.push({ ...offer("MM Service Lease Polska", { type: required }), totalPrice: "40", priceMode: "insurance" });
    assert.deepEqual(await check(), { mmCoverageComplete: true, rankingCoverageComplete: true }, transmission);
  }
});

test("the DOM shortcut counts all eligible providers without requiring MM or automatic cars", async () => {
  const scraper = new RentCarsScraper({ transmission: "any" });
  const rows = ["Company A", "Company B", "Company C"].map((name) => offer(name, "manual"));
  scraper.extractOffersFromDom = async () => rows;
  let scriptReads = 0;
  scraper.extractOffersFromPageScripts = async () => { scriptReads++; return []; };
  await scraper.collectOffersFromCurrentPage(resultPage(), target);
  assert.equal(scriptReads, 0);
  rows.splice(1, 2, offer("MM Service Lease Polska", "automatic"), offer("MM Cars Rental", "automatic"));
  await scraper.collectOffersFromCurrentPage(resultPage(), target);
  assert.equal(scriptReads, 1);
});

test("pagination accepts a delayed DOM-only result replacement without collector growth", async () => {
  const scraper = new RentCarsScraper({
    transmission: "automatic",
    maxAdditionalResultPages: 1,
    timeoutMs: 1000,
    speedMode: "turbo"
  });
  const collector = scraper.createResponseCollector();
  collector.add([
    offer("MM Cars Rental", "automatic"),
    offer("Automatic A", "automatic")
  ]);
  scraper.collectorWaitTimeoutMs = () => 5000;

  const page = resultPage(["MM Cars Rental", "Automatic A"]);

  scraper.findLoadMoreControl = async () => ({
    locator: {
      click: async () => {
        setTimeout(() => page.setResults(["MM Cars Rental", "Automatic A", "Automatic B"]), 20);
      }
    },
    href: ""
  });
  scraper.waitForResults = async () => {};

  scraper.collectOffersFromCurrentPage = async () => {
    return page.getResults().includes("Automatic B")
      ? [offer("Automatic B", "automatic")]
      : [];
  };

  const accumulatedOffers = [];
  const startedAt = Date.now();
  const complete = await scraper.loadAdditionalResultPages(
    page,
    target,
    collector,
    accumulatedOffers
  );
  const elapsedMs = Date.now() - startedAt;

  assert.deepEqual(complete, { mmCoverageComplete: true, rankingCoverageComplete: true });
  assert.equal(accumulatedOffers.at(-1).provider, "Automatic B");
  // Far below the 5 s limit, yet safe on a busy machine.
  assert.ok(elapsedMs < 4000, `DOM-only update waited ${elapsedMs} ms`);
});

test("a disappearing load-more control is not exhaustion without new result evidence", async () => {
  const scraper = new RentCarsScraper({
    transmission: "automatic",
    maxAdditionalResultPages: 1,
    timeoutMs: 1000,
    speedMode: "turbo"
  });
  scraper.collectorWaitTimeoutMs = () => 50;

  let loadMoreChecks = 0;
  scraper.findLoadMoreControl = async () => {
    loadMoreChecks += 1;
    return loadMoreChecks === 1
      ? { locator: { click: async () => {} }, href: "" }
      : null;
  };
  scraper.waitForResults = async () => {};
  scraper.collectOffersFromCurrentPage = async () => [];

  const complete = await scraper.loadAdditionalResultPages(
    resultPage(["Automatic A", "Automatic B"]),
    target,
    { getOffers: () => [offer("Automatic A", "automatic"), offer("Automatic B", "automatic")] },
    []
  );

  assert.equal(loadMoreChecks, 1);
  assert.deepEqual(complete, { mmCoverageComplete: false, rankingCoverageComplete: false });
});

test("failed pre-click DOM inspection cannot turn unchanged cards into new result evidence", async () => {
  const scraper = new RentCarsScraper({ transmission: "automatic", maxAdditionalResultPages: 1, timeoutMs: 1000 });
  scraper.collectorWaitTimeoutMs = () => 30;
  let inspections = 0;
  const page = {
    url: () => "https://rentcars.pl/search/test",
    waitForLoadState: async () => {},
    locator: () => ({ evaluateAll: async () => {
      if (++inspections === 1) throw new Error("DOM unavailable");
      return ["unchanged cards"];
    } })
  };
  let clicked = false;
  scraper.findLoadMoreControl = async () => clicked ? null
    : { locator: { click: async () => { clicked = true; } }, href: "" };
  scraper.waitForResults = async () => {};
  scraper.collectOffersFromCurrentPage = async () => [offer("Other", "automatic")];
  const complete = await scraper.loadAdditionalResultPages(page, target, { getOffers: () => [] }, []);
  assert.deepEqual(complete, { mmCoverageComplete: false, rankingCoverageComplete: false });
});

test("new collected offers are accepted without a DOM change", async () => {
  const scraper = new RentCarsScraper({ transmission: "automatic", maxAdditionalResultPages: 1, timeoutMs: 1000 });
  const collector = scraper.createResponseCollector();
  collector.add([offer("MM Cars Rental", "automatic"), offer("Other A", "automatic")]);
  scraper.findLoadMoreControl = async () => ({ locator: { click: async () => {
    setTimeout(() => collector.add([offer("Other B", "automatic")]), 20);
  } }, href: "" });
  scraper.waitForResults = async () => {};
  scraper.collectOffersFromCurrentPage = async () => [];
  const complete = await scraper.loadAdditionalResultPages(resultPage(), target, collector, []);
  assert.deepEqual(complete, { mmCoverageComplete: true, rankingCoverageComplete: true });
  assert.equal(collector.getOffers().length, 3);
});
