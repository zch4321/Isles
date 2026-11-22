import { createHash } from 'node:crypto';

type Named = { id: string; name: string; scope?: string };
function nameId(id: string) {
  const compact = id.replaceAll('-', '');
  return /^[a-f0-9]{32}$/i.test(compact)
    ? compact.toLowerCase()
    : createHash('sha256').update(id).digest('hex');
}

/** Short IDs only disambiguate display names; tool addresses remain full UUIDs. */
function uniquePrefix(value: string, peers: string[]) {
  let length = Math.min(8, value.length);
  while (
    length < value.length &&
    peers.some((other) => other !== value && other.startsWith(value.slice(0, length)))
  )
    length++;
  return value.slice(0, length);
}

export function nameLabels(entries: readonly Named[], format = (name: string) => name) {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const ids = new Map([...byId.keys()].map((id) => [id, nameId(id)]));
  const peers = new Map<string, string[]>();
  const scopeKey = ({ name, scope }: Named) => JSON.stringify([scope, name]);
  for (const entry of byId.values()) {
    const key = scopeKey(entry);
    const group = peers.get(key);
    if (group) group.push(ids.get(entry.id)!);
    else peers.set(key, [ids.get(entry.id)!]);
  }
  return new Map(
    [...byId.values()].map((entry) => {
      const { id, name } = entry;
      const sameName = peers.get(scopeKey(entry))!;
      const suffix = sameName.length > 1 ? `#${uniquePrefix(ids.get(id)!, sameName)}` : '';
      return [id, format(name) + suffix];
    }),
  );
}
