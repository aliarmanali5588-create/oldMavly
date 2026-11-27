/** Pure dashboard projections for conversation history. No database access. */

export interface ConversationSummary {
  title: string;
  lastMessagePreview: string | null;
  lastMessageAt: string | null;
  updatedAt: string;
  createdAt: string;
  projectId?: string | null;
}

/** The first meaningful user message, normalized for a compact title. */
export function conversationTitle(firstUserMessage: string, fallback = "New conversation"): string {
  const normalized = firstUserMessage.replace(/\s+/gu, " ").trim();
  return normalized.slice(0, 80) || fallback;
}

/** Most recently active first, with a deterministic id-independent tie-breaker. */
export function sortConversations<T extends ConversationSummary>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    const activityA = Date.parse(a.lastMessageAt ?? a.updatedAt) || 0;
    const activityB = Date.parse(b.lastMessageAt ?? b.updatedAt) || 0;
    if (activityA !== activityB) return activityB - activityA;
    const createdA = Date.parse(a.createdAt) || 0;
    const createdB = Date.parse(b.createdAt) || 0;
    if (createdA !== createdB) return createdB - createdA;
    return a.title.localeCompare(b.title);
  });
}

/** Search only owner-visible summary fields; never message histories. */
export function searchConversations<T extends ConversationSummary>(items: readonly T[], query: string): T[] {
  const q = query.trim().toLocaleLowerCase();
  if (!q) return [...items];
  return items.filter((item) =>
    item.title.toLocaleLowerCase().includes(q) ||
    (item.lastMessagePreview ?? "").toLocaleLowerCase().includes(q) ||
    (item.projectId ?? "").toLocaleLowerCase().includes(q)
  );
}

/** Bounded, single-line preview for a dashboard card. */
export function conversationPreview(message: string, max = 240): string {
  return message.replace(/\s+/gu, " ").trim().slice(0, max);
}
