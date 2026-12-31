import { z } from 'zod'
import { navigationWaits, profilePattern } from '../types.ts'

export const streamTarget = {
  url: z
    .url({ protocol: /^https?$/ })
    .or(z.literal('about:blank'))
    .refine(raw => {
      const url = URL.parse(raw)
      return url && !url.username && !url.password
    })
    .optional()
    .describe('Open a temporary tab. Omit tabIds.'),
  profile: z.string().regex(profilePattern).optional().describe('Requires url.'),
  waitUntil: z.enum(navigationWaits).optional().describe('Requires url. Defaults to domcontentloaded.'),
  closeOnDone: z.boolean().optional().describe('Requires url. Set false to keep the tab on success.'),
}

const urlOnly = ['profile', 'waitUntil', 'closeOnDone'] as const
export function validateStreamTarget(input: Record<string, unknown>, ctx: z.RefinementCtx) {
  const fields = urlOnly.filter(field => input[field] !== undefined)
  if (input.url !== undefined && input.tabIds !== undefined)
    ctx.addIssue({ code: 'custom', message: 'Choose either tabIds or url; omit tabIds to open a new tab.' })
  if (input.url === undefined && fields.length)
    ctx.addIssue({
      code: 'custom',
      message: `${fields.join(', ')} require url; omit them when using leased tabs (tabIds).`,
    })
}

export const streamModes = {
  oneOf: [
    { required: ['url'], not: { required: ['tabIds'] } },
    { not: { anyOf: ['url', ...urlOnly].map(field => ({ required: [field] })) } },
  ],
}
