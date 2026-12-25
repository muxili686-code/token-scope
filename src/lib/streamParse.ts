/**
 * 流式大文件解析：日志可达数百 MB（Codex 同一会话持续追加，豆包工作前端日志也常 >8MB），
 * 用 File.stream() 逐块读文本、按行处理，避免一次性 arrayBuffer + 字符串撑爆内存。
 */
import type { UsageRecord } from '../types'
import { parseJSONLLine, parseCodexRolloutLinesAsync, parseCSV, parseBillJSON } from './parsers'
import { extractSessionTitles, attachSessionTitles } from './sessionTitles'
import { createDoubaoWorkAccumulator } from './doubaoWork'

/** 逐行流式读取文本文件 */
export async function* linesFromFile(file: File): AsyncGenerator<string> {
  if (typeof (file as any).stream === 'function') {
    const reader = (file as any).stream().getReader()
    const decoder = new TextDecoder()
    let rest = ''
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        rest += decoder.decode(value, { stream: true })
        let idx: number
        while ((idx = rest.indexOf('\n')) >= 0) {
          yield rest.slice(0, idx)
          rest = rest.slice(idx + 1)
        }
      }
      rest += decoder.decode()
      if (rest) yield rest
    } finally {
      try { reader.releaseLock() } catch { /* ignore */ }
    }
  } else {
    // 兜底：不支持 stream() 的环境（老浏览器）一次性读
    const text = await file.text()
    for (const line of text.split(/\r?\n/)) yield line
  }
}

/** 判断是否 Codex rollout 文件（文件名 rollout-* 或内容前部含 token_count/turn_context 特征） */
async function looksLikeCodexFile(file: File): Promise<boolean> {
  if (/rollout/i.test(file.name)) return true
  try {
    const head = await file.slice(0, 16384).text()
    return /"type"\s*:\s*"turn_context"|"type"\s*:\s*"token_count"|"type"\s*:\s*"session_meta"/.test(head)
  } catch { return false }
}

/** 判断是否豆包工作前端日志 */
function looksLikeDoubaoWorkFile(file: File): boolean {
  return /saman_frontend_/i.test(file.name)
}

/** 流式解析大文本日志（Codex rollout / 豆包工作日志 / CSV / JSON / 普通 JSONL） */
export async function parseLargeTextFile(file: File): Promise<UsageRecord[]> {
  const lower = file.name.toLowerCase()
  // 大 CSV/TSV 账单（<=120MB 时直接按文本解析）
  if ((lower.endsWith('.csv') || lower.endsWith('.tsv')) && file.size <= 120 * 1024 * 1024) {
    return parseCSV(await file.text())
  }
  // 大 JSON 文件（非 JSONL，如导出数组 <=120MB）
  if (lower.endsWith('.json') && file.size <= 120 * 1024 * 1024) {
    const text = await file.text()
    const bill = parseBillJSON(text)
    if (bill.length) return bill
  }
  if (await looksLikeCodexFile(file)) {
    return await parseCodexRolloutLinesAsync(linesFromFile(file))
  }
  if (looksLikeDoubaoWorkFile(file)) {
    const acc = createDoubaoWorkAccumulator()
    for await (const line of linesFromFile(file)) acc.push(line)
    return acc.result()
  }
  const out: UsageRecord[] = []
  const doubaoAcc = createDoubaoWorkAccumulator()
  const titles: Record<string, string> = {}
  for await (const line of linesFromFile(file)) {
    if (!line.trim()) continue
    // 兼容重命名后的大豆包工作日志
    if (line.includes('commerce_usage_data_v1')) {
      doubaoAcc.push(line)
      continue
    }
    const r = parseJSONLLine(line)
    if (r) out.push(r)
    // 大文件无法整文本提取标题：逐行喂给 extractSessionTitles（只对 user 行生效）
    if (line.includes('"role":"user"')) {
      const t = extractSessionTitles(line)
      for (const k of Object.keys(t)) if (!titles[k]) titles[k] = t[k]
    }
  }
  const doubaoOut = doubaoAcc.result()
  if (doubaoOut.length && !out.length) return doubaoOut
  if (doubaoOut.length) out.push(...doubaoOut)
  if (out.length && Object.keys(titles).length) attachSessionTitles(out, titles)
  return out
}
