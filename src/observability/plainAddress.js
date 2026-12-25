'use strict';

// A web address as it may be written in a log: values that sign somebody in,
// open a file or name a person are left out, the rest stays.

const VALUES = /([?&](?:t|token|refreshToken|accessToken|idToken|access_token|id_token|code|state|key|secret|signature|otp|pin|password|phone|phoneNumber|email)=)[^&#]*/gi;

module.exports = (url) => (typeof url === 'string' ? url.replace(VALUES, '$1-') : url);
