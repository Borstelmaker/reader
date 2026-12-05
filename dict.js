// Dictionary lookups.
// English: Free Dictionary API (dictionaryapi.dev), built on Wiktionary data.
// Dutch: Dutch Wiktionary (nl.wiktionary.org), explanations in Dutch.
import { db } from './db.js'

const memory = new Map()
const CACHE_DAYS = 60

export const sourceUrl = (word, lang) => lang === 'nl'
    ? `https://nl.wiktionary.org/wiki/${encodeURIComponent(word)}`
    : `https://en.wiktionary.org/wiki/${encodeURIComponent(word)}`

// Turn a selection into something a dictionary can look up.
export function cleanTerm(text) {
    let t = (text || '').replace(/[­​]/g, '').replace(/\s+/g, ' ').trim()
    // strip surrounding punctuation and quotes, keep inner apostrophes/hyphens
    t = t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
    // possessive 's (English)
    t = t.replace(/['’]s$/i, '')
    return t
}

const unique = arr => [...new Set(arr.filter(Boolean))]

export async function define(rawWord, lang) {
    const word = cleanTerm(rawWord)
    if (!word) return null
    const key = `${lang}:${word.toLowerCase()}`
    if (memory.has(key)) return memory.get(key)
    try {
        const cached = await db.get('dictcache', key)
        if (cached && Date.now() - cached.at < CACHE_DAYS * 864e5) {
            memory.set(key, cached.data)
            return cached.data
        }
    } catch { /* ignore cache errors */ }

    const data = lang === 'nl' ? await defineNl(word) : await defineEn(word)
    const result = data ?? { notFound: true, word }
    memory.set(key, result)
    db.put('dictcache', { key, data: result, at: Date.now() }).catch(() => {})
    return result
}

async function getJSON(url) {
    let res
    try {
        res = await fetch(url)
    } catch {
        const err = new Error(navigator.onLine === false
            ? 'You are offline. Looking up new words needs an internet connection.'
            : 'Could not reach the dictionary. Check your connection and try again.')
        err.offline = true
        throw err
    }
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`The dictionary answered with an error (${res.status}).`)
    return res.json()
}

// ---------- English ----------
async function defineEn(word) {
    for (const w of unique([word.toLowerCase(), word])) {
        const data = await getJSON(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(w)}`)
        if (!Array.isArray(data) || !data.length) continue
        const byPos = new Map()
        for (const entry of data) for (const m of entry.meanings ?? []) {
            const list = byPos.get(m.partOfSpeech) ?? []
            for (const d of m.definitions ?? [])
                list.push({ text: d.definition, example: d.example })
            byPos.set(m.partOfSpeech, list)
        }
        const senses = [...byPos].map(([pos, defs]) => ({ pos, defs: defs.slice(0, 5) }))
        if (!senses.length) continue
        return {
            word: data[0].word ?? w,
            lang: 'en',
            phonetic: data.find(d => d.phonetic)?.phonetic
                ?? data.flatMap(d => d.phonetics ?? []).find(p => p.text)?.text,
            senses,
            source: 'Free Dictionary API · Wiktionary (CC BY-SA)',
        }
    }
    return null
}

// ---------- Dutch ----------
const NL_SKIP = /^(Uitspraak|Woordafbreking|Gangbaarheid|Verwijzingen|Synoniemen|Antoniemen|Afgeleid|Samenstelling|Vertalingen|Woordherkomst|Etymologie|Verwant|Spreekwoorden|Uitdrukkingen|Hyponiemen|Hyperoniemen|Meroniemen|Holoniemen|Vaste voorzetsels|Verbuiging|Vervoeging|Overige|Typische|Bijbehorende|Opmerkingen|Afbreking|Woordfamilie|Gerelateerde|Citaten|Zie ook|Anagrammen|Meer informatie|Rijmwoorden)/i

async function defineNl(word) {
    for (const w of unique([word.toLowerCase(), word])) {
        const url = 'https://nl.wiktionary.org/w/api.php?action=parse&prop=text&format=json'
            + `&formatversion=2&redirects=1&origin=*&page=${encodeURIComponent(w)}`
        const data = await getJSON(url)
        if (!data || data.error || !data.parse?.text) continue
        const parsed = parseNlWiktionary(data.parse.text)
        if (!parsed.senses.length) continue
        const result = {
            word: data.parse.title ?? w,
            lang: 'nl',
            phonetic: parsed.ipa,
            senses: parsed.senses,
            source: 'WikiWoordenboek · Wiktionary (CC BY-SA)',
        }
        // Inflected form ("liep" → "lopen"): also fetch the base word.
        if (parsed.lemma && parsed.lemma.toLowerCase() !== result.word.toLowerCase()) {
            try {
                const base = await defineNlSingle(parsed.lemma)
                if (base) result.lemma = base
            } catch { /* show what we have */ }
        }
        return result
    }
    return null
}

async function defineNlSingle(word) {
    const url = 'https://nl.wiktionary.org/w/api.php?action=parse&prop=text&format=json'
        + `&formatversion=2&redirects=1&origin=*&page=${encodeURIComponent(word)}`
    const data = await getJSON(url)
    if (!data || data.error || !data.parse?.text) return null
    const parsed = parseNlWiktionary(data.parse.text)
    if (!parsed.senses.length) return null
    return { word: data.parse.title ?? word, phonetic: parsed.ipa, senses: parsed.senses }
}

export function parseNlWiktionary(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html')
    const h2 = doc.getElementById('Nederlands')
    const out = { senses: [], lemma: null, ipa: null }
    if (!h2) return out
    let node = h2.closest('.mw-heading') ?? h2
    let pos = null
    while ((node = node.nextElementSibling)) {
        if (node.matches('.mw-heading2, h2')) break
        const heading = node.matches('.mw-heading')
            ? node.querySelector('h3, h4, h5, h6')
            : /^H[3-6]$/.test(node.tagName) ? node : null
        if (heading) {
            const title = heading.textContent.trim()
            pos = NL_SKIP.test(title) ? null : title
            continue
        }
        if (!out.ipa) {
            const ipa = node.querySelector?.('.IPAtekst')
            if (ipa) out.ipa = ipa.textContent.trim()
        }
        if (node.matches('table.infobox') && !out.lemma) {
            const th = node.querySelector('th')?.textContent ?? ''
            if (/(vervoeging|verbuiging|vorm) van/i.test(th))
                out.lemma = node.querySelector('td a')?.textContent.trim() || null
        }
        if (pos && node.tagName === 'OL' && !node.classList.contains('references')) {
            const defs = []
            for (const li of node.children) {
                if (li.tagName !== 'LI') continue
                const clone = li.cloneNode(true)
                const example = clone.querySelector('dl dd i')?.textContent.replace(/\s+/g, ' ').trim()
                clone.querySelectorAll('dl, sup, ul, ol, style, .reference').forEach(n => n.remove())
                const text = clone.textContent.replace(/\s+/g, ' ').trim()
                if (!text) continue
                // "meervoud van huis", "verleden tijd van lopen"
                if (!out.lemma) {
                    const m = text.match(/\bvan\s+([\p{L}'-]+)\s*$/u)
                    const link = [...li.querySelectorAll(':scope > a')].pop()
                    if (m && link && link.textContent.trim() === m[1]) out.lemma = m[1]
                }
                defs.push({ text, example })
            }
            if (defs.length) out.senses.push({ pos, defs: defs.slice(0, 5) })
        }
    }
    return out
}
