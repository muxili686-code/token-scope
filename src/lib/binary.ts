import initSqlJs from 'sql.js'
import * as fzstd from 'fzstd'
import wasmUrl from 'sql.js/dist/sql-wasm.wasm?url'
import type { UsageRecord } from '../types'
import { parseJSONL, parseJSONLLine, parseCodexRollout } from './parsers'

/** 判断二进制是否 zstd 帧（magic 0x28 B5 2F FD） */
export function isZstd(buf: Uint8Array): boolean {
  return buf.length >= 4 && buf[0] === 0x28 && buf[1] === 0xb5 && buf[2] === 0x2f && buf[3] === 0xfd
}

/** 判断二进制是否 SQLite（magic "SQLite format 3\0"） */
export function isSQLite(buf: Uint8Array): boolean {
  const s = 'SQLite format 3\0'
  if (buf.length < s.length) return false
  for (let i = 0; i < s.length; i++) if (buf[i] !== s.charCodeAt(i)) return false
  return true
}

/**
 * 解压 zstd（支持多帧串联，如 DeepSeek Harness 的 session.jsonl.zstd）。
 * fzstd.decompress 内部走流式解压器，会自动连续处理所有串联帧——
 * 因此只需一次整体解压，不要再按 magic 手工分帧重复解压（否则后面的帧被重复累加）。
 */
export function decompressZstd(buf: Uint8Array): string {
  try {
    const out = fzstd.decompress(buf)
    return new TextDecoder().decode(out)
  } catch {
    // 兜底：流式 Decompress 逐块 push
    try {
      const chunks: Uint8Array[] = []
      const d = new fzstd.Decompress((chunk: Uint8Array) => { chunks.push(chunk) })
      d.push(buf, true)
      let total = 0; for (const c of chunks) total += c.length
      const merged = new Uint8Array(total); let off = 0
      for (const c of chunks) { merged.set(c, off); off += c.length }
      return new TextDecoder().decode(merged)
    } catch { return '' }
  }
}

/** 解析 zstd 压缩的会话日志 */
export function parseZstdLog(buf: Uint8Array): UsageRecord[] {
  const text = decompressZstd(buf)
  if (!text) return []
  // Codex 压缩的 rollout（.jsonl.zst）是累计差分格式，必须走 Codex 解析器
  if (/"type"\s*:\s*"turn_context"|"type"\s*:\s*"token_count"|"type"\s*:\s*"session_meta"/.test(text.slice(0, 20000))) {
    return parseCodexRollout(text)
  }
  return parseJSONL(text)
}

/**
 * 探索式解析 SQLite 数据库：遍历所有表所有单元格，凡是文本里含 token/usage
 * 的 JSON 对象，尝试用 parseJSONLLine 提取。不依赖任何工具的固定 schema。
 */
export async function parseSQLiteDB(buf: Uint8Array): Promise<UsageRecord[]> {
  const SQL = await initSqlJs({ locateFile: () => wasmUrl })
  const db = new SQL.Database(buf)
  const out: UsageRecord[] = []
  const seen = new Set<string>()
  try {
    // 取所有表名
    const tables = db.exec("SELECT name FROM sqlite_master WHERE type='table'")
    const names: string[] = []
    if (tables.length && tables[0].values) {
      for (const row of tables[0].values) if (typeof row[0] === 'string') names.push(row[0])
    }
    for (const name of names) {
      let res: any[]
      try { res = db.exec(`SELECT * FROM "${name.replace(/"/g, '""')}"`) } catch { continue }
      for (const table of res) {
        for (const row of table.values) {
          for (const cell of row) {
            // 单元格可能是 JSON 文本或二进制
            let text = ''
            if (typeof cell === 'string') text = cell
            else if (cell instanceof Uint8Array) {
              try { text = new TextDecoder().decode(cell) } catch { continue }
            } else continue
            if (text.length < 8) continue
            // 快速筛选：必须含 token/usage 相关词
            if (!/token|usage|prompt|completion|input|output/i.test(text)) continue
            // 行内 JSON：尝试整体解析
            const candidates: string[] = [text]
            // 若是 JSON 数组/对象里嵌消息，尝试逐条
            try {
              const o = JSON.parse(text)
              const arr = Array.isArray(o) ? o
                : (o.messages || o.items || o.data || o.records || [])
              if (Array.isArray(arr)) {
                for (const it of arr) candidates.push(JSON.stringify(it))
              }
            } catch { /* 非 JSON 文本，按行再试 */ candidates.push(...text.split(/\r?\n/)) }
            for (const c of candidates) {
              if (seen.has(c)) continue
              seen.add(c)
              const r = parseJSONLLine(c)
              if (r) out.push(r)
            }
          }
        }
      }
    }
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
  return out
}
