// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Plain file IO for the Playwright callbacks, which run outside the Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { BrowserContext } from "playwright-core";

export type PrivateStorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

/** A private session the server never came back for is deleted unread after this long. */
export const PRIVATE_SESSION_MAX_AGE_MS = 24 * 60 * 60_000;

const cookieKey = (cookie: PrivateStorageState["cookies"][number]) =>
  JSON.stringify([cookie.name, cookie.domain, cookie.path]);

/** One thread's private tabs come back as one session, the later state winning per cookie and key. */
export const mergeStorageStates = (
  states: ReadonlyArray<PrivateStorageState>,
): PrivateStorageState => {
  const cookies = new Map<string, PrivateStorageState["cookies"][number]>();
  const origins = new Map<string, Map<string, string>>();
  for (const state of states) {
    for (const cookie of state.cookies) cookies.set(cookieKey(cookie), cookie);
    for (const { origin, localStorage } of state.origins) {
      const items = origins.get(origin) ?? new Map<string, string>();
      for (const { name, value } of localStorage) items.set(name, value);
      origins.set(origin, items);
    }
  }
  return {
    cookies: [...cookies.values()],
    origins: [...origins].map(([origin, items]) => ({
      origin,
      localStorage: [...items].map(([name, value]) => ({ name, value })),
    })),
  };
};

const isStorageState = (value: unknown): value is PrivateStorageState =>
  typeof value === "object" &&
  value !== null &&
  Array.isArray((value as PrivateStorageState).cookies) &&
  Array.isArray((value as PrivateStorageState).origins);

/**
 * Keeps each thread's private (incognito) browser session on disk while its tabs are open, so a
 * server restart does not log them out. Closing the thread's last private tab deletes it.
 */
export class PrivateSessions {
  private readonly directory: string;
  private readonly maxAgeMs: number;
  private readonly written = new Map<string, string>();
  /** Local storage last read or written per thread, kept by saves that read only cookies. */
  private readonly origins = new Map<string, PrivateStorageState["origins"]>();

  constructor(directory: string, maxAgeMs = PRIVATE_SESSION_MAX_AGE_MS) {
    this.directory = directory;
    this.maxAgeMs = maxAgeMs;
  }

  private file(threadId: string) {
    const encoded = encodeURIComponent(threadId).replaceAll(".", "%2E");
    return NodePath.join(this.directory, `${encoded}.json`);
  }

  async load(threadId: string): Promise<PrivateStorageState | undefined> {
    const file = this.file(threadId);
    const stat = await NodeFSP.stat(file).catch(() => undefined);
    if (!stat) return undefined;
    if (Date.now() - stat.mtimeMs > this.maxAgeMs) {
      await this.discard(threadId);
      return undefined;
    }
    const parsed = await NodeFSP.readFile(file, "utf8")
      .then((text): unknown => JSON.parse(text))
      .catch(() => undefined);
    if (!isStorageState(parsed)) return undefined;
    this.origins.set(threadId, parsed.origins);
    return parsed;
  }

  /** Cookies alone keep the logins; the thread's last known local storage is kept with them. */
  saveCookies(threadId: string, cookies: PrivateStorageState["cookies"]) {
    return this.save(threadId, { cookies, origins: this.origins.get(threadId) ?? [] });
  }

  /** Writes only when the state changed since this server last wrote it. */
  async save(threadId: string, state: PrivateStorageState) {
    this.origins.set(threadId, state.origins);
    const contents = JSON.stringify(state);
    if (this.written.get(threadId) === contents) return;
    await NodeFSP.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const file = this.file(threadId);
    const temporary = `${file}.${NodeCrypto.randomUUID()}.tmp`;
    try {
      await NodeFSP.writeFile(temporary, contents, { mode: 0o600 });
      await NodeFSP.rename(temporary, file);
    } finally {
      await NodeFSP.rm(temporary, { force: true });
    }
    this.written.set(threadId, contents);
  }

  async discard(threadId: string) {
    this.written.delete(threadId);
    this.origins.delete(threadId);
    await NodeFSP.rm(this.file(threadId), { force: true });
  }

  /** Deletes sessions older than the limit, such as those of threads that never reopened a tab. */
  async prune() {
    const names = await NodeFSP.readdir(this.directory).catch(() => []);
    await Promise.all(
      names.map(async (name) => {
        const file = NodePath.join(this.directory, name);
        const stat = await NodeFSP.stat(file).catch(() => undefined);
        if (stat && Date.now() - stat.mtimeMs > this.maxAgeMs) {
          await NodeFSP.rm(file, { force: true });
        }
      }),
    );
  }
}
