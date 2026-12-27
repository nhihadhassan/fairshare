import { FIRST_SPACE, isSpaceId, SPACE_HEADER } from "../../src/space.js";
import { HttpError } from "./http.js";

/** The space a request names, or undefined. Naming one gives no access to it: that is checked when it is opened. */
export function namedSpace(request: Request): string | undefined {
  const named = request.headers.get(SPACE_HEADER);
  if (named === null) return undefined;
  if (!isSpaceId(named)) throw new HttpError(400, "That space was not recognized.");
  return named;
}

/** Apps from before there were spaces name none, and only ever mean the first. */
export const spaceOf = (request: Request): string => namedSpace(request) ?? FIRST_SPACE;
