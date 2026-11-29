const { app } = require("electron");

import("./main.mjs").catch((error) => {
  console.error(error);
  app.exit(1);
});
