const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { chromium } = require("playwright");

const ROOT = path.resolve(__dirname, "..");
const TEST_FILES = [
  "tests/run-rentcars-tests.js",
  "tests/rentcars-report-regression.js",
  "tests/rentcars-pagination-regression.js",
  "tests/rentcars-merge-coverage-regression.js",
  "tests/rentcars-parser-regression.js",
  "tests/rentcars-price-mapping-regression.js",
  "tests/rentcars-workflow-regression.js",
  "tests/rentcars-watchdog-recovery-regression.js",
  "tests/rentcars-morning-regression.js",
  "tests/rentcars-search-submit-regression.js",
  "tests/rentcars-pages-regression.js",
  "tests/rentcars-report-recovery-regression.js",
  "tests/rentcars-access-denied-regression.js",
  "tests/rentcars-less-work-regression.js",
  "tests/rentcars-snapshots-regression.js",
  "tests/rentcars-xlsx-styles.test.js"
];

async function main() {
  let server = null;
  const env = { ...process.env };
  if (fs.existsSync(chromium.executablePath())) {
    server = await chromium.launchServer();
    env.RENTCARS_BROWSER_WS_ENDPOINT = server.wsEndpoint();
  }

  try {
    const code = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--test", ...TEST_FILES], {
        cwd: ROOT,
        env,
        stdio: "inherit"
      });
      child.on("error", reject);
      child.on("close", (status) => resolve(status ?? 1));
    });
    process.exitCode = code;
  } finally {
    if (server) {
      await server.close().catch(() => {});
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
