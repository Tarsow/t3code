// @effect-diagnostics nodeBuiltinImport:off - Chromium needs a real HTTP server to load from.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { chromium } from "playwright-core";
import { describe, expect, it } from "vite-plus/test";

import {
  NETWORK_BODY_TEXT_LIMIT,
  NETWORK_LIST_BODY_BUDGET,
  NetworkLog,
  type NetworkRequest,
  type NetworkResponse,
} from "./ServerBrowserNetwork.ts";

interface FakeExchange {
  readonly url?: string;
  readonly method?: string;
  readonly resourceType?: string;
  readonly requestHeaders?: Record<string, string>;
  /** What `allHeaders()` adds: the cookie and other security headers `headers()` leaves out. */
  readonly securityHeaders?: Record<string, string>;
  readonly postData?: string;
  readonly status?: number;
  readonly responseHeaders?: Record<string, string>;
  readonly body?: Uint8Array | Error;
}

const fakeRequest = (exchange: FakeExchange): NetworkRequest => {
  const headers = exchange.requestHeaders ?? {};
  return {
    url: () => exchange.url ?? "https://app.test/api",
    method: () => exchange.method ?? "GET",
    resourceType: () => exchange.resourceType ?? "fetch",
    headers: () => headers,
    allHeaders: async () => ({ ...headers, ...exchange.securityHeaders }),
    postDataBuffer: () => (exchange.postData === undefined ? null : Buffer.from(exchange.postData)),
    failure: () => ({ errorText: "net::ERR_CONNECTION_REFUSED" }),
    sizes: async () => ({
      requestBodySize: exchange.postData?.length ?? 0,
      requestHeadersSize: 100,
      responseBodySize: 20,
      responseHeadersSize: 50,
    }),
  };
};

const fakeResponse = (request: NetworkRequest, exchange: FakeExchange): NetworkResponse => {
  const headers = exchange.responseHeaders ?? { "content-type": "application/json" };
  return {
    request: () => request,
    status: () => exchange.status ?? 200,
    statusText: () => "OK",
    headers: () => headers,
    allHeaders: async () => headers,
    body: async () => {
      const body = exchange.body ?? Buffer.from('{"ok":true}');
      if (body instanceof Error) throw body;
      return Buffer.from(body);
    },
  };
};

const makeLog = (limit?: number) => {
  let now = 1_000_000;
  const log = new NetworkLog(limit, () => now);
  const complete = (exchange: FakeExchange = {}) => {
    const request = fakeRequest(exchange);
    log.request(request);
    now += 10;
    log.response(fakeResponse(request, exchange));
    log.finished(request);
    return request;
  };
  const fail = (exchange: FakeExchange = {}) => {
    const request = fakeRequest(exchange);
    log.request(request);
    now += 10;
    log.failed(request);
    return request;
  };
  return {
    log,
    complete,
    fail,
    advance: (ms: number) => {
      now += ms;
    },
  };
};

const forever = () => 10_000;

describe("NetworkLog", () => {
  it("lists the newest requests first, filtered, with the total they matched", async () => {
    const { log, complete, fail, advance } = makeLog();
    complete({ url: "https://app.test/index.html", resourceType: "document" });
    complete({ url: "https://app.test/api/items", method: "POST", status: 201 });
    complete({ url: "https://app.test/api/items/1", status: 404 });
    fail({ url: "https://cdn.test/font.woff2", resourceType: "font" });
    advance(60_000);
    complete({ url: "https://app.test/api/items/2", status: 500 });

    const all = await log.query({}, forever);
    expect(all.entries.map((entry) => entry.id)).toEqual([5, 4, 3, 2, 1]);
    expect(all.totalMatched).toBe(5);

    const limited = await log.query({ limit: 2 }, forever);
    expect(limited.entries.map((entry) => entry.id)).toEqual([5, 4]);
    expect(limited.totalMatched).toBe(5);

    const ids = async (input: Parameters<NetworkLog["query"]>[0]) =>
      (await log.query(input, forever)).entries.map((entry) => entry.id);
    expect(await ids({ urlIncludes: "/api/" })).toEqual([5, 3, 2]);
    expect(await ids({ method: "post" })).toEqual([2]);
    expect(await ids({ status: 404 })).toEqual([3]);
    expect(await ids({ minStatus: 400 })).toEqual([5, 3]);
    expect(await ids({ minStatus: 200, maxStatus: 299 })).toEqual([2, 1]);
    expect(await ids({ failedOnly: true })).toEqual([4]);
    expect(await ids({ resourceTypes: ["document", "font"] })).toEqual([4, 1]);
    expect(await ids({ sinceRequestId: 3 })).toEqual([5, 4]);
    expect(await ids({ sinceMs: 1_000 })).toEqual([5]);
  });

  it("reports a request in flight as pending and a failure with its error", async () => {
    const { log, fail } = makeLog();
    log.request(fakeRequest({ url: "https://app.test/slow" }));
    fail({ url: "https://app.test/down" });
    const [down, slow] = (await log.query({}, forever)).entries;
    expect(slow).toMatchObject({ status: null, pending: true, failed: false });
    expect(slow).not.toHaveProperty("durationMs");
    expect(down).toMatchObject({
      status: null,
      failed: true,
      errorText: "net::ERR_CONNECTION_REFUSED",
      durationMs: 10,
    });
    expect(down).not.toHaveProperty("pending");
  });

  it("keeps the latest requests and counts the ones it dropped", async () => {
    const { log, complete } = makeLog(3);
    for (let index = 0; index < 5; index += 1) complete({ url: `https://app.test/${index}` });
    const result = await log.query({}, forever);
    expect(result.entries.map((entry) => entry.url)).toEqual([
      "https://app.test/4",
      "https://app.test/3",
      "https://app.test/2",
    ]);
    expect(result.droppedEntries).toBe(2);
    await expect(log.query({ requestId: 1 }, forever)).rejects.toMatchObject({
      tag: "PreviewAutomationExecutionError",
    });
  });

  it("redacts credentials in headers unless asked to show them", async () => {
    const { log, complete } = makeLog();
    complete({
      requestHeaders: {
        authorization: "Bearer secret",
        "x-api-key": "k",
        "x-csrf-token": "t",
        accept: "application/json",
      },
      securityHeaders: { cookie: "sid=1" },
      responseHeaders: {
        "content-type": "application/json",
        "set-cookie": "sid=2",
        "www-authenticate": 'Bearer realm="api"',
        "access-control-allow-credentials": "true",
      },
    });
    const [redacted] = (await log.query({}, forever)).entries;
    expect(redacted!.requestHeaders).toEqual({
      authorization: "[redacted]",
      "x-api-key": "[redacted]",
      "x-csrf-token": "[redacted]",
      accept: "application/json",
      cookie: "[redacted]",
    });
    expect(redacted!.responseHeaders).toEqual({
      "content-type": "application/json",
      "set-cookie": "[redacted]",
      "www-authenticate": 'Bearer realm="api"',
      "access-control-allow-credentials": "true",
    });
    const [shown] = (await log.query({ includeSensitiveHeaders: true }, forever)).entries;
    expect(shown!.requestHeaders).toMatchObject({
      authorization: "Bearer secret",
      cookie: "sid=1",
    });
    expect(shown!.responseHeaders).toMatchObject({ "set-cookie": "sid=2" });
  });

  it("reads bodies on request: text, truncated, binary or gone", async () => {
    const { log, complete } = makeLog();
    complete({
      method: "POST",
      postData: '{"name":"a"}',
      requestHeaders: { "content-type": "application/json" },
    });
    complete({ body: Buffer.from("é".repeat(NETWORK_BODY_TEXT_LIMIT)) });
    complete({
      responseHeaders: { "content-type": "image/png" },
      body: Buffer.from([137, 80, 78, 71]),
    });
    complete({ responseHeaders: {}, body: Buffer.from([0, 1, 2, 3]) });
    complete({
      status: 302,
      body: new Error("Response body is unavailable for redirect responses"),
    });

    const listed = await log.query({}, forever);
    for (const entry of listed.entries) {
      expect(entry).not.toHaveProperty("responseBody");
      expect(entry).not.toHaveProperty("requestBody");
    }

    const body = async (requestId: number) => (await log.query({ requestId }, forever)).entries[0]!;
    expect(await body(1)).toMatchObject({
      requestBody: { text: '{"name":"a"}', sizeBytes: 12 },
      responseBody: { text: '{"ok":true}', sizeBytes: 11 },
    });
    const long = (await body(2)).responseBody!;
    expect(long).toMatchObject({ truncated: true, sizeBytes: NETWORK_BODY_TEXT_LIMIT * 2 });
    expect(long.text).toBe("é".repeat(NETWORK_BODY_TEXT_LIMIT / 2));
    expect((await body(3)).responseBody).toEqual({ sizeBytes: 4, binary: true });
    expect((await body(4)).responseBody).toEqual({ sizeBytes: 4, binary: true });
    const redirect = await body(5);
    expect(redirect.bodyUnavailable).toBe(true);
    expect(redirect).not.toHaveProperty("responseBody");
  });

  it("stops adding list bodies once they fill the budget", async () => {
    const { log, complete } = makeLog();
    const big = Buffer.from("x".repeat(NETWORK_BODY_TEXT_LIMIT));
    const count = NETWORK_LIST_BODY_BUDGET / NETWORK_BODY_TEXT_LIMIT + 2;
    for (let index = 0; index < count; index += 1) complete({ body: big });
    const result = await log.query({ includeBodies: true }, forever);
    const withBodies = result.entries.filter((entry) => entry.responseBody !== undefined);
    expect(withBodies).toHaveLength(count - 2);
    expect(result.entries[0]!.responseBody).toBeDefined();
    expect(result.bodiesOmitted).toBe(2);
  });

  it("gives up on a body that never arrives within the deadline", async () => {
    const { log } = makeLog();
    const request = fakeRequest({});
    log.request(request);
    log.response({ ...fakeResponse(request, {}), body: () => new Promise<Buffer>(() => {}) });
    const [entry] = (await log.query({ requestId: 1 }, () => 5)).entries;
    expect(entry!.bodyUnavailable).toBe(true);
  });

  it("summarizes settled requests for snapshots", () => {
    const { log, complete, fail } = makeLog();
    log.request(fakeRequest({ url: "https://app.test/pending" }));
    complete({ url: "data:text/plain;base64,c2VjcmV0" });
    fail({ url: "https://app.test/down" });
    expect(log.summary(10)).toEqual([
      {
        url: "data:text/plain,…",
        method: "GET",
        status: 200,
        failed: false,
        timestamp: expect.any(String),
      },
      {
        url: "https://app.test/down",
        method: "GET",
        status: null,
        failed: true,
        errorText: "net::ERR_CONNECTION_REFUSED",
        timestamp: expect.any(String),
      },
    ]);
    expect(log.summary(1)).toHaveLength(1);
  });
});

describe("NetworkLog on Chromium", () => {
  it("captures a page's requests, its iframe's included, and their bodies until it navigates", async () => {
    const server = NodeHttp.createServer((request, response) => {
      if (request.url === "/api") {
        response.writeHead(201, { "content-type": "application/json", "set-cookie": "sid=2" });
        response.end('{"saved":true}');
        return;
      }
      response.writeHead(200, { "content-type": "text/html" });
      response.end(
        request.url === "/frame"
          ? "<p>frame</p>"
          : `<iframe src="http://127.0.0.1:${port}/frame"></iframe>
            <script>
              fetch("/api", {
                method: "POST",
                headers: { "content-type": "application/json", "x-api-key": "k" },
                body: '{"name":"a"}',
              }).then((response) => response.text()).then(() => { window.done = true; });
            </script>`,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as NodeNet.AddressInfo).port;
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const log = new NetworkLog();
      page.on("request", (request) => log.request(request));
      page.on("response", (response) => log.response(response));
      page.on("requestfinished", (request) => log.finished(request));
      page.on("requestfailed", (request) => log.failed(request));
      await page.goto(`http://localhost:${port}/`);
      await page.waitForFunction(() => (globalThis as { done?: boolean }).done === true);
      await page.waitForLoadState("load");

      const listed = await log.query({}, forever);
      expect(
        listed.entries.map(({ url, resourceType, status }) => ({ url, resourceType, status })),
      ).toEqual(
        expect.arrayContaining([
          { url: `http://localhost:${port}/`, resourceType: "document", status: 200 },
          { url: `http://127.0.0.1:${port}/frame`, resourceType: "document", status: 200 },
          { url: `http://localhost:${port}/api`, resourceType: "fetch", status: 201 },
        ]),
      );
      const api = listed.entries.find((entry) => entry.resourceType === "fetch")!;
      expect(api).toMatchObject({
        method: "POST",
        mimeType: "application/json",
        requestHeaders: { "x-api-key": "[redacted]" },
        responseHeaders: { "set-cookie": "[redacted]" },
        sizes: { requestBodyBytes: 12 },
      });
      expect(api.durationMs).toBeGreaterThanOrEqual(0);
      const full = (await log.query({ requestId: api.id }, forever)).entries[0]!;
      expect(full).toMatchObject({
        requestBody: { text: '{"name":"a"}', sizeBytes: 12 },
        responseBody: { text: '{"saved":true}', sizeBytes: 14 },
      });
      // Chromium drops a document's response bodies when the page navigates away.
      await page.goto(`http://127.0.0.1:${port}/frame`);
      const gone = (await log.query({ requestId: api.id }, forever)).entries[0]!;
      expect(gone).toMatchObject({ bodyUnavailable: true, requestBody: { text: '{"name":"a"}' } });
      expect(gone).not.toHaveProperty("responseBody");
    } finally {
      await browser.close();
      server.close();
    }
  });
});
