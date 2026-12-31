#!/usr/bin/env node

const path = require("path");
const { loadConfig, printHelp } = require("./config");
const { printSummary, writeCsvReport } = require("./report");

const ACCESS_DENIED_EXIT_CODE = 21;

async function runCli(argv = process.argv.slice(2), deps = {}) {
  try {
    const config = (deps.loadConfig || loadConfig)(argv);
    if (config.help) {
      (deps.printHelp || printHelp)();
      return;
    }

    console.log("RentCars.pl scraper started");
    console.log(`Locations: ${config.locations.join(", ")}`);
    console.log(`Pickup options: ${config.pickupDateOptions.join(", ")} ${config.pickupTime}`);
    console.log(`Drop-off time: ${config.dropoffTime}`);
    console.log(`Durations (days): ${config.durationDays.join(", ")}`);
    console.log(`Sort orders: ${config.sortOrders.join(", ")}`);
    console.log("");

    const ScraperClass = deps.RentCarsScraper || require("./scraper").RentCarsScraper;
    const allResults = [];
    const allFailures = [];
    let runDenied = false;
    const sharedSession = await new ScraperClass(config).launchSharedSession();

    try {
      scenarioLoop:
      for (const pickupDate of config.pickupDateOptions) {
        for (const durationDays of config.durationDays) {
          const scenarioDropoffDate = addDaysToIsoDate(pickupDate, durationDays);
          const scenarioConfig = {
            ...config,
            pickupDate,
            dropoffDate: scenarioDropoffDate,
            artifactsDir: path.join(config.artifactsDir, `start-${pickupDate}`, `days-${durationDays}`)
          };

          console.log(
            `Duration ${durationDays} day${durationDays === 1 ? "" : "s"}: `
            + `${scenarioConfig.pickupDate} ${scenarioConfig.pickupTime} -> `
            + `${scenarioConfig.dropoffDate} ${scenarioConfig.dropoffTime}`
          );

          const scraper = new ScraperClass(scenarioConfig);
          const { results, failures, accessDenied } = await scraper.run(sharedSession);

          allResults.push(
            ...results.map((item) => ({
              ...item,
              durationDays,
              pickupDate: scenarioConfig.pickupDate,
              dropoffDate: scenarioConfig.dropoffDate
            }))
          );

          allFailures.push(
            ...failures.map((item) => ({
              ...item,
              durationDays,
              pickupDate: scenarioConfig.pickupDate,
              dropoffDate: scenarioConfig.dropoffDate
            }))
          );

          console.log("");
          if (accessDenied) {
            runDenied = true;
            console.error("RentCars.pl denied access. The remaining scenarios were not requested.");
            break scenarioLoop;
          }
        }
      }
    } finally {
      await sharedSession.close();
    }

    console.log("");
    (deps.printSummary || printSummary)(allResults, allFailures);

    const csvPath = (deps.writeCsvReport || writeCsvReport)(config.outputCsv, allResults);
    console.log("");
    console.log(`CSV saved to: ${csvPath}`);

    if (runDenied) {
      process.exitCode = ACCESS_DENIED_EXIT_CODE;
    } else if (!allResults.length) {
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

function addDaysToIsoDate(dateString, daysToAdd) {
  const baseDate = new Date(`${dateString}T00:00:00Z`);
  baseDate.setUTCDate(baseDate.getUTCDate() + daysToAdd);
  return baseDate.toISOString().slice(0, 10);
}

if (require.main === module) {
  runCli();
}

module.exports = { runCli };
