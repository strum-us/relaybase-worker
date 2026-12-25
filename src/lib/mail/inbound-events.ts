import type { Env } from "../../env";
import type { InboundEmailMeta } from "./mailbox-store";
import { deliverWebhooks } from "../catalog/webhooks";
import { pushInboundMail } from "../push/push-inbound";
import { createAppDb, type AppDb } from "../../../db/app";
import {
  ackPendingEventRows as dbAckPendingEventRows,
  enqueueInboundEventRow as dbEnqueueInboundEventRow,
  listPendingEventRows as dbListPendingEventRows,
} from "../../../db/app/inbound-events";

export type InboundEmailEvent = {
  id: string;
  type: "inbound.email.received";
  createdAt: string;
  data: {
    messageId: string;
    domain: string;
    from: string;
    to: string;
    subject: string;
    preview: string;
    receivedAt: string;
    hasAttachments: boolean;
  };
};

export async function enqueueInboundEvent(
  db: AppDb,
  meta: InboundEmailMeta,
): Promise<InboundEmailEvent> {
  const eventId = `evt_${meta.id}`;
  const event: InboundEmailEvent = {
    id: eventId,
    type: "inbound.email.received",
    createdAt: new Date().toISOString(),
    data: {
      messageId: meta.id,
      domain: meta.domain,
      from: meta.fromEmail,
      to: meta.toEmail,
      subject: meta.subject,
      preview: meta.bodyPreview,
      receivedAt: meta.receivedAt,
      hasAttachments: meta.attachments.length > 0,
    },
  };

  await dbEnqueueInboundEventRow(db, event);

  return event;
}

/**
 * Tell everyone about one newly stored message: the poll queue, webhooks and
 * phones. Phones do not wait for webhooks, which retry for up to 21 seconds.
 */
export async function dispatchInboundEvent(
  env: Env,
  record: InboundEmailMeta,
): Promise<void> {
  const db = createAppDb(env.RELAYBASE_DB);
  await Promise.all([
    pushInboundMail({ app: env.RELAYBASE_DB, mail: env.RELAYBASE_MAIL }, record),
    enqueueInboundEvent(db, record).then((event) => deliverWebhooks(db, record.domain, event)),
  ]);
}

export async function listPendingEvents(
  db: AppDb,
  domain: string,
  limit = 25,
): Promise<InboundEmailEvent[]> {
  const events = await dbListPendingEventRows(db, domain, limit);
  events.sort((a, b) => b.data.receivedAt.localeCompare(a.data.receivedAt));
  return events;
}

export async function ackPendingEvents(
  db: AppDb,
  domain: string,
  ids: string[],
): Promise<number> {
  return dbAckPendingEventRows(db, domain, ids);
}
