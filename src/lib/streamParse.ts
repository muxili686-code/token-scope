/**
 * 流式大文件解析：日志可达数百 MB（Codex 同一会话持续追加），
 * 用 File.stream() 逐块读文本、按行处理，避免一次性 arrayBuffer + 字符串撑爆内存。
 */
import type { UsageRecord } from '../types'
import { parseJSONLLine, parseCodexRolloutLinesAsync } from './parsers'
import { extractSessionTitles, attachSessionTitles } from './sessionTitles'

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

/** 流式解析大文本日志（Codex rollout 或普通 JSONL） */
export async function parseLargeTextFile(file: File): Promise<UsageRecord[]> {
  if (await looksLikeCodexFile(file)) {
    return await parseCodexRolloutLinesAsync(linesFromFile(file))
  }
  const out: UsageRecord[] = []
  const titles: Record<string, string> = {}
  for await (const line of linesFromFile(file)) {
    if (!line.trim()) continue
    const r = parseJSONLLine(line)
    if (r) out.push(r)
    // 大文件无法整文本提取标题：逐行喂给 extractSessionTitles（只对 user 行生效）
    if (line.includes('"role":"user"')) {
      const t = extractSessionTitles(line)
      for (const k of Object.keys(t)) if (!titles[k]) titles[k] = t[k]
    }
  }
  if (out.length && Object.keys(titles).length) attachSessionTitles(out, titles)
  return out
}
