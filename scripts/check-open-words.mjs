#!/usr/bin/env node
/**
 * Fails when the public tree names how the product is sold (ADR-027): the
 * gateway enforces limits and records facts; plans, billing and the like
 * belong to an extension. Scans every tracked text file.
 *
 *   node scripts/check-open-words.mjs
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

// Also "plan limit"/"plan code" in any spelling (PLAN_LIMIT, planLimit, plan_limit_…) and tiers: the gateway's caps
// are limits, whoever sets them. "plan" alone stays allowed (a project plan, a query plan).
const WORDS =
  /\b(subscriptions?|invoic\w*|billing|overages?|sso|dunning|pricing|tiers?)\b|(?<![a-z])plan[ _-]?(limit|code)/i;

/** Paths (exact, or a prefix ending in "/") that may use the words, and why. */
const ALLOWED = [
  { path: "scripts/check-open-words.mjs", reason: "the word list itself" },
  { path: "pnpm-lock.yaml", reason: "third-party package metadata" },
];

const allowed = (file) => ALLOWED.some((a) => (a.path.endsWith("/") ? file.startsWith(a.path) : file === a.path));
const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
const hits = [];

for (const file of files) {
  if (allowed(file)) continue;

  let text;

  try {
    text = readFileSync(file, "utf8");
  } catch {
    continue; // deleted in the working tree
  }

  if (text.includes("\0")) continue;

  text.split("\n").forEach((line, i) => {
    const m = WORDS.exec(line);

    if (m) hits.push(`${file}:${i + 1}: "${m[0]}"`);
  });
}

if (hits.length > 0) {
  console.error(`Commercial words in the public tree (ADR-027); move them to the extension or reword:\n`);
  for (const h of hits) console.error(`  ${h}`);
  process.exit(1);
}

console.log(`No commercial words in ${files.length} tracked files.`);
