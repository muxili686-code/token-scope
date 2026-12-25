/**
 * 豆包工作（DoubaoWork）用量日志解析与 token 换算
 *
 * 本机日志位置：AppData/Local/DoubaoWork/User Data/sdk_storage/log/saman_frontend_*.log
 * 日志只记录「每轮消耗点数 + 模型名」，不含 token 明细。
 *
 * 换算依据（均为官方口径）：
 *  1) 豆包工作伙伴计费说明中 5 个典型场景一致给出 1 点数 ≈ ¥0.06
 *  2) 按该轮模型单价（AIHOT 价格表）反推 token：
 *     估算总 token = (点数 × 0.06) ÷ 一般用量综合单价(元/百万 token) × 1e6
 *     其中一般用量综合单价 = (缓存×7 + 输入×2 + 输出×1) ÷ 10
 *  3) 按 7:2:1 结构分配缓存命中/输入/输出，使分项计价之和 ≈ 点数 × 0.06，前后自洽。
 *
 * 因此这里的 token 是「按点数换算的估算值」，已在界面标明，不作为精确 token 统计。
 */
import type { UsageRecord, Price } from '../types'
import { DEFAULT_PRICES, DEFAULT_USD_CNY } from '../data/prices'

/** 1 点数折合人民币（官方计费案例：2点≈¥0.12、10≈¥0.6、40≈¥2.4、60≈¥3.5） */
export const CREDIT_TO_CNY = 0.06

/** 豆包工作内部模型键 → 价格表 key（近似对应） */
function mapModelKey(k: string): string {
  if (!k) return 'doubao-2.1-pro'
  const s = k.toLowerCase()
  if (s.includes('qwen4-max')) return 'qwen4-max'
  if (s.includes('doubao-seed-2.2') || s.includes('2.2-turbo')) return 'doubao-2.1-pro'
  if (s.includes('lite')) return 'doubao-seed-2.0-lite'
  if (s.includes('doubao-seed-2.1')) return 'doubao-2.1-pro'
  if (s.includes('qwen')) return 'qwen4-max'
  return 'doubao-2.1-pro'
}

function priceInCNY(p: Price, rate: number): { input: number; output: number; cacheRead: number } {
  const f = (v: number) => p.currency === 'USD' ? v * rate : v
  return { input: f(p.input), output: f(p.output), cacheRead: f(p.cacheRead) }
}

/** 点数 → 估算分项 token（按 7:2:1 结构） */
export function creditsToEstimatedTokens(credits: number, modelKey: string, prices: Record<string, Price> = DEFAULT_PRICES, rate = DEFAULT_USD_CNY) {
  const p = prices[mapModelKey(modelKey)]
  if (!p || credits <= 0) return null
  const c = priceInCNY(p, rate)
  const blended = (c.cacheRead * 7 + c.input * 2 + c.output * 1) / 10
  if (blended <= 0) return null
  const totalTokens = Math.round((credits * CREDIT_TO_CNY) / blended * 1e6)
  return {
    model: mapModelKey(modelKey),
    cacheRead: Math.round(totalTokens * 0.7),
    input: Math.round(totalTokens * 0.2),
    output: Math.round(totalTokens * 0.1),
    totalTokens,
    estimatedCNY: credits * CREDIT_TO_CNY,
  }
}

function unescapeJSON(s: string): any {
  try { return JSON.parse(JSON.parse('"' + s + '"')) } catch { return null }
}

/** 流式/逐行共用的豆包工作日志累加器（支持 >8MB 大日志文件） */
export function createDoubaoWorkAccumulator() {
  const out: UsageRecord[] = []
  const seen = new Set<string>()
  let i = 0
  function push(line: string) {
    if (!line.includes('commerce_usage_data_v1')) return
    const um = line.match(/commerce_usage_data_v1":"((?:\\.|[^"\\])*)"/)
    if (!um) return
    if (seen.has(um[1])) return // 同一属性多次推送去重
    seen.add(um[1])
    const u = unescapeJSON(um[1])
    if (!u) return
    const val = Number(u?.summary?.value)
    if (!isFinite(val) || val <= 0) return
    const mm = line.match(/commerce_model_data_v1":"((?:\\.|[^"\\])*)"/)
    const md = mm ? unescapeJSON(mm[1]) : null
    const modelKey = md?.tracking_params?.model_keys?.[0] || ''
    const est = creditsToEstimatedTokens(val, modelKey)
    if (!est) return
    const tm = line.match(/receivedAtMs":(\d+)/)
    const cm = line.match(/conv_id":"(\d+)"/)
    out.push({
      id: `dw${i++}`,
      model: est.model,
      vendor: mapModelKey(modelKey).includes('qwen') ? '阿里通义' : '字节/豆包',
      input: est.input,
      output: est.output,
      cacheRead: est.cacheRead,
      cacheWrite: 0,
      reasoning: 0,
      ts: tm ? Number(tm[1]) : Date.now(),
      session: cm ? cm[1] : undefined,
      platform: '豆包工作',
      source: 'bill',
    })
  }
  return { push, result: () => out }
}

/** 从 saman_frontend_*.log 提取每轮用量事件并换算成估算 token */
export function parseDoubaoWorkLog(text: string): UsageRecord[] {
  const acc = createDoubaoWorkAccumulator()
  for (const line of text.split(/\r?\n/)) acc.push(line)
  return acc.result()
}
