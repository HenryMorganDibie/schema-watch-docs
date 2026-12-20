#!/usr/bin/env node
/**
 * Thally drift watcher.
 *
 * The framework updater never touches `.github/**` (userOwnedNeverOverwrite), so
 * a site's CI can silently fall behind the starter and make every update fail.
 * This script compares this repo against the latest public starter and reports:
 *   1. user-owned `.github` files that differ from or are missing versus the starter
 *   2. the pinned workflow CLI versus the latest published @thallylabs/cli
 *   3. open framework update PRs and whether their checks are failing
 *
 * Usage: node .github/scripts/thally-drift.mjs <starter-dir> [--report report.md]
 * Exit code: 0 = in sync, 1 = drift found, 2 = could not run.
 * Network-dependent checks (npm, GitHub API) are skipped with a note when offline.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [starterDir, ...rest] = process.argv.slice(2);
const reportFlag = rest.indexOf("--report");
const reportPath = reportFlag >= 0 ? rest[reportFlag + 1] : null;
if (!starterDir || !existsSync(join(starterDir, "starter-release.json"))) {
  console.error("usage: thally-drift.mjs <starter-dir> [--report file]");
  process.exit(2);
}

const sh = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], ...opts }).trim();
const tryRun = (fn) => { try { return fn(); } catch { return null; } };

// Files a site may add on its own; they are not drift.
const LOCAL_ONLY_OK = new Set([
  ".github/workflows/verify-docs.yml",
  ".github/workflows/thally-drift.yml",
  ".github/scripts/thally-drift.mjs",
  // Maintainer-only starter release helpers are intentionally not shipped to sites.
  ".github/scripts/prepare-ci-refresh.mjs",
  ".github/scripts/prepare-ci-refresh.test.mjs",
]);

const findings = [];
const notes = [];

// 1. User-owned .github files versus the starter
const starterFiles = sh("git", ["-C", starterDir, "ls-files", ".github"]).split("\n").filter(Boolean);
const behind = [];
const missing = [];
for (const file of starterFiles) {
  if (LOCAL_ONLY_OK.has(file)) continue;
  const theirs = readFileSync(join(starterDir, file));
  if (!existsSync(file)) { missing.push(file); continue; }
  if (!theirs.equals(readFileSync(file))) behind.push(file);
}
const starterSha = sh("git", ["-C", starterDir, "rev-parse", "--short=12", "HEAD"]);
if (behind.length || missing.length) {
  findings.push({
    title: "User-owned CI files differ from the current starter",
    detail: [
      `Compared with \`thallylabs/starter@${starterSha}\`. The framework updater never refreshes \`.github/**\`, so these need a manual sync:`,
      ...behind.map((f) => `- \`${f}\` differs`),
      ...missing.map((f) => `- \`${f}\` is missing`),
    ].join("\n"),
  });
}

// 2. Pinned workflow CLI versus latest published CLI
const toolingPkg = ".github/thally-tooling/package.json";
const pinned = existsSync(toolingPkg)
  ? JSON.parse(readFileSync(toolingPkg, "utf8")).dependencies?.["@thallylabs/cli"]
  : null;
const latest = tryRun(() => sh("npm", ["view", "@thallylabs/cli", "version"]));
if (!latest) notes.push("Skipped the CLI version check (npm registry unreachable).");
else if (pinned && pinned !== latest) {
  // The starter pin is the source of truth (covered by the file comparison above),
  // so a newer npm release is informational, and the latest checker runs below.
  notes.push(`Workflow CLI pin is ${pinned}; the latest published \`@thallylabs/cli\` is ${latest}.`);
}

// 2b. Run the latest published checker, to catch new content rules early
if (latest) {
  let output = "";
  let failed = false;
  try {
    output = execFileSync("npx", ["--yes", `--package=@thallylabs/cli@${latest}`, "thally", "check", "--ci", "."],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 300_000 });
  } catch (error) {
    failed = true;
    output = `${error.stdout ?? ""}${error.stderr ?? ""}`;
  }
  const summary = output.split("\n").filter((l) => /thally check:|::(error|warning)/.test(l)).slice(-15);
  if (failed) {
    findings.push({
      title: `The latest \`thally check\` (${latest}) fails`,
      detail: ["```text", ...summary, "```"].join("\n"),
    });
  } else {
    notes.push(`Latest \`thally check\` (${latest}): ${summary.at(-1) ?? "passed"}`);
  }
}

// 3. Open framework update PRs and their check results
const repo = process.env.GITHUB_REPOSITORY;
if (!repo || !process.env.GH_TOKEN) {
  notes.push("Skipped the update PR check (no GITHUB_REPOSITORY or GH_TOKEN).");
} else {
  const prs = tryRun(() => JSON.parse(sh("gh", ["api", `repos/${repo}/pulls?state=open&per_page=50`])));
  for (const pr of prs ?? []) {
    if (!pr.head.ref.startsWith("automation/thally-framework-")) continue;
    const runs = tryRun(() => JSON.parse(sh("gh", ["api", `repos/${repo}/commits/${pr.head.sha}/check-runs`])));
    const failed = (runs?.check_runs ?? []).filter((r) => r.conclusion === "failure").map((r) => r.name);
    if (failed.length) {
      findings.push({
        title: `Framework update #${pr.number} is failing`,
        detail: `[#${pr.number}](${pr.html_url}) fails: ${failed.map((n) => `\`${n}\``).join(", ")}. ${behind.length || missing.length ? "Sync the CI files listed above first; they are the usual cause." : "Open the failing check's log to see whether the update or the site content is at fault."}`,
      });
    }
  }
}

const lines = [
  "<!-- thally-drift-report -->",
  findings.length
    ? `## Thally drift: ${findings.length} item(s) need attention`
    : "## Thally drift: in sync",
  "",
  `Checked against \`thallylabs/starter@${starterSha}\` on ${new Date().toISOString().slice(0, 10)}.`,
  "",
  ...findings.flatMap((f) => [`### ${f.title}`, "", f.detail, ""]),
  ...(notes.length ? ["**Notes:**", ...notes.map((n) => `- ${n}`), ""] : []),
];
const report = lines.join("\n");
console.log(report);
if (reportPath) writeFileSync(reportPath, report);
process.exit(findings.length ? 1 : 0);
