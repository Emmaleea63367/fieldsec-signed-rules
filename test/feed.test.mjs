import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFeed } from '../tools/read-feed.mjs'

test("基本规则救援包与完整包覆盖不同，旧签收仍可收到", async () => {
  const input = await readFeed()
  const rescue = input.rulesets.find(row => row[0] === 'rescue')
  assert.ok(!rescue.at(-1).includes('macro'))
  assert.ok(input.signals.some(row => row[3] === 'macro' && row[4] === 'hit'))
  assert.ok(input.events.find(row => row[1] === 'untrust')[0] < input.events.find(row => row[1] === 'install')[0])
  const evidence = input.signals.filter(row => row[1] === 'file-b')
  assert.equal(new Set(evidence.map(row => row[3])).size, 2)
  const checks = input.events.filter(row => row[1] === 'check' && row[3] === 'file-a')
  assert.deepEqual(checks.map(row => row.at(-1)), ['unknown', 'clear'])
  assert.notEqual(checks[0][4], checks[1][4])
})
