/** Discord ids are time-ordered integers too large for a JS number. */
const DISCORD_EPOCH_MS = 1420070400000;

export function snowflakeCompare(a: string, b: string): number {
  const left = BigInt(a);
  const right = BigInt(b);
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function snowflakeAt(epochMs: number): string {
  return String(BigInt(epochMs - DISCORD_EPOCH_MS) << 22n);
}
