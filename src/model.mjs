// 观测资料 → 规范化模型。只处理合成的发布、签收与扫描结果。

export function buildModel(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('观测资料必须是 JSON 对象')
  }

  // rulesets 行：[包标识, 基包|null, 格式, 签发方, [规则...], 可选 {notBefore, notAfter}]
  const rulesets = new Map()
  for (const row of raw.rulesets ?? []) {
    const [id, base = null, format, signer, rules = [], validity = null] = row
    if (!id || !format || !signer || !Array.isArray(rules)) {
      throw new TypeError(`rulesets 行缺少必要字段：${JSON.stringify(row)}`)
    }
    rulesets.set(id, {
      id, base, format, signer, rules: [...rules],
      notBefore: validity?.notBefore ?? null,
      notAfter: validity?.notAfter ?? null,
    })
  }

  const compat = new Map(Object.entries(raw.compat ?? {}).map(([k, v]) => [k, new Set(v)]))
  const onHand = new Map(Object.entries(raw.packagesOnHand ?? {}).map(([k, v]) => [k, new Set(v)]))
  const trust = new Set(raw.trust ?? [])

  // signals 未给时间，属于输入的起始状态（演练分钟 0）。
  const signals = (raw.signals ?? []).map(([endpoint, object, pkg, rule, result], i) => ({
    minute: 0, endpoint, object, package: pkg, rule, result, seq: i, source: 'signal',
  }))

  const events = (raw.events ?? []).map((row, i) => parseEvent(row, i))

  // 安装回执：initialInstall（起始状态）+ install 事件。
  const installs = []
  for (const [endpoint, pkg, minute] of raw.initialInstall ?? []) {
    installs.push({ minute, endpoint, package: pkg, status: 'ok', initial: true })
  }
  for (const ev of events) {
    if (ev.type === 'install') {
      installs.push({ minute: ev.minute, endpoint: ev.endpoint, package: ev.package, status: ev.status, initial: false })
    }
  }

  const recheckSlots = new Map(Object.entries(raw.recheckSlots ?? {}).map(([k, v]) => [k, v]))

  const endpoints = new Set([
    ...compat.keys(), ...onHand.keys(),
    ...installs.map(i => i.endpoint),
    ...signals.map(s => s.endpoint),
    ...events.filter(e => e.endpoint).map(e => e.endpoint),
  ])

  return {
    rulesets, compat, onHand, trust, signals, events, installs, recheckSlots,
    endpoints: [...endpoints].sort(),
    untrusts: events.filter(e => e.type === 'untrust'),
    falsePositives: events.filter(e => e.type === 'false-positive'),
    checks: events.filter(e => e.type === 'check'),
    arrivals: events.filter(e => e.type === 'arrival'),
  }
}

function parseEvent(row, seq) {
  const [minute, type, ...rest] = row
  switch (type) {
    case 'untrust': {
      // [分钟, 'untrust', 签发方, 可选包范围, 可选期限]
      const [signer, a, b] = rest
      const pkgScope = typeof a === 'string' ? a : null
      const until = typeof a === 'number' ? a : (typeof b === 'number' ? b : null)
      return { minute, type, signer, package: pkgScope, until, seq }
    }
    case 'false-positive': {
      const [pkg, rule] = rest
      return { minute, type, package: pkg, rule, seq }
    }
    case 'install': {
      const [endpoint, pkg, status] = rest
      return { minute, type, endpoint, package: pkg, status, seq }
    }
    case 'arrival': {
      const [endpoint, pkg] = rest
      return { minute, type, endpoint, package: pkg, seq }
    }
    case 'check': {
      const [endpoint, object, pkg, rule, result] = rest
      return { minute, type, endpoint, object, package: pkg, rule, result, seq }
    }
    default:
      return { minute, type, seq, raw: rest }
  }
}
