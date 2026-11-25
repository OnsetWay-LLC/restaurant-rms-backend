import { UnprocessableEntityException } from '@nestjs/common';

import { SALES_CHANNELS } from './menu-config.types';
import type { SalesChannel } from './menu-config.types';

/*
 * Menu items / branding request (2026-11-02):
 * - `channels` on an item / combo (default: the six channels),
 * - `builder` ("build your plate") on an item.
 */
export const ITEM_BUILDERS = [
  'burger',
  'pizza',
  'sandwich',
  'bowl',
  'drink',
  'dessert',
  'wrap',
  'hotdog',
  'pasta',
  'manakish',
  'crepe',
  'waffle',
  'pancake',
  'fries',
  'omelette',
  'tacos',
  'smoothie',
  'coffee',
] as const;

export type ItemBuilder = (typeof ITEM_BUILDERS)[number];

/*
 * Validates the `channels` sent with an item / combo: at least one,
 * all from SalesChannel. Returns them de-duplicated in the canonical
 * order.
 */
export function normalizeChannels(input: unknown): SalesChannel[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new UnprocessableEntityException({
      code: 'CHANNELS_REQUIRED',
      message: 'An item or combo needs at least one sales channel.',
      field: 'channels',
    });
  }

  const allowed: readonly string[] = SALES_CHANNELS;

  for (const value of input as unknown[]) {
    if (typeof value !== 'string' || !allowed.includes(value)) {
      throw new UnprocessableEntityException({
        code: 'INVALID_CHANNEL',
        message: `channels must be from: ${SALES_CHANNELS.join(', ')}.`,
        field: 'channels',
        channels: SALES_CHANNELS,
      });
    }
  }

  const sent = new Set<string>(input as string[]);

  return SALES_CHANNELS.filter((channel) => sent.has(channel));
}

/*
 * The item sells on this channel (older rows without the list sell on
 * every channel).
 */
export function soldOnChannel(
  row: { channels?: SalesChannel[] | null },
  channel: SalesChannel,
): boolean {
  return !row.channels || row.channels.includes(channel);
}

/*
 * 422 CHANNEL_NOT_ENABLED (same shape as the branch check) when the
 * item does not sell on the channel.
 */
export function assertItemChannel(
  item: { channels?: SalesChannel[] | null },
  channel: SalesChannel,
): void {
  if (!soldOnChannel(item, channel)) {
    throw new UnprocessableEntityException({
      code: 'CHANNEL_NOT_ENABLED',
      message: 'This sales channel is not enabled for the item.',
      channel,
      sales_channels: item.channels ?? [],
    });
  }
}
