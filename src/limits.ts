/** Vendor limit phrases. Bare words like "quota" match ordinary prose.
 *  Lives outside config.ts so adapters can use it without an import cycle. */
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
