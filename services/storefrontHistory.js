'use strict';

const { isDeepStrictEqual } = require('node:util');

// Called inside the publish transaction. Every new publication gets its own
// entry, including an intentional restore. Older imports may have no archive.
async function nextPublicationVersion(tx, businessProfileId, outgoing) {
  const history = tx.businessStorefrontLayoutVersion;
  const last = await history.findFirst({
    where: { businessProfileId },
    orderBy: { version: 'desc' },
    select: { version: true, themeId: true, publishedBy: true, publishedAt: true, layoutJson: true },
  });
  let version = (last?.version ?? 0) + 1;
  if (!outgoing) return version;

  const { themeId, layoutJson, publishedBy, publishedAt } = outgoing;
  if (last && last.themeId === themeId && last.publishedBy === publishedBy &&
      isDeepStrictEqual(last.publishedAt, publishedAt) && isDeepStrictEqual(last.layoutJson, layoutJson)) {
    return version;
  }
  await history.create({ data: { businessProfileId, version, themeId, layoutJson, publishedAt, publishedBy } });
  return version + 1;
}

module.exports = { nextPublicationVersion };
