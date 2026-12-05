# Reader

My own e-reader for the iPad, installed as a Home Screen web app.

- Library with three shelves: Reading, To read and Finished, with progress per book
- Paginated reading view with font size, light/sepia/dark pages, font and line spacing
- Highlights in four colours, with notes, per-book list and sharing
- Dictionary: select a word and tap Define (English via the Free Dictionary API, Dutch via WikiWoordenboek)
- Saved words with the sentence they came from
- Works offline; backup and restore as a JSON file

All books and notes stay on the device (IndexedDB). Nothing is uploaded.

## Install on the iPad

1. Settings → Pages: deploy from the `main` branch, folder `/ (root)`.
2. Open `https://<username>.github.io/reader/` in Safari.
3. Share → Add to Home Screen, with "Open as Web App" on.

## Updating

After changing any file, raise `VERSION` in `sw.js` (for example `reader-v2`) so the iPad picks up the new files. Close and reopen the app twice to see them.

## Credits

Book rendering: [foliate-js](https://github.com/johnfactotum/foliate-js) by John Factotum (MIT, see `foliate-LICENSE.txt`), copied as `foliate-*.js` with flattened import paths.
Definitions: Wiktionary contributors (CC BY-SA), via dictionaryapi.dev and nl.wiktionary.org.
