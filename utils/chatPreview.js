'use strict';

const clusters = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

// The offline alert budget counts Unicode code points. Older inbox columns
// and socket previews count UTF-16 units. Honour both without splitting a
// displayed character, even when a single cluster exceeds the whole budget.
function chatPreview(text, limit, { codePoints = false, suffix = '' } = {}) {
    if (text.length <= limit) return text;
    const length = (s) => codePoints ? [...s].length : s.length;
    let used = 0;
    let end = 0;
    for (const { segment, index } of clusters.segment(text)) {
        used += length(segment);
        if (used > limit) return text.slice(0, end) + suffix;
        if (used <= limit - suffix.length) end = index + segment.length;
    }
    return text;
}

module.exports = { chatPreview };
