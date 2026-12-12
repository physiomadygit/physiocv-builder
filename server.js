"use strict";
// Runs PhysioCV Builder as a normal Node server (local, Render, any VPS).
const http = require("http");
const { handle, ensureDb } = require("./lib/app");

const PORT = process.env.PORT || 3000;
if (!process.env.DATABASE_URL && !process.env.POSTGRES_URL) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}
ensureDb()
  .then(() => http.createServer((req, res) => handle(req, res)).listen(PORT, () => console.log("PhysioCV Builder listening on " + PORT)))
  .catch((e) => { console.error("Database setup failed", e); process.exit(1); });
