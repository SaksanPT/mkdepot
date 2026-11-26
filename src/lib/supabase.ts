import { createClient } from '@supabase/supabase-js'

const url = import.meta.env.VITE_SUPABASE_URL as string
const key = import.meta.env.VITE_SUPABASE_ANON_KEY as string

if (!url || !key) {
  throw new Error(
    'ยังไม่ได้ตั้งค่า VITE_SUPABASE_URL และ VITE_SUPABASE_ANON_KEY — คัดลอก .env.example เป็น .env แล้วใส่ค่าจาก Project Settings > API'
  )
}

export const supabase = createClient(url, key)

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** error ชั่วคราวที่ลองใหม่แล้วมักผ่าน — หมดเวลา เน็ตหลุด เซิร์ฟเวอร์ยุ่ง */
const transient = (msg: string) =>
  /timeout|timed out|canceling statement|fetch|network|503|502|504|too many|connection/i.test(msg)

/**
 * ส่งข้อมูลเป็นก้อนละ 500 แถว กัน request ใหญ่เกิน
 * ก้อนไหนหมดเวลา ลองใหม่ด้วยก้อนที่เล็กลง (500 → 250 → 100 → 50) ทีละก้อน
 * error ที่ไม่ใช่เรื่องเวลา (ข้อมูลผิด สิทธิ์ไม่พอ) หยุดทันที
 */
export async function upsertChunked<T extends object>(
  table: string,
  rows: T[],
  onConflict?: string,
  onProgress?: (done: number, total: number) => void
) {
  const sizes = [500, 250, 100, 50]
  let i = 0
  let level = 0
  let fails = 0
  while (i < rows.length) {
    const size = sizes[level]
    const chunk = rows.slice(i, i + size)
    const { error } = await supabase
      .from(table)
      .upsert(chunk as never, onConflict ? { onConflict, ignoreDuplicates: false } : undefined)
    if (error) {
      fails++
      if (!transient(error.message) || fails > 8) {
        throw new Error(`${table}: ${error.message} (บันทึกได้ ${i}/${rows.length} แถว)`)
      }
      level = Math.min(level + 1, sizes.length - 1)
      await wait(800 * fails)
      continue
    }
    i += chunk.length
    onProgress?.(Math.min(i, rows.length), rows.length)
  }
}
