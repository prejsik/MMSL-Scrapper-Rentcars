#!/usr/bin/env node

const fs = require("node:fs");
const { parseArgs } = require("node:util");
const { writeHtmlReport } = require("./reportHtml");
const { buildWorkbook } = require("./reportXlsx");
const { buildOvhReportMetadata } = require("./ovhPlan");
const { buildDailyNotification } = require("./dailyNotification");

async function prepareOvhReports(args) {
  const required = ["input", "html", "xlsx", "meta", "notification", "profile", "run-id", "start-dates", "durations"];
  const { values } = parseArgs({
    args,
    options: Object.fromEntries(required.map((name) => [name, { type: "string" }]))
  });
  for (const name of required) {
    if (!values[name]) throw new Error(`Missing --${name} for OVH report generation.`);
  }

  const payload = JSON.parse(fs.readFileSync(values.input, "utf8"));
  const htmlPath = writeHtmlReport(payload, values.html);
  console.log(`RentCars.pl HTML report saved to ${htmlPath}`);
  await buildWorkbook(payload).xlsx.writeFile(values.xlsx);
  console.log(`RentCars.pl Excel summary saved to ${values.xlsx}`);

  const metadata = buildOvhReportMetadata(payload, {
    reportProfile: values.profile,
    runId: values["run-id"]
  });
  fs.writeFileSync(values.meta, `${JSON.stringify(metadata, null, 2)}\n`);
  fs.writeFileSync(values.notification, buildDailyNotification(payload, {
    expectedStartDates: values["start-dates"],
    expectedDurations: values.durations
  }));
}

if (require.main === module) {
  prepareOvhReports(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

module.exports = { prepareOvhReports };
