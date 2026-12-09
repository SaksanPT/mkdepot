import { useEffect, useMemo, useState } from 'react'
import { flushSync } from 'react-dom'
import { supabase } from '../lib/supabase'
import { Picker, type Option } from './ui'

/* ────────────────────────────────────────────────────────────────────
   สั่งสินค้า — หน้าสำหรับ PTF (เปิดจากลิงก์ ไม่ต้องล็อกอิน)
   ไม่มีข้อมูลขายของ PTF จึงไม่มีคลาส / DOH — เห็นแค่ของที่คลังมี เป็นลัง
   เลือกชื่อ → กรอกจำนวนลัง → สั่ง → ติดตามสถานะ
                                                                      */

interface Cust { cust_code: string; cust_name: string }
interface Item {
  mat_code: string; item_name: string; uom: string | null; case_pcs: number
  depot_cases: number; depot_pcs: number; depot_date: string; pending_cases: number
}
interface HLine { mat_code: string; item_name: string; cases_req: number; cases: number; case_pcs: number }
interface Hist {
  id: number; created_at: string; status: string; po_no: string | null; po_at: string | null
  delivered_at: string | null; note: string | null; cancel_reason: string | null; lines: HLine[] | null
}

const KEY = 'mkdepot.order.ptf'
type Filter = 'all' | 'mine'

const n0 = (v: number | null | undefined) => (v ?? 0).toLocaleString('th-TH', { maximumFractionDigits: 0 })
const when = (iso: string) => new Date(iso).toLocaleString('th-TH', {
  day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
})
const STATUS_TONE: Record<string, string> = {
  'รอเปิดPO': 'oil', 'รอจัดส่ง': 'blue', 'จัดส่งแล้ว': 'ok', 'ยกเลิก': '',
}
const STATUS_TEXT: Record<string, string> = {
  'รอเปิดPO': 'รอเปิด PO', 'รอจัดส่ง': 'เปิด PO แล้ว รอจัดส่ง', 'จัดส่งแล้ว': 'จัดส่งเสร็จ', 'ยกเลิก': 'ยกเลิก',
}

function load(): string {
  try { return localStorage.getItem(KEY) ?? '' } catch { return '' }
}
function save(v: string) {
  try { if (v) localStorage.setItem(KEY, v); else localStorage.removeItem(KEY) } catch { /* ไม่เป็นไร */ }
}

/** again = มาจากการกดเลือกประเภท ไม่ต้องเล่นแอนิเมชันเปิดแผงใหญ่ซ้ำ */
export default function PtfOrder({ onBack, again = false }: { onBack: () => void; again?: boolean }) {
  const [custs, setCusts] = useState<Cust[]>([])
  const [cust, setCust] = useState(load)
  const [items, setItems] = useState<Item[]>([])
  const [qty, setQty] = useState<Record<string, number>>({})
  const [note, setNote] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [q, setQ] = useState('')
  const [hist, setHist] = useState<Hist[]>([])
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [msg, setMsg] = useState('')

  useEffect(() => {
    void supabase.rpc('ptf_customer_list').then(({ data, error }) => {
      if (error) { setErr(error.message); return }
      const list = (data ?? []) as Cust[]
      setCusts(list)
      // รายชื่อที่จำไว้ถูกปิดไปแล้ว — ให้เลือกใหม่
      setCust((c) => (c && !list.some((x) => x.cust_code === c) ? '' : c))
    })
  }, [])

  useEffect(() => {
    save(cust)
    if (!cust) return
    setQty({}); setNote(''); setMsg(''); setErr('')
    void loadCust(cust)
  }, [cust])

  async function loadCust(c: string) {
    const [it, h] = await Promise.all([
      supabase.rpc('ptf_items', { p_cust: c }),
      supabase.rpc('ptf_history', { p_cust: c }),
    ])
    if (it.error) { setErr(it.error.message); return }
    setItems((it.data ?? []) as Item[])
    setHist((h.data ?? []) as Hist[])
  }

  const options = useMemo<Option[]>(() => custs.map((c) => ({
    value: c.cust_code, label: c.cust_name, sub: c.cust_code,
  })), [custs])
  const me = custs.find((c) => c.cust_code === cust)

  /** เลือกชื่อ — ช่องค้นหาเลื่อนจากกลางจอไปมุมขวาบน (เบราว์เซอร์ที่รองรับ) */
  function choose(v: string) {
    const go = () => setCust(v)
    const doc = document as Document & { startViewTransition?: (cb: () => void) => unknown }
    if (!cust && doc.startViewTransition && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      doc.startViewTransition(() => flushSync(go))
    } else go()
  }

  function back() {
    save('')
    onBack()
  }

  const picked = useMemo(() => items.filter((it) => (qty[it.mat_code] ?? 0) > 0), [items, qty])
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase()
    return items.filter((it) => {
      if (filter === 'mine' && !(qty[it.mat_code] > 0)) return false
      if (t && !`${it.item_name} ${it.mat_code}`.toLowerCase().includes(t)) return false
      return true
    })
  }, [items, filter, q, qty])

  const totalCases = picked.reduce((s, it) => s + (qty[it.mat_code] ?? 0), 0)
  const totalPcs = picked.reduce((s, it) => s + (qty[it.mat_code] ?? 0) * it.case_pcs, 0)
  const warnDepot = picked.filter((it) => qty[it.mat_code] > it.depot_cases)

  function setLine(mat: string, v: string) {
    const n = Math.max(0, Math.min(10000, Math.floor(Number(v.replace(/[^\d]/g, '')) || 0)))
    setQty((cur) => ({ ...cur, [mat]: n }))
  }
  function step(mat: string, d: number) {
    setQty((cur) => ({ ...cur, [mat]: Math.max(0, Math.min(10000, (cur[mat] ?? 0) + d)) }))
  }

  async function submit() {
    setBusy(true); setErr('')
    const lines = picked.map((it) => ({ mat_code: it.mat_code, cases: qty[it.mat_code] }))
    const { data, error } = await supabase.rpc('ptf_submit', { p_cust: cust, p_lines: lines, p_note: note })
    setBusy(false); setConfirm(false)
    if (error) { setErr(error.message); return }
    setMsg(`ส่งใบสั่งเลขที่ P${data} แล้ว · ${picked.length} รายการ ${n0(totalCases)} ลัง — ดูสถานะได้ที่ประวัติการสั่งด้านล่าง`)
    setQty({}); setNote('')
    await loadCust(cust)
  }

  return (
    <div className={`so-wrap${again ? ' again' : ''}`}>
      <header className="so-head">
        <div className="row" style={{ gap: 12 }}>
          <span className="logo" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none">
              <path d="M4 17V9m0 0 8-5 8 5m-16 0 8 5 8-5m0 0v8m-8 5v-8" stroke="currentColor"
                strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
          <div>
            <h2 style={{ margin: 0 }}>สั่งสินค้า</h2>
            <div className="hint" style={{ margin: 0 }}>คลังแม่กลอง · สำหรับ PTF</div>
          </div>
        </div>
        {cust && (
          <div className="so-pick">
            <span className="hint" style={{ margin: 0 }}>สถานี</span>
            <div className="so-picker">
              <Picker options={options} value={cust} onChange={choose} width={340}
                placeholder="พิมพ์ชื่อหรือรหัส" />
            </div>
            <button type="button" className="btn ghost so-back-sm" onClick={back}>← เปลี่ยนประเภท</button>
          </div>
        )}
      </header>

      {err && <div className="note bad" style={{ marginBottom: 12 }}>{err}</div>}
      {msg && <div className="note good" style={{ marginBottom: 12 }}>{msg}</div>}

      {!cust && (
        <section className="so-hero so-hero-in" aria-labelledby="ptf-hero-title">
          <button type="button" className="so-back" onClick={back}>← ย้อนกลับ</button>
          <h3 id="ptf-hero-title">เลือกสถานีของคุณ</h3>
          <p className="hint">พิมพ์ชื่อหรือรหัส เช่น รุ่งเจริญ หรือ 11000790 แล้วเลือกจากรายการ</p>
          <div className="so-picker big">
            <Picker options={options} value={cust} onChange={choose} width={560}
              placeholder="ค้นหาสถานี…" />
          </div>
          <p className="hint" style={{ marginTop: 14 }}>{custs.length ? `${custs.length} ราย` : 'กำลังโหลดรายชื่อ…'}</p>
        </section>
      )}

      {cust && me && (
        <>
          <div className="card">
            <div className="spread" style={{ flexWrap: 'wrap', gap: 12 }}>
              <div>
                <h3 style={{ marginBottom: 2 }}>{me.cust_name}</h3>
                <p className="hint" style={{ margin: 0 }}>
                  {me.cust_code}{items[0] ? ` · สต็อกคลัง ณ ${items[0].depot_date}` : ''}
                </p>
              </div>
              <span className="tag blue">สั่งเป็นลัง</span>
            </div>

            <div className="row" style={{ marginTop: 16, gap: 8 }}>
              {([['all', `ทั้งหมด ${items.length}`], ['mine', `ที่กรอก ${picked.length}`]] as [Filter, string][])
                .map(([k, l]) => (
                  <button key={k} className={`btn ${filter === k ? '' : 'ghost'}`}
                    style={{ padding: '7px 16px' }} onClick={() => setFilter(k)}>{l}</button>
                ))}
              <input type="search" placeholder="ค้นหาสินค้า" value={q}
                onChange={(e) => setQ(e.target.value)} style={{ flex: 1, minWidth: 180 }} />
            </div>
          </div>

          <div className="tw so-table" style={{ maxHeight: 'none' }}>
            <table>
              <thead>
                <tr>
                  <th>สินค้า</th>
                  <th className="num">ลังละ</th>
                  <th className="num">คลังมี (ลัง)</th>
                  <th className="num" style={{ width: 170 }}>สั่ง (ลัง)</th>
                  <th className="num">รวมชิ้น</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((it) => {
                  const v = qty[it.mat_code] ?? 0
                  return (
                    <tr key={it.mat_code} className={`so-row x${v > 0 ? ' on' : ''}`}>
                      <td>
                        <div className="so-name">{it.item_name}</div>
                        <div className="hint" style={{ margin: 0 }}>
                          {it.mat_code}
                          {it.pending_cases > 0 && <span className="tag" style={{ marginLeft: 8 }}>สั่งไว้แล้ว {n0(it.pending_cases)} ลัง</span>}
                        </div>
                      </td>
                      <td className="num">{n0(it.case_pcs)} {it.uom ?? 'ชิ้น'}</td>
                      <td className="num">
                        <span className={v > it.depot_cases ? 'so-short' : undefined}>{n0(it.depot_cases)}</span>
                      </td>
                      <td className="num">
                        <div className="so-step">
                          <button type="button" aria-label={`ลด ${it.item_name}`} disabled={v <= 0}
                            onClick={() => step(it.mat_code, -1)}>−</button>
                          <input className="so-qty" inputMode="numeric" aria-label={`จำนวนลัง ${it.item_name}`}
                            value={v || ''} placeholder="0" onChange={(e) => setLine(it.mat_code, e.target.value)} />
                          <button type="button" aria-label={`เพิ่ม ${it.item_name}`}
                            onClick={() => step(it.mat_code, 1)}>+</button>
                        </div>
                      </td>
                      <td className="num">{v > 0 ? n0(v * it.case_pcs) : '—'}</td>
                    </tr>
                  )
                })}
                {shown.length === 0 && (
                  <tr><td colSpan={5} className="hint" style={{ textAlign: 'center', padding: 24 }}>
                    {items.length ? 'ไม่มีสินค้าที่ตรง' : 'ยังไม่มีข้อมูลสต็อกคลัง'}
                  </td></tr>
                )}
              </tbody>
            </table>
          </div>

          {picked.length > 0 && (
            <div className="so-bar" role="region" aria-label="สรุปที่จะสั่ง">
              <div>
                <strong>{picked.length}</strong> รายการ · <strong>{n0(totalCases)}</strong> ลัง
                <span className="hint" style={{ margin: '0 0 0 6px' }}>({n0(totalPcs)} ชิ้น)</span>
                {warnDepot.length > 0 && <span className="tag alarm" style={{ marginLeft: 8 }}>เกินที่คลังมี {warnDepot.length}</span>}
              </div>
              <button className="btn" disabled={busy} onClick={() => setConfirm(true)}>สั่งสินค้า</button>
            </div>
          )}

          <div className="card">
            <label htmlFor="ptf-note"><strong>หมายเหตุ</strong> <span className="hint">(ไม่ใส่ก็ได้)</span></label>
            <textarea id="ptf-note" rows={2} maxLength={500} value={note}
              placeholder="เช่น ต้องการด่วนก่อนวันศุกร์" onChange={(e) => setNote(e.target.value)} />
            <div className="spread" style={{ alignItems: 'center', marginTop: 12, flexWrap: 'wrap', gap: 12 }}>
              <div>
                <strong>{picked.length}</strong> รายการ · <strong>{n0(totalCases)}</strong> ลัง
                {warnDepot.length > 0 && <span className="tag alarm" style={{ marginLeft: 8 }}>เกินที่คลังมี {warnDepot.length}</span>}
              </div>
              <div className="row">
                {picked.length > 0 && <button className="btn ghost" onClick={() => setQty({})}>ล้าง</button>}
                <button className="btn" disabled={picked.length === 0 || busy} onClick={() => setConfirm(true)}>
                  สั่งสินค้า
                </button>
              </div>
            </div>
          </div>

          <div className="card">
            <h3>ประวัติการสั่ง</h3>
            <p className="hint">90 วันล่าสุด · เปิด PO แล้วเกิน 7 วันจะเปลี่ยนเป็นจัดส่งเสร็จเอง</p>
            {hist.length === 0 ? <div className="note">ยังไม่เคยสั่ง</div> : (
              <div className="tw" style={{ maxHeight: '50vh' }}>
                <table>
                  <thead>
                    <tr><th>เลขที่</th><th>สั่งเมื่อ</th><th>รายการ</th><th>สถานะ</th><th>เลข PO</th></tr>
                  </thead>
                  <tbody>
                    {hist.map((h) => (
                      <tr key={h.id}>
                        <td className="num" style={{ textAlign: 'left' }}>P{h.id}</td>
                        <td style={{ whiteSpace: 'nowrap' }}>{when(h.created_at)}</td>
                        <td style={{ fontSize: 12.5 }}>
                          {(h.lines ?? []).map((l) => (
                            <div key={l.mat_code} className="so-hline">
                              <span>{l.item_name}</span>
                              <span>
                                {l.cases !== l.cases_req
                                  ? <><s className="hint">{n0(l.cases_req)}</s> → <strong>{n0(l.cases)}</strong></>
                                  : <strong>{n0(l.cases)}</strong>} ลัง
                              </span>
                            </div>
                          ))}
                          {h.note && <div className="hint" style={{ margin: '4px 0 0' }}>หมายเหตุ: {h.note}</div>}
                          {h.cancel_reason && <div style={{ color: 'var(--alarm)', marginTop: 4 }}>เหตุผลที่ยกเลิก: {h.cancel_reason}</div>}
                        </td>
                        <td>
                          <span className={`tag ${STATUS_TONE[h.status] ?? ''}`}>{STATUS_TEXT[h.status] ?? h.status}</span>
                          {h.delivered_at && h.status === 'จัดส่งแล้ว' && (
                            <div className="hint" style={{ margin: '4px 0 0' }}>{when(h.delivered_at)}</div>
                          )}
                        </td>
                        <td>{h.po_no ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}

      {confirm && (
        <div className="so-modal" role="dialog" aria-modal="true" aria-labelledby="ptf-modal-title"
          onClick={(e) => { if (e.target === e.currentTarget) setConfirm(false) }}>
          <div className="so-dialog">
            <h3 id="ptf-modal-title">ยืนยันสั่งสินค้า</h3>
            <p style={{ margin: '0 0 12px' }}>
              {me?.cust_name} · {picked.length} รายการ {n0(totalCases)} ลัง ({n0(totalPcs)} ชิ้น)
            </p>

            {warnDepot.length > 0 && (
              <div className="so-warn soft">
                <strong>คลังมีไม่พอ อาจจะได้รับไม่ครบตามที่สั่ง</strong>
                {warnDepot.map((it) => (
                  <div key={it.mat_code} className="so-hline">
                    <span>{it.item_name}</span>
                    <span>สั่ง {n0(qty[it.mat_code])} · คลังมี {n0(it.depot_cases)} ลัง</span>
                  </div>
                ))}
              </div>
            )}

            <div className="so-list">
              {picked.map((it) => (
                <div key={it.mat_code} className="so-hline">
                  <span>{it.item_name}</span>
                  <strong>{n0(qty[it.mat_code])} ลัง</strong>
                </div>
              ))}
            </div>
            {note.trim() && <p className="hint" style={{ margin: '10px 0 0' }}>หมายเหตุ: {note.trim()}</p>}

            <div className="row" style={{ justifyContent: 'flex-end', marginTop: 18 }}>
              <button className="btn ghost" onClick={() => setConfirm(false)}>กลับไปแก้</button>
              <button className="btn" onClick={submit} disabled={busy}>{busy ? 'กำลังส่ง…' : 'ยืนยันสั่ง'}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
