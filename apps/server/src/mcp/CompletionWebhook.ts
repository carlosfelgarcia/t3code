import {
  idleCompactionOf,
  type OrchestrationV2Run,
  type OrchestrationV2RunStatus,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { cancelledBeforeStart, runOutcome } from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked, withoutParentSpan } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";

const ATTEMPT_TIMEOUT = "10 seconds";
const RETRIES = 2;
/** How long a turn and the work it delegated may take before its notice is dropped. */
export const NOTICE_WAIT_MS = 24 * 60 * 60 * 1000;

/** Never log `cause`: the client's own error holds the request, and so the key. */
class CompletionWebhookDeliveryError extends Schema.TaggedError<CompletionWebhookDeliveryError>()(
  "CompletionWebhookDeliveryError",
  {
    reason: Schema.Literals(["timeout", "unreachable", "rejected"]),
    status: Schema.optional(Schema.Int),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return "The completion webhook was not delivered.";
  }
}

const isWorthRetrying = ({ status }: CompletionWebhookDeliveryError) =>
  status === undefined || status === 408 || status === 429 || status >= 500;

/** The key travels in a header, so plain `http:` is only for a receiver on this machine. */
function webhookUrl(value: string): URL | undefined {
  if (!URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === "https:" ||
    (url.protocol === "http:" && isLocalLoopbackHost(url.hostname))
    ? url
    : undefined;
}

export interface CompletionNotice {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly outcome: OrchestrationV2RunStatus;
  readonly link: string;
  readonly title: string;
}

type LaunchedTurn = Omit<CompletionNotice, "outcome">;

// A file, not a table: this fork takes its migration ids from upstream, and a clash skips one.
const FollowedThreads = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      projectId: ProjectId,
      launchedRunId: RunId,
      launchedTitle: Schema.String,
      link: Schema.String,
      sequence: Schema.Int,
      turnOf: Schema.Array(Schema.Tuple([RunId, RunId])),
    }),
  ),
);
const decodeFollowed = Schema.decodeUnknownEffect(FollowedThreads);
const encodeFollowed = Schema.encodeEffect(FollowedThreads);

interface FollowedThread {
  readonly projectId: ProjectId;
  readonly launchedRunId: RunId;
  readonly launchedTitle: string;
  readonly link: string;
  /** The thread's stored events up to here have been read. */
  sequence: number;
  /** For each run of an unfinished turn, the turn whose notice speaks for it. */
  readonly turnOf: Map<RunId, RunId>;
}

/** Tells an outside MCP client, which has no thread to wake, that a turn of its thread ended. */
export class CompletionWebhook extends Context.Service<
  CompletionWebhook,
  {
    /** Whether settings hold a usable address and a key. */
    readonly enabled: Effect.Effect<boolean>;
    /**
     * Sends a notice when the launched run ends, and one for each turn the thread takes after it,
     * whoever starts it. Saved, so it outlives a server restart.
     */
    readonly follow: (launched: LaunchedTurn) => Effect.Effect<void>;
    /** Posts a run's notice once, however often a launch retry asks. Failures are only logged. */
    readonly send: (notice: CompletionNotice) => Effect.Effect<void>;
  }
>()("t3/mcp/CompletionWebhook") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const http = yield* HttpClient.HttpClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const scope = yield* Effect.scope;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const sent = new Set<string>();
  const changing = yield* Semaphore.make(1);
  const statePath = path.join(stateDir, "completion-webhook-threads.json");
  const saved = yield* fs.readFileString(statePath).pipe(
    Effect.flatMap(decodeFollowed),
    Effect.map((threads) =>
      threads.map(
        ({ threadId, turnOf, ...thread }) =>
          [threadId, { ...thread, turnOf: new Map(turnOf) }] as const,
      ),
    ),
    Effect.catchIf(
      (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
      () => Effect.succeed([]),
    ),
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not read which threads the completion webhook follows.", {
        cause,
      }).pipe(Effect.as([])),
    ),
  );
  const followed = new Map<ThreadId, FollowedThread>(saved);

  const target = Effect.gen(function* () {
    const { url: saved, key } = (yield* settings.getSettings).completionWebhook;
    if (saved === "" || key === "") return undefined;
    const url = webhookUrl(saved);
    if (url === undefined) {
      yield* Effect.logWarning("The completion webhook needs an https address; nothing is sent.");
      return undefined;
    }
    return { url, key };
  }).pipe(
    Effect.catch(() =>
      Effect.logWarning("Could not read the completion webhook settings.").pipe(
        Effect.as(undefined),
      ),
    ),
  );

  const send = Effect.fn("CompletionWebhook.send")(function* (notice: CompletionNotice) {
    const webhook = yield* target;
    const run = `${notice.threadId}:${notice.runId}`;
    if (webhook === undefined || sent.has(run)) return;
    sent.add(run);
    const request = HttpClientRequest.post(webhook.url).pipe(
      HttpClientRequest.bearerToken(webhook.key),
      HttpClientRequest.bodyJsonUnsafe(notice),
    );
    yield* HttpClient.withScope(http)
      .execute(request)
      .pipe(
        Effect.map(({ status }) => status),
        Effect.scoped,
        // A redirect could carry the key to another origin.
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        // Keeps the address and the key out of spans.
        Effect.withTracerEnabled(false),
        Effect.mapError(
          (cause) => new CompletionWebhookDeliveryError({ reason: "unreachable", cause }),
        ),
        Effect.timeoutOrElse({
          duration: ATTEMPT_TIMEOUT,
          orElse: () => Effect.fail(new CompletionWebhookDeliveryError({ reason: "timeout" })),
        }),
        Effect.filterOrFail(
          (status) => status >= 200 && status < 300,
          (status) => new CompletionWebhookDeliveryError({ reason: "rejected", status }),
        ),
        Effect.retry({
          times: RETRIES,
          schedule: Schedule.exponential("1 second"),
          while: isWorthRetrying,
        }),
        Effect.catchTags({
          CompletionWebhookDeliveryError: ({ message, reason, status }) =>
            Effect.logWarning(message, {
              threadId: notice.threadId,
              runId: notice.runId,
              host: webhook.url.host,
              reason,
              status,
            }),
        }),
      );
  });

  const save = Effect.suspend(() =>
    encodeFollowed(
      [...followed].map(([threadId, thread]) => ({
        ...thread,
        threadId,
        turnOf: [...thread.turnOf],
      })),
    ),
  ).pipe(
    Effect.flatMap((contents) => writeFileStringAtomically({ filePath: statePath, contents })),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not save which threads the completion webhook follows.", { cause }),
    ),
  );

  const awaitTurn = Effect.fn("CompletionWebhook.awaitTurn")(function* (
    threadId: ThreadId,
    { projectId, launchedRunId, launchedTitle, link }: FollowedThread,
    runId: RunId,
  ) {
    const result = yield* threads.waitForThread({
      threadId,
      projectId,
      runId,
      timeoutMs: NOTICE_WAIT_MS,
      untilDelegatedWorkSettled: true,
    });
    const run = result.timedOut ? undefined : (result.resultRun ?? result.run);
    if (run == null) return;
    const notice = { threadId, projectId, runId, outcome: runOutcome(run), link };
    if (runId === launchedRunId) return yield* send({ ...notice, title: launchedTitle });
    const { thread, runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
      runIds: [runId],
    });
    const own = runs.find((candidate) => candidate.id === runId);
    // A queued message that was removed, or steered into a running turn, never had a turn.
    if (own === undefined || cancelledBeforeStart(own)) return;
    yield* send({ ...notice, title: thread.title });
  });

  /** A server that stops meanwhile leaves the turn saved, so the next one waits for it again. */
  const startAwaiting = (threadId: ThreadId, thread: FollowedThread, turn: RunId) =>
    awaitTurn(threadId, thread, turn).pipe(
      Effect.ignoreCause({ log: true }),
      Effect.andThen(
        Effect.suspend(() => {
          for (const [run, owner] of thread.turnOf) if (owner === turn) thread.turnOf.delete(run);
          return save;
        }).pipe(changing.withPermit),
      ),
      withoutParentSpan,
      Effect.forkIn(scope),
    );

  const onRunCreated = Effect.fn("CompletionWebhook.onRunCreated")(function* (
    threadId: ThreadId,
    thread: FollowedThread,
    run: OrchestrationV2Run,
  ) {
    const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
      messageIds: [run.userMessageId],
    });
    const message = messages.find(({ id }) => id === run.userMessageId);
    // T3 Code's own upkeep, which nobody asked for.
    if (message !== undefined && idleCompactionOf(message) !== undefined) return;
    // A wake or a continuation belongs to the turn that caused it, while that turn is waited on.
    const causes = [
      run.restartContinuationOfRunId,
      message?.delegatedCompletion?.parentRunId,
      message?.notification?.sourceRunId,
    ].filter((cause) => cause !== undefined);
    const turn =
      causes.length === 0 && message?.notification !== undefined
        ? thread.turnOf.values().next().value
        : causes.map((cause) => thread.turnOf.get(cause)).find((owner) => owner !== undefined);
    thread.turnOf.set(run.id, turn ?? run.id);
    if (turn === undefined) yield* startAwaiting(threadId, thread, run.id);
  });

  /** Reads the thread's new runs from its stored events, so none is missed while nothing listened. */
  const catchUp = Effect.fn("CompletionWebhook.catchUp")(
    function* (threadId: ThreadId) {
      const thread = followed.get(threadId);
      if (thread === undefined) return;
      const throughSequence = yield* threads.getThreadEventSequence(threadId);
      const created = yield* threads
        .streamStoredEventsFrom({
          threadId,
          afterSequence: thread.sequence,
          throughSequence,
          eventType: "run.created",
        })
        .pipe(
          Stream.tap(({ event }) =>
            event.type === "run.created"
              ? onRunCreated(threadId, thread, event.payload).pipe(
                  Effect.ignoreCause({ log: true }),
                )
              : Effect.void,
          ),
          Stream.runCount,
        );
      thread.sequence = throughSequence;
      if (created > 0) yield* save;
    },
    Effect.ignoreCause({ log: true }),
    changing.withPermit,
  );

  const forget = (threadId: ThreadId) =>
    Effect.suspend(() => (followed.delete(threadId) ? save : Effect.void)).pipe(
      changing.withPermit,
    );

  yield* forkParked(
    Effect.gen(function* () {
      yield* Stream.runForEach(threads.streamReactorEvents("lifecycle"), (event) =>
        event.type === "run.created"
          ? catchUp(event.threadId)
          : event.type === "thread.deleted"
            ? forget(event.threadId)
            : Effect.void,
      ).pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(scope, { startImmediately: true }));
      for (const [threadId, thread] of saved) {
        for (const turn of new Set(thread.turnOf.values()))
          yield* startAwaiting(threadId, thread, turn);
        yield* catchUp(threadId);
      }
    }),
  );

  const follow = Effect.fn("CompletionWebhook.follow")(
    function* ({ threadId, projectId, runId, link, title }: LaunchedTurn) {
      const sequence = yield* threads.getThreadEventSequence(threadId);
      const thread: FollowedThread = {
        projectId,
        launchedRunId: runId,
        launchedTitle: title,
        link,
        sequence,
        turnOf: new Map([[runId, runId]]),
      };
      if (followed.has(threadId)) return;
      followed.set(threadId, thread);
      yield* save.pipe(changing.withPermit);
      yield* startAwaiting(threadId, thread, runId);
      yield* catchUp(threadId);
    },
    Effect.ignoreCause({ log: true }),
  );

  return CompletionWebhook.of({
    enabled: Effect.map(target, (to) => to !== undefined),
    follow,
    send,
  });
});

export const layer = Layer.effect(CompletionWebhook, make);
