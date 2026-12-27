import { authorizedSnapshot } from "./_lib/authorization.js";
import { checkedAccess } from "./_lib/access.js";
import { namedSpace } from "./_lib/requestSpace.js";
import { requireAccountId } from "./_lib/auth.js";
import { errorResponse, methodNotAllowed } from "./_lib/http.js";
import { recordAccess } from "./_lib/freshness.js";
import { versionHeaders } from "./_lib/minimumBuild.js";
import { resolveWorkspaceSession } from "./_lib/workspace.js";

/** With ?since=<revision>, answers "unchanged" without reading storage when nothing newer was saved. */
export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== "GET") return methodNotAllowed(["GET"]);
    try {
      const accountId = await requireAccountId(request);
      // The only request that may leave out the space: the answer says which one it opened.
      const space = namedSpace(request);
      const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...versionHeaders() };
      const since = new URL(request.url).searchParams.get("since");
      if (since !== null && (await checkedAccess(accountId, space))?.revision === Number(since)) {
        return Response.json({ unchanged: true }, { headers });
      }
      const { envelope, session } = await resolveWorkspaceSession(accountId, space);
      await recordAccess(envelope, session);
      return Response.json(authorizedSnapshot(envelope, session), { headers });
    } catch (error) {
      return errorResponse(error, "The private ledger is temporarily unavailable.");
    }
  },
};
