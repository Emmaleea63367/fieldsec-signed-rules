// 负责人查询：把快照渲染成文本或 JSON。命令与输出均为本地只读。
import { stateName } from './planner.mjs'

const DISPOSITION_NAME = { isolated: '需隔离', review: '复核处置', usable: '可继续使用' }
const EVIDENCE_NOTE = {
  'standing-hit': '命中仍然有效',
  'valid-clear': '有效放行证据',
  'stale-clear': '历史 clear，包已失效，不作放行证据',
  'revoked-fp': '规则已因误报明确撤销',
  'unknown': '没有可信完成信号，不作放行证据',
  'rule-not-covered': '产生包未覆盖该规则，结果无效',
  'source-not-effective': '产生时包未有效安装，结果无效',
}

export function runCommand(snapshot, command, args) {
  switch (command) {
    case 'summary': return renderSummary(snapshot)
    case 'coverage': return renderCoverage(snapshot, args[0])
    case 'tasks': return renderTasks(snapshot, args.includes('--all'))
    case 'object': return renderObject(snapshot, args[0], option(args, '--endpoint'))
    case 'replay': return renderReplay(snapshot)
    default:
      throw new Error(`未知命令 ${command ?? '(空)'}；可用：summary | coverage [终端] | tasks [--all] | object <对象> [--endpoint 终端] | replay`)
  }
}

function option(args, name) {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : null
}

function renderSummary(snap) {
  const lines = [`演练时刻：${snap.minute}`, '']
  for (const ep of snap.endpoints) {
    lines.push(`终端 ${ep.id}：`)
    lines.push(`  有效包：${ep.effectivePackage ? `${ep.effectivePackage}（回执 @${ep.effectiveSince}）` : '无'}`)
    lines.push(`  受限模式：${ep.restricted ? `是（无法可靠作答：${ep.unanswerable.join(', ') || '无'}）` : '否'}`)
    const open = snap.openTasks.filter(t => t.endpoint === ep.id)
    lines.push(`  在途/未确认安排：${open.length ? open.map(t => `${t.id} ${taskLabel(t)}（${stateName(t.state)}）`).join('；') : '无'}`)
  }
  lines.push('', '对象：')
  for (const o of snap.objects) {
    lines.push(`  ${o.endpoint}/${o.id}：${DISPOSITION_NAME[o.disposition]} — ${o.summary}`)
  }
  return lines.join('\n')
}

function renderCoverage(snap, endpointId) {
  const eps = endpointId ? snap.endpoints.filter(e => e.id === endpointId) : snap.endpoints
  if (endpointId && eps.length === 0) throw new Error(`未知终端 ${endpointId}`)
  const lines = []
  for (const ep of eps) {
    lines.push(`终端 ${ep.id} @${snap.minute}`)
    lines.push(`  有效包：${ep.effectivePackage ? `${ep.effectivePackage}（安装回执 @${ep.effectiveSince}）` : '无有效包'}`)
    lines.push(`  可作答检查：${ep.covered.join(', ') || '无'}`)
    lines.push(`  仍需作答：${ep.needed.join(', ') || '无'}`)
    lines.push(`  无法可靠作答：${ep.unanswerable.join(', ') || '无'}`)
    lines.push(`  受限模式：${ep.restricted ? '是（仅按仍有覆盖的操作运行）' : '否'}`)
    lines.push('  缓存包评估：')
    for (const p of ep.onHand) {
      lines.push(`    ${p.id}：${p.installed ? '生效中' : p.usable ? '可用（未安装）' : `不可用 — ${p.reason}`}`)
    }
    lines.push('  安装回执：')
    for (const r of ep.receipts) {
      lines.push(`    @${r.minute} ${r.package} ${r.status} — ${r.accepted ? '接受' : `拒绝（${r.reason}）`}`)
    }
  }
  return lines.join('\n')
}

function taskLabel(t) {
  return t.kind === 'replace' ? `换装→${t.package ?? '待安全替代包'}` : `补扫 ${t.object}`
}

function renderTasks(snap, all) {
  const list = (all ? snap.tasks : snap.openTasks)
  const lines = [`${all ? '全部' : '在途/未确认'}安排 @${snap.minute}：`]
  if (!list.length) lines.push('  无')
  for (const t of list) {
    lines.push(`  ${t.id} ${t.kind === 'replace' ? '换装' : '补扫'} ${t.endpoint}${t.object ? `/${t.object}` : `→${t.package ?? '待安全替代包'}`}（${stateName(t.state)}，创建于 @${t.createdAt}）`)
    for (const h of t.history.slice(1)) {
      lines.push(`    @${h.minute} ${stateName(h.state)}：${h.reason}`)
    }
  }
  return lines.join('\n')
}

function renderObject(snap, objectId, endpoint) {
  if (!objectId) throw new Error('object 命令需要对象标识')
  const found = snap.objects.filter(o => o.id === objectId && (!endpoint || o.endpoint === endpoint))
  if (!found.length) throw new Error(`未找到对象 ${objectId}${endpoint ? `（终端 ${endpoint}）` : ''}`)
  const lines = []
  for (const o of found) {
    lines.push(`对象 ${o.endpoint}/${o.id} @${snap.minute}：${DISPOSITION_NAME[o.disposition]}`)
    lines.push(`  ${o.summary}`)
    lines.push(`  规则结论：${Object.entries(o.rules).map(([r, v]) => `${r}=${v}`).join(', ') || '无'}`)
    lines.push('  证据：')
    for (const ev of o.evidence) {
      lines.push(`    @${ev.minute} ${ev.package}/${ev.rule} ${ev.result} — ${EVIDENCE_NOTE[ev.status] ?? ev.status}`)
    }
  }
  return lines.join('\n')
}

function renderReplay(snap) {
  const lines = [`演练回放（至 @${snap.minute}）：`]
  for (const d of snap.decisions) {
    lines.push(`  @${d.minute} [${d.kind}] ${d.message}`)
  }
  return lines.join('\n')
}
