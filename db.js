// Small IndexedDB wrapper. Everything the app knows lives here, on the device.
const DB_NAME = 'reader-db'
const DB_VERSION = 1

let dbPromise

function open() {
    if (dbPromise) return dbPromise
    dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION)
        req.onupgradeneeded = () => {
            const db = req.result
            if (!db.objectStoreNames.contains('books')) db.createObjectStore('books', { keyPath: 'id' })
            if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'id' })
            if (!db.objectStoreNames.contains('covers')) db.createObjectStore('covers', { keyPath: 'id' })
            if (!db.objectStoreNames.contains('highlights')) {
                const s = db.createObjectStore('highlights', { keyPath: 'id' })
                s.createIndex('bookId', 'bookId')
            }
            if (!db.objectStoreNames.contains('words')) db.createObjectStore('words', { keyPath: 'id' })
            if (!db.objectStoreNames.contains('dictcache')) db.createObjectStore('dictcache', { keyPath: 'key' })
        }
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
    })
    return dbPromise
}

const wrap = req => new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
})

async function store(name, mode = 'readonly') {
    const db = await open()
    return db.transaction(name, mode).objectStore(name)
}

export const db = {
    async get(name, key) { return wrap((await store(name)).get(key)) },
    async all(name) { return wrap((await store(name)).getAll()) },
    async put(name, value) { return wrap((await store(name, 'readwrite')).put(value)) },
    async del(name, key) { return wrap((await store(name, 'readwrite')).delete(key)) },
    async byIndex(name, index, value) {
        return wrap((await store(name)).index(index).getAll(value))
    },
    async clear(name) { return wrap((await store(name, 'readwrite')).clear()) },
}

// Ask the browser not to clear our storage when space runs low.
export async function askPersistentStorage() {
    try {
        if (navigator.storage?.persist && !(await navigator.storage.persisted()))
            await navigator.storage.persist()
    } catch { /* not supported: nothing to do */ }
}
