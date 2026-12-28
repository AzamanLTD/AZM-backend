'use strict';

// Run with the path to the Flutter checkout. A normal run verifies all assets.
// --write prints the manifest to stdout for review before replacing the file.
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');

function fromFlutter(root) {
    const picker = readFileSync(join(root, 'lib/widgets/sticker_sheet.dart'), 'utf8');
    const paths = [];
    const packs = [];
    const versions = { BoysClub: 1, ResistanceDog: 1 };
    for (const [, name, key, rows] of picker.matchAll(/'([^']+)': _pack\('([A-Za-z]+)', \{([^}]+)\}\)/g)) {
        assert.ok(Object.hasOwn(versions, key), 'Review any new packs before publishing');
        const id = key.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
        const stickers = [];
        for (const [, index, , label] of rows.matchAll(/^\s*(\d+): (['"])(.+?)\2,/gm)) {
            const suffix = index.padStart(2, '0');
            const filename = key + '-' + suffix + '.tgs';
            const legacyPath = 'assets/stickers/packs/' + filename;
            const data = readFileSync(join(root, legacyPath));
            paths.push(filename);
            stickers.push({
                id: id + '-' + suffix, name: label, legacyPath,
                sha256: createHash('sha256').update(data).digest('hex'), bytes: data.length,
            });
        }
        packs.push({ id, version: versions[key], name, source: 'bundled', stickers });
    }
    assert.equal(packs.length, 2);
    assert.deepEqual(paths.sort(), readdirSync(join(root, 'assets/stickers/packs')).filter(f => f.endsWith('.tgs')).sort());
    return { schemaVersion: 1, packs };
}

if (require.main === module) {
    const catalogue = fromFlutter(process.argv[2]);
    if (process.argv[3] === '--write') {
        console.log(JSON.stringify(catalogue, null, 2));
    } else {
        assert.deepEqual(catalogue, require('../assets/chat-stickers.json'));
        console.log('All bundled sticker names, paths, byte sizes and SHA-256 digests match.');
    }
}
