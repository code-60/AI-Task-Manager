export const maxTaskTags = 12;
export const maxTaskTagLength = 40;

export function normalizeTaskTags(values: string[]) {
  const tags = new Map<string, string>();
  for (const value of values) {
    const tag = value.normalize('NFC').trim().replace(/\s+/g, ' ');
    const key = tag.toLowerCase();
    if (tag && !tags.has(key)) tags.set(key, tag);
  }
  return [...tags.values()];
}
