const test = require("node:test");
const assert = require("node:assert/strict");
const { existsSync } = require("node:fs");
const { chromium } = require("playwright");
const { buildDetailRows, buildWorkbook } = require("../src/rentcars/reportXlsx");
const { buildHtmlReport } = require("../src/rentcars/reportHtml");

const location = "Gdansk Lotnisko";
const sortOrder = "price_insurance";

function scenario(prices, coverage = true, overrides = {}) {
  return {
    start_date: "2026-09-27",
    rental_days: 2,
    expected_locations: [location],
    sort_orders: [{ order: sortOrder }],
    expected_targets: [{ location, sort_order: sortOrder, mm_coverage_complete: coverage }],
    results: prices.map(([provider_name, daily_price]) => ({
      provider_name, daily_price, total_price: daily_price * 2,
      pickup_location: location, sort_order: sortOrder, rental_days: 2,
      currency: "PLN", transmission: "automatic", price_verified: true
    })),
    errors: [],
    ...overrides
  };
}

function payload(scenarios) {
  return { run_status: "complete", sort_orders: [sortOrder], scenarios };
}

function sheetRow(workbook, name, row = 5) {
  const sheet = workbook.getWorksheet(name);
  const values = {};
  sheet.getRow(4).eachCell((cell, column) => {
    values[String(cell.value)] = sheet.getCell(row, column).value;
  });
  return values;
}

test("Excel excludes inapplicable gaps from medians and pricing recommendations", () => {
  const data = payload([
    ...Array.from({ length: 4 }, () => scenario([["MM Cars Rental", 100], ["Other", 120]])),
    ...Array.from({ length: 4 }, () => scenario([["Other", 100], ["MM Cars Rental", 110]])),
    ...Array.from({ length: 2 }, () => scenario([["Other", 100]]))
  ]);
  const rows = buildDetailRows(data);
  assert.equal(rows[0].gap_to_top1_daily, null);
  assert.equal(rows[8].gap_to_top1_daily, null);
  assert.equal(rows[4].room_if_top1_daily, null);
  const workbook = buildWorkbook(data);
  const airport = sheetRow(workbook, "By airport");
  assert.equal(airport["Median Gap To Top1 Daily"], 10);
  assert.equal(airport["Avg Gap To Top1 Daily"], 10);
  assert.equal(airport["Median Room If Top1 Daily"], 20);
  const recommendation = sheetRow(workbook, "Recommendations");
  assert.equal(recommendation["Proposed Reduction Pln Daily"], 10);
});

test("Excel falls back to rental total when daily price is null or blank", () => {
  for (const missing of [null, "", " "]) {
    const input = scenario([["MM Cars Rental", 110], ["Other", 100]]);
    input.results[0].daily_price = missing;
    const [row] = buildDetailRows(payload([input]));
    assert.equal(row.mm_daily, 110);
    assert.equal(row.mm_rank, 2);
  }
});

test("Excel separates incomplete MM searches from confirmed absence in statistics", () => {
  const data = payload([
    scenario([["Other", 100]], false),
    scenario([["Other", 100]], true),
    scenario([["MM Cars Rental", 100], ["Other", 120]], true)
  ]);
  const details = buildDetailRows(data);
  assert.equal(details[0].check_status, "incomplete");
  assert.equal(details[0].mm_status, "unknown");
  assert.equal(details[1].mm_status, "missing");
  assert.equal(details[2].mm_status, "present");
  const workbook = buildWorkbook(data);
  const airport = sheetRow(workbook, "By airport");
  assert.equal(airport["Valid Checks"], 2);
  assert.equal(airport["Mm Missing"], 1);
  assert.equal(airport["Mm Unknown"], 1);
  assert.equal(airport["Mm Top1 Pct"], 0.5);
  const quality = sheetRow(workbook, "Data quality");
  assert.equal(quality.Status, "incomplete");
  assert.match(quality.Error, /incomplete/i);
});

test("Excel does not suggest pricing changes when all MM searches are unknown", () => {
  const workbook = buildWorkbook(payload([scenario([["Other", 100]], false)]));
  const recommendation = sheetRow(workbook, "Recommendations");
  assert.equal(recommendation["Mm Missing Pct"], null);
  assert.equal(recommendation["Proposed Reduction Pln Daily"], 0);
  assert.equal(recommendation["Proposed City Fee Pln Daily"], 0);
  assert.match(recommendation.Action, /incomplete|insufficient/i);
});

test("HTML distinguishes unknown MM from confirmed absence and filters them separately", () => {
  const html = buildHtmlReport(payload([
    scenario([["Other", 100]], false),
    scenario([["Other", 100]], true)
  ]));
  const rows = html.match(/<tr class="(?:even|odd)"[^>]*>[\s\S]*?<\/tr>/g);
  assert.equal(rows.length, 2);
  assert.match(rows[0], /data-mm-state-all="unknown"/);
  assert.match(rows[0], /data-mm-state-automatic="unknown"/);
  assert.doesNotMatch(rows[0], /Brak MM/);
  assert.match(rows[1], /data-mm-state-all="missing"/);
  assert.match(html, /value="unknown"/);
  assert.match(html, /brak MM Cars Rental: 1/);
  assert.match(html, /niepotwierdzona obecno\u015b\u0107 MM: 1/);
});

test("HTML shares a transmission cell only when both text and highlighting match", () => {
  const input = scenario([["MM Cars Rental", 100], ["Manual", 105], ["Automatic", 130]]);
  input.results[1].transmission = "manual";
  const html = buildHtmlReport(payload([input]));

  // The runner-up changes, so the same MM price gets a different highlight.
  assert.match(html, /offer-view-automatic">Automatic<\/span>/);
  assert.match(html, /offer-view-all">Manual<\/span>/);
  assert.match(html, /offer-view-automatic mm mm-top1-gap-30">100\.00 PLN\/day<\/span>/);
  assert.match(html, /offer-view-all mm">100\.00 PLN\/day<\/span>/);
  assert.match(html, /<td class="view-cell"><span class="offer-view offer-view-both rank-cell">Top 1<\/span><\/td>/);
});

let sharedBrowserPromise = null;
function getSharedBrowser() {
  if (!sharedBrowserPromise) {
    sharedBrowserPromise = chromium.launch();
  }
  return sharedBrowserPromise;
}
test.after(async () => {
  if (!sharedBrowserPromise) return;
  const browser = await sharedBrowserPromise.catch(() => null);
  await browser?.close?.().catch(() => {});
});

test("HTML reserves space only for visible rows on small screens and renders print normally", async (t) => {
  if (!existsSync(chromium.executablePath())) return t.skip("Chromium is not installed");
  const browser = await getSharedBrowser();
  const context = await browser.newContext({ offline: true, viewport: { width: 390, height: 844 } });
  t.after(() => context.close());
  const page = await context.newPage();
  const input = scenario([["Other", 100]], true, { expected_locations: [location, "Centrum"] });
  await page.setContent(buildHtmlReport(payload(Array(20).fill(input))));
  const rows = page.locator("tbody tr:not([hidden])");
  const grid = page.locator("tbody").nth(10);
  const visibility = () => grid.evaluate((body) => getComputedStyle(body).contentVisibility);
  const height = (row) => row.getBoundingClientRect().height;
  assert.equal(await visibility(), "auto");
  assert.equal(await rows.count(), 20);
  const rowHeight = await rows.first().evaluate(height);
  assert.equal(await grid.evaluate(height), rowHeight);
  await page.selectOption("#filter-location-type", "all");
  assert.equal(await rows.count(), 40);
  assert.equal(await grid.evaluate(height), 2 * rowHeight + 10);
  await page.selectOption("#filter-location-type", "airport");
  assert.equal(await grid.evaluate(height), rowHeight);
  assert.equal(await page.locator("tbody").last().evaluate((body) => getComputedStyle(body).contentVisibility), "visible");

  await page.setViewportSize({ width: 721, height: 844 });
  assert.equal(await visibility(), "visible");
  await page.setViewportSize({ width: 720, height: 844 });
  assert.equal(await visibility(), "auto");
  await page.emulateMedia({ media: "print" });
  assert.equal(await visibility(), "visible");

  await page.emulateMedia({ media: "screen" });
  assert.equal(await visibility(), "auto");
  await page.locator("style").evaluate((style) => {
    style.textContent = style.textContent.replace("(overflow-anchor: auto)", "(unsupported-anchor: auto)");
  });
  assert.equal(await visibility(), "visible");
});

test("HTML applies restored filters immediately and rechecks hidden rows when filters change", async (t) => {
  if (!existsSync(chromium.executablePath())) return t.skip("Chromium is not installed");
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true });
  const input = scenario([["MM Cars Rental", 100], ["Other", 180]], true, {
    expected_locations: [location, "Centrum"]
  });
  input.results[0].transmission = "manual";
  const later = { ...input, start_date: "2026-09-28" };
  const html = buildHtmlReport(payload([input, later, { ...later, rental_days: 3 }]));
  // Simulate restored form values before the report script runs.
  await page.setContent(html.replace("<script>", `<script>
    document.querySelector("#filter-date").value = "${input.start_date}";
    document.querySelector("#filter-transmission").value = "automatic";
    document.querySelector("#filter-duration input[value='2']").checked = true;
    document.querySelector("#filter-state input[value='missing']").checked = true;
    document.querySelector("#filter-top1 input[value='high']").checked = true;
  </script><script>`));
  const check = async (counts) => {
    const actual = await page.locator(".scenario").evaluateAll((sections) => sections.map((section) => [
      section.hidden, section.querySelectorAll("tbody tr:not([hidden])").length,
      section.style.getPropertyValue("--visible-rows")
    ]));
    assert.deepEqual(actual, counts.map((count) => [count === 0, count, String(count)]));
  };
  const toggle = (id, value) => page.locator(`#filter-${id} input[value="${value}"]`).evaluate((box) => box.click());
  await check([1, 0, 0]);
  // Reapplying the same filters should not rewrite visibility or the transmission mode.
  const writes = await page.evaluate(() => {
    const observer = new MutationObserver(() => {});
    observer.observe(document.body, { subtree: true, attributeFilter: ["hidden", "data-offer-view"] });
    document.querySelector("#filter-date").dispatchEvent(new Event("input"));
    const count = observer.takeRecords().length;
    observer.disconnect();
    return count;
  });
  assert.equal(writes, 0);
  await page.fill("#filter-date", later.start_date);
  await check([0, 1, 0]);
  await page.selectOption("#filter-transmission", "all");
  await check([0, 0, 0]);
  await toggle("state", "top1-gap-30");
  await check([0, 0, 0]);
  await toggle("top1", "normal");
  await check([0, 1, 0]);
  await toggle("state", "top1-gap-30");
  await check([0, 0, 0]);
  await page.selectOption("#filter-transmission", "automatic");
  await check([0, 1, 0]);
  await toggle("duration", "3");
  await page.fill("#filter-date", "");
  await check([1, 1, 1]);
  await toggle("state", "unknown");
  await page.selectOption("#filter-location-type", "all");
  await check([2, 2, 2]);
  await toggle("location", "Centrum");
  await check([1, 1, 1]);
  assert.deepEqual(await page.locator("tbody tr:not([hidden]) .location").allTextContents(), Array(3).fill("Centrum"));
});

test("mobile filters drop cached grid heights and keep the last matching rows ready", async (t) => {
  if (!existsSync(chromium.executablePath())) return t.skip("Chromium is not installed");
  const browser = await getSharedBrowser();
  const context = await browser.newContext({ offline: true, viewport: { width: 390, height: 844 } });
  t.after(() => context.close());
  const page = await context.newPage();
  const input = scenario([["Other", 100]], true, { expected_locations: [location, "Centrum"] });
  const later = { ...input, start_date: "2026-09-28" };
  await page.setContent(buildHtmlReport(payload([...Array(30).fill(input), later])));
  await page.addStyleTag({ content: "td { font-size: 16px !important; }" });
  const settle = () => page.evaluate(async () => {
    for (let frame = 0; frame < 5; frame++) await new Promise(requestAnimationFrame);
  });
  const grid = page.locator("tbody").nth(14);
  const height = (element) => element.getBoundingClientRect().height;
  await page.selectOption("#filter-location-type", "all");
  await grid.evaluate((element) => element.scrollIntoView());
  await settle();
  await page.evaluate(() => window.scrollTo(0, 0));
  await settle();
  await page.selectOption("#filter-location-type", "airport");
  await page.fill("#filter-date", input.start_date);
  await settle();
  assert.equal(await grid.evaluate(height), await page.locator("tbody").first().evaluate(height));
  const last = page.locator(".scenario:not([hidden]) tbody").last();
  assert.equal(await last.evaluate((element) => getComputedStyle(element).contentVisibility), "visible");
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await settle();
  assert.ok(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight - scrollY <= 1));
});

test("observed MM stays present in HTML even when the automatic search is incomplete", () => {
  const input = scenario([["MM Cars Rental", 100], ["Other", 120]], false);
  input.results[0].transmission = "manual";
  const html = buildHtmlReport(payload([input]));
  assert.match(html, /data-mm-state-automatic="unknown"/);
  assert.doesNotMatch(html, /data-mm-state-all="(?:missing|unknown)"/);
  assert.equal(buildDetailRows(payload([input]))[0].mm_status, "present");
});

test("HTML distinguishes unread competitors from exhausted results without hiding known MM", () => {
  const unfinished = scenario([["MM Cars Rental", 100]]);
  unfinished.expected_targets[0].ranking_coverage_complete = false;
  const exhausted = scenario([["MM Cars Rental", 100]]);
  exhausted.expected_targets[0].ranking_coverage_complete = true;
  const html = buildHtmlReport(payload([unfinished, exhausted]));
  const rows = html.match(/<tr class="(?:even|odd)"[^>]*>[\s\S]*?<\/tr>/g);
  assert.match(rows[0], /Niepe\u0142ne dane/);
  assert.doesNotMatch(rows[0], /Not available/);
  assert.match(rows[0], /Top 1/);
  assert.match(rows[0], /100\.00 PLN\/day/);
  assert.doesNotMatch(rows[1], /Niepe\u0142ne dane/);
  assert.match(rows[1], /Not available/);
});

test("failed checks and checks without offers are not confirmed MM absence", () => {
  const data = payload([
    scenario([["Other", 100]], true, { errors: [{ location, sort_order: sortOrder, error: "timeout" }] }),
    scenario([], true)
  ]);
  const html = buildHtmlReport(data);
  assert.doesNotMatch(html, /data-mm-state-all="missing"/);
  assert.match(html, /brak MM Cars Rental: 0/);
  assert.equal(sheetRow(buildWorkbook(data), "By airport")["Mm Missing"], 0);
});

test("Top1 competitors uses the same eligible checks as airport statistics", () => {
  const workbook = buildWorkbook(payload([
    scenario([["Other", 100]], false),
    scenario([["Other", 100]], true),
    scenario([["Other", 100]], true, { errors: [{ location, error: "timeout" }] })
  ]));
  assert.equal(sheetRow(workbook, "Top1 competitors")["Top1 Count"], 1);
});

test("legacy reports without coverage flags retain their absence interpretation", () => {
  for (const targets of [undefined, [{ location, sort_order: sortOrder }]]) {
    const data = payload([scenario([["Other", 100]], true, { expected_targets: targets })]);
    const [detail] = buildDetailRows(data);
    assert.equal(detail.mm_status, "missing");
    assert.equal(detail.check_status, "ok");
    assert.match(buildHtmlReport(data), /data-mm-state-all="missing"/);
  }
});

test("each report reads the source arrays once across locations and sort orders", () => {
  for (const build of [buildHtmlReport, buildDetailRows]) {
    const input = scenario([["Other", 100]], true, {
      expected_locations: [location, "A", "B"],
      sort_orders: [sortOrder, "price"]
    });
    let offerReads = 0;
    let targetReads = 0;
    const offer = input.results[0];
    const target = input.expected_targets[0];
    Object.defineProperty(input.results, 0, { get() { offerReads++; return offer; } });
    Object.defineProperty(input.expected_targets, 0, { get() { targetReads++; return target; } });
    build(payload([input]));
    assert.equal(offerReads, 1);
    assert.equal(targetReads, 1);
  }
});

test("offer locations and sort orders keep their distinct HTML and Excel matching rules", () => {
  const input = scenario([], true, {
    sort_orders: [{ order: sortOrder }, "suggested", "price"],
    results: [
      { pickup_location: location.toUpperCase(), location, sort_order: sortOrder, provider_name: "HTML only", total_price: 50 },
      { pickup_location: ` ${location} `, sort_order: sortOrder, provider_name: "Excel only", total_price: 60 },
      { location, provider_name: "Default order", total_price: 70 },
      { location, sort_order: "PRICE", provider_name: "Wrong order", total_price: 10 }
    ],
    top_3_by_location: { [location]: {
      [sortOrder]: [{ provider_name: "Ignored legacy", total_price: 1 }],
      price: [{ provider_name: "Legacy price", total_price: 30 }]
    } }
  });
  const data = payload([input]);
  const rows = buildHtmlReport(data).match(/<tr class="(?:even|odd)"[^>]*>[\s\S]*?<\/tr>/g);
  assert.equal(rows.length, 3);
  assert.match(rows[0], /HTML only/);
  assert.match(rows[1], /Default order/);
  assert.match(rows[2], /Legacy price/);
  assert.doesNotMatch(rows.join(""), /Excel only|Wrong order|Ignored legacy/);
  assert.deepEqual(buildDetailRows(data).map((row) => row.top1_provider), ["Excel only", "Default order", ""]);
});

test("coverage normalizes spaces and case, respects sort scope and counts any explicit false", () => {
  const input = scenario([["Other", 100]], true, { sort_orders: [sortOrder, "price"] });
  input.results.push({ ...input.results[0], sort_order: "price" });
  input.expected_targets.push(
    { location: " GDANSK   lotnisko ", sort_order: "price", mm_coverage_complete: false },
    { location, sort_order: "price", mm_coverage_complete: true },
    { location: " gdansk  LOTNISKO ", ranking_coverage_complete: false }
  );
  const data = payload([input]);
  const html = buildHtmlReport(data);
  const rows = html.match(/<tr class="(?:even|odd)"[^>]*>[\s\S]*?<\/tr>/g);
  assert.match(rows[0], /data-mm-state-all="missing"/);
  assert.match(rows[0], /Niepełne dane/);
  assert.match(rows[1], /data-mm-state-all="unknown"/);
  assert.match(html, /brak MM Cars Rental: 1/);
  assert.deepEqual(buildDetailRows(data).map((row) => row.mm_status), ["missing", "unknown"]);
});

test("Excel reports the first exact error but normalized errors also affect coverage", () => {
  const input = scenario([["Other", 100]], true, { sort_orders: [sortOrder, "price"], errors: [
    { location: " GDANSK  Lotnisko ", error: "Different spelling" },
    { location, sort_order: "price", error: "First" },
    { location, error: "Any order" },
    { location, sort_order: sortOrder, error: "Last" }
  ] });
  input.results.push({ ...input.results[0], sort_order: "price" });
  const data = payload([input]);
  const details = () => buildDetailRows(data).filter((row) => row.location === location);
  assert.deepEqual(details().map((row) => row.error), ["Any order", "First"]);
  input.errors = input.errors.slice(0, 1);
  assert.deepEqual(details().map((row) => row.check_status), ["incomplete", "incomplete"]);
  assert.doesNotMatch(buildHtmlReport(data), /data-mm-state-all="missing"/);
});

test("Excel and HTML preserve the same source order for equal-price providers", () => {
  for (const prices of [
    [["Z Rental", 100], ["MM Cars Rental", 100]],
    [["MM Cars Rental", 100], ["A Rental", 100]]
  ]) {
    const data = payload([scenario(prices)]);
    const expectedRank = prices[0][0] === "MM Cars Rental" ? 1 : 2;
    const [detail] = buildDetailRows(data);
    assert.equal(detail.mm_rank, expectedRank);
    assert.equal(detail.top1_provider, prices[0][0]);
    const html = buildHtmlReport(data);
    assert.match(html, new RegExp(`offer-view-both rank-cell">Top ${expectedRank}<`));
    assert.equal(sheetRow(buildWorkbook(data), "Details")["Mm Rank"], expectedRank);
  }
});

test("empty partial report exports a readable workbook with its error status", async () => {
  const workbook = buildWorkbook({
    ...payload([]), run_status: "partial", completed_scenario_count: 0,
    expected_scenario_count: 780, expected_check_count: 7020
  });
  assert.equal(workbook.getWorksheet("Overview").getCell("B5").value, "partial");
  assert.equal(sheetRow(workbook, "Details").Status, "No data");
  assert.equal(sheetRow(workbook, "Data quality").Status, "partial");
  const ExcelJS = require("exceljs");
  const reopened = new ExcelJS.Workbook();
  await reopened.xlsx.load(await workbook.xlsx.writeBuffer());
  assert.equal(reopened.worksheets.length, 8);
  assert.equal(reopened.getWorksheet("Details").getTables().length, 1);
});
