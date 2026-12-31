"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const ExcelJS = require("exceljs");
const { buildWorkbook } = require("../src/rentcars/reportXlsx");

function scenario(rank, failed = false) {
  const providers = ["A", "B", "C"];
  if (rank) providers.splice(rank - 1, 0, "MM Cars Rental");
  return {
    start_date: "2026-09-27",
    rental_days: 2,
    expected_locations: ["Airport"],
    results: failed ? [] : providers.map((provider_name, index) => ({
      provider_name, daily_price: 100 + index, location: "Airport", sort_order: "price_insurance"
    })),
    errors: failed ? [{ location: "Airport", error: "timeout" }] : []
  };
}

test("Excel reuses finished styles without allowing edits to affect another cell", () => {
  const workbook = buildWorkbook({ scenarios: [scenario(1), scenario(2)] });
  const sheet = workbook.getWorksheet("Details");
  const first = sheet.getCell("I5");
  const second = sheet.getCell("I6");
  assert.equal(first.style, second.style);
  assert.throws(() => { first.numFmt = "0%"; }, TypeError);
  assert.throws(() => { first.font.color.argb = "FFFFFFFF"; }, TypeError);
  first.style = { ...first.style, numFmt: "0%" };
  assert.equal(second.numFmt, '#,##0.00 "PLN"');
  assert.equal(second.font.color.argb, "FF1F2937");
});

test("Excel preserves percentages, rank highlights and blank cell borders after saving", async () => {
  const workbook = buildWorkbook({
    run_status: "complete_with_errors",
    scenarios: [scenario(1), scenario(2), scenario(3), scenario(4), scenario(null), scenario(null, true)]
  });
  const saved = new ExcelJS.Workbook();
  await saved.xlsx.load(await workbook.xlsx.writeBuffer());
  const summary = saved.getWorksheet("Overview");
  assert.equal(summary.getCell("B5").fill.fgColor.argb, "FFFFF2CC");
  assert.equal(summary.getCell("B6").fill?.fgColor, undefined);
  assert.equal(summary.getCell("B15").value, 0.2);
  assert.equal(summary.getCell("B15").numFmt, "0.0%");
  assert.equal(summary.getCell("B14").numFmt, undefined);
  assert.equal(summary.getCell("B16").numFmt, undefined);

  const sheet = saved.getWorksheet("Details");
  const ranks = [5, 6, 7, 8, 9, 10].map(row => sheet.getCell("N" + row));
  assert.deepEqual(ranks.map(cell => cell.value), [1, 2, 3, 4, null, null]);
  assert.deepEqual(ranks.map(cell => cell.fill?.fgColor?.argb),
    ["FFE2F0D9", "FFFFF2CC", "FFFFF2CC", undefined, undefined, "FFFCE4D6"]);
  for (const cell of ranks) {
    assert.equal(cell.numFmt, "#,##0");
    assert.equal(cell.border?.bottom?.style, cell.value === null ? undefined : "hair");
  }
  assert.equal(sheet.getCell("A5").numFmt, "yyyy-mm-dd");
  assert.equal(sheet.getCell("Q5").value, null);
  assert.equal(sheet.getCell("Q5").numFmt, '#,##0.00 "PLN"');
  assert.equal(sheet.getCell("Q5").border?.bottom, undefined);
  assert.equal(sheet.getCell("Q6").border.bottom.style, "hair");
});
