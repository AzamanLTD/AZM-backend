// Photo and video pixel sizes travel with a chat send and are kept under
// metadata.media, so the app can lay a photo out at its own shape.
const { readMediaDimensions, withMediaDimensions, MAX_SIDE } = require('../services/chat/mediaDimensions');

test('whole positive sizes are read; anything else is ignored', () => {
    expect(readMediaDimensions(1080, 1920)).toEqual({ width: 1080, height: 1920 });
    expect(readMediaDimensions('1080', '1920')).toEqual({ width: 1080, height: 1920 });
    for (const [w, h] of [[0, 10], [10, -1], [10.5, 10], [null, 10], [10, undefined], ['x', 10], [MAX_SIDE + 1, 10]]) {
        expect(readMediaDimensions(w, h)).toBeNull();
    }
});

test('dimensions are merged under metadata.media without dropping other keys', () => {
    expect(withMediaDimensions(null, { width: 3, height: 4 })).toEqual({ media: { width: 3, height: 4 } });
    expect(withMediaDimensions({ a: 1, media: { blur: 'x' } }, { width: 3, height: 4 })).toEqual({ a: 1, media: { blur: 'x', width: 3, height: 4 } });
    expect(withMediaDimensions({ a: 1 }, null)).toEqual({ a: 1 });
});
