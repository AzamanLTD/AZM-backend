'use strict';
// =============================================================================
// What the database client says about a failed call, without what the call was
// about.
//
// Its message repeats the whole call: every value that was searched for or
// written, such as an address, a phone number or the hash of a password. For
// repairing it, which call it was, the reason and the stack are enough.
// =============================================================================

const CALL = /Invalid `[^`]*` invocation/;
const STACK_LINE = /^\s+at \S/;

/** The same text; for a failed call of the database client only the call's name, the reason and the stack. */
function withoutQueryValues(text) {
    if (typeof text !== 'string') return text;
    const call = CALL.exec(text);
    const after = call ? text.slice(call.index + call[0].length) : '';
    // Not one of these, or cleaned before.
    if (!call || /^(: \S| in \S)/.test(after)) return text;
    const place = /^ in\s*\n\s*(\S.*:\d+:\d+)\s*\n/.exec(after);
    const lines = text.slice(call.index).split('\n');
    const stackAt = lines.findIndex((line) => STACK_LINE.test(line));
    const said = (stackAt < 0 ? lines : lines.slice(0, stackAt)).map((line) => line.trim()).filter(Boolean);
    // The reason stands last. A line that is still a part of the call says nothing.
    const reason = said[said.length - 1];
    const known = said.length > 1 && /[\w`]/.test(reason) && !/^[+~?→]|[{[(,]$|^\w+: |^\d+ /.test(reason);
    return [
        `${text.slice(0, call.index).trim()} ${call[0]}${place ? ` in ${place[1]}` : ''}${known ? `: ${reason}` : ''}`.trim(),
        ...(stackAt < 0 ? [] : lines.slice(stackAt)),
    ].join('\n');
}

module.exports = { withoutQueryValues };
