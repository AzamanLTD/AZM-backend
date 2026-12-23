// The pixel size of a photo or video sent in chat.
//
// The app lays a photo out at its own shape (a phone-shaped cap for very tall
// pictures), so it needs the width and height before the picture loads. The
// sender's app measures the picture (and Cloudinary reports it on upload);
// the size travels as mediaWidth/mediaHeight on the send and is kept under
// metadata.media on the message row, which DirectMessage and GroupMessage
// already have, so no column is added.

const MAX_SIDE = 20000;

const _side = (v) => {
    const n = typeof v === 'string' ? Number(v) : v;
    return Number.isInteger(n) && n > 0 && n <= MAX_SIDE ? n : null;
};

/** {width, height} when both are sensible whole pixel counts, else null. */
function readMediaDimensions(width, height) {
    const w = _side(width);
    const h = _side(height);
    return w && h ? { width: w, height: h } : null;
}

/**
 * The metadata to store: [metadata] with media.width/height set when [dims]
 * is known. Returns [metadata] unchanged (possibly undefined) otherwise.
 */
function withMediaDimensions(metadata, dims) {
    if (!dims) return metadata;
    const base = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
    return { ...base, media: { ...(base.media || {}), width: dims.width, height: dims.height } };
}

module.exports = { readMediaDimensions, withMediaDimensions, MAX_SIDE };
