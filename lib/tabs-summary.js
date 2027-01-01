/* tabs.list on a phone can hold hundreds of tabs. Keep the full total and
 * identity fields, but return only a bounded listing unless the caller asks
 * for more. Pure helper so it can be tested without Chrome. */
export function summarizeTabs(data, limit, action = 'tabs') {
  if (action !== 'tabs' || !data || typeof data !== 'object' || !Array.isArray(data.tabs)) return data
  const total = Number(data.count ?? data.tabs.length)
  const max = limit != null ? Math.max(1, Math.min(Number(limit) || 30, 500)) : 30
  if (data.tabs.length <= max) return data
  return {
    count: total,
    shown: max,
    truncated: true,
    agentTabId: data.agentTabId ?? null,
    tabs: data.tabs.slice(0, max),
    hint: `只列出前 ${max} 个（共 ${total} 个）。需要更多时用 limit 参数（最大 500）。`,
  }
}
