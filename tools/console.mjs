#!/usr/bin/env node
// 本地防护规则更新操作台。只读合成观测资料，不向真实设备提交处置。
// 用法：node tools/console.mjs <命令> [参数] [--data 观测文件] [--at 分钟] [--json]
import { pathToFileURL } from 'node:url'
import { readFeed, sampleUrl } from './read-feed.mjs'
import { buildModel } from '../src/model.mjs'
import { runDrill } from '../src/planner.mjs'
import { runCommand } from '../src/console.mjs'

export async function main(argv, io = { stdout: s => process.stdout.write(s), stderr: s => process.stderr.write(s) }) {
  const { command, args, dataPath, at, json } = parseArgs(argv)
  const raw = await readFeed(dataPath ?? sampleUrl)
  const snapshot = runDrill(buildModel(raw), at == null ? {} : { at })
  if (json) {
    io.stdout(JSON.stringify(snapshot, null, 2) + '\n')
    return 0
  }
  io.stdout(runCommand(snapshot, command, args) + '\n')
  return 0
}

function parseArgs(argv) {
  const rest = [...argv]
  const take = name => {
    const i = rest.indexOf(name)
    if (i < 0) return null
    rest.splice(i, 1)
    return rest.splice(i, 1)[0]
  }
  const dataPath = take('--data')
  const atRaw = take('--at')
  const json = rest.includes('--json')
  const command = rest.find(a => !a.startsWith('--')) ?? 'summary'
  const args = rest.filter(a => a !== command || a.startsWith('--'))
  return { command, args, dataPath, at: atRaw == null ? null : Number(atRaw), json }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await main(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`操作台错误：${error.message}\n`)
    process.exitCode = 1
  }
}
