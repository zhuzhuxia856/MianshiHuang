export interface VocabularyEntry {
  term: string;
  aliases: string[];
}

export const VOCABULARY_MAX_ENTRIES = 50;
export const VOCABULARY_MAX_ALIASES = 6;
export const VOCABULARY_MAX_LENGTH = 64;

function clean(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, VOCABULARY_MAX_LENGTH) : '';
}

/** Cleans, de-duplicates and bounds user-provided local vocabulary. */
export function normalizeVocabulary(entries: VocabularyEntry[]): VocabularyEntry[] {
  if (!Array.isArray(entries)) return [];
  const merged = new Map<string, VocabularyEntry>();
  for (const input of entries) {
    const term = clean(input?.term);
    if (!term) continue;
    const key = term.toLocaleLowerCase();
    const current = merged.get(key) ?? { term, aliases: [] };
    const aliases = Array.isArray(input?.aliases) ? input.aliases : [];
    for (const rawAlias of aliases) {
      const alias = clean(rawAlias);
      if (!alias || alias.toLocaleLowerCase() === key) continue;
      const aliasKey = alias.toLocaleLowerCase();
      if (!current.aliases.some((item) => item.toLocaleLowerCase() === aliasKey)) current.aliases.push(alias);
    }
    current.aliases = current.aliases.slice(0, VOCABULARY_MAX_ALIASES);
    merged.set(key, current);
  }

  const terms = new Set(merged.keys());
  const owners = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const [termKey, entry] of merged) {
    for (const alias of entry.aliases) {
      const aliasKey = alias.toLocaleLowerCase();
      if (terms.has(aliasKey)) { conflicts.add(aliasKey); continue; }
      const owner = owners.get(aliasKey);
      if (owner && owner !== termKey) conflicts.add(aliasKey);
      else owners.set(aliasKey, termKey);
    }
  }
  return [...merged.values()].slice(0, VOCABULARY_MAX_ENTRIES).map((entry) => ({
    term: entry.term,
    aliases: entry.aliases.filter((alias) => !conflicts.has(alias.toLocaleLowerCase())).slice(0, VOCABULARY_MAX_ALIASES),
  }));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Replaces aliases in one pass, so a replacement term can never trigger another replacement. */
export function correctVocabulary(text: string, entries: VocabularyEntry[]): string {
  if (!text || !Array.isArray(entries)) return text;
  const normalized = normalizeVocabulary(entries);
  const replacements = new Map<string, string>();
  for (const entry of normalized) {
    for (const alias of entry.aliases) replacements.set(alias.toLocaleLowerCase(), entry.term);
  }
  const aliases = [...replacements.keys()].sort((a, b) => b.length - a.length);
  if (!aliases.length) return text;
  const pattern = new RegExp(aliases.map(escapeRegExp).join('|'), 'giu');
  return text.replace(pattern, (match, offset: number, original: string) => {
    const before = offset > 0 ? original[offset - 1] : '';
    const after = original[offset + match.length] ?? '';
    const asciiWord = (value: string) => Boolean(value) && /[A-Za-z0-9]/.test(value);
    const aliasStartsWord = asciiWord(match[0]);
    const aliasEndsWord = asciiWord(match[match.length - 1]);
    if ((aliasStartsWord && asciiWord(before)) || (aliasEndsWord && asciiWord(after))) return match;
    return replacements.get(match.toLocaleLowerCase()) ?? match;
  });
}
