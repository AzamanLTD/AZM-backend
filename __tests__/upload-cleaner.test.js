// =============================================================================
// Public pictures and films (services/cloudinaryService + uploadCleaner): what
// reaches the picture store holds no place, and what is no picture is refused.
// The store's own library is the only stand-in.
// =============================================================================
Object.assign(process.env, { CLOUDINARY_CLOUD_NAME: 'azm-test', CLOUDINARY_API_KEY: 'k', CLOUDINARY_API_SECRET: 's' });

const mockSent = [];
jest.mock('cloudinary', () => {
    const { v2 } = jest.requireActual('cloudinary');
    return { v2: {
        config: v2.config, utils: v2.utils, url: v2.url,
        uploader: {
            upload_stream: (options, done) => ({
                end: (bytes) => { mockSent.push({ options, bytes }); done(null, { secure_url: 'https://res.cloudinary.com/azm-test/image/upload/v1/x.jpg', public_id: 'x', width: 3, height: 4 }); },
            }),
        },
    } };
});

const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const { uploadToCloudinary } = require('../services/cloudinaryService');
const { withoutPlace } = require('../services/uploadCleaner');

beforeEach(() => { mockSent.length = 0; });

const plain = (width = 60, height = 40) => sharp({ create: { width, height, channels: 3, background: '#336699' } });
const PLACE = { IFD0: { Make: 'TestPhone' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '5/1 33/1 0/1', GPSLongitudeRef: 'W', GPSLongitude: '0/1 12/1 0/1' } };
const file = (buffer, mimetype = 'application/octet-stream', originalname = 'a.bin') => ({ buffer, mimetype, originalname });

test('a photo with a place in it is stored without one', async () => {
    for (const format of ['jpeg', 'png', 'webp']) {
        const photo = await plain().withExif(PLACE).toFormat(format).toBuffer();
        expect((await sharp(photo).metadata()).exif).toBeDefined();
        await uploadToCloudinary(file(photo), 'chat/images');
        const kept = await sharp(mockSent.at(-1).bytes).metadata();
        expect([format, kept.format, kept.exif, kept.xmp, kept.width]).toEqual([format, format, undefined, undefined, 60]);
        expect(mockSent.at(-1).bytes.includes('TestPhone')).toBe(false);
    }
});

test('a photo taken on its side is turned upright before that note goes', async () => {
    const photo = await plain(60, 40).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    await uploadToCloudinary(file(photo), 'users/avatars');
    const kept = await sharp(mockSent[0].bytes).metadata();
    expect([kept.width, kept.height, kept.orientation]).toEqual([40, 60, undefined]);
});

test('a moving picture still moves', async () => {
    const frame = (r) => ({ create: { width: 8, height: 8, channels: 3, background: { r, g: 0, b: 0 } } });
    const gif = await sharp([frame(0), frame(120), frame(255)], { join: { animated: true } }).gif().toBuffer();
    expect((await sharp(gif).metadata()).pages).toBe(3);
    await uploadToCloudinary(file(gif, 'image/gif'), 'chat/images');
    expect((await sharp(mockSent[0].bytes).metadata()).pages).toBe(3);
});

test('an iPhone photo this server cannot read is written again by the picture store', async () => {
    const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(40)]);
    await uploadToCloudinary(file(heic, 'image/heic'), 'stories');
    expect(mockSent[0].options).toEqual(expect.objectContaining({ format: 'jpg', transformation: [{ flags: 'force_strip' }] }));
});

test('a file left on the disk is read, stored and removed', async () => {
    const at = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'azm-upload-')), 'a.jpg');
    fs.writeFileSync(at, await plain().withExif(PLACE).jpeg().toBuffer());
    await uploadToCloudinary({ path: at, mimetype: 'image/jpeg', originalname: 'a.jpg' }, 'trade-accounts');
    expect((await sharp(mockSent[0].bytes).metadata()).exif).toBeUndefined();
    await new Promise((r) => { setTimeout(r, 50); });
    expect(fs.existsSync(at)).toBe(false);
});

test.each([
    ['text', Buffer.from('this is no picture at all')],
    ['a drawing that can carry script', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><script>1</script></svg>')],
    ['a broken photo', Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.alloc(64)])],
])('%s is refused where a picture belongs, and never stored', async (_name, bytes) => {
    await expect(uploadToCloudinary(file(bytes, 'image/png'), 'chat/images')).rejects.toMatchObject({ status: 400, code: 'INVALID_PICTURE' });
    expect(mockSent).toEqual([]);
});

test('a document and a voice note go through as they are', async () => {
    const pdf = Buffer.from('%PDF-1.4 a page');
    await uploadToCloudinary(file(pdf, 'application/pdf'), 'chat/documents', { resource_type: 'raw' });
    const mp3 = Buffer.from('ID3 some sound here');
    await uploadToCloudinary(file(mp3, 'audio/mpeg'), 'chat/audio');
    expect(mockSent.map((s) => s.bytes)).toEqual([pdf, mp3]);
});

// ── Films ───────────────────────────────────────────────────────────────────

const box = (name, ...parts) => {
    const body = Buffer.concat(parts.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p, 'latin1'))));
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length + 8, 0);
    head.write(name, 4, 'latin1');
    return Buffer.concat([head, body]);
};
const number = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const HERE = '+05.5500-000.2000+060/';
const film = (brand) => {
    const keys = box('keys', number(0), number(2),
        box('mdta', 'com.apple.quicktime.make'), box('mdta', 'com.apple.quicktime.location.ISO6709'));
    const entry = (n, text) => { const b = box('data', number(1), number(0), text); const h = Buffer.alloc(8); h.writeUInt32BE(b.length + 8, 0); h.writeUInt32BE(n, 4); return Buffer.concat([h, b]); };
    const meta = box('meta', box('hdlr', Buffer.alloc(24)), keys, box('ilst', entry(1, 'TestPhone'), entry(2, HERE)));
    return Buffer.concat([
        box('ftyp', brand, number(0)),
        box('moov', box('mvhd', Buffer.alloc(100, 7)), box('udta', box('\u00a9xyz', Buffer.from([0, 22, 0x15, 0xc7]), HERE), box('loci', 'Accra')), meta),
        box('mdat', 'the film itself'),
    ]);
};

test('a film is stored without the place it was made, and otherwise byte for byte', async () => {
    for (const brand of ['qt  ', 'isom']) {
        const made = film(brand);
        expect(made.includes(HERE)).toBe(true);
        await uploadToCloudinary(file(made, 'video/mp4'), 'chat/video');
        const kept = mockSent.at(-1).bytes;
        expect([kept.length, kept.includes(HERE), kept.includes('Accra')]).toEqual([made.length, false, false]);
        expect([kept.includes('the film itself'), kept.includes('TestPhone'), made.includes(HERE)]).toEqual([true, true, true]);
    }
});

test('a damaged film never stops the server', () => {
    const made = film('isom');
    for (let cut = 1; cut < made.length; cut += 7) expect(withoutPlace(made.subarray(0, cut))).toHaveLength(cut);
    const wild = Buffer.from(made);
    wild.writeUInt32BE(0xffffffff, 24);
    expect(withoutPlace(wild)).toHaveLength(made.length);
});
