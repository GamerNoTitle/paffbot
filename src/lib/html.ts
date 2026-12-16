export function escapeHtml(input: string): string {
  return input.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

export function displayName(user: { first_name?: string; last_name?: string; username?: string; id: number }): string {
  const full = [user.first_name, user.last_name].filter(Boolean).join(" ").trim();
  if (full) return full;
  if (user.username) return `@${user.username}`;
  return `用户 ${user.id}`;
}

/** 昵称遮盖：只留首尾，中间每个字符换成 *（ABCDEF → A****F）；两个字符以内原样返回。 */
export function maskNickname(name: string): string {
  const chars = Array.from(name);
  if (chars.length <= 2) return name;
  return `${chars[0]}${"*".repeat(chars.length - 2)}${chars[chars.length - 1]}`;
}

export function truncate(text: string, max = 64): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
