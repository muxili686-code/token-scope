import type { Price, UsageRecord, Cost, ModelAgg } from '../types'
import { DEFAULT_PRICES, FALLBACK_PRICE, DEFAULT_USD_CNY } from '../data/prices'

/** 从 localStorage 读取价格表（用户校正后） */
export function loadPrices(): Record<string, Price> {
  try {
    const raw = localStorage.getItem('ts-prices')
    if (raw) return { ...DEFAULT_PRICES, ...JSON.parse(raw) }
  } catch { /* ignore */ }
  return { ...DEFAULT_PRICES }
}

export function savePrices(prices: Record<string, Price>) {
  // 只存与默认不同的项，避免冗余
  const diff: Record<string, Price> = {}
  for (const k in prices) {
    if (JSON.stringify(prices[k]) !== JSON.stringify(DEFAULT_PRICES[k])) diff[k] = prices[k]
  }
  localStorage.setItem('ts-prices', JSON.stringify(diff))
}

export function loadRate(): number {
  const raw = localStorage.getItem('ts-usd-cny')
  const v = Number(raw)
  // 没有记录，或仍是旧默认值(7.15，用户未手动改过)时，采用最新内置汇率
  if (!raw || !(v > 0) || Math.abs(v - 7.15) < 0.001) return DEFAULT_USD_CNY
  return v
}

export function saveRate(rate: number) {
  localStorage.setItem('ts-usd-cny', String(rate))
}

/** 模型名归一化：小写、去版本后缀，用于模糊匹配价格表 */
export function normalizeModel(name: string): string {
  if (!name) return ''
  return name.toLowerCase()
    .replace(/^accounts\/[^\/]+\/models\//, '')  // vertex ai 前缀
    .replace(/^[^\/]+\//, '')                     // openrouter/厂商前缀：openai/gpt-x → gpt-x
    .replace(/[\s（(\[].*$/, '')                  // 去掉 "(max)" "[beta]" 等后缀说明
    .replace(/_/g, '-')                           // 下划线统一为连字符
    .replace(/[-_]202\d{4}$/, '')                 // -20241120 日期尾缀
    .trim()
}

/** 免费档判定：模型名含 free（如 hy4-flash-free / hy4-free） */
export function isFreeModel(model: string): boolean {
  return /(^|[-_])free([-_]|$)/i.test(model) || /free$/i.test(model)
}

/** 免费档对应的实际付费模型（用于展示"实际调用这个模型产生的费用"） */
export const FREE_TO_ACTUAL_MODEL: Record<string, string> = {
  'hy4-flash-free': 'hy4-flash',
  'hy4-free': 'hy4',
}

/** 取免费档对应的实际模型名；非免费档返回 undefined */
export function actualModelForFree(model: string): string | undefined {
  const n = normalizeModel(model)
  return FREE_TO_ACTUAL_MODEL[n]
}

/**
 * 免费档记录的"实际调用费用"（按对应付费模型单价计算，人民币）。
 * 仅供展示免费额度价值，不计入用户实际费用。
 */
export function calcActualCostOfFree(rec: UsageRecord, prices: Record<string, Price>, rate: number, usePeak = false): number {
  const actual = actualModelForFree(rec.model)
  if (!actual || !prices[actual]) return 0
  const p = prices[actual]
  const c = calcCost(rec, p, usePeak)
  return toCNY(c, rate)
}

/** 找到匹配的价格。先精确，再前缀匹配（取最长key），免费档优先归零，再兜底 */
export function matchPrice(model: string, prices: Record<string, Price>): { price: Price; key: string; matched: boolean } {
  const n = normalizeModel(model)
  if (prices[n]) return { price: prices[n], key: n, matched: true }
  // 分隔符容差：把 key 的点号也归一成连字符再比一次（gpt-6.3-astra ↔ gpt-6-3-astra）
  const dash = (s: string) => s.replace(/\./g, '-')
  const nd = dash(n)
  for (const k of Object.keys(prices)) {
    if (dash(k) === nd) return { price: prices[k], key: k, matched: true }
  }
  // 免费档：匹配到任意含 free 的 key（如 hy4-free），或没有精确项时按 0 成本
  if (isFreeModel(n)) {
    const freeKeys = Object.keys(prices).filter(k => isFreeModel(k))
    const keysDesc = freeKeys.sort((a, b) => b.length - a.length)
    for (const k of keysDesc) {
      if (n === k || n.startsWith(k + '-') || n.startsWith(k + '.') || n.startsWith(k + '_')) {
        return { price: prices[k], key: k, matched: true }
      }
    }
    // 没匹配到具体免费档，返回零成本价格
    return { price: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, currency: 'CNY', source: '模型名含 free，按免费档 0 成本', updated: '2026-11-16' }, key: 'free', matched: true }
  }
  // 按 key 长度降序，尽量最长匹配，避免 gpt-5 抢先匹配 gpt-5.6
  const keys = Object.keys(prices).sort((a, b) => b.length - a.length)
  for (const k of keys) {
    if (n === k || n.startsWith(k + '-') || n.startsWith(k + '.') || n.startsWith(k + '_')) {
      return { price: prices[k], key: k, matched: true }
    }
  }
  return { price: FALLBACK_PRICE, key: '', matched: false }
}

/**
 * 判断某条请求是否处于高峰时段（北京时间）。
 * workday：周一至周五 9:00–12:00、14:00–18:00；周末与其余时段为空闲。
 * night：22:00–次日 8:00 为优惠时段。
 */
export function isPeakTime(ts: number, rule: Price['peakRule']): boolean {
  if (!rule || !ts) return false
  // 把时间戳换算到北京时间的“本地字段”：UTC+8 后用 getUTC* 读取
  const bj = new Date(ts + 8 * 3600 * 1000)
  const day = bj.getUTCDay()  // 0=周日
  const h = bj.getUTCHours() + bj.getUTCMinutes() / 60
  if (rule === 'workday') {
    if (day === 0 || day === 6) return false
    return (h >= 9 && h < 12) || (h >= 14 && h < 18)
  }
  if (rule === 'night') return h >= 22 || h < 8
  return false
}

/**
 * 取某条记录在该价格下实际生效的单价。
 * usePeak=false（默认）：统一用基准单价，保证费用可被手算核对。
 * usePeak=true：按请求时段应用峰谷价（可选分析口径）。
 */
export function priceForRecord(rec: UsageRecord, price: Price, usePeak = false): { input: number; output: number; cacheRead: number; cacheWrite?: number; peak: boolean } {
  const peak = usePeak && !!price.peak && isPeakTime(rec.ts, price.peakRule)
  const p = peak && price.peak ? price.peak : price
  return {
    input: p.input, output: p.output, cacheRead: p.cacheRead,
    cacheWrite: peak ? undefined : price.cacheWrite,
    peak,
  }
}

/** 计算单条记录成本（返回模型原生币种的成本） */
export function calcCost(rec: UsageRecord, price: Price, usePeak = false): Cost {
  const eff = priceForRecord(rec, price, usePeak)
  const inputCost = (rec.input / 1e6) * eff.input
  const outputCost = ((rec.output + rec.reasoning) / 1e6) * eff.output
  const cacheReadCost = (rec.cacheRead / 1e6) * eff.cacheRead
  const cw = eff.cacheWrite ?? eff.input * 1.25
  const cacheWriteCost = (rec.cacheWrite / 1e6) * cw
  return {
    inputCost, outputCost, cacheReadCost, cacheWriteCost,
    total: inputCost + outputCost + cacheReadCost + cacheWriteCost,
    currency: price.currency,
  }
}

/** 折算成人民币 */
export function toCNY(cost: Cost, rate: number): number {
  return cost.currency === 'USD' ? cost.total * rate : cost.total
}

/** 单条记录指纹：用于增量去重（同一批日志重复扫描不会重复计数） */
export function recordFingerprint(r: UsageRecord): string {
  return [r.session || '', r.model, Math.round(r.ts), r.input, r.output, r.cacheRead, r.cacheWrite].join('|')
}

/**
 * 去重：去掉完全重复的记录。返回新数组并保留顺序。
 * 可选传入已有指纹集合，实现"只保留新增记录"（增量扫描）。
 */
export function dedupRecords(records: UsageRecord[], seen?: Set<string>): UsageRecord[] {
  const s = seen ? new Set(seen) : new Set<string>()
  const out: UsageRecord[] = []
  for (const r of records) {
    const k = recordFingerprint(r)
    if (s.has(k)) continue
    s.add(k)
    out.push(r)
  }
  return out
}

/**
 * 一般用量综合单价（AIHOT 口径）：缓存命中 : 输入 : 输出 = 7 : 2 : 1 折算，
 * 返回人民币/百万 token。用于跨模型比较成本，也是"按一般用量估算对应 token 价格"的单价。
 */
export function blendedUnitPriceCNY(price: Price, rate: number): number {
  const f = (v: number) => price.currency === 'USD' ? v * rate : v
  return (f(price.cacheRead) * 7 + f(price.input) * 2 + f(price.output) * 1) / 10
}

/** 聚合到模型维度，成本统一折算为 CNY */
export function aggregate(records: UsageRecord[], prices: Record<string, Price>, rate: number): ModelAgg[] {
  const map = new Map<string, ModelAgg>()
  const mkeys = new Map<string, string>() // model -> matched price key
  for (const r of records) {
    const m = r.model || '未知模型'
    const { price, key } = matchPrice(m, prices)
    const c = calcCost(r, price)
    const cny = toCNY(c, rate)
    mkeys.set(m, key)
    if (!map.has(m)) {
      map.set(m, { model: m, vendor: r.vendor, records: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, costCNY: 0, currency: price.currency, rawCost: 0 })
    }
    const a = map.get(m)!
    a.records++
    a.input += r.input
    a.output += r.output
    a.cacheRead += r.cacheRead
    a.cacheWrite += r.cacheWrite
    a.reasoning += r.reasoning
    a.totalTokens += r.input + r.output + r.cacheRead + r.cacheWrite + r.reasoning
    a.costCNY += cny
    a.rawCost += c.total
  }
  return [...map.values()].sort((a, b) => b.costCNY - a.costCNY)
}
