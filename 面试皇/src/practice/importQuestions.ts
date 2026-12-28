export function importQuestionLines(input: string): string[] {
  return [...new Set(input.split(/\r?\n/).map(line => line.trim()
    .replace(/^(?:[-*+]\s+|\d{1,3}[、)）]\s*|\d{1,3}\.(?!\d)\s*|#{1,6}\s+)/, '').trim()).filter(Boolean))];
}
