import { decideVerification, getVerification, parseDetail, type VerificationRow } from "../db";
import { appendAudit, type ActorType, } from "../db/audit";
import { scheduleMessagePurge } from "../db";
import { DEFAULT_LANG, t, type Lang } from "../i18n";
import { methodLabel, userLink } from "../bot/messages";
import { escapeHtml, maskNickname } from "../lib/html";
import { dmApproved, dmBlocked, dmRejected, dmTimeout } from "../bot/messages";
import type { TelegramApi } from "../lib/telegram";

/**
 * 状态机的唯一出口：所有"放行 / 拒绝"都必须走这里，才能保证
 *   1) CAS 更新只生效一次（webhook 重投不会重复放行）
 *   2) Telegram 侧动作与数据库状态一致
 *   3) 审计一定落库，且带 operator
 */

export interface FinalizeDeps {
  db: D1Database;
  tg: TelegramApi;
  /** 群消息里显示申请人昵称时是否遮盖（NICKNAME_MASK） */
  nicknameMask?: boolean;
}

/** 群消息里显示的名字：开了昵称遮盖就只留首尾。 */
function displayNameForGroup(row: VerificationRow, nicknameMask?: boolean): string {
  const raw = row.display_name ?? row.username ?? String(row.user_id);
  return nicknameMask ? maskNickname(raw) : raw;
}

export interface ApproveOptions {
  method: string;
  actorId: number;
  actorType: ActorType;
  proof?: Record<string, unknown>;
  notify?: boolean;
}

export async function approveVerification(
  deps: FinalizeDeps,
  verification: VerificationRow,
  options: ApproveOptions,
): Promise<boolean> {
  const row = await getVerification(deps.db, verification.id);
  if (!row || row.status !== "pending") return false;

  const detail = { ...parseDetail(row.detail), proof: options.proof ?? null };
  const changed = await decideVerification(deps.db, row.id, {
    status: "approved",
    method: options.method,
    detail,
  });
  if (!changed) return false;

  try {
    if (row.source === "join_request") {
      await deps.tg.approveChatJoinRequest(row.chat_id, row.user_id);
    } else if (row.source === "group_join") {
      await deps.tg.unrestrictChatMember(row.chat_id, row.user_id);
    }
  } catch (err) {
    console.warn(`[finalize] 放行动作失败 verification=${row.id}:`, err instanceof Error ? err.message : err);
    await appendAudit(deps.db, {
      actorId: 0,
      actorType: "system",
      action: "telegram.action_failed",
      chatId: row.chat_id,
      targetUserId: row.user_id,
      verificationId: row.id,
      detail: { phase: "approve", error: err instanceof Error ? err.message : String(err) },
    });
  }

  await appendAudit(deps.db, {
    actorId: options.actorId,
    actorType: options.actorType,
    action: "verification.approved",
    chatId: row.chat_id,
    targetUserId: row.user_id,
    verificationId: row.id,
    detail: { method: options.method, source: row.source, proof: options.proof ?? null },
  });

  // 通过后把群里的提示改成结果，留 5 分钟再自动删除
  const info = parseDetail(row.detail);
  const name = userLink(row.user_id, displayNameForGroup(row, deps.nicknameMask));
  // 方法要用「这次决定」传进来的值：row.method 是更新前读出来的，此时还是 null
  const method = escapeHtml(methodLabel(options.method, DEFAULT_LANG));

  const noticeId = info.notice_message_id;
  if (typeof noticeId === "number") {
    const edited = await deps.tg.editMessageText({
      chat_id: row.chat_id,
      message_id: noticeId,
      text: t(DEFAULT_LANG, "group.notice.approved", { name, method }),
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: [] },
    });
    if (edited) await scheduleMessagePurge(deps.db, row.chat_id, noticeId, Date.now() + PURGE_DELAY_MS);
  }

  const adminMsgId = info.admin_message_id;
  if (typeof adminMsgId === "number") {
    const edited = await deps.tg.editMessageText({
      chat_id: row.chat_id,
      message_id: adminMsgId,
      text: t(DEFAULT_LANG, "admin.notice.approved", { name, method }),
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: [] },
    });
    if (edited) await scheduleMessagePurge(deps.db, row.chat_id, adminMsgId, Date.now() + PURGE_DELAY_MS);
  }

  if (options.notify !== false) {
    await deps.tg.trySendMessage({
      chat_id: row.user_id,
      text: dmApproved(row.chat_title ?? String(row.chat_id)),
      parse_mode: "HTML",
    });
  }
  return true;
}

export type RejectStatus = "declined" | "timeout" | "banned" | "blocked";

/** 失败消息留 5 分钟给人看清结果，之后自动删掉，避免群里越堆越多。 */
const PURGE_DELAY_MS = 5 * 60_000;

/** 超时后把群里那两条带按钮的消息改成结果，避免留下点不动的按钮。 */
async function markTimeoutMessages(
  deps: FinalizeDeps,
  row: VerificationRow,
  lang: Lang,
): Promise<void> {
  const detail = parseDetail(row.detail);
  const name = userLink(row.user_id, displayNameForGroup(row, deps.nicknameMask));

  const noticeId = detail.notice_message_id;
  if (typeof noticeId === "number") {
    const edited = await deps.tg.editMessageText({
      chat_id: row.chat_id,
      message_id: noticeId,
      text: t(lang, "group.notice.timeout", { name }),
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: [] },
    });
    if (edited) await scheduleMessagePurge(deps.db, row.chat_id, noticeId, Date.now() + PURGE_DELAY_MS);
  }

  const adminId = detail.admin_message_id;
  if (typeof adminId === "number") {
    const edited = await deps.tg.editMessageText({
      chat_id: row.chat_id,
      message_id: adminId,
      text: t(lang, "admin.notice.timeout", { name }),
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: [] },
    });
    if (edited) await scheduleMessagePurge(deps.db, row.chat_id, adminId, Date.now() + PURGE_DELAY_MS);
  }
}

/** 拒绝/封禁后把群里那两条消息改成结果，并去掉按钮，5 分钟后删除。 */
async function markResultMessages(
  deps: FinalizeDeps,
  row: VerificationRow,
  lang: Lang,
  kind: "declined" | "banned",
): Promise<void> {
  const detail = parseDetail(row.detail);
  const name = userLink(row.user_id, displayNameForGroup(row, deps.nicknameMask));

  const targets: Array<[unknown, string]> = [
    [detail.notice_message_id, `group.notice.${kind}`],
    [detail.admin_message_id, `admin.notice.${kind}`],
  ];

  for (const [id, key] of targets) {
    if (typeof id !== "number") continue;
    const edited = await deps.tg.editMessageText({
      chat_id: row.chat_id,
      message_id: id,
      text: t(lang, key, { name }),
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: [] },
    });
    if (edited) await scheduleMessagePurge(deps.db, row.chat_id, id, Date.now() + PURGE_DELAY_MS);
  }
}

export interface RejectOptions {
  status: RejectStatus;
  method: string;
  reason: string;
  actorId: number;
  actorType: ActorType;
  notify?: boolean;
}

/**
 * 撤回入群申请。成功记一笔 detail，失败重试一次；
 * `HIDE_REQUESTER_MISSING` 说明 Telegram 那边已经没有这条申请了（过期或被手动处理），按成功算。
 */
export async function declineJoinRequest(
  deps: { db: D1Database; tg: TelegramApi },
  chatId: number,
  userId: number,
): Promise<"done" | "gone" | "failed"> {
  const attempt = async (): Promise<"done" | "gone"> => {
    try {
      await deps.tg.declineChatJoinRequest(chatId, userId);
      return "done";
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/HIDE_REQUESTER_MISSING|USER_NOT_FOUND|USER_ALREADY_PARTICIPANT/i.test(message)) return "gone";
      throw err;
    }
  };

  try {
    return await attempt();
  } catch {
    try {
      return await attempt();
    } catch (err) {
      console.warn(
        `[finalize] 撤回申请失败 chat=${chatId} user=${userId}:`,
        err instanceof Error ? err.message : err,
      );
      return "failed";
    }
  }
}

export async function rejectVerification(
  deps: FinalizeDeps,
  verification: VerificationRow,
  options: RejectOptions,
): Promise<boolean> {
  const row = await getVerification(deps.db, verification.id);
  if (!row || row.status !== "pending") return false;

  const changed = await decideVerification(deps.db, row.id, {
    status: options.status,
    method: options.method,
    reason: options.reason,
  });
  if (!changed) return false;

  // 申请模式必须先撤回申请；直接入群模式的"移出" = ban 再 unban（可再次申请）
  try {
    if (row.source === "join_request") {
      const declined = await declineJoinRequest(deps, row.chat_id, row.user_id);
      if (declined === "failed") {
        await appendAudit(deps.db, {
          actorId: 0,
          actorType: "system",
          action: "telegram.action_failed",
          chatId: row.chat_id,
          targetUserId: row.user_id,
          verificationId: row.id,
          detail: { phase: options.status, error: "decline failed after retry" },
        });
      }
      if (options.status === "banned" || options.status === "blocked") {
        await deps.tg.banChatMember(row.chat_id, row.user_id);
      }
    } else if (row.source === "group_join") {
      if (options.status === "banned" || options.status === "blocked") {
        await deps.tg.banChatMember(row.chat_id, row.user_id);
      } else {
        await deps.tg.banChatMember(row.chat_id, row.user_id);
        await deps.tg.unbanChatMember(row.chat_id, row.user_id);
      }
    }
    // source=admin（自测）只落库，不动群成员
  } catch (err) {
    console.warn(`[finalize] 移除动作失败 verification=${row.id}:`, err instanceof Error ? err.message : err);
    await appendAudit(deps.db, {
      actorId: 0,
      actorType: "system",
      action: "telegram.action_failed",
      chatId: row.chat_id,
      targetUserId: row.user_id,
      verificationId: row.id,
      detail: { phase: options.status, error: err instanceof Error ? err.message : String(err) },
    });
  }

  if (options.status === "timeout") {
    await markTimeoutMessages(deps, row, DEFAULT_LANG);
  } else {
    await markResultMessages(deps, row, DEFAULT_LANG, options.status === "banned" ? "banned" : "declined");
  }

  await appendAudit(deps.db, {
    actorId: options.actorId,
    actorType: options.actorType,
    action: `verification.${options.status}`,
    chatId: row.chat_id,
    targetUserId: row.user_id,
    verificationId: row.id,
    detail: { reason: options.reason, source: row.source, method: options.method },
  });

  if (options.notify !== false) {
    const title = row.chat_title ?? String(row.chat_id);
    const text =
      options.status === "timeout"
        ? dmTimeout(title)
        : options.status === "blocked"
          ? dmBlocked(title, options.reason)
          : dmRejected(title, options.reason);
    await deps.tg.trySendMessage({ chat_id: row.user_id, text, parse_mode: "HTML" });
  }
  return true;
}
