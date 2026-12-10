/**
 * Writes for the caches kept in memory for the life of the process: each is
 * capped, and when full the oldest entry goes (Maps and Sets keep their
 * insertion order). Server-only, as everything at the root is.
 *
 * Without a cap they grew by an entry per new search, check or chat for as
 * long as the server ran - Etherscan's blocks and a node's days and block
 * times, the bot's per-chat notes - and `chainnode.js` walks its block times
 * on every search, so a long-running server also searched more slowly. A
 * dropped entry costs at most a call asked again, or a chat told twice.
 */

/** `map.set(key, value)`, first making room by dropping the oldest entries. */
export function keep(map, key, value, max) {
  if (!map.has(key)) while (map.size >= max) map.delete(map.keys().next().value);
  map.set(key, value);
  return value;
}

/** `set.add(value)`, first making room by dropping the oldest entries. */
export function note(set, value, max) {
  if (!set.has(value)) while (set.size >= max) set.delete(set.values().next().value);
  set.add(value);
}
