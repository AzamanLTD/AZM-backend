// services/identity/identity.service.js
// =============================================================================
// IdentityService — Phase 6 / Social & Vouching Evolution
//
// Owns the Azaman_ID lifecycle and the privacy-preserving "find people"
// surface:
//
//   • generateUniqueAzamanId(tx) — mint a unique 'AZM-#########' id (literal
//     prefix + exactly 9 random digits), retrying on collision. Accepts an
//     optional transaction client so it can run inside the user-create txn.
//   • lookupByAzamanId(callerId, azamanId) — resolve a well-formed Azaman_ID
//     to a minimal public profile, rejecting malformed input and self-lookup.
//   • discoverByPhones(callerId, e164List) — match a batch of normalized phone
//     numbers against verified + discoverable users, projecting only the
//     public fields. Submitted numbers are NEVER persisted; they are hashed
//     in-memory only to compare without holding raw values longer than the
//     request, and the response never reveals which specific numbers matched
//     beyond returning the matched public profiles.
//
// Privacy contract (Requirement 18): the public projection is exactly
// { azamanId, displayName, avatar, teamBadge } — no User.id, email, role,
// balances, raw phone, or KYC fields. teamBadge is 'ADMIN', 'DEV' or null, the
// badge everyone sees beside the name (services/teamBadgeService.js); the role
// behind it is never sent. Discovery adds only the caller's OWN standing with a match
// (see _standing); the user id and username appear there only for an accepted
// friend, whom the caller's friend list already names.
// =============================================================================

const logger = require('../../src/config/logger');
const crypto = require('crypto');
const { hashPhone } = require('./phoneHash');
const { PENDING_IDENTITY, requiresIdentity } = require('../onboarding/registration');
const { isBlockedBetween, hiddenUserIds } = require('../userBlockService');
const { takeAllowance } = require('../dailyAllowance');
const { teamBadgeOf, teamBadgesFor } = require('../teamBadgeService');
const { isKept, idOf } = require('./specialNumbers');

const AZAMAN_ID_RE = /^AZM-\d{9}$/;
const MAX_DISCOVER_PHONES = 1000; // hard cap per call (Requirement 4.6)

class IdentityError extends Error {
  constructor(code, message, httpStatus = 400) {
    super(message);
    this.name = 'IdentityError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

class IdentityService {
  constructor(prisma) {
    if (!prisma) throw new Error('IdentityService: prisma required');
    this.prisma = prisma;
  }

  // ── Generation ────────────────────────────────────────────────────────
  // Crypto-random 9-digit suffix. Uniqueness is enforced both by retry-on-
  // lookup here and by the DB unique index as the ultimate guard.
  _randomAzamanId() {
    // 9 digits: 0..999999999, zero-padded. crypto.randomInt is unbiased.
    // Drawn again when it is one that is only given by hand.
    let n;
    do { n = crypto.randomInt(0, 1_000_000_000); } while (isKept(n));
    return idOf(n);
  }

  /**
   * Generate an Azaman_ID guaranteed unique against the DB. Pass `client`
   * (a tx) to run inside an existing transaction.
   * @returns {Promise<string>}
   */
  async generateUniqueAzamanId(client = this.prisma) {
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const candidate = this._randomAzamanId();
      const existing = await client.user.findUnique({
        where: { azamanId: candidate },
        select: { id: true },
      });
      if (!existing) return candidate;
    }
    // Astronomically unlikely with a 1-in-a-billion space at low volume;
    // surface loudly rather than loop forever.
    throw new IdentityError(
      'AZAMAN_ID_EXHAUSTED',
      'Could not generate a unique Azaman ID after multiple attempts.',
      500,
    );
  }

  // ── Lookup by Azaman ID ───────────────────────────────────────────────
  /**
   * @param {number} callerId
   * @param {string} azamanId
   * @returns {Promise<{azamanId, displayName, avatar, teamBadge}>}
   */
  async lookupByAzamanId(callerId, azamanId) {
    const value = (azamanId || '').trim();
    if (!AZAMAN_ID_RE.test(value)) {
      throw new IdentityError(
        'AZAMAN_ID_INVALID',
        'Azaman ID must look like AZM- followed by 9 digits.',
        400,
      );
    }
    const user = await this.prisma.user.findUnique({
      where: { azamanId: value },
      select: {
        onboardingStep: true,
        id: true,
        azamanId: true,
        username: true,
        displayName: true,
        profilePictureUrl: true,
        isDeleted: true,
      },
    });
    if (!user || user.isDeleted || requiresIdentity(user)) {
      throw new IdentityError('USER_NOT_FOUND', 'No user with that Azaman ID.', 404);
    }
    if (callerId != null && user.id === callerId) {
      throw new IdentityError(
        'AZAMAN_ID_SELF',
        "That's your own Azaman ID.",
        400,
      );
    }
    // Someone in a block with the caller, whoever made it, is not found: the
    // same answer as an id nobody has.
    if (callerId != null && await isBlockedBetween(this.prisma, callerId, user.id)) {
      throw new IdentityError('USER_NOT_FOUND', 'No user with that Azaman ID.', 404);
    }
    return this._project(user, await teamBadgeOf(this.prisma, user.id));
  }

  // ── Contact discovery ─────────────────────────────────────────────────
  /**
   * Match a list of E.164 phone numbers against verified + discoverable
   * users, hash-to-hash. Submitted numbers are hashed in-memory and never
   * persisted; the only stored derivative is `User.phoneHash` (set at phone
   * verification). Returns only the matched public profiles (caller cannot
   * tell which specific numbers matched beyond receiving the profile rows),
   * each with the caller's own friendship standing. A blocked pair is left
   * out, exactly as if the person were not a member.
   *
   * @param {number} callerId
   * @param {string[]} e164List
   * @returns {Promise<Array<{azamanId, displayName, avatar, teamBadge,
   *   friendshipStatus, isFriendRequestSender, friendshipId?, friend?}>>}
   */
  async discoverByPhones(callerId, e164List) {
    if (!Array.isArray(e164List)) {
      throw new IdentityError('DISCOVERY_INVALID', 'phones must be an array.', 400);
    }
    if (e164List.length > MAX_DISCOVER_PHONES) {
      throw new IdentityError(
        'DISCOVERY_TOO_MANY',
        `At most ${MAX_DISCOVER_PHONES} numbers per request.`,
        400,
      );
    }

    // Hash + de-dupe in memory. We keep ONLY the hashed set for the duration
    // of this call; neither the raw numbers nor the hashes are written to the
    // DB. Raw numbers never reach the query — we match hash-to-hash.
    const hashes = new Set();
    for (const raw of e164List) {
      const h = hashPhone(raw);
      if (h) hashes.add(h);
    }
    const matches = await this.findVisibleByHashes(callerId, Array.from(hashes));
    const badges = await teamBadgesFor(this.prisma, matches.map(({ user }) => user.id));
    // Only return users who have an azamanId (always true post-backfill).
    return matches
      .filter(({ user }) => user.azamanId)
      .map(({ user, friendship }) => ({
        ...this._project(user, badges.get(user.id)),
        ...this._standing(callerId, user, friendship),
      }));
  }

  /**
   * The one visibility rule for finding people by phone: verified number,
   * chose to be discoverable, not deleted, not the caller, not blocked in
   * either direction. Every route that matches phone hashes goes through it.
   *
   * @returns {Promise<Array<{user: object, friendship: object|null}>>}
   */
  async findVisibleByHashes(callerId, hashes) {
    if (hashes.length === 0) return [];
    if (hashes.length > MAX_DISCOVER_PHONES) {
      throw new IdentityError('DISCOVERY_TOO_MANY', `At most ${MAX_DISCOVER_PHONES} numbers per request.`, 400);
    }
    // Counted for the account, not the network address: one address in Ghana
    // is many people, and one person can have many addresses.
    if (callerId != null && !(await takeAllowance('phoneNumbers', callerId, hashes.length))) {
      throw new IdentityError('DISCOVERY_DAY_LIMIT', 'You have looked up many numbers today. Try again tomorrow.', 429);
    }
    const found = await this.prisma.user.findMany({
      where: {
        phoneHash: { in: hashes },
        onboardingStep: { not: PENDING_IDENTITY },
        phoneVerified: true,
        discoverable: true,
        isDeleted: false,
        ...(callerId != null ? { id: { not: callerId } } : {}),
      },
      select: {
        id: true,
        azamanId: true,
        username: true,
        displayName: true,
        profilePictureUrl: true,
      },
    });
    if (found.length === 0 || callerId == null) {
      return found.map((user) => ({ user, friendship: null }));
    }
    const hidden = await hiddenUserIds(this.prisma, callerId);
    const users = found.filter((u) => !hidden.has(u.id));
    if (users.length === 0) return [];

    const ids = users.map((u) => u.id);
    const rows = await this.prisma.friendship.findMany({
      where: {
        OR: [
          { requesterId: callerId, addresseeId: { in: ids } },
          { addresseeId: callerId, requesterId: { in: ids } },
        ],
      },
      select: { id: true, requesterId: true, addresseeId: true, status: true },
    });
    // A pair can hold one row in each direction. A block always wins, then an
    // accepted friendship, then a request still waiting.
    const rank = { BLOCKED: 3, ACCEPTED: 2, PENDING: 1, REJECTED: 0 };
    const byUser = new Map();
    for (const row of rows) {
      const other = row.requesterId === callerId ? row.addresseeId : row.requesterId;
      const held = byUser.get(other);
      if (!held || rank[row.status] > rank[held.status]) byUser.set(other, row);
    }
    return users
      .map((user) => ({ user, friendship: byUser.get(user.id) || null }))
      .filter(({ friendship }) => friendship?.status !== 'BLOCKED');
  }

  // ── Discoverability toggle ────────────────────────────────────────────
  async setDiscoverable(userId, enabled) {
    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: { discoverable: enabled === true },
      select: { discoverable: true },
    });
    return updated;
  }

  // ── Helpers ───────────────────────────────────────────────────────────
  // The caller's own standing with a match, in the field names people search
  // already uses. A declined request reads as no friendship: the caller may
  // ask again and is not told they were turned down.
  _standing(callerId, user, friendship) {
    if (!friendship || friendship.status === 'REJECTED') {
      return { friendshipStatus: null, isFriendRequestSender: false };
    }
    return {
      friendshipStatus: friendship.status,
      isFriendRequestSender: friendship.requesterId === callerId,
      friendshipId: friendship.id,
      ...(friendship.status === 'ACCEPTED'
        ? { friend: { id: user.id, username: user.username } }
        : {}),
    };
  }

  _project(user, teamBadge) {
    return {
      azamanId: user.azamanId,
      displayName: user.displayName || user.username,
      avatar: user.profilePictureUrl || null,
      teamBadge: teamBadge || null,
    };
  }
}

module.exports = { IdentityService, IdentityError, AZAMAN_ID_RE };
