import React, { useState, useRef, useEffect, useMemo, useCallback, useSyncExternalStore } from 'react'
import * as pdfjsLib from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import JSZip from 'jszip'
import { applyUpdate, subscribe, updateReady } from './updates.js'

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl

/* ------------------------------------------------------------------ */
/* Parsing                                                             */
/* ------------------------------------------------------------------ */

// A "unit" is the smallest selectable piece: a PDF page or an EPUB chapter.
// A "section" is a navigation entry that spans units [start, end].

function finalizeSections(sections, unitCount) {
  const sorted = sections
    .map((s, i) => ({ ...s, _i: i }))
    .sort((a, b) => a.start - b.start || a._i - b._i)
  return sorted.map((s, i) => {
    let end = unitCount - 1
    let readEnd = end
    for (let j = i + 1; j < sorted.length; j++) {
      if (sorted[j].level <= s.level) {
        end = Math.max(s.start, sorted[j].start - 1)
        // the next chapter starts partway down a page: this one finishes on that page
        readEnd = sorted[j].midPage ? sorted[j].start : end
        break
      }
    }
    return { title: s.title, level: s.level, start: s.start, end, readEnd }
  })
}

// Join the text runs of one PDF line. A new run starts at every font change, even
// mid-word ("T" bold + "oday"), so only add a space where there is a visible gap.
function joinRuns(parts) {
  let out = ''
  let prev = null
  for (const p of [...parts].sort((a, b) => a.x - b.x)) {
    if (prev && p.x - (prev.x + prev.w) > 0.15 * Math.min(p.size, prev.size)) out += ' '
    out += p.s
    prev = p
  }
  return out.replace(/\s+/g, ' ').trim()
}

const CHAPTER_LINE = /^(chapter|part|section|book|unit|lesson|act|scene)\s+[\divxlc]+$/i

async function parsePdf(file, onProgress) {
  const data = new Uint8Array(await file.arrayBuffer())
  const pdf = await pdfjsLib.getDocument({ data }).promise
  const pages = []

  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p)
    const tc = await page.getTextContent()
    const rows = []
    for (const it of tc.items) {
      if (!('str' in it) || !it.str) continue
      const y = Math.round(it.transform[5])
      let row = rows.find((r) => Math.abs(r.y - y) < 3)
      if (!row) {
        row = { y, parts: [] }
        rows.push(row)
      }
      row.parts.push({
        x: it.transform[4],
        w: it.width || 0,
        size: Math.hypot(it.transform[0], it.transform[1]) || it.height || 10,
        s: it.str,
      })
    }
    rows.sort((a, b) => b.y - a.y)
    const lines = rows.map((r) => ({ y: r.y, s: joinRuns(r.parts) })).filter((l) => l.s)
    pages.push(lines)
    onProgress?.(p / pdf.numPages)
  }

  // Repeated header/footer filtering: lines near the top/bottom of many pages
  // Digits are masked so "Page 1", "Page 2"... count as the same line, but chapter
  // headings keep their number: "Chapter 1" and "Chapter 2" are not a page header.
  const norm = (l) => (CHAPTER_LINE.test(l) ? l.toLowerCase() : l.toLowerCase().replace(/\d+/g, '#'))
  const counts = new Map()
  pages.forEach((lines) => {
    const cand = new Set([...lines.slice(0, 2), ...lines.slice(-2)].map((l) => norm(l.s)))
    cand.forEach((c) => counts.set(c, (counts.get(c) || 0) + 1))
  })
  const threshold = Math.max(3, Math.floor(pdf.numPages * 0.3))
  const repeated = new Set(
    [...counts].filter(([k, v]) => v >= threshold && k.length > 0).map(([k]) => k)
  )

  const bodies = pages.map((lines) =>
    lines.filter((l, n) => !((n < 2 || n >= lines.length - 2) && repeated.has(norm(l.s))))
  )
  const units = bodies.map((lines, i) => ({
    label: `Page ${i + 1}`,
    text: lines.map((l) => l.s).join(' '),
  }))

  // Does an outline entry point below other text on its page?
  const startsMidPage = (idx, dest) => {
    const top = dest[1]?.name === 'XYZ' ? dest[3] : /^FitB?H$/.test(dest[1]?.name) ? dest[2] : null
    if (typeof top !== 'number') return false
    return (bodies[idx] || []).some((l) => l.y > top + 2 && !CHAPTER_LINE.test(l.s))
  }

  if (!units.some((u) => u.text.trim())) {
    pdf.destroy().catch(() => {})
    throw new Error('No readable text found in this PDF. It may be a scan (pictures of pages), which needs OCR first.')
  }

  // Sections from the PDF outline, falling back to 10-page blocks
  let sections = []
  try {
    const outline = await pdf.getOutline()
    if (outline) {
      const walk = async (items, level) => {
        for (const it of items) {
          let idx = null
          let midPage = false
          try {
            let dest = it.dest
            if (typeof dest === 'string') dest = await pdf.getDestination(dest)
            // some PDFs store a plain page number instead of a page reference
            if (Number.isInteger(dest?.[0])) idx = dest[0] < units.length ? dest[0] : null
            else if (dest?.[0]) idx = await pdf.getPageIndex(dest[0])
            if (idx != null) midPage = startsMidPage(idx, dest)
          } catch {
            /* ignore unresolved destinations */
          }
          if (idx != null) sections.push({ title: (it.title || 'Untitled').trim(), start: idx, level, midPage })
          // children of an unresolvable entry take its place instead of
          // hanging off whatever level-0 section came before it
          if (it.items?.length) {
            if (idx == null) await walk(it.items, level)
            else if (level < 1) await walk(it.items, level + 1)
          }
        }
      }
      await walk(outline, 0)
    }
  } catch {
    /* no outline */
  }
  if (sections.length < 2) {
    sections = []
    for (let i = 0; i < units.length; i += 10) {
      sections.push({
        title: `Pages ${i + 1}–${Math.min(i + 10, units.length)}`,
        start: i,
        level: 0,
      })
    }
  }
  pdf.destroy().catch?.(() => {})

  return {
    kind: 'pdf',
    title: file.name.replace(/\.pdf$/i, ''),
    units,
    sections: finalizeSections(sections, units.length),
  }
}

const BLOCK_TAGS = new Set(
  'address article aside blockquote br dd div dl dt figcaption figure footer h1 h2 h3 h4 h5 h6 header hr li ol p pre section table td th tr ul'.split(
    ' '
  )
)

async function parseEpub(file, onProgress) {
  const zip = await JSZip.loadAsync(await file.arrayBuffer())
  const read = async (p) => {
    const f = zip.file(p) || zip.file(decodeURIComponent(p))
    return f ? f.async('string') : null
  }

  const container = await read('META-INF/container.xml')
  if (!container) throw new Error('Not a valid EPUB (container.xml missing)')
  const opfPath = new DOMParser()
    .parseFromString(container, 'application/xml')
    .querySelector('rootfile')
    .getAttribute('full-path')
  const opfText = await read(opfPath)
  const opf = new DOMParser().parseFromString(opfText, 'application/xml')
  const dir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : ''

  const manifest = {}
  opf.querySelectorAll('manifest > item').forEach((i) => {
    manifest[i.getAttribute('id')] = i.getAttribute('href')
  })
  const spine = [...opf.querySelectorAll('spine > itemref')]
    .map((i) => manifest[i.getAttribute('idref')])
    .filter(Boolean)

  const titleEl = opf.getElementsByTagNameNS('*', 'title')[0]
  const bookTitle = titleEl?.textContent?.trim() || file.name.replace(/\.epub$/i, '')

  const units = []
  const sections = []
  for (let i = 0; i < spine.length; i++) {
    const path = decodeURIComponent(new URL(spine[i], 'http://x/' + dir).pathname.slice(1))
    const raw = await read(path)
    onProgress?.((i + 1) / spine.length)
    if (!raw) continue
    let doc = new DOMParser().parseFromString(raw, 'application/xhtml+xml')
    if (doc.querySelector('parsererror')) doc = new DOMParser().parseFromString(raw, 'text/html')
    doc.querySelectorAll('script, style, nav').forEach((n) => n.remove())
    // textContent glues adjacent blocks together ("end.</p><p>Start" -> "end.Start"),
    // so put a space after every block-level element first.
    doc.querySelectorAll('*').forEach((el) => {
      if (BLOCK_TAGS.has(el.localName.toLowerCase())) el.after(doc.createTextNode(' '))
    })
    const text = (doc.body?.textContent || '').replace(/\s+/g, ' ').trim()
    if (text.length < 40) continue
    const heading = doc.querySelector('h1, h2, h3')?.textContent?.replace(/\s+/g, ' ').trim()
    const label = heading || `Section ${units.length + 1}`
    sections.push({ title: label.slice(0, 120), start: units.length, level: 0 })
    units.push({ label, text })
  }
  if (!units.length) throw new Error('No readable text found in this EPUB')

  return {
    kind: 'epub',
    title: bookTitle,
    units,
    sections: finalizeSections(sections, units.length),
  }
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const TIMER_MS = 60000 // "Pause every minute"

const tokenize = (t) => t.split(/\s+/).filter(Boolean)

function pivotIndex(w) {
  const n = w.length
  if (n <= 1) return 0
  if (n <= 5) return 1
  if (n <= 9) return 2
  if (n <= 13) return 3
  return 4
}

function pauseFactor(text) {
  const last = text.slice(-1)
  if ('.!?'.includes(last)) return 1.6
  if (',;:'.includes(last)) return 1.25
  return 1
}

function loadJSON(key, fallback) {
  try {
    const v = localStorage.getItem(key)
    return v ? JSON.parse(v) : fallback
  } catch {
    return fallback
  }
}
function saveJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* storage unavailable */
  }
}

// Number input that keeps a free-form draft while typing and only commits
// (clamped to 1..max) on blur or Enter. Committing on every keystroke made
// an empty or partly typed field briefly read as "1" and drag the other
// end of the range along with it.
function NumberField({ value, max, onCommit }) {
  const [draft, setDraft] = useState(String(value))
  useEffect(() => setDraft(String(value)), [value])
  const commit = () => {
    const n = parseInt(draft, 10)
    if (Number.isNaN(n)) return setDraft(String(value))
    const v = Math.min(Math.max(n, 1), max)
    setDraft(String(v))
    if (v !== value) onCommit(v)
  }
  return (
    <input
      type="number"
      inputMode="numeric"
      min="1"
      max={max}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
    />
  )
}

/* ------------------------------------------------------------------ */
/* App                                                                 */
/* ------------------------------------------------------------------ */

export default function App() {
  const [book, setBook] = useState(null)
  const [bookId, setBookId] = useState('')
  const [loading, setLoading] = useState(null) // {name, pct}
  const [error, setError] = useState('')
  const hasUpdate = useSyncExternalStore(subscribe, updateReady)

  const [wpm, setWpm] = useState(() => loadJSON('sr:wpm', 300))
  const [chunk, setChunk] = useState(() => loadJSON('sr:chunk', 1))
  const [range, setRange] = useState({ start: 0, end: 0 }) // unit indices (inclusive)
  const [run, setRun] = useState({ start: 0, end: 0 })
  const [idx, setIdx] = useState(0)
  const [playing, setPlaying] = useState(false)

  const [timerOn, setTimerOn] = useState(() => loadJSON('sr:timer', false))
  const [timerLeft, setTimerLeft] = useState(TIMER_MS)
  const [timerKey, setTimerKey] = useState(0) // changes whenever a fresh minute should start
  const timer = useRef({ key: 0, left: TIMER_MS })

  const [focus, setFocus] = useState(false)
  const [drawer, setDrawer] = useState(false)
  const [collapsed, setCollapsed] = useState(() => new Set())
  const [bookmarks, setBookmarks] = useState([])

  const stats = useRef({ words: 0, ms: 0 })
  const lastSave = useRef(0)

  useEffect(() => saveJSON('sr:wpm', wpm), [wpm])
  useEffect(() => saveJSON('sr:chunk', chunk), [chunk])
  useEffect(() => saveJSON('sr:timer', timerOn), [timerOn])

  const words = useMemo(() => {
    const w = []
    const u = []
    if (!book) return { w, u }
    for (let i = run.start; i <= run.end && i < book.units.length; i++) {
      for (const x of tokenize(book.units[i].text)) {
        w.push(x)
        u.push(i)
      }
    }
    return { w, u }
  }, [book, run])

  const total = words.w.length
  const current = words.w.slice(idx, idx + chunk)
  const currentText = current.join(' ')
  const currentUnit = words.u[Math.min(idx, Math.max(total - 1, 0))] ?? 0

  /* ---- file loading ---- */
  const openFile = useCallback(async (file) => {
    if (!file) return
    setError('')
    setPlaying(false)
    setLoading({ name: file.name, pct: 0 })
    try {
      const onProgress = (pct) => setLoading({ name: file.name, pct })
      const isEpub = /\.epub$/i.test(file.name) || file.type === 'application/epub+zip'
      const parsed = isEpub ? await parseEpub(file, onProgress) : await parsePdf(file, onProgress)
      const id = `${file.name}-${file.size}`
      const last = parsed.units.length - 1
      const saved = loadJSON(`sr:pos:${id}`, null)
      setBook(parsed)
      setBookId(id)
      setRange({ start: 0, end: last })
      setBookmarks(loadJSON(`sr:bm:${id}`, []))
      setCollapsed(new Set())
      setTimerKey((k) => k + 1)
      stats.current = { words: 0, ms: 0 }
      if (saved && saved.unit <= last) {
        setRun({ start: saved.unit, end: last })
        setIdx(saved.offset || 0)
      } else {
        setRun({ start: 0, end: last })
        setIdx(0)
      }
    } catch (e) {
      console.error(e)
      setError(`Could not open ${file.name}: ${e.message || 'unknown error'}`)
    } finally {
      setLoading(null)
    }
  }, [])

  /* ---- playback ---- */
  useEffect(() => {
    if (!playing || !total) return
    const delay = (60000 / wpm) * current.length * pauseFactor(currentText)
    const t = setTimeout(() => {
      stats.current.words += current.length
      stats.current.ms += delay
      const next = idx + chunk
      if (next >= total) {
        setPlaying(false)
        setIdx(Math.max(total - 1, 0))
      } else {
        setIdx(next)
      }
    }, delay)
    return () => clearTimeout(t)
  }, [playing, idx, wpm, chunk, total, current.length, currentText])

  // reading timer: pause after a minute of reading. Pausing by hand holds the
  // countdown; once it runs out, the next Play starts a new minute.
  useEffect(() => {
    const t = timer.current
    if (t.key !== timerKey) {
      t.key = timerKey
      t.left = TIMER_MS
      setTimerLeft(TIMER_MS)
    }
    if (!playing || !timerOn) return
    if (t.left <= 0) t.left = TIMER_MS
    setTimerLeft(t.left)
    const deadline = Date.now() + t.left
    const tick = () => {
      t.left = Math.max(0, deadline - Date.now())
      setTimerLeft(t.left)
      if (!t.left) setPlaying(false)
    }
    const id = setInterval(tick, 200)
    return () => {
      clearInterval(id)
      t.left = Math.max(0, deadline - Date.now())
    }
  }, [playing, timerOn, timerKey])

  // persist reading position
  useEffect(() => {
    if (!book || !total) return
    const now = Date.now()
    if (playing && now - lastSave.current < 3000) return
    lastSave.current = now
    const unit = words.u[Math.min(idx, total - 1)]
    const first = words.u.indexOf(unit)
    saveJSON(`sr:pos:${bookId}`, { unit, offset: idx - first })
  }, [idx, playing, book, bookId, total, words])

  // keep the screen awake while reading
  useEffect(() => {
    if (!playing || !('wakeLock' in navigator)) return
    let lock = null
    let cancelled = false
    const acquire = () => {
      if (document.visibilityState !== 'visible') return
      navigator.wakeLock
        .request('screen')
        .then((l) => (cancelled ? l.release().catch(() => {}) : (lock = l)))
        .catch(() => {})
    }
    acquire()
    // the browser drops the lock when the tab is hidden; take it back on return
    document.addEventListener('visibilitychange', acquire)
    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', acquire)
      lock?.release().catch(() => {})
    }
  }, [playing])

  const jump = (delta) => setIdx((i) => Math.min(Math.max(i + delta, 0), Math.max(total - 1, 0)))

  // Read from `unit` to the end of `r`, and show `r` in the page boxes.
  const startAt = (unit, offset, r) => {
    if (!book) return
    const { end } = r
    setRange(r)
    setRun({ start: unit, end })
    setIdx(offset)
    setTimerKey((k) => k + 1)
    // picture-only pages have nothing to play
    setPlaying(book.units.slice(unit, end + 1).some((u) => u.text.trim()))
    setDrawer(false)
  }

  const startRange = () => startAt(range.start, 0, range)
  const startSection = (s) => startAt(s.start, 0, { start: s.start, end: s.readEnd })
  const startBookmark = (b) => {
    const inRange = b.unit >= range.start && b.unit <= range.end
    startAt(b.unit, b.offset, inRange ? range : { start: b.unit, end: book.units.length - 1 })
  }

  const togglePlay = () => {
    if (!book) return
    if (!total) return startRange()
    if (!playing && idx >= total - 1) {
      setIdx(0)
    }
    setPlaying((p) => !p)
  }

  useEffect(() => {
    const onKey = (e) => {
      if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return
      if (e.code === 'Space') {
        e.preventDefault()
        togglePlay()
      } else if (e.code === 'ArrowLeft') jump(-10)
      else if (e.code === 'ArrowRight') jump(10)
      else if (e.key === 'Escape') {
        setFocus(false)
        setDrawer(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  /* ---- bookmarks & export ---- */
  const addBookmark = () => {
    if (!book || !total) return
    const unit = words.u[Math.min(idx, total - 1)]
    const first = words.u.indexOf(unit)
    const bm = {
      unit,
      offset: idx - first,
      label: book.units[unit].label,
      snippet: words.w.slice(idx, idx + 6).join(' '),
      at: new Date().toISOString(),
    }
    const next = [...bookmarks, bm]
    setBookmarks(next)
    saveJSON(`sr:bm:${bookId}`, next)
  }
  const removeBookmark = (i) => {
    const next = bookmarks.filter((_, j) => j !== i)
    setBookmarks(next)
    saveJSON(`sr:bm:${bookId}`, next)
  }

  const exportSession = () => {
    const unit = total ? words.u[Math.min(idx, total - 1)] : 0
    const payload = {
      title: book?.title,
      exportedAt: new Date().toISOString(),
      wpmSetting: wpm,
      wordsRead: stats.current.words,
      activeMinutes: +(stats.current.ms / 60000).toFixed(2),
      effectiveWpm: stats.current.ms ? Math.round(stats.current.words / (stats.current.ms / 60000)) : 0,
      position: { unit, label: book?.units[unit]?.label },
      bookmarks,
    }
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `${(book?.title || 'session').replace(/[^\w-]+/g, '_')}-session.json`
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }

  /* ---- rendering ---- */
  const unitWord = book?.kind === 'epub' ? 'Chapters' : 'Pages'
  const pct = total ? Math.round(((idx + 1) / total) * 100) : 0
  const minsLeft = total ? Math.max(0, Math.round((total - idx) / wpm)) : 0

  const secsLeft = Math.ceil(timerLeft / 1000)
  const timeUp = timerOn && !playing && timerLeft <= 0

  const renderWord = () => {
    if (!total) return <span className="hint" style={{ position: 'static' }}>No readable text on these pages</span>
    if (chunk > 1) return <div className="word chunk">{currentText}</div>
    const w = currentText
    const p = pivotIndex(w)
    return (
      <div className="word orp">
        <span className="l">{w.slice(0, p)}</span>
        <span className="p">{w[p]}</span>
        <span className="r">{w.slice(p + 1)}</span>
      </div>
    )
  }

  const renderSections = () => {
    const out = []
    let hideChildren = false
    book.sections.forEach((s, i) => {
      const next = book.sections[i + 1]
      const hasKids = s.level === 0 && next && next.level > 0
      if (s.level === 0) hideChildren = collapsed.has(i)
      else if (hideChildren) return
      const active = currentUnit >= s.start && currentUnit <= s.end
      out.push(
        <div key={i} style={{ display: 'flex' }}>
          {s.level === 0 && (
            <button
              className="ghost"
              style={{ width: 36, padding: 0, visibility: hasKids ? 'visible' : 'hidden' }}
              aria-label="Collapse or expand"
              onClick={() =>
                setCollapsed((c) => {
                  const n = new Set(c)
                  n.has(i) ? n.delete(i) : n.add(i)
                  return n
                })
              }
            >
              {collapsed.has(i) ? '▸' : '▾'}
            </button>
          )}
          <button
            className={`sec ghost ${s.level > 0 ? 'child' : ''} ${active ? 'active' : ''}`}
            onClick={() => startSection(s)}
          >
            <span className="label">{s.title}</span>
          </button>
        </div>
      )
    })
    return out
  }

  return (
    <div className={`app ${book ? 'has-book' : ''} ${focus ? 'focus' : ''}`}>
      <div className="topbar">
        {book && (
          <button className="menu ghost" onClick={() => setDrawer((d) => !d)} aria-label="Sections">
            ☰
          </button>
        )}
        <div className="title">{book ? book.title : 'Speed Reader'}</div>
        {book && (
          <button className="ghost" onClick={() => setFocus(true)}>
            Focus
          </button>
        )}
        <label className="filebtn">
          Open
          <input
            type="file"
            accept=".pdf,.epub,application/pdf,application/epub+zip"
            onChange={(e) => {
              openFile(e.target.files?.[0])
              e.target.value = ''
            }}
          />
        </label>
      </div>

      <div className="body">
        {book && drawer && <div className="scrim" onClick={() => setDrawer(false)} />}
        {book && (
          <aside className={`sidebar ${drawer ? 'open' : ''}`}>
            <h3 style={{ margin: '4px 6px 10px' }}>Sections</h3>
            {renderSections()}
            {bookmarks.length > 0 && (
              <>
                <h3 style={{ margin: '18px 6px 10px' }}>Bookmarks</h3>
                {bookmarks.map((b, i) => (
                  <div className="bm" key={i} style={{ marginBottom: 6 }}>
                    <button className="ghost" onClick={() => startBookmark(b)}>
                      {b.label}: {b.snippet}…
                    </button>
                    <button className="ghost" onClick={() => removeBookmark(i)} aria-label="Delete bookmark">
                      ✕
                    </button>
                  </div>
                ))}
              </>
            )}
          </aside>
        )}

        <main className="main">
          {focus && (
            <button className="exitfocus ghost" onClick={() => setFocus(false)}>
              Exit focus
            </button>
          )}

          {hasUpdate && !focus && !loading && (
            <div className="update" role="status">
              <span>
                Update ready.{book && ' Your place is saved, but you will need to open this book again.'}
              </span>
              <button
                className="primary"
                onClick={() => {
                  setPlaying(false) // pausing saves the exact position
                  applyUpdate()
                }}
              >
                Update now
              </button>
            </div>
          )}

          {loading && (
            <div className="loading">
              Reading {loading.name}… {Math.round(loading.pct * 100)}%
            </div>
          )}

          {!book && !loading && (
            <div className="empty">
              <h1>Speed Reader</h1>
              <p>Open a PDF or EPUB. Everything is processed on your device — nothing is uploaded.</p>
              <label className="filebtn primary" style={{ justifyContent: 'center', background: 'var(--accent)' }}>
                Choose a file
                <input
                  type="file"
                  accept=".pdf,.epub,application/pdf,application/epub+zip"
                  onChange={(e) => {
                    openFile(e.target.files?.[0])
                    e.target.value = ''
                  }}
                />
              </label>
              {error && <p role="alert" style={{ color: 'var(--accent)' }}>{error}</p>}
            </div>
          )}

          {book && !loading && (
            <>
              {error && (
                <div className="error" role="alert">
                  <span>{error}</span>
                  <button className="ghost" onClick={() => setError('')} aria-label="Dismiss error">
                    ✕
                  </button>
                </div>
              )}
              <div className="display" onClick={togglePlay}>
                <div className="guide" />
                {renderWord()}
                {total > 0 && <span className="hint">{playing ? 'Tap to pause' : timeUp ? '1 minute done. Tap to keep going' : 'Tap to play'}</span>}
              </div>

              <div>
                <div className="progress">
                  <div style={{ width: `${pct}%` }} />
                </div>
                <div className="meta" style={{ marginTop: 6 }}>
                  <span>{book.units[currentUnit]?.label}</span>
                  {timerOn && (
                    <span className="timer">
                      ⏱ {Math.floor(secsLeft / 60)}:{String(secsLeft % 60).padStart(2, '0')}
                    </span>
                  )}
                  <span>
                    {pct}% · ~{minsLeft} min left
                  </span>
                </div>
              </div>

              <div className="controls">
                <button onClick={() => jump(-25)}>⏪ 25</button>
                <button className="primary" onClick={togglePlay}>
                  {playing ? 'Pause' : total ? 'Play' : 'Start'}
                </button>
                <button onClick={() => jump(25)}>25 ⏩</button>
              </div>

              <div className="panel settings">
                <div>
                  <div className="row">
                    <label>Speed</label>
                    <span className="spacer" />
                    <strong>{wpm} wpm</strong>
                  </div>
                  <input
                    type="range"
                    min="100"
                    max="600"
                    step="10"
                    value={wpm}
                    onChange={(e) => setWpm(+e.target.value)}
                  />
                </div>

                <div className="row">
                  <label>Words at a time</label>
                  <span className="spacer" />
                  {[1, 2, 3, 4].map((n) => (
                    <button
                      key={n}
                      className={n === chunk ? 'primary' : ''}
                      style={{ minWidth: 44, padding: '8px 0' }}
                      onClick={() => setChunk(n)}
                    >
                      {n}
                    </button>
                  ))}
                </div>

                <div className="row">
                  <label>Pause every minute</label>
                  <span className="spacer" />
                  <button
                    className={timerOn ? 'primary' : ''}
                    aria-label="Pause every minute"
                    aria-pressed={timerOn}
                    onClick={() => {
                      setTimerOn((on) => !on)
                      setTimerKey((k) => k + 1)
                    }}
                  >
                    {timerOn ? 'On' : 'Off'}
                  </button>
                </div>

                <div className="row">
                  <label>{unitWord}</label>
                  <NumberField
                    value={range.start + 1}
                    max={book.units.length}
                    onCommit={(n) => setRange((r) => ({ start: n - 1, end: Math.max(n - 1, r.end) }))}
                  />
                  <label>to</label>
                  <NumberField
                    value={range.end + 1}
                    max={book.units.length}
                    onCommit={(n) => setRange((r) => ({ start: Math.min(r.start, n - 1), end: n - 1 }))}
                  />
                  <span className="spacer" />
                  <button onClick={startRange}>Start range</button>
                </div>

                <div className="row">
                  <button onClick={addBookmark}>🔖 Bookmark</button>
                  <button onClick={exportSession}>Export session</button>
                </div>
              </div>
            </>
          )}
        </main>
      </div>
    </div>
  )
}
