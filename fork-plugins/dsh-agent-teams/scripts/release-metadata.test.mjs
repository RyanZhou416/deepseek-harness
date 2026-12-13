import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { releaseMetadata } from './release-metadata.mjs'
import { policy, workspacePolicy } from './compatibility.mjs'

const checkedIn = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const fixture = (version, tag) => ({
  ...structuredClone(checkedIn),
  version,
  publishConfig: { ...checkedIn.publishConfig, tag },
})
// A stable `latest` release must be cut from the recommended host, so move the
// whole development cohort there.
const recommendCohort = (version) => {
  const candidate = fixture(version, 'latest')
  for (const name of Object.keys(candidate.devDependencies)) {
    if (name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')) {
      candidate.devDependencies[name] = policy.recommendedHost
    }
  }
  const workspace = structuredClone(workspacePolicy)
  for (const name of Object.keys(workspace.overrides)) {
    if (name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')) {
      workspace.overrides[name] = policy.recommendedHost
    }
  }
  return { candidate, workspace }
}

// Move the whole development cohort to another declared host.
const previewCohort = (version, host) => {
  const candidate = fixture(version, 'latest')
  for (const name of Object.keys(candidate.devDependencies)) {
    if (name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')) candidate.devDependencies[name] = host
  }
  const workspace = structuredClone(workspacePolicy)
  for (const name of Object.keys(workspace.overrides)) {
    if (name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')) workspace.overrides[name] = host
  }
  return { candidate, workspace }
}

test('stable latest requires the exact recommended host cohort', () => {
  const recommended = recommendCohort('0.1.16')
  assert.deepEqual(releaseMetadata(recommended.candidate, policy, recommended.workspace), {
    value: '0.1.16', dist_tag: 'latest', prerelease: false,
  })
  // The checked-in cohort is the recommended host, so the negative case is a
  // declared preview target instead.
  const preview = previewCohort('0.1.16', '0.2.3-alpha.3')
  assert.notEqual(policy.recommendedHost, '0.2.3-alpha.3')
  assert.throws(() => releaseMetadata(preview.candidate, policy, preview.workspace), /recommended host/)
  const alphaOnly = fixture('0.1.16', 'latest')
  for (const name of Object.keys(alphaOnly.devDependencies)) {
    if (name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')) alphaOnly.devDependencies[name] = '0.1.2-alpha.2'
  }
  const workspace = structuredClone(workspacePolicy)
  for (const name of Object.keys(workspace.overrides)) {
    if (name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')) workspace.overrides[name] = '0.1.2-alpha.2'
  }
  assert.throws(() => releaseMetadata(alphaOnly, policy, workspace), /recommended host/)
  assert.throws(() => releaseMetadata(fixture('0.1.16', 'latest'), {
    ...policy, recommendedHost: '0.1.2-alpha.2',
    supportedHosts: [{ version: '0.1.2-alpha.2', track: 'recommended' }],
  }), /Alpha\/beta/)})

for (const suffix of ['alpha', 'beta', 'rc']) {
  test(`${suffix} candidates use the fork preview channel`, () => {
    const version = `0.1.16-${suffix}.1`
    assert.deepEqual(releaseMetadata(fixture(version, policy.previewTag)), {
      value: version,
      dist_tag: policy.previewTag,
      prerelease: true,
    })
    for (const tag of [undefined, 'latest', suffix]) {
      assert.throws(() => releaseMetadata(fixture(version, tag)), /publishConfig.tag/)
    }
  })
}

test('fork compatibility releases use their explicit private channel', () => {
  for (const channel of ['dsh012rc1', 'dsh013alpha2', 'dsh015alpha2', 'dsh015rc1', 'dsh016alpha2', 'dsh017rc1', 'dsh021rc2', 'dsh022rc1', 'dsh023a2', 'dsh023a3', 'dsh030rc1']) {
    const version = `0.1.16-${channel}.1`
    assert.deepEqual(releaseMetadata(fixture(version, channel)), {
      value: version,
      dist_tag: channel,
      prerelease: true,
    })
  }
})

test('reject unsupported versions and unbounded peers', () => {
  for (const version of ['0.1.16-dev.1', '0.1.16-alpha.01', '0.1.16-alpha.1\n', 'v0.1.16', '0.1']) {
    assert.throws(() => releaseMetadata(fixture(version, policy.previewTag)))
  }
  const mixed = fixture('0.1.16-dsh015rc1.1', 'dsh015rc1')
  mixed.peerDependencies['@deepseek-ai/dsh-agent'] = '^0.1.5-rc.1'
  assert.throws(() => releaseMetadata(mixed), /enumerate/)
})

test('checked-in candidate has consistent dependency and release metadata', () => {
  assert.equal(releaseMetadata(checkedIn).dist_tag, checkedIn.publishConfig.tag)
})
