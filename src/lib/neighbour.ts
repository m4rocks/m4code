/**
 * What takes the place of `id` once it is closed, as a browser's tab strip picks: the next one in `order` that stays,
 * else the nearest before it. Null when nothing stays.
 */
export function neighbourOf(order: readonly string[], id: string, stays: (other: string) => boolean = (other) => other !== id): string | null {
  const at = order.indexOf(id);
  return order.slice(at + 1).find(stays) ?? order.slice(0, Math.max(at, 0)).reverse().find(stays) ?? null;
}
