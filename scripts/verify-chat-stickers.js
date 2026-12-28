'use strict';

// Run with the path to the Flutter checkout. A normal run verifies all assets.
// --write prints the manifest to stdout for review before replacing the file.
const { readFileSync, readdirSync, openSync, readSync, closeSync, fstatSync } = require('node:fs');
const { join } = require('node:path');
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');

const { gunzipSync } = require('node:zlib');
const { TextDecoder } = require('node:util');
const maxFile = 64 * 1024;
const maxPack = 4 * 1024 * 1024;
const digest = data => createHash('sha256').update(data).digest('hex');

// Release pins are append-only. A change to the names, order or artwork of
// either pack requires a new version and a reviewed digest for that pack.
const releases = {
    'boys-club': ['bffaf3dca62cf8bbaa5fa2729056dff90f1e2cd16421aaac7f002d9da94c95e3'],
    'resistance-dog': ['00a3d8b1d2529aa896a7f30e2f75c478f34d2f62386ff322b5f64e2ee1473836'],
};

function packIntegrity({ id, version, name, source, stickers }) {
    const tuples = stickers.map(s => [s.id, s.name, s.legacyPath, s.sha256, s.bytes]);
    const bytes = stickers.reduce((total, s) => total + s.bytes, 0);
    assert.ok(bytes > 0 && bytes <= maxPack, 'Pack exceeds the allowed size');
    const manifestSha256 = digest(JSON.stringify([id, version, name, source, tuples]));
    assert.equal(manifestSha256, releases[id]?.[version - 1], 'Pack changed. Review and pin a new release');
    return { bytes, manifestSha256 };
}

function validateTgs(data) {
    assert.ok(data.length > 0 && data.length <= maxFile, 'Invalid TGS file size');
    const raw = gunzipSync(data, { maxOutputLength: 1024 * 1024 });
    const art = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
    assert.ok(art?.tgs === 1 && art.w === 512 && art.h === 512 && art.ddd === 0, 'Invalid TGS canvas');
    assert.ok([30, 60].includes(art.fr) && Number.isSafeInteger(art.ip) && art.ip >= 0
        && Number.isSafeInteger(art.op) && art.op > art.ip && art.op - art.ip <= 3 * art.fr, 'Invalid TGS timing');
    assert.ok(Array.isArray(art.assets) && art.assets.length <= 64, 'Invalid TGS assets');
    assert.ok(Array.isArray(art.layers) && art.layers.length, 'Missing TGS artwork');
    for (const asset of art.assets) {
        assert.ok(asset && Object.keys(asset).every(k => k === 'id' || k === 'layers'), 'Only embedded compositions are allowed');
    }
    for (const group of [art, ...art.assets]) {
        assert.ok(Array.isArray(group.layers) && group.layers.length <= 256
            && group.layers.every(l => [0, 3, 4].includes(l?.ty)), 'Invalid TGS layers');
    }
}

function readSticker(path) {
    const fd = openSync(path, 'r');
    try {
        const stat = fstatSync(fd);
        assert.ok(stat.isFile() && stat.size > 0 && stat.size <= maxFile, 'Invalid TGS file size');
        const data = Buffer.alloc(stat.size);
        assert.equal(readSync(fd, data), stat.size, 'Incomplete sticker');
        validateTgs(data);
        return data;
    } finally {
        closeSync(fd);
    }
}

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
            const data = readSticker(join(root, legacyPath));
            paths.push(filename);
            stickers.push({
                id: id + '-' + suffix, name: label, legacyPath,
                sha256: digest(data), bytes: data.length,
            });
        }
        const pack = { id, version: versions[key], name, source: 'bundled', stickers };
        packs.push({ ...pack, ...packIntegrity(pack) });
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

module.exports = { packIntegrity, validateTgs, fromFlutter };
