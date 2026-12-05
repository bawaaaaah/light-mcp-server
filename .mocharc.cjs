const { join } = require("node:path");

// absolute paths: the setup files are found from any working directory (`cd test && npx mocha <file>`)
module.exports = {
  "node-option": ["import=tsx"],
  require: [join(__dirname, "test/setup/temp-dir.ts"), join(__dirname, "test/setup/no-unhandled-errors.ts")],
};
