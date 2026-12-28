import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { PeerLinkThreadReadError } from "@t3tools/contracts/peerLink";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { Provider, Story, Thread } from "../../testkit/story/Story.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { runOutcome } from "../orchestration-v2/RestartBackgroundNote.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerThreadRelay from "../peer/PeerThreadRelay.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { subscribeOrchestrationV2Thread } from "../ws.ts";
import * as CompletionWebhook from "./CompletionWebhook.ts";

const key = "webhook-secret-key";
const notice: CompletionWebhook.CompletionNotice = {
  threadId: ThreadId.make("thread:launched"),
  projectId: ProjectId.make("project:launched"),
  runId: RunId.make("run:launched"),
  outcome: "completed",
  link: "https://app.example.com/threads/1",
  title: "Worker",
};

const answers =
  (status: number, headers?: Record<string, string>) =>
  (request: HttpClientRequest.HttpClientRequest) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(null, { status, ...(headers && { headers }) }),
      ),
    );

it.effect.each([
  { name: "a receiver that never answers", answer: () => Effect.never, attempts: 3 },
  {
    name: "an unreachable receiver",
    answer: (request: HttpClientRequest.HttpClientRequest) =>
      Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request }),
        }),
      ),
    attempts: 3,
  },
  { name: "an unavailable receiver", answer: answers(503), attempts: 3 },
  { name: "a refused key", answer: answers(401), attempts: 1 },
  {
    name: "a redirect",
    answer: answers(302, { location: "https://elsewhere.example.com" }),
    attempts: 1,
  },
])("gives up on $name without failing or logging the key", ({ answer, attempts }) =>
  Effect.gen(function* () {
    let requests = 0;
    const logged: Array<string> = [];
    const layerHttp = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        requests += 1;
        return answer(request);
      }),
    );
    yield* Effect.gen(function* () {
      const webhook = yield* CompletionWebhook.CompletionWebhook;
      const sending = yield* Effect.forkChild(webhook.send(notice));
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(sending);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          CompletionWebhook.layer.pipe(
            Layer.provide(layerHttp),
            Layer.provide(
              McpToolkitSupport.makeMcpTestBaseLayer({
                settings: {
                  completionWebhook: {
                    url: "https://bot.example.com/hook?token=address-token",
                    key,
                  },
                },
              }),
            ),
          ),
          Logger.layer([
            Logger.map(Logger.formatJson, (line) => {
              logged.push(line);
            }),
          ]),
        ),
      ),
    );
    expect(requests).toBe(attempts);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("bot.example.com");
    expect(logged[0]).not.toContain(key);
    expect(logged[0]).not.toContain("address-token");
  }),
);

const story = Story.make({ name: "completion-webhook" });
const bot = Thread.ref("bot");
const fromBot = { createdBy: "agent", creationSource: "mcp" } as const;

const box = EnvironmentId.make("environment-box");

/** The link to `box`, whose threads are the story's, answered as its routes and tools answer. */
const layerLinkToBox = (link: { up: boolean; drop: Deferred.Deferred<void>; toolsUp: boolean }) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      const events = yield* OrchestrationEventStore.OrchestrationEventStore;
      const projectOf = (threadId: ThreadId) =>
        threads.getThreadShell(threadId).pipe(Effect.map((shell) => shell!.projectId));
      const unreachable = () =>
        new PeerLinkThreadReadError({ reason: "unreachable", label: "Box", message: "Asleep." });
      const toolFailed = () =>
        new OrchestratorMcpFailure({ code: "orchestration_error", message: "Asleep." });
      return Context.make(PeerThreadRelay.PeerThreadRelay, {
        subscribe: (input) =>
          (link.up
            ? Stream.unwrap(
                subscribeOrchestrationV2Thread({
                  threadId: input.threadId,
                  acceptBoundedSnapshot: true,
                  acceptCompactTurnItems: input.acceptCompactTurnItems === true,
                  acceptDedupedBodies: input.acceptDedupedBodies === true,
                  acceptTextDeltas: input.acceptTextDeltas === true,
                  acceptCompactItemBodies: input.acceptCompactItemBodies === true,
                }).pipe(
                  Effect.provideService(ThreadManagement.ThreadManagementService, threads),
                  Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, events),
                ),
              ).pipe(Stream.interruptWhen(Deferred.await(link.drop)), Stream.mapError(unreachable))
            : Stream.empty
          ).pipe(Stream.concat(Stream.fail(unreachable()))),
        historyPage: () => Effect.die("unused"),
        item: () => Effect.die("unused"),
      }).pipe(
        Context.add(PeerForwarding.PeerForwarding, {
          call: () => Effect.die("unused"),
          interruptThread: () => Effect.die("unused"),
          links: () => Effect.die("unused"),
          waitForThread: Effect.fn("test.waitForThread")(function* (_scope, _environmentId, input) {
            if (!link.toolsUp) return yield* toolFailed();
            const { run, resultRun, timedOut } = yield* threads.waitForThread({
              ...input,
              projectId: yield* projectOf(input.threadId),
              timeoutMs: input.timeoutMs!,
            });
            return {
              threadId: input.threadId,
              runId: run!.id,
              status: runOutcome(run!),
              timedOut,
              ...(resultRun && {
                resultRun: { runId: resultRun.id, status: runOutcome(resultRun) },
              }),
            };
          }, Effect.mapError(toolFailed)),
          readThread: Effect.fn("test.readThread")(function* (_scope, _environmentId, input) {
            const { thread, runs } = yield* threads.getThreadProjection(input.threadId);
            return {
              thread: { title: thread.title },
              recentRuns: runs.map((run) => ({ ...run, runId: run.id })),
            } as never;
          }, Effect.mapError(toolFailed)),
        }),
      );
    }),
  );

const where = [
  { name: "here", environmentId: undefined },
  { name: "in a linked environment", environmentId: box },
];

/** Steps that follow `bot` from its running first turn, and that take the next POST. */
const followedBot = Effect.fn("test.followedBot")(function* (
  environmentId: EnvironmentId | undefined,
) {
  const posts = yield* Queue.unbounded<unknown>();
  const link = { up: true, drop: yield* Deferred.make<void>(), toolsUp: true };
  const layerHttp = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.gen(function* () {
        const body = request.body._tag === "Uint8Array" ? request.body.body.slice() : null;
        yield* Queue.offer(posts, yield* Effect.promise(() => new Response(body).json()));
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }));
      }),
    ),
  );
  // Built once, so a second webhook service finds what the first one saved.
  const config = yield* Layer.build(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-completion-webhook-" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    ),
  );
  const servers = yield* Scope.fork(yield* Effect.scope);
  let server = yield* Scope.fork(servers);
  const layerWebhook = CompletionWebhook.layer.pipe(
    Layer.provide(layerHttp),
    Layer.provide(environmentId === undefined ? Layer.empty : layerLinkToBox(link)),
    Layer.provide(Layer.succeedContext(config)),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-laptop")),
        getDescriptor: Effect.die("unused"),
      }),
    ),
    Layer.provide(OrchestrationEventStore.layer),
    Layer.provide(ThreadManagement.layer),
    Layer.provide(CommandReceiptStore.layer),
    Layer.provide(
      ServerSettings.layerTest({ completionWebhook: { url: "https://bot.example.com", key } }),
    ),
  );
  const botThread = Orchestrator.OrchestratorV2.pipe(
    Effect.flatMap((orchestrator) => orchestrator.getThreadProjection(bot)),
    Effect.orDie,
  );
  const start = Effect.suspend(() => Layer.buildWithScope(Layer.fresh(layerWebhook), server)).pipe(
    Effect.orDie,
  );
  return {
    streamDrops: Story.use(
      "the linked thread's stream drops",
      Effect.suspend(() => {
        link.up = false;
        return Deferred.succeed(link.drop, undefined);
      }).pipe(Effect.asVoid),
    ),
    streamReturns: Story.use(
      "the linked thread's stream can be opened again",
      Effect.gen(function* () {
        link.drop = yield* Deferred.make<void>();
        link.up = true;
      }),
    ),
    toolsAnswer: (answer: boolean) =>
      Story.use(
        `the linked environment's tools ${answer ? "answer" : "do not answer"}`,
        Effect.sync(() => {
          link.toolsUp = answer;
        }),
      ),
    stopServer: Story.use(
      "the webhook's server stops",
      Effect.suspend(() => Scope.close(server, Exit.void)),
    ),
    startServer: Story.use(
      "the webhook's server starts again",
      Effect.gen(function* () {
        server = yield* Scope.fork(servers);
        yield* start;
      }),
    ),
    follow: Story.use(
      "follow the bot's launch",
      Effect.gen(function* () {
        const { thread, runs } = yield* botThread;
        const webhook = Context.get(yield* start, CompletionWebhook.CompletionWebhook);
        yield* webhook.follow({
          threadId: bot,
          environmentId,
          projectId: thread.projectId,
          runId: runs[0]!.id,
          link: notice.link,
          title: thread.title,
        });
      }),
    ),
    /** An extra POST before it would be the one taken here. */
    nextPostIsForRun: (index: number, outcome: string = "completed") =>
      Story.use(
        `the next POST is for run ${index}`,
        Effect.gen(function* () {
          const { thread, runs } = yield* botThread;
          expect(yield* Queue.take(posts)).toEqual({
            threadId: bot,
            projectId: thread.projectId,
            runId: runs[index]!.id,
            outcome,
            link: notice.link,
            title: thread.title,
          });
        }),
      ),
  };
});

it.effect.each(where)(
  "posts once for each later turn of a followed thread, and for no other thread: $name",
  ({ environmentId }) =>
    Effect.gen(function* () {
      const { follow, nextPostIsForRun } = yield* followedBot(environmentId);
      const mine = Thread.ref("mine");
      yield* story(
        Story.runningTurn(bot, "go"),
        follow,
        Story.emit(Provider.turnCompleted(bot)),
        nextPostIsForRun(0),

        Story.runningTurn(mine, "typed by the user"),
        Story.emit(Provider.turnCompleted(mine)),

        Story.when(Thread.send(bot, "now fix it", fromBot)),
        Story.turnStarts(bot, /now fix it$/),
        Story.when(Thread.steer(bot, "and the tests", fromBot)),
        Story.call(Provider.steerTurn, { threadId: bot }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(bot, { status: "completed" })),
        Story.when(Thread.queue(bot, "then commit", fromBot)),
        Story.emit(Provider.turnCompleted(bot)),
        nextPostIsForRun(1),
        Story.turnStarts(bot, /then commit$/),
        Story.emit(Provider.turnCompleted(bot)),
        nextPostIsForRun(2),

        Story.when(Thread.send(bot, "typed by the user")),
        Story.turnStarts(bot, "typed by the user"),
        Story.when(Thread.stop(bot)),
        Story.turnInterrupts(bot),
        nextPostIsForRun(3, "interrupted"),
      );
    }),
);

it.effect.each(where)(
  "follows a thread across a restart, without repeating a notice: $name",
  ({ environmentId }) =>
    Effect.gen(function* () {
      const { follow, nextPostIsForRun, startServer, stopServer } =
        yield* followedBot(environmentId);
      yield* story(
        Story.runningTurn(bot, "go"),
        follow,
        Story.emit(Provider.turnCompleted(bot)),
        nextPostIsForRun(0),

        Story.when(Thread.send(bot, "running at the restart", fromBot)),
        Story.turnStarts(bot, /running at the restart$/),
        stopServer,
        Story.when(Thread.queue(bot, "created during the restart", fromBot)),
        Story.emit(Provider.turnCompleted(bot)),
        Story.turnStarts(bot, /created during the restart$/),
        startServer,
        nextPostIsForRun(1),
        Story.emit(Provider.turnCompleted(bot)),
        nextPostIsForRun(2),

        stopServer,
        startServer,
        Story.when(Thread.send(bot, "sent to an idle thread", fromBot)),
        Story.turnStarts(bot, /sent to an idle thread$/),

        // The cut turn's notice waits for the run that continues it, which sends none of its own.
        stopServer,
        Story.reconcile("startup", { abortInFlightCalls: true }),
        startServer,
        Story.turnStarts(bot, /^Continue where you left off/),
        Story.emit(Provider.turnCompleted(bot)),
        nextPostIsForRun(3),
        Story.when(Thread.send(bot, "after it", fromBot)),
        Story.turnStarts(bot, /after it$/),
        Story.emit(Provider.turnCompleted(bot)),
        nextPostIsForRun(5),
      );
    }),
);

it.effect.each(where)(
  "posts nothing for a steer, a wake another turn waits for, or T3 Code's own upkeep: $name",
  ({ environmentId }) =>
    Effect.gen(function* () {
      const { follow, nextPostIsForRun } = yield* followedBot(environmentId);
      const child = Thread.ref("child");
      yield* story(
        Story.runningTurn(bot, "go"),
        follow,
        // A queued message sent into the running turn cancels its own run.
        Story.when(Thread.queue(bot, "and the docs", fromBot)),
        Story.when(Thread.promoteQueued(bot)),
        Story.call(Provider.steerTurn, { threadId: bot }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(bot, { status: "completed" })),
        Story.emit(Provider.turnCompleted(bot)),
        Story.runs(bot, ["completed", "cancelled"]),
        nextPostIsForRun(0),

        Story.when(Thread.send(bot, "delegate a review", fromBot)),
        Story.turnStarts(bot, /delegate a review$/),
        Story.when(Thread.delegate(bot, "review", { as: child, completionWake: "always" })),
        Story.turnStarts(child),
        Story.emit(Provider.turnCompleted(bot)),
        Story.emit(Provider.assistantMessage(child, "LGTM")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(bot, /LGTM/),
        Story.emit(Provider.assistantMessage(bot, "Reviewed")),
        Story.emit(Provider.turnCompleted(bot)),
        nextPostIsForRun(2),

        Story.when(Thread.send(bot, "/compact", { createdBy: "agent", creationSource: "server" })),
        Story.call(Provider.compactThread, { threadId: bot }),
        Story.succeed(Provider.compactThread),
        Story.emit(Provider.turnRunning(bot)),
        Story.emit(Provider.turnCompleted(bot)),

        Story.when(Thread.send(bot, "thanks", fromBot)),
        Story.turnStarts(bot, /thanks$/),
        Story.emit(Provider.turnCompleted(bot)),
        nextPostIsForRun(5),
      );
    }),
);

it.effect("catches up with a linked environment that was out of reach", () =>
  Effect.gen(function* () {
    const { follow, nextPostIsForRun, streamDrops, streamReturns, toolsAnswer } =
      yield* followedBot(box);
    const child = Thread.ref("child");
    yield* story(
      Story.runningTurn(bot, "go"),
      follow,
      Story.when(Thread.delegate(bot, "review", { as: child, completionWake: "always" })),
      Story.turnStarts(child),
      // The turn ends before the stream tells about the wake it waited for.
      streamDrops,
      Story.emit(Provider.turnCompleted(bot)),
      Story.emit(Provider.assistantMessage(child, "LGTM")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(bot, /LGTM/),
      Story.emit(Provider.assistantMessage(bot, "Reviewed")),
      Story.emit(Provider.turnCompleted(bot)),
      nextPostIsForRun(0),
      streamReturns,
      Story.advance("10 seconds"),
      toolsAnswer(false),
      Story.when(Thread.send(bot, "sent while the tools are down", fromBot)),
      Story.turnStarts(bot, /sent while the tools are down$/),
      Story.emit(Provider.turnCompleted(bot)),
      toolsAnswer(true),
      Story.advance("1 minute"),
      nextPostIsForRun(2),
    );
  }),
);
