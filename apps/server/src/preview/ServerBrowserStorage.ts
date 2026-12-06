// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Playwright callbacks run outside the Effect runtime.
import {
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  type PreviewAutomationCaptureInput,
  type PreviewAutomationStorageInput,
  type PreviewAutomationStorageResult,
} from "@t3tools/contracts";
import { constVoid } from "effect/Function";
import * as Schema from "effect/Schema";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { CDPSession, Frame, Page } from "playwright-core";

import { ServerBrowserOperationError } from "./ServerBrowserPage.ts";

const CAPTURE_MAX_BYTES = PROVIDER_SEND_TURN_MAX_FILE_BYTES;
const STORAGE_STATE_MAX_BYTES = 20 * 1024 * 1024;
const MAX_LISTED_ORIGINS = 50;
const PDF_READ_CHUNK_BYTES = 1024 * 1024;
const PAPER_INCHES = {
  A4: { paperWidth: 8.27, paperHeight: 11.69 },
  Letter: { paperWidth: 8.5, paperHeight: 11 },
} as const;
// Storage kinds an origin keeps beyond cookies; sessionStorage belongs to tabs, not origins.
const ORIGIN_STORAGE_TYPES =
  "local_storage,indexeddb,websql,cache_storage,service_workers,file_systems";

/** Playwright's storage state format, so a saved login also works in Playwright tests. */
const StorageState = Schema.Struct({
  cookies: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      value: Schema.String,
      domain: Schema.String.check(Schema.isNonEmpty()),
      path: Schema.String,
      expires: Schema.Finite,
      httpOnly: Schema.Boolean,
      secure: Schema.Boolean,
      sameSite: Schema.Literals(["Strict", "Lax", "None"]),
      partitionKey: Schema.optional(Schema.String),
    }),
  ),
  origins: Schema.Array(
    Schema.Struct({
      origin: Schema.String,
      localStorage: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
    }),
  ),
});
type StorageState = typeof StorageState.Type;
type StorageCookie = StorageState["cookies"][number];
const isStorageState = Schema.is(StorageState);

interface PageStorage {
  readonly length: number;
  key(index: number): string | null;
  getItem(name: string): string | null;
  setItem(name: string, value: string): void;
  clear(): void;
}
type StorageWindow = { readonly localStorage: PageStorage; readonly sessionStorage: PageStorage };
type StorageItems = StorageState["origins"][number]["localStorage"];

const operationFailed = (message: string) =>
  new ServerBrowserOperationError({ tag: "PreviewAutomationExecutionError", message });

const originOf = (url: string) => {
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
};

const normalizeOrigins = (origins: ReadonlyArray<string> | undefined) =>
  origins === undefined
    ? undefined
    : [...new Set(origins.flatMap((origin) => originOf(origin) ?? []))];

/** Origins open in the tab, each with one frame that can read and write its storage. */
const openOrigins = (page: Page) => {
  const frames = new Map<string, Frame>();
  for (const frame of page.frames()) {
    const origin = frame.isDetached() ? undefined : originOf(frame.url());
    if (origin !== undefined && !frames.has(origin)) frames.set(origin, frame);
  }
  return frames;
};

const cookieSite = (domain: string) => domain.replace(/^\./, "").toLowerCase();

/** Whether the browser sends the cookie to the origin, ignoring its path. */
const cookieMatchesOrigin = (cookie: { readonly domain: string }, origin: string) => {
  const host = new URL(origin).hostname.toLowerCase();
  const site = cookieSite(cookie.domain);
  return host === site || (cookie.domain.startsWith(".") && host.endsWith(`.${site}`));
};

const readLocalStorage = (frame: Frame): Promise<StorageItems> =>
  frame.evaluate(() => {
    const { localStorage } = globalThis as unknown as StorageWindow;
    const items: Array<{ name: string; value: string }> = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const name = localStorage.key(index);
      if (name !== null) items.push({ name, value: localStorage.getItem(name) ?? "" });
    }
    return items;
  });

const writeLocalStorage = (frame: Frame, items: StorageItems) =>
  frame.evaluate((entries) => {
    const { localStorage } = globalThis as unknown as StorageWindow;
    for (const { name, value } of entries) localStorage.setItem(name, value);
  }, items);

const clearTabStorage = (frame: Frame) =>
  frame.evaluate(() => {
    const { localStorage, sessionStorage } = globalThis as unknown as StorageWindow;
    const count = localStorage.length;
    localStorage.clear();
    sessionStorage.clear();
    return count;
  });

const MAX_SITE_SLUG_LENGTH = 40;

const siteSlug = (pageUrl: string) => {
  try {
    const slug = new URL(pageUrl).hostname
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, MAX_SITE_SLUG_LENGTH)
      .replace(/-+$/g, "");
    return slug || "site";
  } catch {
    return "site";
  }
};

/** A new file name in `directory` for an artifact of the page at `pageUrl`. */
export const artifactPath = (
  directory: string,
  kind: "storage" | "capture",
  pageUrl: string,
  extension: string,
) =>
  NodePath.join(
    directory,
    `browser-${kind}-${siteSlug(pageUrl)}-${Date.now().toString(36)}-${NodeCrypto.randomUUID().slice(0, 8)}.${extension}`,
  );

const requireAbsolute = (path: string) => {
  if (!NodePath.isAbsolute(path)) throw operationFailed("Use an absolute file path.");
  return path;
};

// Staged then renamed, so an existing file at the path takes the new mode and is never half written.
const writeFileAtomically = async (path: string, data: string | Uint8Array, mode: number) => {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
  const staged = `${path}.${NodeCrypto.randomUUID().slice(0, 8)}.partial`;
  try {
    await NodeFSP.writeFile(staged, data, { mode, flag: "wx" });
    await NodeFSP.rename(staged, path);
  } finally {
    await NodeFSP.rm(staged, { force: true }).catch(constVoid);
  }
};

const listed = (origins: PreviewAutomationStorageResult["origins"]) =>
  origins.length > MAX_LISTED_ORIGINS
    ? {
        origins: origins.slice(0, MAX_LISTED_ORIGINS),
        originsOmitted: origins.length - MAX_LISTED_ORIGINS,
      }
    : { origins };

/** Writes cookies and the localStorage of open origins to a 0600 file; values never reach the result. */
export const exportStorage = async (
  page: Page,
  input: Pick<PreviewAutomationStorageInput, "origins">,
  path: string,
) => {
  requireAbsolute(path);
  const origins = normalizeOrigins(input.origins);
  const cookies = (await page.context().cookies()).filter(
    (cookie) =>
      origins === undefined || origins.some((origin) => cookieMatchesOrigin(cookie, origin)),
  );
  const open = openOrigins(page);
  const saved: Array<StorageState["origins"][number]> = [];
  const reported: Array<PreviewAutomationStorageResult["origins"][number]> = [];
  for (const origin of origins ?? [originOf(page.url())].flatMap((origin) => origin ?? [])) {
    const frame = open.get(origin);
    if (!frame) {
      reported.push({ origin, skipped: "notOpenInTab" });
      continue;
    }
    const localStorage = await readLocalStorage(frame);
    saved.push({ origin, localStorage });
    reported.push({ origin, localStorageCount: localStorage.length });
  }
  const state: StorageState = { cookies, origins: saved };
  await writeFileAtomically(path, `${JSON.stringify(state, null, 2)}\n`, 0o600);
  return { path, cookieCount: cookies.length, ...listed(reported) };
};

const readStorageState = async (path: string): Promise<StorageState> => {
  requireAbsolute(path);
  const { size } = await NodeFSP.stat(path);
  if (size > STORAGE_STATE_MAX_BYTES)
    throw operationFailed("The storage file is larger than 20 MiB.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(await NodeFSP.readFile(path, "utf8"));
  } catch {
    // JSON.parse quotes the text around a syntax error, which may be a cookie value.
    throw operationFailed("The storage file is not valid JSON.");
  }
  if (!isStorageState(parsed))
    throw operationFailed(
      "The storage file is not a Playwright storage state: it needs `cookies` (name, value, domain, path, expires, httpOnly, secure, sameSite) and `origins` (origin, localStorage of name and value).",
    );
  return parsed;
};

/** Adds the file's cookies to the tab's profile and restores localStorage in origins open in the tab. */
export const importStorage = async (
  page: Page,
  input: Pick<PreviewAutomationStorageInput, "origins">,
  path: string,
) => {
  const state = await readStorageState(path);
  const origins = normalizeOrigins(input.origins);
  const wanted = (origin: string) => origins === undefined || origins.includes(origin);
  const cookies = state.cookies.filter(
    (cookie) =>
      origins === undefined || origins.some((origin) => cookieMatchesOrigin(cookie, origin)),
  );
  if (cookies.length > 0) {
    try {
      await page.context().addCookies(cookies.map(toPlaywrightCookie));
    } catch (cause) {
      const reason = cause instanceof Error ? (cause.message.split("\n")[0] ?? "") : "";
      throw operationFailed(`The browser rejected the storage file's cookies. ${reason}`.trim());
    }
  }
  const open = openOrigins(page);
  const reported: Array<PreviewAutomationStorageResult["origins"][number]> = [];
  for (const entry of state.origins) {
    const origin = originOf(entry.origin);
    if (origin === undefined || !wanted(origin)) continue;
    const frame = open.get(origin);
    if (frame) await writeLocalStorage(frame, entry.localStorage);
    reported.push({
      origin,
      localStorageCount: entry.localStorage.length,
      ...(frame ? {} : { skipped: "notOpenInTab" as const }),
    });
  }
  return { path, cookieCount: cookies.length, ...listed(reported) };
};

const toPlaywrightCookie = (cookie: StorageCookie) => ({
  name: cookie.name,
  value: cookie.value,
  domain: cookie.domain,
  path: cookie.path,
  expires: cookie.expires,
  httpOnly: cookie.httpOnly,
  secure: cookie.secure,
  sameSite: cookie.sameSite,
  ...(cookie.partitionKey === undefined ? {} : { partitionKey: cookie.partitionKey }),
});

/**
 * Clears cookies and origin storage in the tab's profile. Without origins it clears every cookie,
 * and the storage of each cookie's site and each origin open in the tab.
 */
export const clearStorage = async (
  page: Page,
  cdp: CDPSession,
  input: Pick<PreviewAutomationStorageInput, "origins">,
) => {
  const context = page.context();
  const origins = normalizeOrigins(input.origins);
  const cookies = await context.cookies();
  const open = openOrigins(page);
  let cookieCount: number;
  let cleared: ReadonlyArray<string>;
  if (origins === undefined) {
    cookieCount = cookies.length;
    await context.clearCookies();
    cleared = [
      ...new Set([
        ...open.keys(),
        ...cookies.flatMap((cookie) => originOf(`https://${cookieSite(cookie.domain)}`) ?? []),
      ]),
    ];
  } else {
    const matching = cookies.filter((cookie) =>
      origins.some((origin) => cookieMatchesOrigin(cookie, origin)),
    );
    cookieCount = matching.length;
    // How Playwright clears a filtered set: an expired copy replaces each cookie, partition and all.
    if (matching.length > 0)
      await context.addCookies(matching.map((cookie) => ({ ...cookie, expires: 0 })));
    cleared = origins;
  }
  const reported: Array<PreviewAutomationStorageResult["origins"][number]> = [];
  for (const origin of cleared) {
    const frame = open.get(origin);
    const localStorageCount = frame ? await clearTabStorage(frame) : undefined;
    await cdp.send("Storage.clearDataForOrigin", { origin, storageTypes: ORIGIN_STORAGE_TYPES });
    reported.push({ origin, ...(localStorageCount === undefined ? {} : { localStorageCount }) });
  }
  return { cookieCount, ...listed(reported) };
};

const tooLarge = () =>
  new ServerBrowserOperationError({
    tag: "PreviewAutomationResultTooLargeError",
    message: "The capture is larger than 50 MiB.",
    detail: { maximumBytes: CAPTURE_MAX_BYTES },
  });

/** A print Chromium never finishes must not hold the capture lock past the request. */
const beforeDeadline = <A>(work: Promise<A>, deadlineMs: number): Promise<A> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new DOMException("The PDF was not ready before the request's deadline.", "TimeoutError"),
        ),
      Math.max(0, deadlineMs - performance.now()),
    );
  });
  work.catch(constVoid);
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
};

const printPdf = async (
  cdp: CDPSession,
  input: Pick<PreviewAutomationCaptureInput, "landscape" | "printBackground" | "paperFormat">,
) => {
  const { stream } = await cdp.send("Page.printToPDF", {
    landscape: input.landscape ?? false,
    printBackground: input.printBackground ?? true,
    ...PAPER_INCHES[input.paperFormat ?? "A4"],
    transferMode: "ReturnAsStream",
  });
  if (stream === undefined) throw operationFailed("The browser returned no PDF.");
  const chunks: Array<Buffer> = [];
  let size = 0;
  try {
    for (;;) {
      const { data, base64Encoded, eof } = await cdp.send("IO.read", {
        handle: stream,
        size: PDF_READ_CHUNK_BYTES,
      });
      const chunk = Buffer.from(data, base64Encoded ? "base64" : "latin1");
      size += chunk.byteLength;
      if (size > CAPTURE_MAX_BYTES) throw tooLarge();
      chunks.push(chunk);
      if (eof) break;
    }
  } finally {
    await cdp.send("IO.close", { handle: stream }).catch(constVoid);
  }
  return Buffer.concat(chunks);
};

// Chromium writes one uncompressed page object per page.
const pdfPageCount = (pdf: Buffer) =>
  pdf.toString("latin1").match(/\/Type\s*\/Page(?![A-Za-z])/g)?.length ?? 0;

/** Saves the page as a PDF, or a PNG of the whole page or its viewport, without changing it. */
export const capture = async (
  page: Page,
  cdp: CDPSession,
  input: Omit<PreviewAutomationCaptureInput, "tabId" | "path">,
  path: string,
  deadlineMs: number,
) => {
  requireAbsolute(path);
  if (input.format === "png") {
    const png = await page.screenshot({
      type: "png",
      fullPage: input.fullPage ?? true,
      caret: "initial",
      timeout: Math.max(1, Math.floor(deadlineMs - performance.now())),
    });
    if (png.byteLength > CAPTURE_MAX_BYTES) throw tooLarge();
    await writeFileAtomically(path, png, 0o644);
    return {
      path,
      mimeType: "image/png" as const,
      sizeBytes: png.byteLength,
      width: png.readUInt32BE(16),
      height: png.readUInt32BE(20),
    };
  }
  const pdf = await beforeDeadline(printPdf(cdp, input), deadlineMs);
  await writeFileAtomically(path, pdf, 0o644);
  const pages = pdfPageCount(pdf);
  return {
    path,
    mimeType: "application/pdf" as const,
    sizeBytes: pdf.byteLength,
    ...(pages > 0 ? { pages } : {}),
  };
};
