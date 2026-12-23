import {
  idleCompactionOf,
  type OrchestrationV2Run,
  type OrchestrationV2RunStatus,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { cancelledBeforeStart, runOutcome } from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { withoutParentSpan } from "../serverActivation.ts";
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

/** Tells an outside MCP client, which has no thread to wake, that a turn of its thread ended. */
export class CompletionWebhook extends Context.Service<
  CompletionWebhook,
  {
    /** Whether settings hold a usable address and a key. */
    readonly enabled: Effect.Effect<boolean>;
    /**
     * Sends a notice when the launched run ends, and one for each turn the thread takes after it,
     * whoever starts it. Remembered in memory only: a server restart ends it, and repeating the
     * launch begins it again.
     */
    readonly follow: (launched: Omit<CompletionNotice, "outcome">) => Effect.Effect<void>;
    /** Posts a run's notice once, however often a launch retry asks. Failures are only logged. */
    readonly send: (notice: CompletionNotice) => Effect.Effect<void>;
  }
>()("t3/mcp/CompletionWebhook") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const http = yield* HttpClient.HttpClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const scope = yield* Effect.scope;
  const sent = new Set<string>();
  const followed = new Set<ThreadId>();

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

  const followThread = Effect.fn("CompletionWebhook.followThread")(function* (
    { threadId, projectId, runId: launchedRunId, link, title }: Omit<CompletionNotice, "outcome">,
    afterSequence: number,
  ) {
    /** The turn whose notice speaks for each run: its own, or the turn whose work woke it. */
    const turnOf = new Map<RunId, RunId>();
    const waiting = new Set<RunId>();

    const awaitTurn = Effect.fn("CompletionWebhook.awaitTurn")(
      function* (runId: RunId) {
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
        if (runId === launchedRunId) return yield* send({ ...notice, title });
        const { thread, runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
          runIds: [runId],
        });
        // A queued message that was removed, or steered into a running turn, never had a turn.
        const own = runs.find((candidate) => candidate.id === runId);
        if (own === undefined || cancelledBeforeStart(own)) return;
        yield* send({ ...notice, title: thread.title });
      },
      (effect, runId) =>
        effect.pipe(
          Effect.ignoreCause({ log: true }),
          Effect.ensuring(Effect.sync(() => waiting.delete(runId))),
        ),
    );
    const startTurn = (runId: RunId) => {
      turnOf.set(runId, runId);
      waiting.add(runId);
      return awaitTurn(runId).pipe(Effect.forkIn(scope), Effect.asVoid);
    };

    const onRunCreated = Effect.fn("CompletionWebhook.onRunCreated")(
      function* (run: OrchestrationV2Run) {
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
        const turns =
          causes.length > 0
            ? causes.flatMap((cause) => turnOf.get(cause) ?? [])
            : message?.notification === undefined
              ? []
              : [...waiting];
        const turn = turns.find((candidate) => waiting.has(candidate));
        if (turn === undefined) yield* startTurn(run.id);
        else turnOf.set(run.id, turn);
      },
      Effect.ignoreCause({ log: true }),
    );

    yield* startTurn(launchedRunId);
    yield* Stream.mergeAll(
      (["run.created", "thread.deleted"] as const).map((eventType) =>
        threads.streamStoredEventsFrom({ threadId, afterSequence, eventType }),
      ),
      { concurrency: "unbounded" },
    ).pipe(
      Stream.takeUntil(({ event }) => event.type === "thread.deleted"),
      Stream.runForEach(({ event }) =>
        event.type === "run.created" ? onRunCreated(event.payload) : Effect.void,
      ),
    );
  });

  const follow = Effect.fn("CompletionWebhook.follow")(
    function* (launched: Omit<CompletionNotice, "outcome">) {
      const { threadId } = launched;
      const afterSequence = yield* threads.getThreadEventSequence(threadId);
      if (followed.has(threadId)) return;
      followed.add(threadId);
      yield* followThread(launched, afterSequence).pipe(
        Effect.ignoreCause({ log: true }),
        Effect.ensuring(Effect.sync(() => followed.delete(threadId))),
        withoutParentSpan,
        Effect.forkIn(scope),
      );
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
