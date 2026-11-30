import { defineContract, defineEndpoint } from '@rexezuge/contracts';
import { z } from 'zod';

/**
 * The signed-in caller, as `GET /user/me` answers it. `email` is the account's current sign-in address (never the
 * frozen anchor) and `id` is the account key, the only value that survives an address change.
 */
const currentUserSchema = z.object({
  email: z.string(),
  id: z.string(),
});

type CurrentUserResponse = z.infer<typeof currentUserSchema>;

const userContract = defineContract({
  getCurrentUser: defineEndpoint({
    method: 'GET',
    path: '/user/me',
    summary: 'Read the signed-in account',
    tags: ['user'],
    auth: 'access',
    response: currentUserSchema,
  }),
});

export { currentUserSchema, userContract };
export type { CurrentUserResponse };
