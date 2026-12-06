import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  PreviewTabId,
  ProviderInstanceId,
  ThreadId,
  type PreviewAutomationOperation,
  type PreviewAutomationRequest,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { flow } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import {
  createPendingAttachmentId,
  parseThreadSegmentFromAttachmentId,
} from "../../../attachmentStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadsLayer } from "../../McpToolAccess.testkit.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import { claimPreviewRecording, layerStandard } from "./handlers.ts";
import { PreviewStandardToolkit } from "./tools.ts";

const withPreviewScope = flow(
  Effect.provideService(McpInvocationContext.McpInvocationContext, {
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "provider-session-1",
    thread: {
      threadId: ThreadId.make("thread-1"),
      providerSessionId: "provider-session-1",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["preview"] as const),
    issuedAt: 1,
  }),
  Effect.provide(
    Layer.mergeAll(PreviewAutomationBroker.layer, liveThreadsLayer).pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);

it.effect("preview_open navigates the opened tab to a dev server in one tool call", () =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const connected = yield* Deferred.make<void>();
    const tabId = PreviewTabId.make("opened-tab");
    const target = {
      kind: "environment-port" as const,
      port: 3000,
      path: "/settings?tab=account",
    };
    const requests: PreviewAutomationRequest[] = [];
    const status = {
      available: true,
      visible: false,
      tabId,
      url: "http://localhost:3000/settings?tab=account",
      title: "Settings",
      loading: false,
    };
    const events = yield* broker.connect({
      clientId: "client-1",
      environmentId: scope.environmentId,
    });
    yield* Stream.runForEach(events, (event) => {
      if (event.type === "connected") return Deferred.succeed(connected, undefined);
      requests.push(event.request);
      return broker.respond({
        clientId: "client-1",
        connectionId: event.connectionId,
        requestId: event.request.requestId,
        ok: true,
        result: event.request.operation === "open" ? { ...status, url: "about:blank" } : status,
      });
    }).pipe(Effect.forkScoped);
    yield* Deferred.await(connected);
    const toolkit = yield* PreviewStandardToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard)),
    );
    const results = yield* toolkit
      .handle("preview_open", {
        url: "http://localhost:3000",
        target,
        open: false,
        reuseExistingTab: false,
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(results.at(-1)?.result).toEqual(status);
    expect(requests.map(({ operation, input }) => ({ operation, input }))).toEqual([
      { operation: "open", input: { open: false, show: false, reuseExistingTab: false } },
      { operation: "navigate", input: { target } },
    ]);
    expect(requests[1]?.tabId).toBe(tabId);
    expect(requests[1]?.tabIdExplicit).toBe(true);
  }).pipe(withPreviewScope),
);

it.effect("preview_request_user waits ten minutes by default for the user on the chosen tab", () =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const connected = yield* Deferred.make<void>();
    const tabId = PreviewTabId.make("captcha-tab");
    const requests: PreviewAutomationRequest[] = [];
    const answer = { tabId, outcome: "done", url: "https://example.test/", title: "Form" };
    const events = yield* broker.connect({
      clientId: "client-1",
      environmentId: scope.environmentId,
      supportedOperations: ["status", "requestUser"],
    });
    yield* Stream.runForEach(events, (event) => {
      if (event.type === "connected") return Deferred.succeed(connected, undefined);
      requests.push(event.request);
      return broker.respond({
        clientId: "client-1",
        connectionId: event.connectionId,
        requestId: event.request.requestId,
        ok: true,
        result: event.request.operation === "requestUser" ? answer : { tabId },
      });
    }).pipe(Effect.forkScoped);
    yield* Deferred.await(connected);
    const toolkit = yield* PreviewStandardToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard)),
    );
    const until = { urlIncludes: "/next" };
    const results = yield* toolkit
      .handle("preview_request_user", { tabId, message: "Tick the captcha", until })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(results.at(-1)?.result).toMatchObject(answer);
    expect(requests[0]).toMatchObject({
      operation: "requestUser",
      tabId,
      timeoutMs: 600_000,
      input: { message: "Tick the captcha", until },
    });
  }).pipe(withPreviewScope),
);

it.effect("preview_run_steps checks every step, then sends the batch as one operation", () =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const connected = yield* Deferred.make<void>();
    const requests: PreviewAutomationRequest[] = [];
    const ran = {
      completed: 1,
      total: 2,
      results: [
        { index: 0, action: "type", ok: true },
        { index: 1, action: "select", ok: false, error: { _tag: "X", message: "No select." } },
      ],
    };
    const toolkit = yield* PreviewStandardToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard)),
    );
    const run = (parameters: unknown) =>
      toolkit.handle("preview_run_steps", parameters as never).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((results) => results.at(-1)),
      );
    const click = { action: "click", locator: "aria-ref=e1" };
    // A host that does not advertise steps, such as an older desktop app, never receives them.
    const legacy = yield* broker.connect({
      clientId: "legacy",
      environmentId: scope.environmentId,
    });
    yield* Stream.runForEach(legacy, (event) =>
      event.type === "request" ? Effect.sync(() => requests.push(event.request)) : Effect.void,
    ).pipe(Effect.forkScoped);
    expect(yield* run({ steps: [click] }).pipe(Effect.flip)).toMatchObject({
      _tag: "PreviewAutomationNoAvailableHostError",
      operation: "steps",
    });

    const events = yield* broker.connect({
      clientId: "client-1",
      environmentId: scope.environmentId,
      supportedOperations: ["status", "steps"],
    });
    yield* Stream.runForEach(events, (event) => {
      if (event.type === "connected") return Deferred.succeed(connected, undefined);
      requests.push(event.request);
      return broker.respond({
        clientId: "client-1",
        connectionId: event.connectionId,
        requestId: event.request.requestId,
        ok: true,
        result: event.request.operation === "steps" ? ran : { available: true },
      });
    }).pipe(Effect.forkScoped);
    yield* Deferred.await(connected);

    const misplaced = yield* run({
      steps: [
        { action: "type", locator: "aria-ref=e1", text: "Ada" },
        { action: "click", locator: "aria-ref=e2", modifiers: ["Shift"] },
      ],
    }).pipe(Effect.flip);
    expect(misplaced).toMatchObject({ message: expect.stringContaining("Step 1 (click)") });
    const unknownField = yield* run({ steps: [{ action: "press" }] }).pipe(Effect.flip);
    expect(unknownField).toMatchObject({ message: expect.stringContaining("Step 0 (press)") });
    expect(yield* run({ steps: [] }).pipe(Effect.flip)).toBeDefined();
    expect(requests).toEqual([]);

    const result = yield* run({
      tabId: "tab-1",
      stopOnError: false,
      steps: [
        { action: "type", locator: "aria-ref=e1", text: "Ada", key: "Enter" },
        { action: "select", selector: "#country", values: ["pt"] },
        { action: "waitFor", text: "Saved", timeoutMs: 5_000 },
        { action: "navigate", target: { kind: "environment-port", port: 3000 } },
      ],
    });
    expect(result?.result).toEqual(ran);
    // `key` is not a type field, so the strict decode drops it as preview_act does.
    expect(
      requests.map(({ operation, tabId, timeoutMs, input }) => ({
        operation,
        tabId,
        timeoutMs,
        input,
      }))[0],
    ).toEqual({
      operation: "steps",
      tabId: "tab-1",
      timeoutMs: 60_000,
      input: {
        stopOnError: false,
        steps: [
          { action: "type", input: { locator: "aria-ref=e1", text: "Ada" } },
          { action: "select", input: { selector: "#country", values: ["pt"] } },
          { action: "waitFor", input: { text: "Saved", timeoutMs: 5_000 } },
          { action: "navigate", input: { target: { kind: "environment-port", port: 3000 } } },
        ],
      },
    });
  }).pipe(withPreviewScope),
);

it.effect("preview_network reads only from hosts that advertise it, forwarding its filters", () =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const tabId = PreviewTabId.make("user-tab");
    const network = { tabId, entries: [], totalMatched: 0, droppedEntries: 0 };
    const requests: PreviewAutomationRequest[] = [];
    const connectHost = Effect.fn("connectHost")(function* (
      clientId: string,
      supportedOperations?: ReadonlyArray<PreviewAutomationOperation>,
    ) {
      const connected = yield* Deferred.make<void>();
      const events = yield* broker.connect({
        clientId,
        environmentId: scope.environmentId,
        ...(supportedOperations ? { supportedOperations } : {}),
      });
      yield* Stream.runForEach(events, (event) => {
        if (event.type === "connected") return Deferred.succeed(connected, undefined);
        requests.push(event.request);
        return broker.respond({
          clientId,
          connectionId: event.connectionId,
          requestId: event.request.requestId,
          ok: true,
          result: event.request.operation === "network" ? network : { tabId, url: null },
        });
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(connected);
    });
    const toolkit = yield* PreviewStandardToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard)),
    );
    const readNetwork = toolkit
      .handle("preview_network", { tabId, minStatus: 400, includeBodies: true })
      .pipe(Stream.unwrap, Stream.runCollect);

    // A desktop app from before the operation existed advertises no operation list.
    yield* connectHost("desktop");
    const refused = yield* readNetwork.pipe(Effect.flip);
    expect(refused).toMatchObject({ _tag: "PreviewAutomationNoAvailableHostError" });
    expect(requests).toEqual([]);

    yield* connectHost("server-browser", ["status", "network"]);
    const results = yield* readNetwork;
    expect(results.at(-1)?.result).toEqual(network);
    expect(requests[0]).toMatchObject({
      operation: "network",
      tabId,
      tabIdExplicit: true,
      input: { minStatus: 400, includeBodies: true },
    });
  }).pipe(withPreviewScope),
);

it.effect("preview_storage and preview_capture reach the tab with room for slow pages", () =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const connected = yield* Deferred.make<void>();
    const tabId = PreviewTabId.make("signed-in-tab");
    const requests: PreviewAutomationRequest[] = [];
    const results: Record<string, unknown> = {
      storage: { tabId, action: "export", path: "/state.json", cookieCount: 3, origins: [] },
      capture: { tabId, path: "/page.pdf", mimeType: "application/pdf", sizeBytes: 9, pages: 2 },
    };
    const events = yield* broker.connect({
      clientId: "client-1",
      environmentId: scope.environmentId,
      supportedOperations: ["status", "storage", "capture"],
    });
    yield* Stream.runForEach(events, (event) => {
      if (event.type === "connected") return Deferred.succeed(connected, undefined);
      requests.push(event.request);
      return broker.respond({
        clientId: "client-1",
        connectionId: event.connectionId,
        requestId: event.request.requestId,
        ok: true,
        result: results[event.request.operation] ?? { available: true, tabId, url: null },
      });
    }).pipe(Effect.forkScoped);
    yield* Deferred.await(connected);
    const toolkit = yield* PreviewStandardToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard)),
    );
    const stored = yield* toolkit
      .handle("preview_storage", { tabId, action: "export" })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(stored.at(-1)?.result).toEqual(results.storage);
    const captured = yield* toolkit
      .handle("preview_capture", { tabId, format: "pdf" })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(captured.at(-1)?.result).toEqual(results.capture);
    expect(
      requests
        .filter(({ operation }) => operation !== "status")
        .map(({ operation, input, tabId, timeoutMs }) => ({ operation, input, tabId, timeoutMs })),
    ).toEqual([
      { operation: "storage", input: { action: "export" }, tabId, timeoutMs: 30_000 },
      { operation: "capture", input: { format: "pdf" }, tabId, timeoutMs: 60_000 },
    ]);
  }).pipe(withPreviewScope),
);

describe("claimPreviewRecording", () => {
  it.effect("overlapping and repeated claims return the same retained recording", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const uploadedAttachmentId = createPendingAttachmentId(".webm");
      const pendingPath = path.join(config.attachmentsDir, `${uploadedAttachmentId}.webm`);
      yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
      yield* fileSystem.writeFileString(pendingPath, "video!");
      const response = {
        id: "desktop-recording",
        tabId: "tab-1",
        path: "/desktop/recording.webm",
        mimeType: "video/webm",
        sizeBytes: 6,
        createdAt: "2026-09-07T00:00:00.000Z",
        uploadedAttachmentId,
      };
      const claim = claimPreviewRecording(ThreadId.make("thread-1"), response);
      const [first, second] = yield* Effect.all([claim, claim], { concurrency: "unbounded" });
      expect(first).toEqual(second);
      expect(yield* claim).toEqual(first);
      expect(yield* fileSystem.readFileString(first.path)).toBe("video!");
      expect(yield* fileSystem.exists(pendingPath)).toBe(false);
      const wrongThread = yield* claimPreviewRecording(ThreadId.make("thread-2"), response).pipe(
        Effect.result,
      );
      expect(wrongThread._tag).toBe("Failure");
      const wrongPath = yield* claimPreviewRecording(ThreadId.make("thread-1"), {
        ...response,
        uploadedAttachmentId: `../${uploadedAttachmentId}`,
      }).pipe(Effect.result);
      expect(wrongPath._tag).toBe("Failure");
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-recording-" }).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect.each([5])(
    "claims only a complete uploaded recording (reported bytes: %s)",
    (sizeBytes) =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const uploadedAttachmentId = createPendingAttachmentId(".webm");
        const pendingPath = path.join(config.attachmentsDir, `${uploadedAttachmentId}.webm`);
        yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
        yield* fileSystem.writeFileString(pendingPath, "video!");
        const response = {
          id: "desktop-recording",
          tabId: "tab-1",
          path: "/desktop/recording.webm",
          mimeType: "video/webm",
          sizeBytes,
          createdAt: "2026-09-07T00:00:00.000Z",
          uploadedAttachmentId,
        };
        const result = yield* claimPreviewRecording(ThreadId.make("thread-1"), response).pipe(
          Effect.result,
        );
        if (sizeBytes === 6) {
          expect(result._tag).toBe("Success");
          if (result._tag !== "Success") return;
          expect(result.success.path).not.toBe(response.path);
          expect(parseThreadSegmentFromAttachmentId(result.success.id)).toBe("thread-1");
          expect(yield* fileSystem.readFileString(result.success.path)).toBe("video!");
          expect(yield* fileSystem.exists(pendingPath)).toBe(false);
        } else {
          expect(result._tag).toBe("Failure");
          if (result._tag !== "Failure") return;
          expect(result.failure._tag).toBe("PreviewAutomationRecordingTransferError");
          expect(yield* fileSystem.exists(pendingPath)).toBe(true);
        }
      }).pipe(
        Effect.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-recording-" }).pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
  );
});
