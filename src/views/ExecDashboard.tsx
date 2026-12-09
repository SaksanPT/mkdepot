import { useEffect, useMemo, useState } from 'react'
import { supabase } from '../lib/supabase'
import Dashboard from './Dashboard'

/* ────────────────────────────────────────────────────────────────────
   แดชบอร์ดผู้บริหาร — เปิดจากลิงก์ …/#exec=<รหัส> ไม่ต้องล็อกอิน
   หน้าเดียวกับ "ภาพรวม" แต่กดดูรายละเอียดแล้วเด้งป๊อปอัป ไม่พาเข้าหลังบ้าน
                                                                      */

type Detail =
  | { kind: 'short'; group: 'Class A' | 'หัวเชื้อ'; name?: string }
  | { kind: 'excess'; name?: string }

interface ShortRow {
  plant_code: string; branch_name: string; area: string | null; item_name: string
  spd: number | null; incoming: number; depot_stock: number; days_since_trip: number; reason: string
}
interface ExcessRow {
  plant_code: string; branch_name: string; item_name: string
  stock_l: number; stock_pcs: number; sales_l: number; doh: number | null; excess_l: number
}

const n0 = (v: number | null | undefined) => (v ?? 0).toLocaleString('th-TH', { maximumFractionDigits: 0 })
const n1 = (v: number | null | undefined) =>
  v === null || v === undefined ? '—' : Number(v).toLocaleString('th-TH', { maximumFractionDigits: 1 })

const REASON_TONE: Record<string, string> = {
  'ของกำลังมา': 'blue', 'คลังมีของ รอรถ': 'oil', 'คลังไม่มีของ': 'alarm',
  'ไม่มีในไฟล์คลัง': '', 'ไม่มีประวัติรถเข้า': '',
}

function keyFromHash(): string {
  const m = window.location.hash.match(/^#exec[=/]([A-Za-z0-9]+)/)
  return m ? m[1] : ''
}

export default function ExecDashboard() {
  const [key] = useState(keyFromHash)
  const [detail, setDetail] = useState<Detail | null>(null)
  const [tick, setTick] = useState(0)

  /** ปุ่มเดิมของหน้าภาพรวม → เปิดป๊อปอัปแทนการเปลี่ยนหน้า (ปุ่มอื่นไม่ทำอะไร) */
  function go(tab: string, preset?: { kind?: string; name?: string }) {
    if (tab === 'shortage') {
      setDetail({ kind: 'short', group: preset?.kind === 'หัวเชื้อ' ? 'หัวเชื้อ' : 'Class A', name: preset?.name })
    } else if (tab === 'excess' || tab === 'transfer') {
      setDetail({ kind: 'excess', name: preset?.name })
    }
  }

  return (
    <div className="so-wrap ex-wrap">
      <header className="so-head">
        <div className="row" style={{ gap: 12 }}>
          <span className="logo" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none">
              <path d="M4 17V9m0 0 8-5 8 5m-16 0 8 5 8-5m0 0v8m-8 5v-8" stroke="currentColor"
                strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
          <div>
            <div style={{ fontWeight: 700, fontSize: 15 }}>คลังแม่กลอง</div>
            <div className="hint" style={{ margin: 0 }}>ระบบเติมสินค้า Maxnitron · สำหรับผู้บริหาร</div>
          </div>
        </div>
        <button className="btn ghost" onClick={() => setTick((t) => t + 1)} title="โหลดข้อมูลล่าสุด">รีเฟรช</button>
      </header>

      {key ? (
        <div className="page ex-page" key={tick}>
          <Dashboard go={go} exec={{ key }} />
        </div>
      ) : (
        <div className="card">
          <h3>ลิงก์ไม่ครบ</h3>
          <p className="hint" style={{ margin: 0 }}>ลิงก์ต้องมีรหัสต่อท้าย ขอลิงก์ใหม่จากคลังแม่กลอง</p>
        </div>
      )}

      {detail && <DetailModal k={key} d={detail} onClose={() => setDetail(null)} />}
    </div>
  )
}

function DetailModal({ k, d, onClose }: { k: string; d: Detail; onClose: () => void }) {
  const [rows, setRows] = useState<(ShortRow | ExcessRow)[] | null>(null)
  const [err, setErr] = useState('')
  const [q, setQ] = useState('')
  const [reason, setReason] = useState('')

  useEffect(() => {
    const req = d.kind === 'short'
      ? supabase.rpc('ex_short', { p_key: k, p_kind: d.group, p_name: d.name ?? null })
      : supabase.rpc('ex_excess', { p_key: k, p_name: d.name ?? null })
    void req.then(({ data, error }) => {
      if (error) { setErr(error.message); return }
      setRows((data ?? []) as (ShortRow | ExcessRow)[])
    })
  }, [k, d])

  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    // ไม่ล็อก overflow ของ body — Chrome จะเล่นแอนิเมชันโลโก้เปิดเว็บ (body::after) ซ้ำ
    document.addEventListener('keydown', esc)
    return () => document.removeEventListener('keydown', esc)
  }, [onClose])

  const title = d.kind === 'short'
    ? `${d.group === 'หัวเชื้อ' ? 'หัวเชื้อขาด' : 'ของขาด Class A'}${d.name ? ` · ${d.name}` : ''}`
    : `ของเกินเพดาน${d.name ? ` · ${d.name}` : ''}`

  const shown = useMemo(() => {
    const t = q.trim().toLowerCase()
    return (rows ?? []).filter((r) => {
      if (reason && (r as ShortRow).reason !== reason) return false
      return !t || `${r.branch_name} ${r.plant_code} ${r.item_name}`.toLowerCase().includes(t)
    })
  }, [rows, q, reason])

  // สรุปด้านบน
  const reasons = useMemo(() => {
    if (d.kind !== 'short' || !rows) return []
    const m = new Map<string, number>()
    ;(rows as ShortRow[]).forEach((r) => m.set(r.reason, (m.get(r.reason) ?? 0) + 1))
    return [...m.entries()].sort((a, b) => b[1] - a[1])
  }, [rows, d.kind])
  const totalExcess = d.kind === 'excess' && rows
    ? (rows as ExcessRow[]).reduce((s, r) => s + Number(r.excess_l), 0) : 0
  const stations = rows ? new Set(rows.map((r) => r.plant_code)).size : 0
  const many = !d.name   // ทุกสินค้า → แสดงคอลัมน์สินค้า

  return (
    <div className="so-modal" role="dialog" aria-modal="true" aria-labelledby="ex-modal-title"
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className="so-dialog ex-dialog">
        <div className="spread" style={{ alignItems: 'flex-start', gap: 12 }}>
          <div>
            <h3 id="ex-modal-title" style={{ marginBottom: 2 }}>{title}</h3>
            <p className="hint" style={{ margin: 0 }}>
              {rows === null && !err ? 'กำลังโหลด…' : (
                d.kind === 'short'
                  ? `${n0(rows?.length)} รายการ · ${n0(stations)} สาขา`
                  : `${n0(rows?.length)} รายการ · ${n0(stations)} สาขา · เกินรวม ${n0(totalExcess)} ลิตร`
              )}
            </p>
          </div>
          <button className="iconbtn" onClick={onClose} aria-label="ปิด">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none">
              <path d="M6 6l12 12M18 6 6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
          </button>
        </div>

        {err && <div className="note bad" style={{ marginTop: 12 }}>{err}</div>}

        {rows !== null && (
          <>
            {reasons.length > 0 && (
              <div className="row" style={{ gap: 6, marginTop: 14 }}>
                <button className={`btn ${reason ? 'ghost' : ''}`} style={{ padding: '5px 12px', fontSize: 12.5 }}
                  onClick={() => setReason('')}>ทุกสาเหตุ {rows.length}</button>
                {reasons.map(([r, n]) => (
                  <button key={r} className={`btn ${reason === r ? '' : 'ghost'}`}
                    style={{ padding: '5px 12px', fontSize: 12.5 }} onClick={() => setReason(reason === r ? '' : r)}>
                    {r} {n}
                  </button>
                ))}
              </div>
            )}
            <input type="search" placeholder="ค้นหาสาขาหรือสินค้า" value={q} onChange={(e) => setQ(e.target.value)}
              style={{ width: '100%', marginTop: 12 }} />

            <div className="tw" style={{ marginTop: 12, maxHeight: '58vh' }}>
              {d.kind === 'short' ? (
                <table>
                  <thead>
                    <tr>
                      <th>สาขา</th>{many && <th>สินค้า</th>}
                      <th className="num">ขาย/วัน</th><th className="num">คลังมี</th>
                      <th className="num">รถเข้าล่าสุด</th><th>สาเหตุ</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(shown as ShortRow[]).map((r) => (
                      <tr key={`${r.plant_code}-${r.item_name}`}>
                        <td>{r.branch_name}<div className="hint" style={{ margin: 0 }}>{r.plant_code}{r.area && r.area !== 'ไม่ระบุ' ? ` · ${r.area}` : ''}</div></td>
                        {many && <td>{r.item_name}</td>}
                        <td className="num">{n1(r.spd)}</td>
                        <td className="num">{r.depot_stock < 0 ? '—' : n0(r.depot_stock)}</td>
                        <td className="num">{r.days_since_trip >= 9999 ? '—' : `${r.days_since_trip} วันก่อน`}</td>
                        <td>
                          <span className={`tag ${REASON_TONE[r.reason] ?? ''}`}>{r.reason}</span>
                          {r.incoming > 0 && <span className="hint" style={{ margin: '0 0 0 6px' }}>{n0(r.incoming)} ชิ้น</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <table>
                  <thead>
                    <tr>
                      <th>สาขา</th>{many && <th>สินค้า</th>}
                      <th className="num">คงเหลือ (ล.)</th><th className="num">ขาย/วัน (ล.)</th>
                      <th className="num">DOH</th><th className="num">เกิน (ล.)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(shown as ExcessRow[]).map((r) => (
                      <tr key={`${r.plant_code}-${r.item_name}`}>
                        <td>{r.branch_name}<div className="hint" style={{ margin: 0 }}>{r.plant_code}</div></td>
                        {many && <td>{r.item_name}</td>}
                        <td className="num">{n1(r.stock_l)}</td>
                        <td className="num">{n1(r.sales_l)}</td>
                        <td className="num">{r.doh === null ? <span className="hint" style={{ margin: 0 }}>ไม่มียอดขาย</span> : n1(r.doh)}</td>
                        <td className="num" style={{ color: 'var(--oil)' }}><strong>{n1(r.excess_l)}</strong></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {shown.length === 0 && (
                <div className="note" style={{ margin: 12 }}>{rows.length ? 'ไม่มีรายการที่ตรง' : 'ไม่มีรายการ'}</div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
