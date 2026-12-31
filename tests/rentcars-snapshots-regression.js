const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { buildRootPayload } = require("../src/rentcars/run");
const { createSnapshotWriter } = require("../src/rentcars/snapshots");

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rentcars-progress-"));
  const savePath = path.join(directory, "wyniki", "postęp.json");
  const writer = createSnapshotWriter({ savePath, jsonOnly: true });
  t.after(() => {
    writer.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { writer, savePath, read: () => fs.readFileSync(savePath, "utf8") };
}

function snapshot(scenarios, accessDenied = false) {
  return buildRootPayload({
    config: { baseUrl: "local", locations: ["Łódź"], sortOrders: ["price"], transmission: "any" },
    scenarios, expectedScenarioCount: 12, expectedCheckCount: 12, accessDenied,
    startedAt: "2026-12-01T10:00:00Z", durationMs: scenarios.length * 100
  });
}

test("each progress file stands alone with up-to-date counts, UTF-8, errors and denial", (t) => {
  const { writer, savePath, read } = fixture(t);
  const scenarios = [];
  for (let i = 0; i < 12; i++) {
    if (i === 2) fs.unlinkSync(savePath);
    if (i === 5) fs.truncateSync(savePath, 7);
    if (i === 8) fs.appendFileSync(savePath, "stale tail");
    scenarios.push(i === 3 || i === 11
      ? { errors: [{ error: "Błąd połączenia" }] }
      : { successful_check_count: 1, results: [{ location: 'Łódź "Łódź" 🚗', price: i }] });
    const payload = snapshot(scenarios, i === 11);
    writer.progress(payload);
    assert.deepEqual(JSON.parse(read()), payload);
  }
  const last = snapshot(scenarios, true);
  assert.equal(last.run_status, "complete_with_errors");
  writer.final(last);
  assert.equal(read(), JSON.stringify(last, null, 2) + "\n");
  writer.close();
  assert.deepEqual(fs.readdirSync(path.dirname(savePath)), ["postęp.json"]);
});

test("short writes are retried, a shorter footer is truncated and previous scenarios are reused", (t) => {
  const { writer, read } = fixture(t);
  const write = fs.writeSync;
  let bytes = 0;
  t.mock.method(fs, "writeSync", (fd, buffer, start, length, offset) => {
    const n = write(fd, buffer, start, Math.min(37, length), offset);
    bytes += n;
    return n;
  });
  const payload = snapshot([{ description: "ż".repeat(10000) }]);
  writer.progress({ ...payload, note: "x".repeat(2000) });
  writer.progress(payload);
  bytes = 0;
  writer.progress(payload);
  assert.deepEqual(JSON.parse(read()), payload);
  assert.ok(bytes < 2000, "the large scenario should already be on disk");
});

test("an interrupted write keeps the last readable snapshot", (t) => {
  const { writer, read } = fixture(t);
  const first = snapshot([{ successful_check_count: 1 }]);
  writer.progress(first);
  const write = fs.writeSync;
  let calls = 0;
  t.mock.method(fs, "writeSync", (fd, buffer, start, length, offset) =>
    calls++ === 0 ? write(fd, buffer, start, 10, offset) : 0);
  assert.throws(() => writer.progress(snapshot([...first.scenarios, { errors: [] }])), /write RentCars/);
  assert.deepEqual(JSON.parse(read()), first);
});

test("the runner prints exactly the full final file on --json and stops on refusal", (t) => {
  const { savePath, read } = fixture(t);
  const runner = require.resolve("../src/rentcars/run");
  const stub = `
    const { RentCarsScraper } = require(${JSON.stringify(require.resolve("../src/rentcars/scraper"))});
    RentCarsScraper.prototype.launchSharedSession = async () => ({ close() {} });
    let calls = 0;
    RentCarsScraper.prototype.run = async () => ++calls === 1
      ? { results: [{ provider: "A", location: "Łódź", totalPrice: 1, source: "ż".repeat(60000) }], failures: [] }
      : { results: [], failures: [{ location: "Łódź", error: "HTTP 403" }], accessDenied: true };
    require("node:module").runMain();
  `;
  const run = spawnSync(process.execPath, ["-e", stub, runner, "--json", "--save", savePath,
    "--config", "rentcars.config.example.json", "--locations=Łódź", "--start-dates=2027-01-01", "--durations-days=1,2,3", "--request-delay-ms=0"],
    { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
  assert.equal(run.status, 21, run.stderr);
  const payload = JSON.parse(read());
  assert.equal(payload.access_denied, true);
  assert.equal(payload.scenario_count, 2);
  assert.equal(payload.is_partial, true);
  assert.equal(run.stdout.length, read().length);
  assert.equal(run.stdout, read());
});

test("a filesystem without hard links still gets every complete snapshot", (t) => {
  const { writer, read } = fixture(t);
  t.mock.method(fs, "linkSync", () => { throw Object.assign(new Error("unsupported"), { code: "ENOTSUP" }); });
  const scenarios = [];
  for (let i = 0; i < 4; i++) {
    scenarios.push({ scenario_id: i });
    const payload = snapshot(scenarios);
    writer.progress(payload);
    assert.deepEqual(JSON.parse(read()), payload);
  }
});
