/** Vendor limit phrases. Bare words like "quota" match ordinary prose.
 *  Lives outside config.ts so adapters can use it without an import cycle. */
/** FEAT-011 P9: pi is a harness that auto-retries and auto-compacts, so it gets
 *  a deliberately narrow list — terminal provider quota/billing errors only.
 *  The shared LIMIT_PATTERNS would fire on pi's own benign output
 *  ("Hugging Face rate limit reached; retry in 5s", "Compacting context",
 *  "exceeded request buffer limit while retrying upstream") and force a
 *  handoff pi would happily compact through. */
export const PI_LIMIT_PATTERNS = [
  '\\b(?:insufficient_quota|quota_exceeded|billing_hard_limit_reached)\\b',
  '\\bexceeded your current quota\\b',
  '\\b(?:usage|spend|billing|credit) limit (?:exceeded|reached)\\b',
  '\\b(?:http )?429\\b[^\n]{0,80}(?:quota|too many requests|exceeded)',
  '\\b(?:provider|upstream) (?:is )?rate[- ]limiting\\b',
  '\\bapi key (?:is )?(?:out of credits|has no credit)\\b',
];

export const LIMIT_PATTERNS = [
  'usage limit',
  '\\bhit your [\\w\\s-]{0,30}limit\\b',
  'quota exceeded',
  '\\bover (?:your |the )?(?:[a-z]+ )?quota\\b',
  'out of quota',
  'insufficient (?:credits|quota|balance|funds)',
  'out of credits',
  '\\brate[ -]?limit(?:ed| exceeded| reached)\\b',
  '\\brate_limit_(?:error|exceeded)\\b',
  '\\b(?:usage_limit_exceeded|usageLimitExceeded|rateLimitExceeded|sessionBudgetExceeded|apiKeySpendLimitExceeded|projectSpendLimitExceeded|organizationSpendLimitExceeded)\\b',
  'limit reached',
  'spending limit',
  'session limit',
  'too many requests',
  '\\b(?:usage|limit) resets? (?:at|in)\\b',
];
