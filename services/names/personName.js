'use strict';

/**
 * What a person is called where others see them: the name they chose, else
 * their handle. An account made with Google or Apple starts with a handle
 * nobody chose (`member_3f9a…`), so a handle alone says nothing.
 *
 * Read the person with PERSON_NAME (or with both fields in the select).
 */
const PERSON_NAME = { username: true, displayName: true };

const personName = (person, fallback = null) => person?.displayName?.trim() || person?.username || fallback;

module.exports = { PERSON_NAME, personName };
