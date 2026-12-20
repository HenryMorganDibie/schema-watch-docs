/** Customer workflow must fail closed before unsupported or unsafe updates. */
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { parse } from 'yaml'

const workflow = parse(readFileSync('.github/workflows/update-framework.yml', 'utf8'))
const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'))
const job = workflow.jobs.update

test('customer dispatch excludes the canonical template and non-default branches', () => {
  assert.match(job.if, /github\.repository != 'thallylabs\/starter'/)
  assert.match(job.if, /github\.event\.repository\.default_branch/)
  assert.deepEqual(workflow.permissions, { contents: 'read' })
  assert.deepEqual(job.permissions, { contents: 'write', 'pull-requests': 'write', actions: 'write' })
  assert.equal(job.environment, undefined)
  assert.doesNotMatch(JSON.stringify(workflow), /RELEASE_COORDINATOR|runtime_ref|starter-runtime-contract/)
})

test('rejects an old published CLI before applying or creating a pull request', () => {
  const apply = job.steps.find(step => step.id === 'update').run
  const capability = apply.indexOf("grep -q -- '--require-complete'")
  const mutation = apply.indexOf('starter update --apply --require-complete')
  assert.ok(capability >= 0 && capability < mutation)
  assert.match(apply.slice(capability, mutation), /exit 1/)
  const pr = job.steps.find(step => step.id === 'pull-request')
  assert.equal(pr.if, "steps.update.outputs.changed == 'true'")
  assert.match(pr.run, /git ls-remote --exit-code --heads/)
  assert.doesNotMatch(pr.run, /--force|gh pr merge|push origin.*BASE_BRANCH/)
})

test('token-suppressed pull requests dispatch the same secret-free validation', () => {
  assert.equal(ci.on.workflow_dispatch.inputs.base_sha.required, true)
  assert.deepEqual(ci.permissions, { contents: 'read' })
  assert.match(ci.jobs.verify.if, /startsWith\(github\.ref, 'refs\/heads\/automation\/thally-framework-'/)
  assert.match(ci.jobs.verify.if, /github\.ref != format\('refs\/heads\/\{0\}', github\.event\.repository\.default_branch\)/)
  const validate = job.steps.find(step => step.name === 'Run update pull request validation')
  assert.equal(validate.if, "steps.pull-request.outputs.needs_dispatch == 'true'")
  assert.match(validate.run, /gh workflow run ci\.yml --ref "\$UPDATE_BRANCH"/)
  const plan = ci.jobs.verify.steps.find(step => step.id === 'plan')
  assert.match(plan.env.BASE_SHA, /inputs\.base_sha/)
})


test('weekly checks reuse the customer guards and published complete-update requirement', () => {
  assert.deepEqual(workflow.on.schedule, [{ cron: '43 3 * * 2' }])
  assert.match(job.if, /github\.repository != 'thallylabs\/starter'/)
  assert.match(job.if, /github\.event\.repository\.default_branch/)
  const canonical = parse(readFileSync('.github/workflows/sync-runtime.yml', 'utf8'))
  assert.equal(canonical.on.schedule, undefined)
  assert.equal(canonical.jobs.sync.if, "github.repository == 'thallylabs/starter'")
  assert.match(job.steps.find(step => step.id === 'update').run, /grep -q -- '--require-complete'/)
  assert.doesNotMatch(JSON.stringify(workflow), /gh pr merge/)
})

test('existing open update PRs are retained without overwriting or dispatching CI again', () => {
  const run = job.steps.find(step => step.id === 'pull-request').run
  const existingBranch = run.slice(run.indexOf('if git ls-remote'), run.indexOf('current_base='))
  assert.match(existingBranch, /gh pr view "\$branch" --json url,state,baseRefName,headRefName/)
  assert.match(existingBranch, /\.state == "OPEN" and \.baseRefName == \$base and \.headRefName == \$head/)
  assert.match(existingBranch, /needs_dispatch=false/)
  assert.match(existingBranch, /exit 0/)
  assert.match(existingBranch, /without a matching open pull request/)
  assert.match(existingBranch, /exit 1/)
  assert.doesNotMatch(existingBranch, /git push|git commit|gh workflow run/)
})

test('workflow changes require separate write access and a successful push before PR creation', t => {
  const root = mkdtempSync(join(tmpdir(), 'weekly-customer-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const run = job.steps.find(step => step.id === 'pull-request').run
  const guard = run.indexOf('workflow_changes=')
  assert.ok(guard > run.indexOf('current_base=') && guard < run.indexOf('git checkout -b'))
  mkdirSync(join(root, '.github/workflows'), { recursive: true })
  writeFileSync(join(root, '.github/workflows/ci.yml'), 'name: CI\n')
  // Exercise the real publication shell with local Git status and no network.
  const script = `
    set -euo pipefail
    git() {
      case "$1" in
        status|init) command git "$@" ;;
        push) echo PUSH; return "$PUSH_STATUS" ;;
        checkout|commit|config|add) echo "$1" ;;
        *) exit 99 ;;
      esac
    }
    gh() { [[ "$1 $2" == "pr create" ]] && echo PR_CREATED; }
    git init -q
    branch=fixture
    ${run.slice(guard)}
  `
  const publish = (agent, status) => spawnSync('bash', ['-c', script], {
    cwd: root, encoding: 'utf8',
    env: {
      PATH: process.env.PATH, HOME: root, RUNNER_TEMP: root, GITHUB_OUTPUT: join(root, 'output'),
      BASE_BRANCH: 'main', HAS_AGENT_TOKEN: String(agent), PUSH_STATUS: String(status),
    },
  })
  const denied = publish(false, 0)
  assert.equal(denied.status, 1)
  assert.match(denied.stdout, /--apply --require-complete/)
  assert.doesNotMatch(denied.stdout, /checkout|PUSH|PR_CREATED/)
  const rejected = publish(true, 1)
  assert.equal(rejected.status, 1)
  assert.match(rejected.stdout, /PUSH[\s\S]*workflow write permissions/)
  assert.doesNotMatch(rejected.stdout, /PR_CREATED/)
  const authorized = publish(true, 0)
  assert.equal(authorized.status, 0, authorized.stderr)
  assert.match(authorized.stdout, /PUSH\nPR_CREATED/)
  assert.match(readFileSync(join(root, 'output'), 'utf8'), /needs_dispatch=false/)
  rmSync(join(root, '.github/workflows/ci.yml'))
  const ordinary = publish(false, 0)
  assert.equal(ordinary.status, 0, ordinary.stderr)
  assert.match(readFileSync(join(root, 'output'), 'utf8'), /needs_dispatch=true/)
})
