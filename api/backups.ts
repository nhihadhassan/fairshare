import { spendSpaceWrites } from "./_lib/freshness.js";
import { spaceOf } from "./_lib/requestSpace.js";
import { requireAccountId } from "./_lib/auth.js";
import { listBackups, readBackup } from "./_lib/backups.js";
import { errorResponse, HttpError, json, methodNotAllowed } from "./_lib/http.js";
import { blobToken, resolveWorkspaceSession } from "./_lib/workspace.js";

/** Owner only. No query lists the hourly copies, ?copy=now or ?copy=<slot> downloads one. */
export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== "GET") return methodNotAllowed(["GET"]);
    try {
      const space = spaceOf(request);
      const { envelope, session } = await resolveWorkspaceSession(await requireAccountId(request), space);
      if (session.role !== "owner") throw new HttpError(403, "Only the owner can open backups.", "forbidden");
      const copy = new URL(request.url).searchParams.get("copy");
      // Listing counts towards the same storage allowance as saving a file.
      if (copy === null && !await spendSpaceWrites(space)) throw new HttpError(429, "Backups were opened a lot in a short time. Try again tomorrow.");
      if (copy === null) return json({ backups: await listBackups(blobToken(), space) });
      if (copy !== "now" && !/^\d{1,3}$/.test(copy)) throw new HttpError(400, "Choose a backup from the list.", "invalid");
      const backup = copy === "now" ? envelope : await readBackup(Number(copy), blobToken(), space);
      // Sign-in links stay on the server. Restoring keeps the ones in use.
      return json({ ...backup, accountLinks: [] });
    } catch (error) {
      return errorResponse(error, "Backups are temporarily unavailable.");
    }
  },
};
