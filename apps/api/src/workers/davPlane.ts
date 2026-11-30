import { errorDocument, escapeXml } from '@rexezuge/http';

/**
 * The two planes that carry WebDAV, and what is different about each.
 *
 * **The protocol plane, `/:owner/:volume[/*]`.** Native WebDAV clients and the owner-routed proxy. Authenticated by
 * per-bucket Basic credentials that are forwarded verbatim to the backend, never by an ambient cookie, so there is no
 * CSRF exposure: the kit's `/user/*` origin and content-type guards never cover it (they only guard `/user/*`). It needs
 * the WebDAV verbs, arbitrary content types and large bodies.
 *
 * **The browser plane, `/user/volumes/:owner/:volume/files[/*]`.** The SPA's bucket browser, a WebDAV client authenticated
 * by Cloudflare Access (an ambient cookie), so the **origin guard stays on** here. Only the content-type guard is lifted,
 * because file uploads carry the file's own type and PROPFIND carries XML.
 *
 * Everything else under `/user/*` is JSON and keeps every guard, including the credential and replication subpaths of
 * `/user/volumes/:owner/:volume/*` (JSON the SPA sends as `application/json`).
 */

/**
 * The ceiling for a file body on either plane: Durable-DAV's per-volume device size (5 GiB), above which a backend
 * refuses the write anyway. Every other path is capped at 1 MiB. The router does not parse these bodies; it forwards them.
 */
const DAV_MAX_BODY_BYTES = 5 * 1024 * 1024 * 1024;

/**
 * `/user/volumes/:owner/:volume/files` and everything under it. Anchored and as narrow as the backend's own file plane,
 * so a path such as `/user/volumes/a/b/credentials` keeps the content-type guard.
 */
const BROWSER_FILES_PLANE: RegExp = /^\/user\/volumes\/[^/]+\/[^/]+\/files(?:\/.*)?$/;

/**
 * Whether a path is on the WebDAV protocol plane: two or more segments, the first not the `/user` namespace.
 *
 * Compared exactly, not case-folded: Hono routes are case-sensitive, so `/User/a/b` is routed to the protocol plane with
 * owner `User`, and the guards must classify it the way the router does.
 */
function isDavPlanePath(pathname: string): boolean {
  const segments = pathname.split('/').filter((segment) => segment !== '');
  return segments.length >= 2 && segments[0] !== 'user';
}

/**
 * Whether a path is a DAV body plane (protocol or browser files): where the large ceiling applies.
 */
function isDavBodyPath(pathname: string): boolean {
  return isDavPlanePath(pathname) || BROWSER_FILES_PLANE.test(pathname);
}

/**
 * The `DAV:error` document (RFC 4918 section 16) the kit answers with on the protocol plane, so a WebDAV client that
 * parses it sees a 405, a 413 or a 429 in its own dialect instead of the SPA's JSON envelope. The message is the kit's
 * already-exposable one, escaped. An error relayed from a backend never passes through here: it is the backend's response.
 */
function davErrorBody(message: string): string {
  return `<?xml version="1.0" encoding="utf-8"?><D:error xmlns:D="DAV:"><D:responsedescription>${escapeXml(message)}</D:responsedescription></D:error>`;
}

/**
The kit `errors.shapes` rule for the protocol plane.
*/
const DAV_ERROR_SHAPE = {
  match: isDavPlanePath,
  toBody: (error: { message: string }): ReturnType<typeof errorDocument> => errorDocument(davErrorBody(error.message), 'application/xml'),
};

export { BROWSER_FILES_PLANE, DAV_ERROR_SHAPE, DAV_MAX_BODY_BYTES, davErrorBody, isDavBodyPath, isDavPlanePath };
