/** Prove a Cloudflare OAuth access token can see `expectedAccount` (`GET /accounts/{id}`). */
export async function verifyCfTokenAccount(
  token: string,
  expectedAccount: string,
  fetcher: typeof fetch = fetch,
): Promise<{ ok: boolean; accountId?: string }> {
  const bearer = token.trim();
  const expected = expectedAccount.trim().toLowerCase();
  if (!bearer || !expected) return { ok: false };
  try {
    const accRes = await fetcher(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(expected)}`,
      { headers: { Authorization: `Bearer ${bearer}` } },
    );
    const accData = (await accRes.json()) as {
      success?: boolean;
      result?: { id?: string };
    };
    const id = accData.result?.id?.trim().toLowerCase() ?? "";
    if (!accData.success || id !== expected) return { ok: false };
    return { ok: true, accountId: expected };
  } catch {
    return { ok: false };
  }
}
