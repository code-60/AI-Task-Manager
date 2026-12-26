import type { Check } from './reviews';

// Only local edits relative to the original draft override fields on the latest
// card. Preserve concurrent additions, including a new check from another tab.
export function mergeChecks(base: Check[], draft: Check[], latest: Check[]) {
  const original = new Map(base.map((item) => [item.id,item]));
  const edits = new Map(draft.map((item) => [item.id,item]));
  const merged: Check[] = [];
  let conflict = false;
  for (const current of latest) {
    const prior = original.get(current.id);
    const mine = edits.get(current.id);
    edits.delete(current.id);
    if (!prior) {
      merged.push(current);
      continue;
    }
    if (!mine) {
      if (JSON.stringify(prior) !== JSON.stringify(current)) conflict = true;
      continue;
    }
    const result = {...current};
    for (const key of Object.keys(mine) as (keyof Check)[]) {
      if (mine[key] === prior[key]) continue;
      if (current[key] !== prior[key] && current[key] !== mine[key]) conflict = true;
      Object.assign(result,{[key]:mine[key]});
    }
    merged.push(result);
  }
  for (const item of edits.values()) {
    const prior = original.get(item.id);
    if (prior && JSON.stringify(prior) === JSON.stringify(item)) continue;
    if (prior) conflict = true;
    merged.push(item);
  }
  return {merged, conflict};
}
