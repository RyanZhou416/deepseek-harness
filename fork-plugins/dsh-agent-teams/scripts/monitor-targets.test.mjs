import assert from 'node:assert/strict'
import test from 'node:test'
import { selectSessionMonitorTargets } from '../src/client/activity-monitor.ts'

test('selectSessionMonitorTargets preserves array identity when unrelated sessions change targets', () => {
  const s1a = { key: 's1:team-a', sessionId: 's1', teamId: 'team-a' }
  const s2b = { key: 's2:team-b', sessionId: 's2', teamId: 'team-b' }
  const first = selectSessionMonitorTargets([s1a], 's1')
  const second = selectSessionMonitorTargets([s1a, s2b], 's1', first)
  assert.equal(second, first)

  const empty1 = selectSessionMonitorTargets([s2b], 's1')
  const empty2 = selectSessionMonitorTargets([s2b, { key: 's3:team-c', sessionId: 's3', teamId: 'team-c' }], 's1', empty1)
  assert.equal(empty2, empty1)
  assert.equal(empty2.length, 0)

  const updated = selectSessionMonitorTargets([s1a, { key: 's1:team-x', sessionId: 's1', teamId: 'team-x' }], 's1', second)
  assert.notEqual(updated, second)
  assert.equal(updated.length, 2)
})
