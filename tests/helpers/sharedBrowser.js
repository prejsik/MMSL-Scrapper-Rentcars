const fs = require("node:fs");
const { chromium } = require("playwright");

async function openTestPage(t, contextOptions = {}) {
  if (!fs.existsSync(chromium.executablePath())) {
    t.skip("Chromium is not installed");
    return null;
  }

  const wsEndpoint = process.env.RENTCARS_BROWSER_WS_ENDPOINT;
  if (wsEndpoint) {
    const browser = await chromium.connect(wsEndpoint);
    const context = await browser.newContext(contextOptions);
    t.after(async () => {
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
    });
    return context.newPage();
  }

  const browser = await chromium.launch();
  t.after(() => browser.close());
  return browser.newPage(contextOptions);
}

module.exports = {
  openTestPage
};
