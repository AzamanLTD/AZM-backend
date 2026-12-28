// services/marketplace/businessStoryStateService.js
// =============================================================================
// AZAMAN — BUSINESS STORY STATE (marketplace personalisation, Backend B)
//
// The authoritative active/unseen story signal for BUSINESS LISTING cards,
// so the frontend can draw a story ring from real state instead of inferring
// story availability from a logo/description/review/follow.
//
// SINGLE STORY AUTHORITY: the Story/StoryView models and the existing
// storyService.getFeed semantics. This service only READS them and attaches
// a compact, additive `storyState` block to business DTO rows.
//
// CONTRACT of the attached block (per business row):
//   storyState: {
//     hasActiveStory: boolean,        // any Story for this business with expiresAt > now
//     hasUnseenStory: boolean | null, // null when the viewer is anonymous;
//                                     // true iff an ACTIVE story has no
//                                     // StoryView row for this viewer
//     latestStoryAt: string | null     // ISO-8601 createdAt of the newest
//                                     // ACTIVE story — the ring-ordering
//                                     // timestamp
//   }
//
// PRIVACY: listing and detail cards expose only booleans and a timestamp.
// The signed-in Following rail alone may include latestMediaUrl and
// latestExpiresAt. Neither the worker nor the viewers are disclosed.
// The unseen signal is computed from the existing StoryView model
// so the existing view privacy semantics (StoryView rows only exist when
// the viewer actually viewed) apply unchanged.
//
// N+1-FREE: exactly TWO queries per page regardless of page size — one
// grouped fetch of active stories for all businesses on the page, and one
// (only for authenticated viewers) fetch of the viewer's StoryView rows for
// those stories.
// =============================================================================

async function attachStoryState(prisma, businessRows, viewerId, { followingPreview = false } = {}) {
    if (!Array.isArray(businessRows) || businessRows.length === 0) return businessRows;
    const bizIds = businessRows.map(r => (typeof r === 'string' ? r : r.id)).filter(Boolean);

    // Query 1: all ACTIVE stories on this page, newest per business.
    const now = new Date();
    const preview = followingPreview && Number.isSafeInteger(viewerId) && viewerId > 0;
    const activeStories = await prisma.story.findMany({
        where: {
            businessProfileId: { in: bizIds }, expiresAt: { gt: now }, hiddenAt: null,
            // The person may have unfollowed since the page was read.
            ...(preview && {
                audience: null,
                createdAt: { lte: now },
                businessProfile: { isSuspended: false, followers: { some: { customerId: viewerId } } },
            }),
        },
        select: {
            id: true, businessProfileId: true, createdAt: true,
            ...(preview && { mediaUrl: true, expiresAt: true }),
        },
    });

    const stateByBiz = new Map();
    const allActiveIds = [];
    for (const s of activeStories) {
        allActiveIds.push(s.id);
        let st = stateByBiz.get(s.businessProfileId);
        if (!st) {
            st = { hasUnseenStory: viewerId == null ? null : false, latest: s, activeIds: [] };
            stateByBiz.set(s.businessProfileId, st);
        }
        // Match the story feed's tie-breaker without sorting the page.
        if (s.createdAt > st.latest.createdAt ||
            (+s.createdAt === +st.latest.createdAt && s.id > st.latest.id)) st.latest = s;
        st.activeIds.push(s.id);
    }

    // Query 2 (authenticated only): the viewer's views among those stories.
    const seenSet = new Set();
    if (viewerId != null && allActiveIds.length > 0) {
        const views = await prisma.storyView.findMany({
            where: { storyId: { in: allActiveIds }, viewerId },
            select: { storyId: true },
        });
        for (const v of views) seenSet.add(v.storyId);
    }
    if (viewerId != null) {
        for (const st of stateByBiz.values()) {
            st.hasUnseenStory = st.activeIds.some(id => !seenSet.has(id));
        }
    }

    for (const row of businessRows) {
        const id = typeof row === 'string' ? row : row.id;
        const st = stateByBiz.get(id);
        row.storyState = st ? {
            hasActiveStory: true,
            hasUnseenStory: st.hasUnseenStory,
            latestStoryAt: st.latest.createdAt.toISOString(),
            ...(preview && st.latest.mediaUrl && st.latest.expiresAt > new Date() && {
                latestMediaUrl: st.latest.mediaUrl,
                latestExpiresAt: st.latest.expiresAt.toISOString(),
            }),
        } : {
            hasActiveStory: false,
            hasUnseenStory: viewerId == null ? null : false,
            latestStoryAt: null,
        };
    }
    return businessRows;
}

module.exports = { attachStoryState };
