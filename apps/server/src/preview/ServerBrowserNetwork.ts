// @effect-diagnostics globalDate:off globalTimers:off - Playwright callbacks run outside the Effect runtime.
import type {
  PreviewAutomationNetworkBody,
  PreviewAutomationNetworkEntry,
  PreviewAutomationNetworkInput,
  PreviewAutomationNetworkRequest,
  PreviewAutomationNetworkResult,
} from "@t3tools/contracts";
import type { Request, Response } from "playwright-core";

import { ServerBrowserOperationError, withoutDataPayload } from "./ServerBrowserPage.ts";

const NETWORK_LOG_LIMIT = 500;
export const NETWORK_BODY_TEXT_LIMIT = 64 * 1024;
/** Bodies a list may carry in all; one request read by id gets its own. */
export const NETWORK_LIST_BODY_BUDGET = 256 * 1024;
const DEFAULT_LIST_LIMIT = 20;
const HEADERS_WAIT_MS = 1_000;
const BODY_WAIT_MS = 3_000;
const REDACTED = "[redacted]";

export type NetworkRequest = Pick<
  Request,
  | "url"
  | "method"
  | "resourceType"
  | "headers"
  | "allHeaders"
  | "postDataBuffer"
  | "failure"
  | "sizes"
>;
export type NetworkResponse = Pick<
  Response,
  "status" | "statusText" | "headers" | "allHeaders" | "body"
> & { request(): NetworkRequest };

export type NetworkQuery = Omit<PreviewAutomationNetworkInput, "tabId">;

interface NetworkRecord {
  readonly id: number;
  readonly request: NetworkRequest;
  readonly url: string;
  readonly method: string;
  readonly resourceType: string;
  readonly startedAt: number;
  readonly requestHeaders: Record<string, string>;
  response: {
    readonly handle: NetworkResponse;
    readonly status: number;
    readonly statusText: string;
    readonly headers: Record<string, string>;
    readonly at: number;
  } | null;
  finishedAt: number | null;
  errorText: string | undefined;
}

// Segments such as `auth` match whole words, so `www-authenticate` and CORS headers stay readable.
const SENSITIVE_HEADER =
  /(^|-)(auth|authorization)(-|$)|cookie|token|secret|passw|api-?key|session|credential|signature/;

const isSensitiveHeader = (name: string) => {
  const lower = name.toLowerCase();
  return (
    !lower.startsWith(":") && !lower.startsWith("access-control-") && SENSITIVE_HEADER.test(lower)
  );
};

const redactHeaders = (headers: Record<string, string>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      name,
      isSensitiveHeader(name) ? REDACTED : value,
    ]),
  );

const TEXT_MIME =
  /^text\/|[/+](json|xml|javascript|ecmascript|x-www-form-urlencoded|graphql|yaml|csv|html|x-ndjson)\b/i;
const BINARY_MIME =
  /^(image|audio|video|font)\/|^application\/(octet-stream|pdf|zip|gzip|wasm|x-protobuf|protobuf)\b/i;
const decoder = new TextDecoder();

const looksBinary = (bytes: Uint8Array) => {
  const sample = bytes.subarray(0, 1024);
  if (sample.includes(0)) return true;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(sample, { stream: true });
    return false;
  } catch {
    return true;
  }
};

const bodyOf = (bytes: Uint8Array, mimeType: string | undefined) => {
  const sizeBytes = bytes.byteLength;
  const text = mimeType !== undefined && TEXT_MIME.test(mimeType);
  if (!text && ((mimeType !== undefined && BINARY_MIME.test(mimeType)) || looksBinary(bytes))) {
    return { sizeBytes, binary: true } satisfies PreviewAutomationNetworkBody;
  }
  if (sizeBytes <= NETWORK_BODY_TEXT_LIMIT) {
    return { text: decoder.decode(bytes), sizeBytes } satisfies PreviewAutomationNetworkBody;
  }
  // A cut through a multi-byte character decodes to U+FFFD.
  return {
    text: decoder.decode(bytes.subarray(0, NETWORK_BODY_TEXT_LIMIT)).replace(/�$/, ""),
    sizeBytes,
    truncated: true,
  } satisfies PreviewAutomationNetworkBody;
};

const mimeTypeOf = (headers: Record<string, string> | undefined) =>
  headers?.["content-type"]?.split(";")[0]?.trim().toLowerCase() || undefined;

/** Settles to undefined on a rejection, a throw, or no answer in time. */
const settle = <A>(read: () => Promise<A>, ms: number): Promise<A | undefined> => {
  if (ms <= 0) return Promise.resolve(undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    Promise.resolve()
      .then(read)
      .catch(() => undefined),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(resolve, ms, undefined);
    }),
  ]).finally(() => clearTimeout(timer));
};

/**
 * A tab's requests from its creation, iframes included, newest last. Bodies stay in the browser
 * until read, so one may be gone by then, as after a navigation.
 */
export class NetworkLog {
  private readonly records: Array<NetworkRecord> = [];
  private readonly byRequest = new WeakMap<object, NetworkRecord>();
  private nextId = 1;
  private dropped = 0;

  private readonly limit: number;
  private readonly now: () => number;

  constructor(limit = NETWORK_LOG_LIMIT, now: () => number = Date.now) {
    this.limit = limit;
    this.now = now;
  }

  request(request: NetworkRequest): NetworkRecord {
    const known = this.byRequest.get(request);
    if (known) return known;
    const record: NetworkRecord = {
      id: this.nextId++,
      request,
      url: withoutDataPayload(request.url()),
      method: request.method(),
      resourceType: request.resourceType(),
      startedAt: this.now(),
      requestHeaders: request.headers(),
      response: null,
      finishedAt: null,
      errorText: undefined,
    };
    this.byRequest.set(request, record);
    this.records.push(record);
    if (this.records.length > this.limit) {
      this.dropped += this.records.length - this.limit;
      this.records.splice(0, this.records.length - this.limit);
    }
    return record;
  }

  response(response: NetworkResponse) {
    const record = this.request(response.request());
    record.response = {
      handle: response,
      status: response.status(),
      statusText: response.statusText(),
      headers: response.headers(),
      at: this.now(),
    };
  }

  finished(request: NetworkRequest) {
    this.request(request).finishedAt = this.now();
  }

  failed(request: NetworkRequest) {
    const record = this.request(request);
    record.errorText = request.failure()?.errorText ?? "";
    record.finishedAt = this.now();
  }

  /** The settled requests `preview_snapshot` summarizes. */
  summary(limit: number): Array<PreviewAutomationNetworkEntry> {
    return this.records
      .filter((record) => record.response !== null || record.errorText !== undefined)
      .slice(-limit)
      .map((record) => ({
        url: record.url,
        method: record.method,
        status: record.response?.status ?? null,
        failed: record.errorText !== undefined,
        ...(record.errorText === undefined ? {} : { errorText: record.errorText }),
        timestamp: new Date(
          record.response?.at ?? record.finishedAt ?? record.startedAt,
        ).toISOString(),
      }));
  }

  /** `withholdSecrets` redacts headers and drops bodies, whatever the agent asked for. */
  async query(
    requested: NetworkQuery,
    remainingMs: () => number,
    withholdSecrets = false,
  ): Promise<Omit<PreviewAutomationNetworkResult, "tabId">> {
    const input = withholdSecrets
      ? { ...requested, includeSensitiveHeaders: false, includeBodies: false }
      : requested;
    const withheld = withholdSecrets ? { secretsWithheld: true as const } : {};
    if (input.requestId !== undefined) {
      const record = this.records.find((candidate) => candidate.id === input.requestId);
      if (!record) {
        throw new ServerBrowserOperationError({
          tag: "PreviewAutomationExecutionError",
          message: `Request ${input.requestId} is not in this tab's network log, which keeps the latest ${this.limit} requests.`,
        });
      }
      const entry = await this.describe(record, input, remainingMs);
      const bodies = withholdSecrets ? {} : await this.bodies(record, remainingMs);
      return {
        entries: [{ ...entry, ...bodies }],
        totalMatched: 1,
        droppedEntries: this.dropped,
        ...withheld,
      };
    }
    const matched = this.records.filter(this.matcher(input)).reverse();
    const page = matched.slice(0, input.limit ?? DEFAULT_LIST_LIMIT);
    const entries = await Promise.all(
      page.map((record) => this.describe(record, input, remainingMs)),
    );
    let bodiesOmitted = 0;
    if (input.includeBodies === true) {
      let budget = NETWORK_LIST_BODY_BUDGET;
      // Sequential, newest first, so the budget goes to the requests the agent most likely wants.
      for (const [index, record] of page.entries()) {
        if (budget <= 0) {
          bodiesOmitted += 1;
          continue;
        }
        const bodies = await this.bodies(record, remainingMs);
        budget -=
          (bodies.requestBody?.text?.length ?? 0) + (bodies.responseBody?.text?.length ?? 0);
        entries[index] = { ...entries[index]!, ...bodies };
      }
    }
    return {
      entries,
      totalMatched: matched.length,
      droppedEntries: this.dropped,
      ...(bodiesOmitted > 0 ? { bodiesOmitted } : {}),
      ...withheld,
    };
  }

  private matcher(input: NetworkQuery) {
    const method = input.method?.toUpperCase();
    const resourceTypes = input.resourceTypes ? new Set<string>(input.resourceTypes) : undefined;
    const startedAfter = input.sinceMs === undefined ? undefined : this.now() - input.sinceMs;
    const filtersStatus =
      input.status !== undefined || input.minStatus !== undefined || input.maxStatus !== undefined;
    return (record: NetworkRecord) => {
      const status = record.response?.status;
      if (input.urlIncludes !== undefined && !record.url.includes(input.urlIncludes)) return false;
      if (method !== undefined && record.method.toUpperCase() !== method) return false;
      if (resourceTypes && !resourceTypes.has(record.resourceType)) return false;
      if (input.failedOnly === true && record.errorText === undefined) return false;
      if (input.sinceRequestId !== undefined && record.id <= input.sinceRequestId) return false;
      if (startedAfter !== undefined && record.startedAt < startedAfter) return false;
      if (filtersStatus) {
        if (status === undefined) return false;
        if (input.status !== undefined && status !== input.status) return false;
        if (input.minStatus !== undefined && status < input.minStatus) return false;
        if (input.maxStatus !== undefined && status > input.maxStatus) return false;
      }
      return true;
    };
  }

  private async describe(
    record: NetworkRecord,
    input: NetworkQuery,
    remainingMs: () => number,
  ): Promise<PreviewAutomationNetworkRequest> {
    const wait = () => Math.min(HEADERS_WAIT_MS, remainingMs());
    const { response } = record;
    // `headers()` leaves out cookies and other security headers; `allHeaders()` waits for them.
    const [requestHeaders, responseHeaders, sizes] = await Promise.all([
      settle(() => record.request.allHeaders(), wait()),
      response ? settle(() => response.handle.allHeaders(), wait()) : undefined,
      record.finishedAt !== null && record.errorText === undefined
        ? settle(() => record.request.sizes(), wait())
        : undefined,
    ]);
    const shown = (headers: Record<string, string>) =>
      input.includeSensitiveHeaders === true ? headers : redactHeaders(headers);
    const mimeType = mimeTypeOf(response?.headers);
    return {
      id: record.id,
      url: record.url,
      method: record.method,
      resourceType: record.resourceType,
      status: response?.status ?? null,
      ...(response ? { statusText: response.statusText } : {}),
      ...(response === null && record.errorText === undefined ? { pending: true } : {}),
      failed: record.errorText !== undefined,
      ...(record.errorText === undefined ? {} : { errorText: record.errorText }),
      ...(mimeType === undefined ? {} : { mimeType }),
      startedAt: new Date(record.startedAt).toISOString(),
      ...(record.finishedAt === null ? {} : { durationMs: record.finishedAt - record.startedAt }),
      requestHeaders: shown(requestHeaders ?? record.requestHeaders),
      ...(response ? { responseHeaders: shown(responseHeaders ?? response.headers) } : {}),
      ...(sizes
        ? {
            sizes: {
              requestHeadersBytes: sizes.requestHeadersSize,
              requestBodyBytes: sizes.requestBodySize,
              responseHeadersBytes: sizes.responseHeadersSize,
              responseBodyBytes: sizes.responseBodySize,
            },
          }
        : {}),
    };
  }

  private async bodies(
    record: NetworkRecord,
    remainingMs: () => number,
  ): Promise<
    Pick<PreviewAutomationNetworkRequest, "requestBody" | "responseBody" | "bodyUnavailable">
  > {
    const posted = record.request.postDataBuffer();
    const requestBody = posted ? bodyOf(posted, mimeTypeOf(record.requestHeaders)) : undefined;
    const { response } = record;
    if (!response) return requestBody ? { requestBody } : {};
    // A redirect has no body, an evicted one throws, and a streaming one never settles.
    const bytes = await settle(() => response.handle.body(), Math.min(BODY_WAIT_MS, remainingMs()));
    return {
      ...(requestBody ? { requestBody } : {}),
      ...(bytes === undefined
        ? { bodyUnavailable: true }
        : { responseBody: bodyOf(bytes, mimeTypeOf(response.headers)) }),
    };
  }
}
