import { z } from 'zod';

const error = z.object({
  message: z.string(),
  additionalDetails: z.string().nullish(),
});

/** A retried error carries the reason behind a generic message such as "Reconnecting... 2/5"; the reason is raw error text, so it is flattened to keep the notice on one line. */
export function errorNoticeText(data: Record<string, unknown>): string {
  const { message, additionalDetails } = error.parse(data.error);

  const details = data.willRetry
    ? additionalDetails?.replace(/\s+/g, ' ').trim()
    : undefined;

  return details && details !== message ? `${message}: ${details}` : message;
}
