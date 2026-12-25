import { Hono } from "hono";
import type { Env } from "../env";
import { requireMobilePassword, type MobileAuthResult } from "../lib/auth/mobile-auth";
import { foldMobileIdentity } from "../lib/catalog/account-identity";
import { createAccountStateRouter } from "./account-state-router";
import { createAppDb } from "../../db/app";
import { createMailDb } from "../../db/mail";
import {
  mobileEnabledAddresses,
  readMailbox,
  updateAddressProfile,
  type MailboxAddress,
} from "../lib/catalog/catalog-store";
import {
  ackInboxNotifications,
  getInboxMessageForDomains,
  inboxCountsForDomains,
  listInboxForDomains,
  listInboxNotificationsForDomains,
  mailBelongsToAccount,
  searchInboxForDomains,
  setInboxReadStateMultiDomain,
} from "../lib/mail/list-inbox";
import { MIN_SEARCH_QUERY_LENGTH } from "../lib/mail/inbound-search";
import { getMailAttachment, getMailMessage } from "../lib/mail/mailbox-store";
import { serializeInboundListItem, serializeSentMessage } from "../lib/mail/inbound-serialize";
import { sendMailMessage, type SendMailBody } from "../lib/mail/send-message";
import { listMailboxPage } from "../../db/mail/messages";
import { searchMailbox } from "../../db/mail/search";
import { createPushRouter } from "./push-router";
import { createCloudflareClient } from "../lib/cloudflare/cloudflare-config";
import {
  collectSendingHealth,
  UNKNOWN_ERROR,
} from "../lib/cloudflare/sending-health";

const mobile = new Hono<{
  Bindings: Env;
  Variables: {
    mobileAuth: MobileAuthResult;
    mobileDomains: string[];
    mobileAddresses: MailboxAddress[];
    authEmail: string;
  };
}>();

/**
 * Load the mobile scope once per request. A team member signs in with ONE
 * account email + that account's password, so every `/mobile/*` route is
 * scoped to that single authenticated account — they must never see or send
 * from any other address, even on the same domain.
 */
mobile.use("*", async (c, next) => {
  const auth = await requireMobilePassword(c);
  if (auth instanceof Response) return auth;
  c.set("mobileAuth", auth);
  c.set("authEmail", auth.email);
  const data = await readMailbox(createAppDb(c.env.RELAYBASE_DB));
  const allEnabled = mobileEnabledAddresses(data);
  // Restrict to the single authenticated account only.
  const addresses = allEnabled.filter(
    (a) => a.email.toLowerCase() === auth.email,
  );
  const domains = addresses.map((a) => a.domain);
  c.set("mobileAddresses", addresses);
  c.set("mobileDomains", domains);
  await next();
});

/**
 * Same Email Sending probe as GET /mail/sending-health, scoped to this
 * teammate's domain. Cloudflare dashboard URLs are stripped — teammates
 * cannot fix onboarding; they should ask the owner.
 */
mobile.get("/sending-health", async (c) => {
  const domains = c.get("mobileDomains");
  let cf = null;
  let probeError: string | undefined;
  const callerAccountId = c.req.query("accountId");
  try {
    cf = await createCloudflareClient(c.env, {
      accountId: callerAccountId,
    });
  } catch (error) {
    probeError = error instanceof Error ? error.message : UNKNOWN_ERROR;
  }
  const snapshot = await collectSendingHealth(domains, cf, {
    accountId: callerAccountId || cf?.accountId || c.env.CF_ACCOUNT_ID,
    probeError,
  });
  return c.json({
    ...snapshot,
    domains: snapshot.domains.map((domain) => ({
      ...domain,
      cloudflareSendingUrl: null,
    })),
  });
});

/** Validate that the mobile session can connect. */
mobile.get("/config", async (c) => {
  // Auth already ran in the middleware; return minimal public metadata.
  const email = c.get("authEmail");
  return c.json({ ok: true, mobile: true, email });
});

/** The authenticated teammate's own profile (display name + signature). */
mobile.get("/profile", async (c) => {
  const addresses = c.get("mobileAddresses");
  const address = addresses[0];
  return c.json({
    ok: true,
    email: c.get("authEmail"),
    displayName: address?.displayName ?? "",
    signature: address?.signature ?? "",
  });
});

/** Update the teammate's own profile (display name + signature). */
mobile.patch("/profile", async (c) => {
  const email = c.get("authEmail");
  let body: { displayName?: unknown; signature?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const patch: { displayName?: string; signature?: string } = {};
  if (body.displayName !== undefined) {
    if (typeof body.displayName !== "string") {
      return c.json({ error: "displayName must be a string" }, 400);
    }
    const trimmed = body.displayName.trim();
    if (trimmed.length > 128) {
      return c.json({ error: "displayName must be 128 characters or fewer" }, 400);
    }
    patch.displayName = trimmed;
  }
  if (body.signature !== undefined) {
    if (typeof body.signature !== "string") {
      return c.json({ error: "signature must be a string" }, 400);
    }
    if (body.signature.length > 1024) {
      return c.json({ error: "signature must be 1024 characters or fewer" }, 400);
    }
    patch.signature = body.signature;
  }
  const updated = await updateAddressProfile(
    createAppDb(c.env.RELAYBASE_DB),
    email,
    patch,
  );
  if (!updated) {
    return c.json({ error: "Account not found" }, 404);
  }
  return c.json({
    ok: true,
    email: updated.email,
    displayName: updated.displayName ?? "",
    signature: updated.signature ?? "",
  });
});

/** All domains + addresses the mobile app is allowed to see. */
mobile.get("/mailbox", async (c) => {
  const addresses = c.get("mobileAddresses");
  const domains = c.get("mobileDomains");
  return c.json({
    domains,
    addresses: addresses.map((a) => ({
      email: a.email,
      domain: a.domain,
      displayName: a.displayName ?? null,
      inboundEnabled: a.inboundEnabled !== false,
    })),
  });
});

/** The teammate's inbox, newest first. `?before=` takes the previous page's `nextBefore`. */
mobile.get("/inbox", async (c) => {
  const domains = c.get("mobileDomains");
  const authEmail = c.get("authEmail");
  const limit = Number(c.req.query("limit") ?? "50");
  const page = await listInboxForDomains(c.env, domains, {
    account: authEmail,
    limit: Number.isFinite(limit) ? limit : 50,
    before: c.req.query("before")?.trim() || undefined,
  });
  return c.json(page);
});

/**
 * Full-text search across mobile-enabled domains, always scoped to the
 * authenticated account's To+Cc membership. Flat results, newest first.
 */
mobile.get("/inbox/search", async (c) => {
  const domains = c.get("mobileDomains");
  const authEmail = c.get("authEmail");
  const q = c.req.query("q")?.trim() ?? "";
  if (q.length < MIN_SEARCH_QUERY_LENGTH) {
    return c.json(
      { error: `q must be at least ${MIN_SEARCH_QUERY_LENGTH} characters` },
      400,
    );
  }
  const limit = Number(c.req.query("limit") ?? "50");
  const before = c.req.query("before")?.trim() || undefined;
  const page = await searchInboxForDomains(c.env, domains, {
    q,
    limit: Number.isFinite(limit) ? limit : 50,
    before,
    account: authEmail,
  });
  if (!page) {
    return c.json({ error: "Search index is not configured" }, 503);
  }
  return c.json({
    messages: page.rows.map((row) =>
      serializeInboundListItem(rowToInboundMeta(row)),
    ),
    total: page.total,
    nextBefore: page.nextBefore,
    hasMore: page.hasMore,
  });
});

function rowToInboundMeta(row: {
  id: string;
  domain: string;
  from_email: string;
  from_name: string | null;
  to_email: string;
  to_emails: string | null;
  cc_emails: string | null;
  subject: string;
  occurred_at: string;
  message_id: string | null;
  in_reply_to: string | null;
  refs: string | null;
  size: number;
  attachment_count: number;
  read_at: string | null;
  body_preview: string;
}) {
  return {
    id: row.id,
    domain: row.domain,
    fromEmail: row.from_email,
    fromName: row.from_name ?? undefined,
    toEmail: row.to_email,
    toEmails: row.to_emails ? row.to_emails.split(",").filter(Boolean) : [],
    ccEmails: row.cc_emails ? row.cc_emails.split(",").filter(Boolean) : [],
    subject: row.subject,
    receivedAt: row.occurred_at,
    messageId: row.message_id,
    inReplyTo: row.in_reply_to,
    references: row.refs,
    size: row.size,
    bodyPreview: row.body_preview,
    bodyText: "",
    bodyHtml: null,
    attachments: Array.from({ length: row.attachment_count }, (_, i) => ({
      id: String(i),
      filename: "",
      contentType: "application/octet-stream",
      size: 0,
      disposition: "attachment",
      contentId: null,
    })),
    readAt: row.read_at,
  };
}

/** Total/unread counts of the teammate's address. */
mobile.get("/inbox/counts", async (c) => {
  const domains = c.get("mobileDomains");
  const counts = await inboxCountsForDomains(c.env, domains, c.get("authEmail"));
  return c.json(counts);
});

/** Bulk mark read/unread. Body: `{ ids: string[], read: boolean }`. */
mobile.post("/inbox/read", async (c) => {
  const domains = c.get("mobileDomains");
  let body: { ids?: string[]; read?: boolean };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const ids = body.ids?.filter((id) => typeof id === "string" && id.trim());
  if (!ids?.length) {
    return c.json({ error: "ids must be a non-empty array" }, 400);
  }
  if (typeof body.read !== "boolean") {
    return c.json({ error: "read must be a boolean" }, 400);
  }
  const result = await setInboxReadStateMultiDomain(
    c.env,
    domains,
    ids,
    body.read,
    c.get("authEmail"),
  );
  return c.json(result);
});

/** Message detail. Only messages addressed to the teammate are found. */
mobile.get("/inbox/:id", async (c) => {
  const domains = c.get("mobileDomains");
  const message = await getInboxMessageForDomains(
    c.env,
    domains,
    c.req.param("id"),
    c.get("authEmail"),
  );
  if (!message) {
    return c.json({ error: "Message not found" }, 404);
  }
  return c.json({ message });
});

function attachmentResponse(result: NonNullable<Awaited<ReturnType<typeof getMailAttachment>>>) {
  const encoded = encodeURIComponent(result.meta.filename);
  return new Response(result.body, {
    headers: {
      "Content-Type": result.meta.contentType,
      "Content-Disposition": `${result.meta.disposition === "inline" ? "inline" : "attachment"}; filename="${result.meta.filename.replace(/[^\x20-\x7e]|["\\]/g, "_")}"; filename*=UTF-8''${encoded}`,
      "Cache-Control": "private, max-age=3600",
    },
  });
}

/** Attachment download of a message the teammate received or sent. Requires `?domain=`. */
for (const [path, kind] of [
  ["/inbox", "inbound"],
  ["/sent", "sent"],
] as const) {
  mobile.get(`${path}/:id/attachments/:attachmentId`, async (c) => {
    const domain = c.req.query("domain")?.trim().toLowerCase();
    if (!domain || !c.get("mobileDomains").includes(domain)) {
      return c.json({ error: "domain query parameter is required" }, 400);
    }
    const messageId = c.req.param("id");
    const mine = await mailBelongsToAccount(c.env, kind, domain, messageId, c.get("authEmail"));
    const result = mine
      ? await getMailAttachment(c.env.INBOUND, kind, {
          domain,
          messageId,
          attachmentId: c.req.param("attachmentId"),
        })
      : null;
    if (!result) return c.json({ error: "Attachment not found" }, 404);
    return attachmentResponse(result);
  });
}

/** Mail the teammate sent (D1 mailbox_messages kind=sent, From = their address),
 * or a full-text search of it with `?q=`. Ops log stays on `/console/send-logs`. */
mobile.get("/sent", async (c) => {
  const domains = c.get("mobileDomains");
  const authEmail = c.get("authEmail");
  const mailDb = createMailDb(c.env.RELAYBASE_MAIL);
  if (!mailDb) {
    return c.json({ error: "Mail index is not configured" }, 503);
  }

  const limit = Number(c.req.query("limit") ?? "50");
  const before = c.req.query("before")?.trim() || undefined;

  const q = c.req.query("q")?.trim() ?? "";

  const scope = {
    kind: "sent" as const,
    from: authEmail,
    limit: Number.isFinite(limit) ? limit : 50,
    before,
  };
  // One account, so one domain (none when the address is switched off).
  const domain = domains[0]?.trim().toLowerCase();
  if (!domain) return c.json({ sent: [], total: 0, nextBefore: null, hasMore: false });
  const page =
    q.length >= MIN_SEARCH_QUERY_LENGTH
      ? await searchMailbox(mailDb, { ...scope, domains: [domain], q })
      : await listMailboxPage(mailDb, { ...scope, domain });
  return c.json({
    sent: page.rows.map(rowToSentItem),
    total: page.total,
    nextBefore: page.nextBefore,
    hasMore: page.hasMore,
  });
});

/** Sent message detail. Same shape as GET /mail/sent/:id. */
mobile.get("/sent/:id", async (c) => {
  for (const domain of c.get("mobileDomains")) {
    const message = await getMailMessage(c.env.INBOUND, "sent", domain, c.req.param("id"));
    if (message && message.fromEmail.trim().toLowerCase() === c.get("authEmail")) {
      return c.json({ message: serializeSentMessage(message) });
    }
  }
  return c.json({ error: "Message not found" }, 404);
});

function rowToSentItem(row: {
  id: string;
  domain: string;
  from_email: string;
  from_name: string | null;
  to_email: string;
  to_emails: string | null;
  cc_emails: string | null;
  subject: string;
  occurred_at: string;
  message_id: string | null;
  in_reply_to: string | null;
  refs: string | null;
  size: number;
  attachment_count: number;
  body_preview: string;
}) {
  return {
    id: row.id,
    from: row.from_email,
    fromName: row.from_name ?? null,
    to: row.to_emails ?? row.to_email,
    cc: row.cc_emails ?? "",
    subject: row.subject,
    bodyPreview: row.body_preview,
    sentAt: row.occurred_at,
    messageId: row.message_id,
    inReplyTo: row.in_reply_to,
    references: row.refs,
    size: row.size,
    attachmentCount: row.attachment_count,
  };
}

/** Send email. `from` must be a mobile-enabled address. */
mobile.post("/send", async (c) => {
  const addresses = c.get("mobileAddresses");
  const allowedFrom = new Set(addresses.map((a) => a.email.toLowerCase()));

  let body: SendMailBody;
  try {
    body = (await c.req.json()) as SendMailBody;
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const from = body.from?.trim().toLowerCase();
  if (!from || !allowedFrom.has(from)) {
    return c.json(
      { error: "From address is not enabled for mobile access" },
      403,
    );
  }

  // An attachment taken from a stored message must come from the teammate's own mail.
  for (const { source } of body.attachments ?? []) {
    if (!source) continue;
    const domain = String(source.domain ?? "").trim().toLowerCase();
    const mine =
      (source.kind === "inbound" || source.kind === "sent") &&
      c.get("mobileDomains").includes(domain) &&
      (await mailBelongsToAccount(c.env, source.kind, domain, source.messageId, from));
    if (!mine) return c.json({ error: "Attachment not found" }, 404);
  }

  const result = await sendMailMessage(c.env, body, "mobile", {
    waitUntil: (promise) => c.executionCtx.waitUntil(promise),
  });
  return result.response;
});

/** Polling surface for new mail to the teammate's address. */
mobile.get("/notifications", async (c) => {
  const domains = c.get("mobileDomains");
  const limit = Number(c.req.query("limit") ?? "25");
  const events = await listInboxNotificationsForDomains(
    c.env,
    domains,
    c.get("authEmail"),
    Number.isFinite(limit) ? limit : 25,
  );
  return c.json({ events });
});

/**
 * `~/.relaybase/{scopeId}/*` replacement for teammates — same route set as
 * `/mail/account-state`, folding the already-authenticated mobile-password
 * email into an identityKey (owner-via-mobile is folded to `"owner"`; see
 * `foldMobileIdentity`) instead of re-running auth.
 */
mobile.route(
  "/account-state",
  createAccountStateRouter(async (c) => foldMobileIdentity(c.env, c.get("authEmail"))),
);

/** The teammate's phones (see push-router.ts). */
mobile.route(
  "/push",
  createPushRouter(async (c) => {
    const email = c.get("authEmail") as string;
    return { identityKey: `team:${email}`, email };
  }),
);

/** Ack pending events for one domain. Body: `{ domain, ids }`. */
mobile.post("/notifications/ack", async (c) => {
  const domains = c.get("mobileDomains");
  let body: { domain?: string; ids?: string[] };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const domain = body.domain?.trim().toLowerCase();
  if (!domain || !domains.includes(domain)) {
    return c.json({ error: "domain is required" }, 400);
  }
  const ids = body.ids?.filter((id) => typeof id === "string" && id.trim());
  if (!ids?.length) {
    return c.json({ error: "ids must be a non-empty array" }, 400);
  }
  const acked = await ackInboxNotifications(c.env, domain, ids, c.get("authEmail"));
  return c.json({ acked });
});

export { mobile };
