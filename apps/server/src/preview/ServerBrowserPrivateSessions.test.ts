// @effect-diagnostics nodeBuiltinImport:off - Checks the files a real server writes.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  mergeStorageStates,
  PrivateSessions,
  type PrivateStorageState,
} from "./ServerBrowserPrivateSessions.ts";

const cookie = (name: string, value: string, domain = ".example.com") => ({
  name,
  value,
  domain,
  path: "/",
  expires: -1,
  httpOnly: true,
  secure: true,
  sameSite: "Lax" as const,
});

const state = (
  cookies: PrivateStorageState["cookies"],
  origins: PrivateStorageState["origins"] = [],
): PrivateStorageState => ({ cookies, origins });

describe("PrivateSessions", () => {
  let directory: string;

  beforeEach(async () => {
    directory = NodePath.join(
      await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-private-")),
      "private-sessions",
    );
  });

  afterEach(async () => {
    await NodeFSP.rm(NodePath.dirname(directory), { recursive: true, force: true });
  });

  it("brings a thread's session back after a restart, readable only by its owner", async () => {
    const saved = state(
      [cookie("sessionid", "abc")],
      [{ origin: "https://example.com", localStorage: [{ name: "k", value: "v" }] }],
    );
    await new PrivateSessions(directory).save("thread-1", saved);

    const restarted = new PrivateSessions(directory);
    expect(await restarted.load("thread-1")).toEqual(saved);
    expect(await restarted.load("thread-2")).toBeUndefined();
    const file = NodePath.join(directory, "thread-1.json");
    expect((await NodeFSP.stat(file)).mode & 0o777).toBe(0o600);
    expect((await NodeFSP.stat(directory)).mode & 0o777).toBe(0o700);
  });

  it("keeps the last known local storage when only cookies are saved", async () => {
    const sessions = new PrivateSessions(directory);
    const origins = [{ origin: "https://example.com", localStorage: [{ name: "k", value: "v" }] }];
    await sessions.save("thread-1", state([cookie("a", "1")], origins));
    await sessions.saveCookies("thread-1", [cookie("a", "2")]);

    expect(await new PrivateSessions(directory).load("thread-1")).toEqual(
      state([cookie("a", "2")], origins),
    );
  });

  it("forgets a session once its tabs close", async () => {
    const sessions = new PrivateSessions(directory);
    await sessions.save("thread-1", state([cookie("a", "1")]));
    await sessions.discard("thread-1");

    expect(await sessions.load("thread-1")).toBeUndefined();
    expect(await NodeFSP.readdir(directory)).toEqual([]);
  });

  it("deletes sessions nobody came back for within the age limit", async () => {
    const sessions = new PrivateSessions(directory, 60_000);
    await sessions.save("stale", state([cookie("a", "1")]));
    await sessions.save("fresh", state([cookie("b", "2")]));
    await NodeFSP.utimes(NodePath.join(directory, "stale.json"), 0, 0);

    await sessions.prune();
    expect(await NodeFSP.readdir(directory)).toEqual(["fresh.json"]);
    await NodeFSP.utimes(NodePath.join(directory, "fresh.json"), 0, 0);
    expect(await sessions.load("fresh")).toBeUndefined();
    expect(await NodeFSP.readdir(directory)).toEqual([]);
  });

  it("ignores a file that is not a saved session", async () => {
    await NodeFSP.mkdir(directory, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(directory, "thread-1.json"), "{not json");

    expect(await new PrivateSessions(directory).load("thread-1")).toBeUndefined();
  });

  it("merges a thread's private tabs into one session, later tabs winning", () => {
    expect(
      mergeStorageStates([
        state(
          [cookie("a", "1"), cookie("b", "1")],
          [{ origin: "https://x.test", localStorage: [{ name: "k", value: "1" }] }],
        ),
        state(
          [cookie("a", "2"), cookie("a", "3", ".other.test")],
          [{ origin: "https://x.test", localStorage: [{ name: "k", value: "2" }] }],
        ),
      ]),
    ).toEqual(
      state(
        [cookie("a", "2"), cookie("b", "1"), cookie("a", "3", ".other.test")],
        [{ origin: "https://x.test", localStorage: [{ name: "k", value: "2" }] }],
      ),
    );
  });
});
