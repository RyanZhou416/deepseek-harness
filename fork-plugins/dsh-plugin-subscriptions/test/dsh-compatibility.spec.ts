import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import semver from 'semver'

// Resolve the repository manifest through its package self-reference, including
// when this test runs from lib-test/test after TypeScript compilation.
const require = createRequire(import.meta.url)
const manifest = require('dsh-plugin-subscriptions/package.json') as {
  devDependencies: Record<string, string>
  peerDependencies: Record<string, string>
  engines?: { dsh?: string }
}

const COHORT = '0.3.0-rc.1'
const peers = Object.entries(manifest.peerDependencies)
  .filter(([name]) => name.startsWith('@deepseek-ai/dsh-'))

test('pins the fork cohort across DSH peer dependencies and engines.dsh', () => {
  assert.equal(manifest.engines?.dsh, COHORT)
  assert.ok(peers.length > 0)
  for (const [name, range] of peers) {
    assert.equal(range, COHORT, `${name}: expected exact cohort ${COHORT}, got ${range}`)
  }
})

test('admits Cordis 4.2 and Schemastery 3.20 matching the repository vendor cohort', () => {
  assert.ok(semver.satisfies('4.2.0', manifest.peerDependencies['@deepseek-ai/cordis']!))
  assert.ok(semver.satisfies('3.20.0', manifest.peerDependencies['@deepseek-ai/schemastery']!))
})
