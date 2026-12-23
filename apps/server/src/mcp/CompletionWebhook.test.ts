import { expect, it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import { TestClock } from "effect/testing";
import {
  HttpClient,
  HttpClientError,
  type HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import * as ServerSettings from "../serverSettings.ts";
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
              ServerSettings.layerTest({
                completionWebhook: { url: "https://bot.example.com/hook?token=address-token", key },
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
