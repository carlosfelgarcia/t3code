import type { OrchestrationV2RunStatus, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import * as ServerSettings from "../serverSettings.ts";

const ATTEMPT_TIMEOUT = "10 seconds";
const RETRIES = 2;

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

/** Tells an outside MCP client, which has no thread to wake, that a thread it launched ended. */
export class CompletionWebhook extends Context.Service<
  CompletionWebhook,
  {
    /** Whether settings hold a usable address and a key. */
    readonly enabled: Effect.Effect<boolean>;
    /** Posts a run's notice once, however often a launch retry asks. Failures are only logged. */
    readonly send: (notice: CompletionNotice) => Effect.Effect<void>;
  }
>()("t3/mcp/CompletionWebhook") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const http = yield* HttpClient.HttpClient;
  const sent = new Set<string>();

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

  return CompletionWebhook.of({ enabled: Effect.map(target, (to) => to !== undefined), send });
});

export const layer = Layer.effect(CompletionWebhook, make);
