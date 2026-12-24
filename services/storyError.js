// services/storyError.js
'use strict';

/** A refusal the story routes answer with its own status and code. */
class StoryError extends Error {
    constructor(status, code, message) {
        super(message);
        this.name = 'StoryError';
        this.status = status;
        this.code = code;
    }
}

const storyIdOf = (raw) => {
    const id = /^\d{1,10}$/.test(String(raw)) ? Number(raw) : 0;
    if (id < 1 || id > 2147483647) throw new StoryError(400, 'INVALID_STORY', 'This story does not exist.');
    return id;
};

module.exports = { StoryError, storyIdOf };
