const test = require("node:test");
const assert = require("node:assert/strict");
const { buildScenarioPayload } = require("../src/rentcars/run");
const { formatMoney } = require("../src/rentcars/utils");

function mappedOffer(basePrice, protectedPrice) {
  const payload = buildScenarioPayload({
    config: { sortOrders: ["price_insurance"] },
    scenarioConfig: {
      pickupDate: "2026-09-27", pickupTime: "10:00",
      dropoffDate: "2026-09-30", dropoffTime: "10:00",
      baseUrl: "https://rentcars.pl"
    },
    durationDays: 3,
    results: [{
      provider: "MM Cars Rental", pickupLocation: "Warszawa, Lotnisko-Okecie",
      location: "Warszawa", sortOrder: "price_insurance", priceMode: "insurance",
      totalPrice: 420, basePrice, protectedPrice,
      priceVerified: true, currency: "PLN", transmission: "automatic", source: "network"
    }],
    failures: []
  });
  return payload.results[0];
}

test("missing optional prices never fabricate an insurance surcharge", () => {
  for (const missing of [null, undefined, "", " "]) {
    const noBase = mappedOffer(missing, 420);
    assert.equal(noBase.base_price, null);
    assert.equal(noBase.insured_price, 420);
    assert.equal(noBase.insurance_surcharge, null);
    const noInsured = mappedOffer(360, missing);
    assert.equal(noInsured.insured_price, null);
    assert.equal(noInsured.insurance_surcharge, null);
  }
});

test("explicit prices including zero retain their insurance difference", () => {
  assert.equal(mappedOffer("360", "420").insurance_surcharge, 60);
  assert.equal(mappedOffer(0, 60).insurance_surcharge, 60);
});

test("money keeps two decimal places when switching currencies and switching back", () => {
  for (const currency of ["PLN", "JPY", "USD", "PLN"]) {
    const expected = new Intl.NumberFormat("en-US", {
      style: "currency", currency, minimumFractionDigits: 2, maximumFractionDigits: 2
    });
    for (const value of [1234.567, 0, -4.5]) {
      assert.equal(formatMoney(value, currency), expected.format(value));
    }
  }
});

test("money preserves plain amounts, invalid currency labels and missing prices", () => {
  assert.equal(formatMoney(1234.5), "1234.50");
  assert.equal(formatMoney(1234.5, "pln"), "1234.50 pln");
  assert.equal(formatMoney(1234.5, "zł"), "1234.50 zł");
  for (const value of [NaN, Infinity, -Infinity, "12", null, undefined]) {
    assert.equal(formatMoney(value, "PLN"), "");
  }
});

test("money reuses only the last currency and retries after a formatter error", (t) => {
  formatMoney(1, "PLN");
  const NumberFormat = t.mock.method(Intl, "NumberFormat");
  assert.equal(formatMoney(1, "USD"), "$1.00");
  assert.equal(formatMoney(2, "USD"), "$2.00");
  assert.equal(NumberFormat.mock.callCount(), 1);
  NumberFormat.mock.mockImplementationOnce(function () { throw new RangeError(); });
  assert.equal(formatMoney(3, "EUR"), "3.00 EUR");
  assert.equal(formatMoney(4, "EUR"), "€4.00");
  assert.equal(formatMoney(5, "USD"), "$5.00");
  assert.equal(NumberFormat.mock.callCount(), 4);
});
