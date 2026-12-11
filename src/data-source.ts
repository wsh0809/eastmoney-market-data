import { z } from 'zod';

export const researchSourceSchema = z.object({
  label: z.string(), url: z.url().regex(/^https:\/\//), fetchedAt: z.iso.datetime(),
  asOf: z.string(), samples: z.number().int().nonnegative(),
});
