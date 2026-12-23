// services/presence/beaconKey.js
// =============================================================================
// THE canonical beacon key on the server. It mirrors the app's
// lib/services/presence/beacon_key.dart rule for rule, because a key that is
// formatted two ways silently fails to match:
//
//   IBEACON:<uuid32>:<major>:<minor>
//   EDDYSTONE_UID:<namespace20>:<instance12>
//
//   - the frame tag is upper-case,
//   - the UUID is 32 lower-case hex characters (hyphens and braces dropped),
//   - Eddystone namespace/instance are lower-case hex of fixed width,
//   - major/minor are decimal unsigned 16-bit.
//
// A string that does not canonicalise is "not a beacon we know", never
// "trust it anyway".
// =============================================================================
'use strict';

const crypto = require('crypto');

const FRAME_IBEACON = 'IBEACON';
const FRAME_EDDYSTONE_UID = 'EDDYSTONE_UID';
const FRAME_TYPES = Object.freeze([FRAME_IBEACON, FRAME_EDDYSTONE_UID]);

const HEX32 = /^[0-9a-f]{32}$/;
const HEX20 = /^[0-9a-f]{20}$/;
const HEX12 = /^[0-9a-f]{12}$/;

// The proximity UUID every beacon Azaman generates IDs for is programmed with,
// and the Eddystone namespace derived from it (the "elided UUID" form: its
// first 4 and last 6 bytes). The hardware step programs beacons with these.
// An environment may set its own (PRESENCE_IBEACON_UUID) so test hardware
// never answers for production.
const DEFAULT_PLATFORM_UUID = 'a2a7f3e45c1b4e8d9b6a0c3d2e1f4a5b';

class BeaconKeyError extends Error {
    constructor(message) {
        super(message);
        this.code = 'VALIDATION';
        this.httpStatus = 400;
    }
}

function normaliseUuid(raw) {
    const cleaned = String(raw ?? '').replace(/[^0-9a-fA-F]/g, '').toLowerCase();
    // Only hyphens, braces and spaces may be dropped; anything else is a typo.
    if (/[^0-9a-fA-F{}\-\s]/.test(String(raw ?? ''))) {
        throw new BeaconKeyError('The iBeacon UUID may only hold hex digits and hyphens.');
    }
    if (!HEX32.test(cleaned)) throw new BeaconKeyError('The iBeacon UUID must be 32 hex digits.');
    return cleaned;
}

function normaliseUint16(raw, label) {
    const text = String(raw ?? '').trim();
    if (!/^\d{1,5}$/.test(text)) throw new BeaconKeyError(`${label} must be a whole number from 0 to 65535.`);
    const value = Number(text);
    if (value > 0xffff) throw new BeaconKeyError(`${label} must be a whole number from 0 to 65535.`);
    return value;
}

function normaliseHex(raw, regex, label, width) {
    const text = String(raw ?? '').trim().toLowerCase();
    if (!regex.test(text)) throw new BeaconKeyError(`${label} must be ${width} hex digits.`);
    return text;
}

function ibeaconKey({ uuid, major, minor }) {
    const u = normaliseUuid(uuid);
    const ma = normaliseUint16(major, 'Major');
    const mi = normaliseUint16(minor, 'Minor');
    return { beaconKey: `${FRAME_IBEACON}:${u}:${ma}:${mi}`, ibeaconUuid: u, major: ma, minor: mi };
}

function eddystoneKey({ namespace, instance }) {
    const ns = normaliseHex(namespace, HEX20, 'The Eddystone namespace', 20);
    const inst = normaliseHex(instance, HEX12, 'The Eddystone instance', 12);
    return { beaconKey: `${FRAME_EDDYSTONE_UID}:${ns}:${inst}`, eddystoneNamespace: ns, eddystoneInstance: inst };
}

/** Canonical form of a reported key, or null when it is not a key we know. */
function canonicalBeaconKey(raw) {
    if (typeof raw !== 'string') return null;
    const key = raw.trim();
    if (!key || key.length > 120) return null;
    const parts = key.split(':');
    try {
        switch (parts[0].toUpperCase()) {
            case FRAME_IBEACON:
                if (parts.length !== 4) return null;
                return ibeaconKey({ uuid: parts[1], major: parts[2], minor: parts[3] }).beaconKey;
            case FRAME_EDDYSTONE_UID:
                if (parts.length !== 3) return null;
                return eddystoneKey({ namespace: parts[1], instance: parts[2] }).beaconKey;
            default:
                return null;
        }
    } catch (err) {
        if (err instanceof BeaconKeyError) return null;
        throw err;
    }
}

function platformUuid() {
    const fromEnv = process.env.PRESENCE_IBEACON_UUID;
    if (fromEnv) {
        try { return normaliseUuid(fromEnv); } catch { /* fall back */ }
    }
    return DEFAULT_PLATFORM_UUID;
}

function platformEddystoneNamespace() {
    const u = platformUuid();
    return u.slice(0, 8) + u.slice(20);
}

/** Fresh identifiers under the platform UUID/namespace. Never 0 or 65535. */
function generateIdentifiers(frameType) {
    if (frameType === FRAME_EDDYSTONE_UID) {
        return eddystoneKey({
            namespace: platformEddystoneNamespace(),
            instance: crypto.randomBytes(6).toString('hex'),
        });
    }
    return ibeaconKey({
        uuid: platformUuid(),
        major: crypto.randomInt(1, 0xffff),
        minor: crypto.randomInt(1, 0xffff),
    });
}

/**
 * Identifiers from a registration body. Returns the canonical key and the
 * columns to store; throws BeaconKeyError on anything malformed.
 */
function identifiersFromBody(frameType, body) {
    if (frameType === FRAME_IBEACON) {
        return ibeaconKey({ uuid: body.ibeaconUuid, major: body.major, minor: body.minor });
    }
    if (frameType === FRAME_EDDYSTONE_UID) {
        return eddystoneKey({ namespace: body.eddystoneNamespace, instance: body.eddystoneInstance });
    }
    throw new BeaconKeyError('frameType must be IBEACON or EDDYSTONE_UID.');
}

module.exports = {
    FRAME_IBEACON,
    FRAME_EDDYSTONE_UID,
    FRAME_TYPES,
    BeaconKeyError,
    canonicalBeaconKey,
    identifiersFromBody,
    generateIdentifiers,
    platformUuid,
    platformEddystoneNamespace,
};
