import { makeBook } from './foliate-view.js'
import { Overlayer } from './foliate-overlayer.js'
import { compare as compareCFI } from './foliate-epubcfi.js'
import { db, askPersistentStorage } from './db.js'
import { define, cleanTerm, sourceUrl } from './dict.js'

// ======================================================================
// Helpers
// ======================================================================
const $ = s => document.querySelector(s)
const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
const icon = id => `<svg class="ic"><use href="#i-${id}"/></svg>`
const fmtDate = t => t ? new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : ''
const pct = f => `${Math.round((f ?? 0) * 100)}%`

const COLORS = { yellow: '#f7c948', green: '#74c97d', blue: '#6aaef5', pink: '#f483b2' }
const STATUS = { toread: 'To read', reading: 'Reading', finished: 'Finished' }
const THEMES = {
    light: { bg: '#fbf8f2', fg: '#1d1a15', link: '#a34b25' },
    sepia: { bg: '#f3e9d6', fg: '#4a3b2a', link: '#94461f' },
    dark: { bg: '#121110', fg: '#d8d1c5', link: '#e3906a' },
}
const FONTS = {
    original: null,
    serif: '"Iowan Old Style", "Palatino", "Book Antiqua", Georgia, serif',
    sans: '-apple-system, system-ui, "Helvetica Neue", Arial, sans-serif',
}

const formatLang = x => {
    if (!x) return ''
    if (typeof x === 'string') return x
    return x[Object.keys(x)[0]] ?? ''
}
const formatContributor = c => Array.isArray(c)
    ? c.map(one => typeof one === 'string' ? one : formatLang(one?.name)).filter(Boolean).join(', ')
    : typeof c === 'string' ? c : formatLang(c?.name)

// ---------- settings (small, so localStorage is fine) ----------
const DEFAULTS = { theme: 'light', fontSize: 100, font: 'original', spacing: 1.5, filter: 'reading' }
let settings = { ...DEFAULTS }
try { settings = { ...DEFAULTS, ...JSON.parse(localStorage.getItem('reader-settings') || '{}') } } catch { }
const saveSettings = () => { try { localStorage.setItem('reader-settings', JSON.stringify(settings)) } catch { } }

// ---------- toast / busy ----------
let toastTimer
function toast(msg, ms = 3200) {
    const el = $('#toast')
    el.textContent = msg
    el.hidden = false
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => { el.hidden = true }, ms)
}
function busy(text) {
    $('#busy-text').textContent = text || ''
    $('#busy').hidden = !text
}

// ---------- sheet ----------
let sheetOnClose = null
function openSheet(title, html, { onClose } = {}) {
    closeSheet()
    $('#sheet-title').textContent = title
    const body = $('#sheet-body')
    body.innerHTML = html
    body.scrollTop = 0
    $('#scrim').hidden = false
    $('#sheet').hidden = false
    sheetOnClose = onClose ?? null
    return body
}
function closeSheet() {
    if ($('#sheet').hidden) return
    $('#sheet').hidden = true
    $('#scrim').hidden = true
    const cb = sheetOnClose
    sheetOnClose = null
    cb?.()
}
$('#sheet-close').addEventListener('click', closeSheet)
$('#scrim').addEventListener('click', () => { closeSheet(); closeMenu() })

// ======================================================================
// Importing books
// ======================================================================
async function hashFile(file) {
    const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
    return [...new Uint8Array(digest)].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('')
}

async function makeThumb(blob) {
    try {
        const bmp = await createImageBitmap(blob)
        const w = Math.min(360, bmp.width)
        const h = Math.round(bmp.height * w / bmp.width)
        const c = document.createElement('canvas')
        c.width = w; c.height = h
        c.getContext('2d').drawImage(bmp, 0, 0, w, h)
        bmp.close?.()
        return await new Promise(r => c.toBlob(b => r(b ?? blob), 'image/jpeg', .86))
    } catch { return blob }
}

// Books from Kindle, Apple Books, Kobo etc. are encrypted and can't be read here.
async function looksProtected(book) {
    try {
        if (!book.loadText) return false
        if (await book.loadText('META-INF/rights.xml')) return true
        if (await book.loadText('META-INF/sinf.xml')) return true
        const enc = await book.loadText('META-INF/encryption.xml')
        if (!enc) return false
        const fontOnly = ['http://www.idpf.org/2008/embedding', 'http://ns.adobe.com/pdf/enc#RC']
        return [...enc.matchAll(/Algorithm="([^"]+)"/g)]
            .map(m => m[1])
            .some(a => !fontOnly.includes(a) && !a.includes('xmldsig') && !a.includes('xml-c14n'))
    } catch { return false }
}

class ImportError extends Error {}

async function importOne(file) {
    const id = await hashFile(file)
    const existing = await db.get('books', id)
    if (existing && !existing.missing) return { status: 'exists', rec: existing }

    let book
    try { book = await makeBook(file) }
    catch (e) {
        console.error(e)
        throw new ImportError('This file type or file could not be opened.')
    }
    if (await looksProtected(book))
        throw new ImportError('This book is copy-protected (DRM), so only the store’s own app can open it.')

    const meta = book.metadata ?? {}
    const title = formatLang(meta.title) || file.name.replace(/\.[^.]+$/, '')
    const author = formatContributor(meta.author)
    const language = [meta.language].flat().filter(Boolean)[0] || ''
    let cover = null
    try { cover = await book.getCover?.() } catch { }

    await db.put('files', { id, file })
    if (cover) await db.put('covers', { id, blob: await makeThumb(cover) })
    const rec = existing
        ? { ...existing, missing: false, fileName: file.name, size: file.size }
        : {
            id, title, author, language,
            fileName: file.name, size: file.size,
            status: 'toread', progress: 0, location: null, chapter: '',
            addedAt: Date.now(), lastOpenedAt: 0, startedAt: 0, finishedAt: 0,
        }
    await db.put('books', rec)
    try { book.destroy?.() } catch { }
    return { status: existing ? 'restored' : 'added', rec }
}

let reAddTarget = null
async function importFiles(fileList) {
    const files = [...fileList]
    if (!files.length) return
    let added = 0, lastAdded = null
    for (const [i, file] of files.entries()) {
        busy(files.length > 1 ? `Adding book ${i + 1} of ${files.length}…` : 'Adding book…')
        try {
            const { status, rec } = await importOne(file)
            if (status === 'exists') toast(`“${rec.title}” is already in your library.`)
            else {
                added++
                lastAdded = rec
                if (status === 'restored') toast(`“${rec.title}” is back, with your progress and highlights.`)
            }
            if (reAddTarget && rec.id !== reAddTarget.id)
                toast(`That file isn’t the same edition as “${reAddTarget.title}”, so it was added as a separate book.`, 5000)
        } catch (e) {
            console.error(e)
            toast(`Couldn’t add “${file.name}”. ${e instanceof ImportError ? e.message : ''}`, 5500)
        }
    }
    reAddTarget = null
    busy(null)
    if (added) {
        askPersistentStorage()
        if (added === 1 && lastAdded?.status === 'toread' && !['toread', 'all'].includes(settings.filter)) {
            settings.filter = 'toread'
            saveSettings()
        }
        if (added > 1) toast(`${added} books added.`)
    }
    await loadLibrary()
}

$('#btn-import').addEventListener('click', () => $('#file-input').click())
$('#file-input').addEventListener('change', e => {
    importFiles(e.target.files)
    e.target.value = ''
})

async function addSample() {
    busy('Adding the guide book…')
    try {
        const res = await fetch('sample.epub')
        if (!res.ok) throw new Error()
        const file = new File([await res.blob()], 'Reader guide.epub', { type: 'application/epub+zip' })
        const { status, rec } = await importOne(file)
        busy(null)
        await loadLibrary()
        if (status !== 'exists') openBook(rec.id)
        else toast('The guide book is already in your library.')
    } catch {
        busy(null)
        toast('Couldn’t load the guide book.')
    }
}

// ======================================================================
// Library
// ======================================================================
let books = []
const coverUrls = new Map()

async function loadLibrary() {
    books = await db.all('books')
    await renderLibrary()
}

const placeholderColor = s => {
    const palette = ['#7b4b3a', '#3f5e5a', '#5a4a78', '#8a6a2f', '#36506e', '#6e3d4f', '#4d6b3c', '#7a5640']
    let h = 0
    for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0
    return palette[h % palette.length]
}

async function coverHTML(rec) {
    if (!coverUrls.has(rec.id)) {
        const c = await db.get('covers', rec.id)
        coverUrls.set(rec.id, c?.blob ? URL.createObjectURL(c.blob) : null)
    }
    const url = coverUrls.get(rec.id)
    const badge = rec.missing ? '<span class="badge">Re-add file</span>' : ''
    if (url) return `<div class="cover"><img src="${url}" alt="">${badge}</div>`
    return `<div class="cover placeholder" style="background:${placeholderColor(rec.title)}">
        <div class="ph-title">${esc(rec.title)}</div><div class="ph-author">${esc(rec.author)}</div>${badge}</div>`
}

const sorters = {
    reading: (a, b) => (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0),
    toread: (a, b) => (b.addedAt || 0) - (a.addedAt || 0),
    finished: (a, b) => (b.finishedAt || 0) - (a.finishedAt || 0),
    all: (a, b) => Math.max(b.lastOpenedAt || 0, b.addedAt || 0) - Math.max(a.lastOpenedAt || 0, a.addedAt || 0),
}

async function renderLibrary() {
    const f = settings.filter in sorters ? settings.filter : 'reading'
    for (const btn of document.querySelectorAll('.tabs button')) {
        const key = btn.dataset.filter
        btn.classList.toggle('active', key === f)
        btn.setAttribute('aria-selected', key === f)
        const n = key === 'all' ? books.length : books.filter(b => b.status === key).length
        btn.querySelector('.count').textContent = n ? n : ''
    }
    const list = books.filter(b => f === 'all' || b.status === f).sort(sorters[f])
    const grid = $('#book-grid')
    const html = await Promise.all(list.map(async rec => {
        const showProgress = rec.status === 'reading' || (rec.progress > 0 && rec.status !== 'finished')
        return `<div class="card${rec.missing ? ' missing' : ''}" data-id="${rec.id}">
          <button class="open" aria-label="Open ${esc(rec.title)}">${await coverHTML(rec)}</button>
          ${showProgress ? `<div class="progress"><i style="width:${pct(rec.progress)}"></i></div>
            <div class="card-meta"><span>${pct(rec.progress)}</span><span>${rec.lastOpenedAt ? fmtDate(rec.lastOpenedAt) : ''}</span></div>` : ''}
          <div class="card-info">
            <button class="card-text open"><div class="card-title">${esc(rec.title)}</div>
              <div class="card-author">${esc(rec.author || '—')}</div></button>
            <button class="card-more" aria-label="Details for ${esc(rec.title)}">${icon('more')}</button>
          </div></div>`
    }))
    grid.innerHTML = html.join('')

    const empty = $('#empty')
    empty.hidden = list.length > 0
    if (!list.length) {
        const msgs = {
            reading: ['Nothing in progress', 'Open a book from “To read” and it will show up here.'],
            toread: ['No books waiting', 'Books you add land here until you start them.'],
            finished: ['No finished books yet', 'Books you finish are kept here, with all your highlights.'],
            all: ['Your shelf is empty', 'Add an EPUB from the Files app to start reading.'],
        }
        const [t, p] = books.length ? msgs[f] : msgs.all
        $('#empty-title').textContent = t
        $('#empty-text').textContent = p
        empty.querySelector('[data-action="sample"]').hidden = books.length > 0
    }
}

$('.tabs').addEventListener('click', e => {
    const btn = e.target.closest('button[data-filter]')
    if (!btn) return
    settings.filter = btn.dataset.filter
    saveSettings()
    renderLibrary()
})
$('#book-grid').addEventListener('click', e => {
    const card = e.target.closest('.card')
    if (!card) return
    const rec = books.find(b => b.id === card.dataset.id)
    if (!rec) return
    if (e.target.closest('.card-more')) openBookSheet(rec)
    else if (e.target.closest('.open')) {
        if (rec.missing) askReAdd(rec)
        else openBook(rec.id)
    }
})
$('#empty').addEventListener('click', e => {
    const a = e.target.closest('[data-action]')?.dataset.action
    if (a === 'import') $('#file-input').click()
    if (a === 'sample') addSample()
})

function askReAdd(rec) {
    openSheet('File needed', `
      <p class="dict-msg">Your progress and highlights for <b>${esc(rec.title)}</b> came from a backup,
      but the book file itself isn’t on this iPad yet. Pick the same EPUB file from Files to reconnect it.</p>
      <div class="btn-row"><span class="grow"></span><button class="btn primary" data-a="pick">Choose file…</button></div>`)
        .querySelector('[data-a="pick"]').addEventListener('click', () => {
            reAddTarget = rec
            closeSheet()
            $('#file-input').click()
        })
}

// ---------- book details sheet ----------
async function openBookSheet(rec) {
    const hls = await db.byIndex('highlights', 'bookId', rec.id)
    const body = openSheet('Book details', `
      <div class="book-sheet">${await coverHTML(rec)}
        <div><h3>${esc(rec.title)}</h3><div class="muted">${esc(rec.author || '')}</div>
          <div class="facts">
            ${rec.progress ? `${pct(rec.progress)} read<br>` : ''}
            Added ${fmtDate(rec.addedAt)}<br>
            ${rec.startedAt ? `Started ${fmtDate(rec.startedAt)}<br>` : ''}
            ${rec.finishedAt && rec.status === 'finished' ? `Finished ${fmtDate(rec.finishedAt)}<br>` : ''}
            ${hls.length} highlight${hls.length === 1 ? '' : 's'}
          </div></div></div>
      <div class="setting"><label>Status</label>
        <div class="seg" id="status-seg">${Object.entries(STATUS).map(([k, v]) =>
            `<button data-s="${k}" class="${rec.status === k ? 'on' : ''}">${v}</button>`).join('')}</div></div>
      <div class="btn-row">
        ${rec.missing ? '' : `<button class="btn primary" data-a="open">Open book</button>`}
        ${hls.length ? `<button class="btn" data-a="hls">${icon('mark')}Highlights</button>` : ''}
        <span class="grow"></span>
        <button class="btn danger" data-a="remove">${icon('trash')}Remove</button>
      </div>`)
    body.querySelector('#status-seg').addEventListener('click', async e => {
        const s = e.target.closest('button')?.dataset.s
        if (!s) return
        rec.status = s
        if (s === 'finished') { rec.finishedAt = Date.now(); rec.startedAt ||= Date.now() }
        if (s === 'reading') rec.startedAt ||= Date.now()
        await db.put('books', rec)
        body.querySelectorAll('#status-seg button').forEach(b => b.classList.toggle('on', b.dataset.s === s))
        renderLibrary()
    })
    body.addEventListener('click', async e => {
        const a = e.target.closest('[data-a]')?.dataset.a
        if (a === 'open') { closeSheet(); openBook(rec.id) }
        if (a === 'hls') showHighlightList(rec, hls, { inReader: false })
        if (a === 'remove') {
            if (!confirm(`Remove “${rec.title}” from your library? Its highlights and notes will be deleted too.`)) return
            await removeBook(rec)
            closeSheet()
            toast('Book removed.')
        }
    })
}

async function removeBook(rec) {
    for (const h of await db.byIndex('highlights', 'bookId', rec.id)) await db.del('highlights', h.id)
    await db.del('files', rec.id)
    await db.del('covers', rec.id)
    await db.del('books', rec.id)
    const url = coverUrls.get(rec.id)
    if (url) URL.revokeObjectURL(url)
    coverUrls.delete(rec.id)
    await loadLibrary()
}

// ---------- highlights list (library or reader) ----------
function sortHighlights(list) {
    return [...list].sort((a, b) => {
        try { return compareCFI(a.cfi, b.cfi) } catch { return a.createdAt - b.createdAt }
    })
}
function highlightsAsText(rec, list) {
    const lines = [`${rec.title}${rec.author ? ' — ' + rec.author : ''}`, '']
    let chapter = null
    for (const h of sortHighlights(list)) {
        if (h.chapter && h.chapter !== chapter) { chapter = h.chapter; lines.push(`## ${chapter}`, '') }
        lines.push(`“${h.text}”`)
        if (h.note) lines.push(`Note: ${h.note}`)
        lines.push('')
    }
    return lines.join('\n')
}
async function shareText(title, text) {
    try {
        if (navigator.share) { await navigator.share({ title, text }); return }
    } catch (e) { if (e.name === 'AbortError') return }
    try { await navigator.clipboard.writeText(text); toast('Copied to the clipboard.') }
    catch { toast('Sharing isn’t available here.') }
}

function showHighlightList(rec, list, { inReader }) {
    const sorted = sortHighlights(list)
    const body = openSheet('Highlights & notes', sorted.length ? `
      <ul class="list">${sorted.map(h => `<li><button class="hl-item" data-id="${h.id}">
        <span class="hl-bar" style="background:${COLORS[h.color] ?? COLORS.yellow}"></span>
        <span><div class="hl-text">${esc(h.text)}</div>
        ${h.note ? `<div class="hl-note">${esc(h.note)}</div>` : ''}
        <div class="hl-meta">${esc(h.chapter || '')}${h.chapter ? ' · ' : ''}${fmtDate(h.createdAt)}</div></span>
      </button></li>`).join('')}</ul>
      <div class="btn-row"><span class="grow"></span><button class="btn" data-a="share">${icon('share')}Share all</button></div>`
        : `<p class="dict-msg muted">No highlights yet. Press and hold on a word, drag to select, then pick a colour.</p>`)
    body.addEventListener('click', e => {
        if (e.target.closest('[data-a="share"]')) return shareText(rec.title, highlightsAsText(rec, sorted))
        const id = e.target.closest('.hl-item')?.dataset.id
        if (!id) return
        const h = sorted.find(x => x.id === id)
        closeSheet()
        if (inReader && R) { R.view.goTo(h.cfi); setChrome(false) }
        else openBook(rec.id, h.cfi)
    })
}

// ---------- saved words ----------
async function showWords() {
    const words = (await db.all('words')).sort((a, b) => b.createdAt - a.createdAt)
    const body = openSheet('Saved words', words.length ? `
      <ul class="list">${words.map(w => `<li class="word-item" data-id="${esc(w.id)}">
        <button class="grow" style="flex:1;text-align:left" data-a="open">
          <div><span class="w">${esc(w.word)}</span><span class="tag">${w.lang.toUpperCase()}</span></div>
          ${w.short ? `<div class="d">${esc(w.short)}</div>` : ''}
          ${w.context ? `<div class="context">“${esc(w.context)}”</div>` : ''}
          <div class="hl-meta">${esc(w.bookTitle || '')}${w.bookTitle ? ' · ' : ''}${fmtDate(w.createdAt)}</div>
        </button>
        <button class="x" data-a="del" aria-label="Remove ${esc(w.word)}">${icon('close')}</button></li>`).join('')}</ul>
      <div class="btn-row"><span class="grow"></span><button class="btn" data-a="share">${icon('share')}Share list</button></div>`
        : `<p class="dict-msg muted">Words you save from the dictionary show up here, with the sentence you found them in.</p>`)
    body.addEventListener('click', async e => {
        const a = e.target.closest('[data-a]')?.dataset.a
        if (a === 'share') return shareText('My words', words.map(w =>
            `${w.word} (${w.lang.toUpperCase()})${w.short ? ' — ' + w.short : ''}${w.context ? `\n   “${w.context}”` : ''}`).join('\n\n'))
        const li = e.target.closest('.word-item')
        if (!li) return
        const w = words.find(x => x.id === li.dataset.id)
        if (a === 'del') { await db.del('words', w.id); li.remove(); return }
        if (a === 'open') openDefine(w.word, { lang: w.lang, context: w.context, bookId: w.bookId, bookTitle: w.bookTitle })
    })
}
$('#btn-words').addEventListener('click', showWords)

// ======================================================================
// Reader
// ======================================================================
let R = null // the open book

function bookCSS() {
    const t = THEMES[settings.theme] ?? THEMES.light
    const fam = FONTS[settings.font]
    const forceColors = settings.theme !== 'light'
    return `
    @namespace epub "http://www.idpf.org/2007/ops";
    html {
        color-scheme: ${settings.theme === 'dark' ? 'dark' : 'light'};
        background: ${t.bg} !important;
        color: ${t.fg} !important;
        font-size: ${settings.fontSize}% !important;
        -webkit-text-size-adjust: none;
    }
    body { background: transparent !important; ${forceColors ? 'color: inherit !important;' : ''}
        ${fam ? `font-family: ${fam} !important;` : ''} }
    ${forceColors ? `body *:not(a) { color: inherit !important; background-color: transparent !important; border-color: currentColor; }` : ''}
    ${fam ? `p, div, span, li, blockquote, dd, dt, td, th, em, i, b, strong, h1, h2, h3, h4, h5, h6 { font-family: inherit !important; }` : ''}
    p, li, blockquote, dd {
        line-height: ${settings.spacing} !important;
        text-align: justify;
        -webkit-hyphens: auto;
        hyphens: auto;
        hanging-punctuation: allow-end last;
        widows: 2;
        orphans: 2;
    }
    [align="left"] { text-align: left; }
    [align="right"] { text-align: right; }
    [align="center"] { text-align: center; }
    a:link, a:visited { color: ${t.link} !important; }
    pre { white-space: pre-wrap !important; }
    ::selection { background: rgba(180, 83, 42, .28); }
    * { -webkit-tap-highlight-color: transparent; }
    /* iPadOS only sends taps to the page's tap handler when this is set */
    @media (hover: none) { body, body * { cursor: pointer; } }
    aside[epub|type~="endnote"], aside[epub|type~="footnote"],
    aside[epub|type~="note"], aside[epub|type~="rearnote"] { display: none; }
    `
}

function applyReaderStyle() {
    $('#reader').dataset.theme = settings.theme
    R?.view?.renderer?.setStyles?.(bookCSS())
}

function setChrome(on) {
    $('#reader').classList.toggle('chrome', on)
    if (on) hideSelbar()
}

async function openBook(id, goToCfi) {
    const rec = await db.get('books', id)
    if (!rec) return
    if (rec.missing) return askReAdd(rec)
    const stored = await db.get('files', id)
    if (!stored?.file) { toast('The book file is missing. Please add it again.'); return }
    let file = stored.file
    if (!(file instanceof File)) file = new File([file], rec.fileName || 'book.epub', { type: file.type })

    closeSheet()
    $('#library').hidden = true
    $('#reader').hidden = false
    $('#reader').classList.remove('chrome')
    $('#reader-title').textContent = rec.title
    $('#loc-chapter').textContent = ''
    $('#loc-pct').textContent = ''
    $('#mini-left').textContent = ''
    $('#mini-pct').textContent = ''
    applyReaderStyle()

    const view = document.createElement('foliate-view')
    $('#viewer').replaceChildren(view)
    R = { rec, view, highlights: new Map(), byIndex: new Map(), sel: null, lastSel: null, chapter: '' }
    const thisR = R

    try {
        await view.open(file)
    } catch (e) {
        console.error(e)
        closeReader()
        toast('Sorry, this book couldn’t be opened.')
        return
    }
    if (R !== thisR) return

    view.addEventListener('load', onSectionLoad)
    view.addEventListener('relocate', onRelocate)
    view.addEventListener('create-overlay', e => {
        for (const h of thisR.byIndex.get(e.detail.index) ?? [])
            view.addAnnotation({ value: h.cfi, color: COLORS[h.color] ?? COLORS.yellow })
    })
    view.addEventListener('draw-annotation', e => {
        const { draw, annotation } = e.detail
        draw(Overlayer.highlight, { color: annotation.color })
    })
    view.addEventListener('show-annotation', e => {
        thisR.annotationTapAt = Date.now()
        const h = thisR.highlights.get(e.detail.value)
        if (h) openHighlightSheet(h)
    })

    for (const h of await db.byIndex('highlights', 'bookId', id)) registerHighlight(h)

    const r = view.renderer
    r.setAttribute('flow', 'paginated')
    r.setAttribute('animated', '')
    r.setAttribute('margin', '36px')
    r.setAttribute('gap', '7%')
    r.setAttribute('max-inline-size', '680px')
    r.setAttribute('max-column-count', '2')
    applyReaderStyle()

    await view.init({ lastLocation: goToCfi || rec.location || null, showTextStart: true })

    const now = Date.now()
    rec.lastOpenedAt = now
    if (rec.status === 'toread') { rec.status = 'reading'; rec.startedAt = now }
    await db.put('books', rec)
}

function registerHighlight(h) {
    R.highlights.set(h.cfi, h)
    let index
    try { index = R.view.resolveNavigation(h.cfi)?.index } catch { }
    if (index == null) return
    const list = R.byIndex.get(index) ?? []
    list.push(h)
    R.byIndex.set(index, list)
}
function unregisterHighlight(h) {
    R.highlights.delete(h.cfi)
    for (const [k, list] of R.byIndex) R.byIndex.set(k, list.filter(x => x.id !== h.id))
}

async function closeReader() {
    if (!R) return
    const old = R
    R = null
    clearTimeout(saveTimer)
    try { if (old.loc) await saveProgress(old) } catch { }
    try { old.view.close() } catch { }
    old.view.remove()
    hideSelbar()
    // land on the shelf where this book now lives
    if (settings.filter !== 'all' && old.rec.status !== settings.filter) {
        settings.filter = old.rec.status
        saveSettings()
    }
    $('#reader').hidden = true
    $('#library').hidden = false
    await loadLibrary()
}
$('#btn-back').addEventListener('click', closeReader)

// ---------- section events: taps, selection ----------
function onSectionLoad({ detail: { doc, index } }) {
    const thisR = R
    doc.addEventListener('click', e => onDocClick(e, doc, thisR))
    doc.addEventListener('selectionchange', () => onSelectionChange(doc, index, thisR))
    // While text is selected, don't let a drag on the selection handles turn the page.
    doc.addEventListener('touchmove', e => {
        const s = doc.getSelection()
        if (s && !s.isCollapsed) e.stopPropagation()
    }, { capture: true, passive: true })
    doc.addEventListener('keydown', onKey)
}

function onDocClick(e, doc, thisR) {
    if (e.defaultPrevented || e.target.closest?.('a[href]')) return
    const x = (doc.defaultView.frameElement?.getBoundingClientRect().left ?? 0) + e.clientX
    setTimeout(() => {
        if (R !== thisR) return
        if (Date.now() - (R.annotationTapAt || 0) < 500) return
        // a tap while text is selected only dismisses the selection
        const s = doc.getSelection()
        if (R.sel || (s && !s.isCollapsed)) {
            try { s?.removeAllRanges() } catch { }
            R.sel = null
            R.selClearedAt = Date.now()
            hideSelbar()
            return
        }
        if (Date.now() - (R.selClearedAt || 0) < 400) return
        handleTap(x)
    }, 0)
}

function handleTap(x) {
    if ($('#reader').classList.contains('chrome')) { setChrome(false); return }
    const w = window.innerWidth
    if (x < w * 0.28) R.view.goLeft()
    else if (x > w * 0.72) R.view.goRight()
    else setChrome(true)
}
// taps on the page margins (outside the book's own frame)
$('#viewer').addEventListener('click', e => {
    if (!R || e.target.closest('.rbar')) return
    handleTap(e.clientX)
})

function onKey(e) {
    if (!R || !$('#sheet').hidden) return
    if (e.key === 'ArrowLeft' || e.key === 'PageUp') R.view.goLeft()
    else if (e.key === 'ArrowRight' || e.key === 'PageDown' || e.key === ' ') R.view.goRight()
    else return
    e.preventDefault()
}
document.addEventListener('keydown', e => {
    if (e.key === 'Escape') { closeSheet(); closeMenu() }
    else if (!$('#reader').hidden) onKey(e)
})

let selTimer
function onSelectionChange(doc, index, thisR) {
    clearTimeout(selTimer)
    selTimer = setTimeout(() => {
        if (R !== thisR) return
        const s = doc.getSelection()
        const text = s && !s.isCollapsed && s.rangeCount ? s.toString().trim() : ''
        if (text) {
            R.sel = { doc, index, range: s.getRangeAt(0).cloneRange(), text }
            R.lastSel = R.sel
            R.lastSelAt = Date.now()
            setChrome(false)
            showSelbar()
        } else if (R.sel && R.sel.doc === doc) {
            R.sel = null
            R.selClearedAt = Date.now()
            hideSelbar()
        }
    }, 140)
}

// selection actions survive a moment after iOS clears the selection on tap
const currentSel = () => R?.sel ?? (R?.lastSel && Date.now() - (R.lastSelAt || 0) < 4000 ? R.lastSel : null)

function showSelbar() {
    const bar = $('#selbar')
    const s = R?.sel
    const short = s && s.text.split(/\s+/).length <= 4 && s.text.length < 60
    bar.querySelector('[data-sel="define"]').hidden = !short
    bar.hidden = false
}
function hideSelbar() { $('#selbar').hidden = true }

$('#selbar').addEventListener('click', async e => {
    const s = currentSel()
    if (!s) { hideSelbar(); return }
    const color = e.target.closest('.sw')?.dataset.color
    const act = e.target.closest('[data-sel]')?.dataset.sel
    if (color) await addHighlight(s, color)
    else if (act === 'note') {
        const h = await addHighlight(s, 'yellow')
        if (h) openHighlightSheet(h, { focus: true })
    } else if (act === 'define') {
        const context = contextSentence(s.range, s.text)
        openDefine(s.text, { context })
    }
})

function contextSentence(range, text) {
    try {
        const node = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement
        const block = node?.closest('p, li, blockquote, dd, td, h1, h2, h3, h4, div') ?? node
        const full = (block?.textContent ?? '').replace(/\s+/g, ' ').trim()
        const t = text.replace(/\s+/g, ' ').trim()
        const i = full.indexOf(t)
        if (i < 0) return ''
        const before = Math.max(...['. ', '! ', '? ', '… '].map(p => full.lastIndexOf(p, i)))
        const start = before < 0 ? 0 : before + 2
        const ends = ['. ', '! ', '? ', '… '].map(p => full.indexOf(p, i + t.length)).filter(n => n >= 0)
        const end = ends.length ? Math.min(...ends) + 1 : full.length
        let out = full.slice(start, end).trim()
        if (out.length > 280) out = out.slice(0, 277) + '…'
        return out
    } catch { return '' }
}

// ---------- highlights ----------
async function addHighlight(s, color) {
    if (!R) return null
    let cfi
    try { cfi = R.view.getCFI(s.index, s.range) } catch (e) { console.error(e); toast('Couldn’t highlight that.'); return null }
    let h = R.highlights.get(cfi)
    if (h) h.color = color
    else {
        h = {
            id: uid(), bookId: R.rec.id, cfi, color, note: '',
            text: s.text.replace(/\s+/g, ' ').slice(0, 3000),
            chapter: R.chapter || '', createdAt: Date.now(),
        }
        registerHighlight(h)
    }
    await db.put('highlights', h)
    await R.view.addAnnotation({ value: cfi, color: COLORS[color] })
    try { s.doc.getSelection()?.removeAllRanges() } catch { }
    R.sel = null
    R.lastSel = null
    hideSelbar()
    return h
}

function openHighlightSheet(h, { focus = false } = {}) {
    const short = h.text.split(/\s+/).length <= 4 && h.text.length < 60
    const body = openSheet(h.note ? 'Note' : 'Highlight', `
      <blockquote class="quote">${esc(h.text)}</blockquote>
      <div class="swatches" style="margin-bottom:16px">${Object.keys(COLORS).map(c =>
        `<button class="sw${c === h.color ? ' on' : ''}" data-color="${c}" aria-label="${c}"></button>`).join('')}</div>
      <textarea id="hl-note" placeholder="Write a note…">${esc(h.note)}</textarea>
      <div class="btn-row">
        ${short ? `<button class="btn" data-a="define">${icon('define')}Define</button>` : ''}
        <button class="btn" data-a="share">${icon('share')}Share</button>
        <span class="grow"></span>
        <button class="btn danger" data-a="delete">${icon('trash')}Delete</button>
        <button class="btn primary" data-a="done">Done</button>
      </div>`, {
        onClose: async () => {
            if (deleted) return
            const note = body.querySelector('#hl-note')?.value.trim() ?? ''
            if (note !== h.note) { h.note = note; await db.put('highlights', h) }
        },
    })
    let deleted = false
    const ta = body.querySelector('#hl-note')
    if (focus) setTimeout(() => ta.focus(), 250)
    body.addEventListener('click', async e => {
        const color = e.target.closest('.sw')?.dataset.color
        if (color) {
            h.color = color
            await db.put('highlights', h)
            body.querySelectorAll('.sw').forEach(b => b.classList.toggle('on', b.dataset.color === color))
            if (R) R.view.addAnnotation({ value: h.cfi, color: COLORS[color] })
            return
        }
        const a = e.target.closest('[data-a]')?.dataset.a
        if (a === 'done') closeSheet()
        if (a === 'share') shareText(R?.rec.title ?? 'Highlight',
            `“${h.text}”${ta.value.trim() ? `\n\nNote: ${ta.value.trim()}` : ''}${R ? `\n\n— ${R.rec.title}${R.rec.author ? ', ' + R.rec.author : ''}` : ''}`)
        if (a === 'define') { closeSheet(); openDefine(h.text) }
        if (a === 'delete') {
            deleted = true
            await db.del('highlights', h.id)
            if (R) { unregisterHighlight(h); R.view.deleteAnnotation({ value: h.cfi }) }
            closeSheet()
            toast('Highlight deleted.')
        }
    })
}

// ---------- progress ----------
let saveTimer
async function saveProgress(r = R) {
    if (!r?.loc) return
    const rec = r.rec
    rec.location = r.loc.cfi ?? rec.location
    rec.progress = r.loc.fraction ?? rec.progress
    rec.chapter = r.chapter
    rec.lastOpenedAt = Date.now()
    await db.put('books', rec)
}

function onRelocate(e) {
    if (!R) return
    const d = e.detail
    R.loc = d
    R.chapter = (d.tocItem?.label ?? '').trim()
    const f = d.fraction ?? 0
    if (!sliding) $('#slider').value = f
    $('#loc-pct').textContent = pct(f)
    $('#loc-chapter').textContent = R.chapter
    $('#mini-pct').textContent = pct(f)
    const mins = d.time?.section
    $('#mini-left').textContent = mins >= 1 ? `${Math.round(mins)} min left in chapter` : (R.chapter || '')

    if (f >= 0.995 && R.rec.status !== 'finished') {
        R.rec.status = 'finished'
        R.rec.finishedAt = Date.now()
        toast('You finished the book! It’s now on your Finished shelf.')
    }
    clearTimeout(saveTimer)
    const r = R
    saveTimer = setTimeout(() => saveProgress(r), 600)
}

let sliding = false
$('#slider').addEventListener('input', e => {
    sliding = true
    $('#loc-pct').textContent = pct(parseFloat(e.target.value))
})
$('#slider').addEventListener('change', async e => {
    sliding = false
    if (R) await R.view.goToFraction(parseFloat(e.target.value))
})

// ---------- reader panels ----------
$('#btn-toc').addEventListener('click', () => {
    if (!R) return
    const items = []
    const walk = (list, depth) => {
        for (const it of list ?? []) {
            items.push({ label: (it.label ?? '').trim(), href: it.href, depth })
            walk(it.subitems, depth + 1)
        }
    }
    walk(R.view.book.toc, 0)
    const cur = R.loc?.tocItem?.href
    const body = openSheet('Contents', items.length ? `<ul class="list">${items.map((it, i) =>
        `<li><button class="row${it.href === cur ? ' current' : ''}" data-i="${i}" style="padding-left:${it.depth * 18}px">${esc(it.label || 'Untitled')}</button></li>`).join('')}</ul>`
        : '<p class="dict-msg muted">This book has no table of contents.</p>')
    body.querySelector('.current')?.scrollIntoView({ block: 'center' })
    body.addEventListener('click', e => {
        const i = e.target.closest('[data-i]')?.dataset.i
        if (i == null) return
        closeSheet()
        setChrome(false)
        R.view.goTo(items[i].href)
    })
})

$('#btn-hls').addEventListener('click', () => {
    if (R) showHighlightList(R.rec, [...R.highlights.values()], { inReader: true })
})

$('#btn-aa').addEventListener('click', () => {
    const seg = (key, opts) => `<div class="seg" data-key="${key}">${opts.map(([v, label]) =>
        `<button data-v="${v}" class="${String(settings[key]) === String(v) ? 'on' : ''}">${label}</button>`).join('')}</div>`
    const body = openSheet('Text', `
      <div class="setting"><label>Size</label><div class="stepper">
        <button data-step="-10" aria-label="Smaller text">A</button><output id="size-out">${settings.fontSize}%</output>
        <button data-step="10" aria-label="Larger text">A</button></div></div>
      <div class="setting"><label>Page colour</label><div class="themes">
        ${['light', 'sepia', 'dark'].map(t => `<button data-theme="${t}" class="${settings.theme === t ? 'on' : ''}">${t[0].toUpperCase() + t.slice(1)}</button>`).join('')}</div></div>
      <div class="setting"><label>Font</label>${seg('font', [['original', 'Book'], ['serif', 'Serif'], ['sans', 'Sans']])}</div>
      <div class="setting"><label>Line spacing</label>${seg('spacing', [[1.35, 'Tight'], [1.5, 'Normal'], [1.75, 'Loose']])}</div>`)
    body.addEventListener('click', e => {
        const step = e.target.closest('[data-step]')?.dataset.step
        const theme = e.target.closest('[data-theme]')?.dataset.theme
        const segBtn = e.target.closest('.seg button')
        if (step) {
            settings.fontSize = Math.min(200, Math.max(70, settings.fontSize + Number(step)))
            body.querySelector('#size-out').textContent = `${settings.fontSize}%`
        } else if (theme) {
            settings.theme = theme
            body.querySelectorAll('[data-theme]').forEach(b => b.classList.toggle('on', b.dataset.theme === theme))
        } else if (segBtn) {
            const key = segBtn.parentElement.dataset.key
            const v = segBtn.dataset.v
            settings[key] = key === 'spacing' ? parseFloat(v) : v
            segBtn.parentElement.querySelectorAll('button').forEach(b => b.classList.toggle('on', b === segBtn))
        } else return
        saveSettings()
        applyReaderStyle()
    })
})

// ======================================================================
// Dictionary
// ======================================================================
const guessLang = () => (R?.rec.language || '').toLowerCase().startsWith('nl') ? 'nl' : 'en'

function renderSenses(senses) {
    return senses.map(s => `<div class="dict-pos">${esc(s.pos)}</div>
      <ol class="dict-defs">${s.defs.map(d => `<li>${esc(d.text)}${d.example ? `<span class="dict-ex">${esc(d.example)}</span>` : ''}</li>`).join('')}</ol>`).join('')
}

async function openDefine(rawText, { lang, context, bookId, bookTitle } = {}) {
    const term = cleanTerm(rawText)
    if (!term) return
    let current = lang || guessLang()
    context ??= ''
    bookId ??= R?.rec.id
    bookTitle ??= R?.rec.title
    const body = openSheet('Dictionary', `
      <div class="dict-head"><span class="dict-word">${esc(term)}</span><span class="dict-ipa"></span>
        <div class="seg lang-seg"><button data-lang="en">English</button><button data-lang="nl">Nederlands</button></div></div>
      ${context ? `<div class="context">“${esc(context)}”</div>` : ''}
      <div id="dict-out"><p class="dict-msg muted">Looking up…</p></div>`)
    let token = 0
    const out = body.querySelector('#dict-out')

    const run = async () => {
        const my = ++token
        body.querySelectorAll('[data-lang]').forEach(b => b.classList.toggle('on', b.dataset.lang === current))
        out.innerHTML = '<p class="dict-msg muted">Looking up…</p>'
        body.querySelector('.dict-ipa').textContent = ''
        let res
        try { res = await define(term, current) }
        catch (e) {
            if (my !== token) return
            out.innerHTML = `<p class="dict-msg">${esc(e.message)}</p>`
            return
        }
        if (my !== token) return
        if (!res || res.notFound) {
            const other = current === 'en' ? 'Nederlands' : 'English'
            out.innerHTML = `<p class="dict-msg">No entry found for <b>${esc(term)}</b>.
              Try switching to ${other}, or <a href="${sourceUrl(term, current)}" target="_blank" rel="noopener">search Wiktionary</a>.</p>`
            return
        }
        body.querySelector('.dict-word').textContent = res.word
        body.querySelector('.dict-ipa').textContent = res.phonetic || ''
        const wordId = `${current}:${res.word.toLowerCase()}`
        const saved = await db.get('words', wordId)
        out.innerHTML = `${renderSenses(res.senses)}
          ${res.lemma ? `<div class="dict-base"><h3>${esc(res.lemma.word)}</h3>${renderSenses(res.lemma.senses)}</div>` : ''}
          <div class="btn-row"><button class="btn${saved ? '' : ' primary'}" data-a="save">${saved ? 'Saved ✓' : 'Save word'}</button>
            <span class="grow"></span>
            <a class="btn" href="${sourceUrl(res.word, current)}" target="_blank" rel="noopener">Wiktionary</a></div>
          <div class="dict-src">Source: ${esc(res.source)}</div>`
        out.querySelector('[data-a="save"]').addEventListener('click', async ev => {
            const btn = ev.currentTarget
            if (await db.get('words', wordId)) {
                await db.del('words', wordId)
                btn.textContent = 'Save word'
                btn.classList.add('primary')
            } else {
                const first = (res.lemma?.senses ?? res.senses)[0]?.defs[0]?.text ?? ''
                await db.put('words', {
                    id: wordId, word: res.word, lang: current,
                    short: first.length > 160 ? first.slice(0, 157) + '…' : first,
                    context, bookId, bookTitle, createdAt: Date.now(),
                })
                btn.textContent = 'Saved ✓'
                btn.classList.remove('primary')
            }
        })
    }
    body.querySelector('.lang-seg').addEventListener('click', e => {
        const l = e.target.closest('[data-lang]')?.dataset.lang
        if (l && l !== current) { current = l; run() }
    })
    run()
}

// ======================================================================
// Menu: backup / restore / guide / about
// ======================================================================
function closeMenu() { $('#menu').hidden = true }
$('#btn-menu').addEventListener('click', e => {
    e.stopPropagation()
    $('#menu').hidden = !$('#menu').hidden
})
document.addEventListener('click', e => {
    if (!$('#menu').hidden && !e.target.closest('#menu')) closeMenu()
})
$('#menu').addEventListener('click', async e => {
    const a = e.target.closest('[data-menu]')?.dataset.menu
    closeMenu()
    if (a === 'backup') exportBackup()
    if (a === 'restore') $('#backup-input').click()
    if (a === 'sample') addSample()
    if (a === 'about') openSheet('About', `
      <p class="dict-msg">Your own e-reader. Books, progress, highlights and saved words are stored only on this device.
      Use <b>Export backup</b> now and then and keep the file in iCloud Drive or Files. The backup holds your progress,
      highlights and words; keep your EPUB files too, so you can re-add them after a restore.</p>
      <p class="small muted">Pages are drawn with foliate-js (MIT licence). English definitions come from the Free Dictionary API,
      Dutch definitions from WikiWoordenboek. Both are based on Wiktionary (CC BY-SA).</p>`)
})

async function exportBackup() {
    const data = {
        app: 'reader', version: 1, exportedAt: new Date().toISOString(),
        books: await db.all('books'),
        highlights: await db.all('highlights'),
        words: await db.all('words'),
        settings,
    }
    const name = `reader-backup-${new Date().toISOString().slice(0, 10)}.json`
    const file = new File([JSON.stringify(data, null, 1)], name, { type: 'application/json' })
    try {
        if (navigator.canShare?.({ files: [file] })) {
            await navigator.share({ files: [file], title: 'Reader backup' })
            return
        }
    } catch (e) { if (e.name === 'AbortError') return }
    const a = document.createElement('a')
    a.href = URL.createObjectURL(file)
    a.download = name
    document.body.append(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(a.href), 20000)
}

$('#backup-input').addEventListener('change', async e => {
    const file = e.target.files[0]
    e.target.value = ''
    if (!file) return
    try {
        const data = JSON.parse(await file.text())
        if (data.app !== 'reader') throw new Error('not a backup')
        let restoredBooks = 0, needFiles = 0
        for (const b of data.books ?? []) {
            const cur = await db.get('books', b.id)
            if (cur) {
                if ((b.lastOpenedAt || 0) > (cur.lastOpenedAt || 0)) {
                    const { status, progress, location, chapter, startedAt, finishedAt, lastOpenedAt } = b
                    await db.put('books', { ...cur, status, progress, location, chapter, startedAt, finishedAt, lastOpenedAt })
                }
            } else {
                await db.put('books', { ...b, missing: true })
                needFiles++
            }
            restoredBooks++
        }
        for (const h of data.highlights ?? []) await db.put('highlights', h)
        for (const w of data.words ?? []) await db.put('words', w)
        await loadLibrary()
        toast(`Backup restored: ${restoredBooks} books, ${data.highlights?.length ?? 0} highlights, ${data.words?.length ?? 0} words.`
            + (needFiles ? ` Tap a faded book to re-add its file.` : ''), 6000)
    } catch (err) {
        console.error(err)
        toast('That file isn’t a Reader backup.')
    }
})

// ======================================================================
// Start
// ======================================================================
if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(e => console.warn('Service worker failed', e))
}
window.addEventListener('pagehide', () => { if (R) saveProgress() })
document.addEventListener('visibilitychange', () => { if (document.hidden && R) saveProgress() })

loadLibrary()

// exposed for testing in the browser console
window.__reader = { db, openBook, closeReader, get R() { return R }, addSample, openDefine }
