#!/usr/bin/env node
/**
 * Which docs pages did this API change make stale?
 *
 * Reads the SARIF that `schema-watch check --sarif` writes, plus the docs index a
 * Thally site publishes at /api/docs-index, and maps each detected change to the
 * API reference page that documents that operation.
 *
 * Usage:
 *   node scripts/stale-docs.mjs --sarif schema-watch.sarif \
 *     --index https://schema-watch.thally.app/api/docs-index [--strip-prefix /api] \
 *     [--report stale-docs.md]
 *
 * --index accepts a URL or a local JSON file. --strip-prefix removes the API's
 * base path (the `servers` path in the OpenAPI spec) from Schema-Watch paths.
 * Exit codes: 0 no stale pages, 1 stale pages found, 2 invalid input.
 */
import { readFileSync, writeFileSync } from 'node:fs'

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : fallback
}

const sarifPath = arg('sarif')
const indexSource = arg('index')
const stripPrefix = (arg('strip-prefix', '') ?? '').replace(/\/$/, '')
const reportPath = arg('report')
if (!sarifPath || !indexSource) {
  console.error('usage: stale-docs.mjs --sarif <file> --index <url|file> [--strip-prefix /api] [--report file]')
  process.exit(2)
}

async function loadIndex(source) {
  const text = /^https?:\/\//.test(source)
    ? await (await fetch(source, { headers: { accept: 'application/json' } })).text()
    : readFileSync(source, 'utf8')
  const data = JSON.parse(text)
  // Accept either an array of entries or an object holding one.
  const entries = Array.isArray(data) ? data : data.entries ?? data.pages ?? data.items ?? data.documents ?? []
  return entries.filter((e) => e && typeof e.method === 'string' && typeof e.path === 'string')
}

/** "/endpoints/{endpointId}/changes" -> /^\/endpoints\/[^/]+\/changes$/ */
function templateToRegExp(template) {
  const escaped = template
    .split('/')
    .map((segment) => (/^\{[^}]+\}$/.test(segment) ? '[^/]+' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('/')
  return new RegExp(`^${escaped}$`)
}

/** "/api/endpoints/:id/changes" -> "/endpoints/{x}/changes" form for matching */
function normalizeObservedPath(path) {
  let p = path
  if (stripPrefix && (p === stripPrefix || p.startsWith(`${stripPrefix}/`))) p = p.slice(stripPrefix.length) || '/'
  return p.replace(/\/:[^/]+/g, '/{param}')
}

const MESSAGE = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (\S+) \((request|response)\): (.+)$/

const sarif = JSON.parse(readFileSync(sarifPath, 'utf8'))
const results = (sarif.runs ?? []).flatMap((run) => run.results ?? [])
const index = await loadIndex(indexSource)
if (!index.length) {
  console.error('The docs index has no API operations to match against.')
  process.exit(2)
}

const stale = new Map() // page url -> { title, method, path, changes[] }
const unmatched = []
for (const result of results) {
  const match = MESSAGE.exec(result.message?.text ?? '')
  if (!match) continue
  const [, method, observedPath, target, detail] = match
  const normalized = normalizeObservedPath(observedPath)
  const page = index.find((entry) =>
    entry.method.toUpperCase() === method && templateToRegExp(entry.path).test(normalized.replace(/\{param\}/g, 'x')))
  const change = {
    severity: result.level === 'error' ? 'BREAKING' : result.level === 'warning' ? 'WARNING' : 'INFO',
    kind: (result.ruleId ?? '').replace(/^schema-watch\//, ''),
    target,
    detail,
  }
  if (!page) { unmatched.push({ method, observedPath, ...change }); continue }
  const key = page.url ?? page.id
  if (!stale.has(key)) stale.set(key, { title: page.title ?? `${method} ${page.path}`, method, path: page.path, url: page.url, changes: [] })
  stale.get(key).changes.push(change)
}

const lines = [
  '<!-- schema-watch-stale-docs -->',
  stale.size
    ? `## ${stale.size} API reference page(s) are now stale`
    : '## No API reference pages are affected',
  '',
]
if (stale.size) {
  lines.push('| Page | Operation | What changed |', '| --- | --- | --- |')
  for (const page of stale.values()) {
    const changes = page.changes.map((c) => `**${c.severity}** ${c.target}: ${c.detail}`).join('<br>')
    lines.push(`| [${page.title}](${page.url}) | \`${page.method} ${page.path}\` | ${changes} |`)
  }
  lines.push('')
}
if (unmatched.length) {
  lines.push('**Changes on endpoints the docs do not cover yet:**', '')
  for (const u of unmatched) lines.push(`- \`${u.method} ${u.observedPath}\` (${u.target}): ${u.detail}`)
  lines.push('')
}
const report = lines.join('\n')
console.log(report)
if (reportPath) writeFileSync(reportPath, report)
process.exit(stale.size || unmatched.length ? 1 : 0)
