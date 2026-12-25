import { requireMailSession } from "../../lib/auth/auth";
import { createPushRouter } from "../push-router";

const mailPush = createPushRouter(
  async (c) => (await requireMailSession(c)) ?? { identityKey: "owner", email: null },
);

export { mailPush };
