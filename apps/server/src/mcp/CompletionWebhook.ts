import {
  EnvironmentId,
  type MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  idleCompactionOf,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Notification,
  type OrchestrationV2Run,
  type OrchestrationV2RunStatus,
  type OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { PeerLinkThreadReadError } from "@t3tools/contracts/peerLink";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { cancelledBeforeStart, runOutcome } from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerThreadRelay from "../peer/PeerThreadRelay.ts";
import { FollowRetrySchedule } from "../peer/RemoteDelegation.ts";
import { forkParked, withoutParentSpan } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";

const ATTEMPT_TIMEOUT = "10 seconds";
const RETRIES = 2;
/** How long a turn and the work it delegated may take before its notice is dropped. */
const NOTICE_WAIT_MS = 24 * 60 * 60 * 1000;
/** Outlasts the longest pause before a dropped link is tried again. */
const CATCH_UP_SECONDS = 6 * 60;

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

interface LaunchedTurn extends Omit<CompletionNotice, "outcome"> {
  /** The linked environment the thread is on; absent for a thread here. */
  readonly environmentId?: EnvironmentId | undefined;
}

// A file, not a table: this fork takes its migration ids from upstream, and a clash skips one.
const FollowedThreads = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      environmentId: Schema.optional(EnvironmentId),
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
  readonly threadId: ThreadId;
  readonly environmentId?: EnvironmentId | undefined;
  readonly projectId: ProjectId;
  readonly launchedRunId: RunId;
  readonly launchedTitle: string;
  readonly link: string;
  /** How far its runs were read: a stored event's sequence here, a run's ordinal over a link. */
  sequence: number;
  /** For each run of an unfinished turn, the turn whose notice speaks for it. */
  readonly turnOf: Map<RunId, RunId>;
}

const followKey = ({ environmentId, threadId }: Pick<LaunchedTurn, "environmentId" | "threadId">) =>
  environmentId === undefined ? threadId : `${environmentId} ${threadId}`;

/** The other machine asleep, restarting or out of reach; any other answer is final. */
const isLinkDown = (error: OrchestratorMcpFailure) => error.code === "orchestration_error";

const isThreadGone = ({ reason }: PeerLinkThreadReadError) =>
  reason === "thread_not_found" || reason === "unknown_link";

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
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  const relay = yield* Effect.serviceOption(PeerThreadRelay.PeerThreadRelay);
  const followRetry = yield* FollowRetrySchedule;
  const sent = new Set<string>();
  const changing = yield* Semaphore.make(1);
  const statePath = path.join(stateDir, "completion-webhook-threads.json");
  const saved = yield* fs.readFileString(statePath).pipe(
    Effect.flatMap(decodeFollowed),
    Effect.map((threads) =>
      threads.map(
        (thread) => [followKey(thread), { ...thread, turnOf: new Map(thread.turnOf) }] as const,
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
  const followed = new Map<string, FollowedThread>(saved);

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
      [...followed.values()].map((thread) => ({ ...thread, turnOf: [...thread.turnOf] })),
    ),
  ).pipe(
    Effect.flatMap((contents) => writeFileStringAtomically({ filePath: statePath, contents })),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not save which threads the completion webhook follows.", { cause }),
    ),
  );

  const awaitTurnHere = Effect.fn("CompletionWebhook.awaitTurnHere")(function* (
    { threadId, projectId, launchedRunId, launchedTitle, link }: FollowedThread,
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

  /** As `awaitTurnHere`, asking the linked environment again for as long as it is out of reach. */
  const awaitTurnThere = Effect.fn("CompletionWebhook.awaitTurnThere")(function* (
    thread: FollowedThread,
    environmentId: EnvironmentId,
    runId: RunId,
  ) {
    if (Option.isNone(forwarding)) return;
    const { threadId, projectId, launchedRunId, launchedTitle, link } = thread;
    const scope = {
      environmentId: yield* environment.getEnvironmentId,
      requestNamespace: "completion-webhook",
      thread: undefined,
      client: undefined,
      capabilities: new Set(["orchestration"] as const),
      issuedAt: 0,
    };
    const waited = yield* forwarding.value
      .waitForThread(scope, environmentId, {
        threadId,
        runId,
        timeoutMs: NOTICE_WAIT_MS,
        untilDelegatedWorkSettled: true,
      })
      .pipe(
        Effect.retry({ schedule: followRetry, while: isLinkDown }),
        Effect.repeat({
          while: ({ timedOut }) => timedOut,
          schedule: Schedule.spaced("1 second"),
        }),
        Effect.timeoutOption(NOTICE_WAIT_MS),
      );
    if (Option.isNone(waited)) return;
    const result = waited.value.resultRun ?? { runId, status: waited.value.status };
    if (result.status === "idle") return;
    const notice = { threadId, projectId, runId, outcome: result.status, link };
    if (runId === launchedRunId) yield* send({ ...notice, title: launchedTitle });
    const read = yield* forwarding.value
      .readThread(scope, environmentId, { threadId, limit: 1, runLimit: 50 })
      .pipe(Effect.retry({ schedule: followRetry, while: isLinkDown }));
    const runOf = (id: RunId) => read.recentRuns.find((run) => run.runId === id);
    const own = runOf(runId);
    if (runId !== launchedRunId && !(own?.status === "cancelled" && own.startedAt === null))
      yield* send({ ...notice, title: read.thread.title });
    // The turn's last wake may not have come over the stream yet, and must find its turn here.
    const lastOrdinal = runOf(result.runId)?.ordinal ?? 0;
    yield* Effect.sync(() => thread.sequence >= lastOrdinal).pipe(
      Effect.repeat({
        until: (caughtUp) => caughtUp,
        schedule: Schedule.spaced("1 second"),
        times: CATCH_UP_SECONDS,
      }),
    );
  });

  /** A server that stops meanwhile leaves the turn saved, so the next one waits for it again. */
  const startAwaiting = Effect.fn("CompletionWebhook.startAwaiting")(
    function* (thread: FollowedThread, turn: RunId) {
      const { environmentId } = thread;
      if (environmentId === undefined)
        yield* awaitTurnHere(thread, turn).pipe(Effect.ignoreCause({ log: true }));
      else
        yield* awaitTurnThere(thread, environmentId, turn).pipe(Effect.ignoreCause({ log: true }));
      yield* Effect.suspend(() => {
        for (const [run, owner] of thread.turnOf) if (owner === turn) thread.turnOf.delete(run);
        return save;
      }).pipe(changing.withPermit);
    },
    withoutParentSpan,
    Effect.forkIn(scope),
  );

  const onRunCreated = Effect.fn("CompletionWebhook.onRunCreated")(function* (
    thread: FollowedThread,
    run: OrchestrationV2Run,
    message: OrchestrationV2ConversationMessage | undefined,
    notification: OrchestrationV2Notification | undefined = message?.notification,
  ) {
    // T3 Code's own upkeep, which nobody asked for.
    if (message !== undefined && idleCompactionOf(message) !== undefined) return;
    // A wake or a continuation belongs to the turn that caused it, while that turn is waited on.
    const causes = [
      run.restartContinuationOfRunId,
      message?.delegatedCompletion?.parentRunId,
      notification?.sourceRunId,
    ].filter((cause) => cause !== undefined);
    const turn =
      causes.length === 0 && notification !== undefined
        ? thread.turnOf.values().next().value
        : causes.map((cause) => thread.turnOf.get(cause)).find((owner) => owner !== undefined);
    thread.turnOf.set(run.id, turn ?? run.id);
    if (turn === undefined) yield* startAwaiting(thread, run.id);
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
              ? threads
                  .getThreadRecords(threadId, ["messages"], {
                    messageIds: [event.payload.userMessageId],
                  })
                  .pipe(
                    Effect.flatMap(({ messages }) =>
                      onRunCreated(thread, event.payload, messages[0]),
                    ),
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

  const forget = (key: string) =>
    Effect.suspend(() => (followed.delete(key) ? save : Effect.void)).pipe(changing.withPermit);

  /**
   * Reads a linked thread's new runs from its live stream. Each connection starts with a snapshot
   * of the thread's latest turns, which holds the runs created while the link was down.
   */
  const followThere = Effect.fn("CompletionWebhook.followThere")(function* (
    thread: FollowedThread,
    environmentId: EnvironmentId,
  ) {
    if (Option.isNone(relay)) return;
    const { subscribe } = relay.value;
    let snapshotHash: string | null = null;
    // A run's message follows it in the stream, and tells whose turn the run belongs to.
    const withoutMessage = new Map<MessageId, OrchestrationV2Run>();
    const readRun = Effect.fn("CompletionWebhook.readLinkedRun")(function* (
      run: OrchestrationV2Run,
      message: OrchestrationV2ConversationMessage | undefined,
      notification?: OrchestrationV2Notification,
    ) {
      if (run.ordinal <= thread.sequence) return;
      if (run.id !== thread.launchedRunId) yield* onRunCreated(thread, run, message, notification);
      thread.sequence = run.ordinal;
      yield* save;
    }, changing.withPermit);
    // Untraced: it sees every piece of text the thread streams.
    const readItem = Effect.fnUntraced(function* (item: OrchestrationV2ThreadStreamItem) {
      if (item.kind === "snapshot") {
        const { runs, messages, visibleTurnItems } = item.projection;
        // A wake that already ended comes without its message, but with its entry in the thread.
        const wakes = new Map(
          visibleTurnItems.flatMap(({ item }) =>
            item.type === "notification" ? [[item.runId, item] as const] : [],
          ),
        );
        snapshotHash = item.snapshotHash ?? null;
        withoutMessage.clear();
        for (const run of runs.toSorted((a, b) => a.ordinal - b.ordinal))
          yield* readRun(
            run,
            messages.find(({ id }) => id === run.userMessageId),
            wakes.get(run.id),
          );
      } else if (item.kind === "event" && item.event.type === "run.created") {
        withoutMessage.set(item.event.payload.userMessageId, item.event.payload);
      } else if (item.kind === "event" && item.event.type === "message.updated") {
        const message = item.event.payload;
        const run = withoutMessage.get(message.id);
        withoutMessage.delete(message.id);
        if (run !== undefined) yield* readRun(run, message);
      }
    });
    yield* Stream.suspend(() =>
      subscribe({
        environmentId,
        threadId: thread.threadId,
        ifSnapshotMatches: snapshotHash,
        acceptCompactTurnItems: true,
        acceptDedupedBodies: true,
        acceptTextDeltas: true,
        acceptCompactItemBodies: true,
      }),
    ).pipe(
      Stream.retry(($) => $(followRetry).pipe(Schedule.while(({ input }) => !isThreadGone(input)))),
      Stream.takeUntil((item) => item.kind === "event" && item.event.type === "thread.deleted"),
      Stream.runForEach(readItem),
      // Reached once the thread was deleted there or the link removed here.
      Effect.catchIf(isThreadGone, () => Effect.void),
      Effect.andThen(forget(followKey(thread))),
      Effect.ignoreCause({ log: true }),
      withoutParentSpan,
      Effect.forkIn(scope),
    );
  });

  yield* forkParked(
    Effect.gen(function* () {
      yield* Stream.runForEach(threads.streamReactorEvents("lifecycle"), (event) =>
        event.type === "run.created"
          ? catchUp(event.threadId)
          : event.type === "thread.deleted"
            ? forget(event.threadId)
            : Effect.void,
      ).pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(scope, { startImmediately: true }));
      for (const [, thread] of saved) {
        for (const turn of new Set(thread.turnOf.values())) yield* startAwaiting(thread, turn);
        yield* thread.environmentId === undefined
          ? catchUp(thread.threadId)
          : followThere(thread, thread.environmentId);
      }
    }),
  );

  const follow = Effect.fn("CompletionWebhook.follow")(
    function* ({ threadId, environmentId, projectId, runId, link, title }: LaunchedTurn) {
      const sequence =
        environmentId === undefined ? yield* threads.getThreadEventSequence(threadId) : 0;
      const thread: FollowedThread = {
        threadId,
        environmentId,
        projectId,
        launchedRunId: runId,
        launchedTitle: title,
        link,
        sequence,
        turnOf: new Map([[runId, runId]]),
      };
      const key = followKey(thread);
      if (followed.has(key)) return;
      followed.set(key, thread);
      yield* save.pipe(changing.withPermit);
      yield* startAwaiting(thread, runId);
      yield* environmentId === undefined ? catchUp(threadId) : followThere(thread, environmentId);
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
