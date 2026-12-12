"use strict";
// Vercel function: every /api/* request is rewritten here (see vercel.json).
const { handle } = require("../lib/app");

module.exports = (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const p = url.searchParams.get("path");
  const route = p ? "/api/" + p.replace(/^\/+/, "") : url.pathname;
  return handle(req, res, route);
};
