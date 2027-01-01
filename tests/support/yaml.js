const path = require("node:path");

// Playwright bundles a YAML parser. Resolving the package also works with NODE_PATH, where ../node_modules does not exist.
const root = path.dirname(require.resolve("playwright-core/package.json"));
module.exports = require(path.join(root, "lib/utilsBundle")).yaml;
