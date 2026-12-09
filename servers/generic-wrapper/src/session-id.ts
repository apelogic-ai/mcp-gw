import { createHmac, hkdfSync, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

/**
 * MCP session ids that prove who they were issued to.
 *
 * An id is `<uuid>.<mac>`, where the mac is an HMAC-SHA256 over the scheme version, the wrapper's
 * name, the caller's principal and the uuid. A wrapper process that does not hold a session, as
 * after a restart, can therefore check that this wrapper issued the id to this caller before it
 * resumes the session, and still refuses an id a caller made up, another caller's id, another
 * wrapper's id, and an id from a version that did not sign them.
 *
 * The key is derived (HKDF) from a secret the wrapper already has and that survives a restart, so
 * it never equals that secret; changing the secret ends resumption of ids issued under the old
 * one. Without such a secret the key is random for the life of the process: ids verify in that
 * process only, so nothing is resumed after a restart.
 */
export interface SessionIds {
  /** A new session id for this caller. */
  issue(principalKey: string): string;
  /** Whether this wrapper issued the id to this caller. Never throws. */
  verify(sessionId: string, principalKey: string): boolean;
}

/** Changing the scheme means a new version here; ids of other versions then stop verifying. */
const SCHEME = "v1";
const KEY_LABEL = `mcp-gw generic-wrapper session-id ${SCHEME}`;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
/** 43 base64url characters are the 32 bytes of the mac. */
const SESSION_ID = new RegExp(`^(${UUID})\\.([A-Za-z0-9_-]{43})$`);

export function createSessionIds(options: { wrapper: string; secret?: string }): SessionIds {
  const key =
    options.secret === undefined || options.secret === ""
      ? randomBytes(32)
      : Buffer.from(hkdfSync("sha256", options.secret, Buffer.alloc(0), KEY_LABEL, 32));
  const mac = (uuid: string, principalKey: string): Buffer => {
    const hmac = createHmac("sha256", key);
    // Each part is preceded by its length, so no choice of names can make two inputs equal.
    for (const part of [SCHEME, options.wrapper, principalKey, uuid]) {
      const bytes = Buffer.from(part, "utf8");
      const length = Buffer.alloc(4);
      length.writeUInt32BE(bytes.length);
      hmac.update(length).update(bytes);
    }
    return hmac.digest();
  };
  return {
    issue(principalKey) {
      const uuid = randomUUID();
      return `${uuid}.${mac(uuid, principalKey).toString("base64url")}`;
    },
    verify(sessionId, principalKey) {
      const match = SESSION_ID.exec(sessionId);
      if (!match) return false;
      // Compared as text, in constant time: exactly one spelling of an id verifies. (Decoding first
      // would also accept the few other final characters that decode to the same bytes.)
      const presented = Buffer.from(match[2] ?? "", "ascii");
      const expected = Buffer.from(
        mac(match[1] ?? "", principalKey).toString("base64url"),
        "ascii",
      );
      return presented.length === expected.length && timingSafeEqual(presented, expected);
    },
  };
}
