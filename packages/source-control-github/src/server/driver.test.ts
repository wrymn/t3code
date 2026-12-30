import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeIsRepositoryStarred, makeStarRepository } from "./driver.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubRest from "./GitHubRest.ts";

describe("starred", () => {
  it.effect("checks and stars only a valid repository, true only on 204", () => {
    const paths: Array<string> = [];
    let account = "default";
    const starred = new Set(["user/starred/pingdotgg/t3code"]);
    const api = Layer.mock(GitHubRest.GitHubRest)({
      withRepositoryAccount: ({ repository }, effect) =>
        Effect.suspend(() => {
          account = `for ${repository}`;
          return effect;
        }).pipe(Effect.ensuring(Effect.sync(() => (account = "default")))),
      rest: (input) =>
        Effect.suspend(() => {
          paths.push(`${input.method ?? "GET"} ${input.path} ${account}`);
          return starred.has(input.path)
            ? Effect.succeed({
                status: 204,
                headers: {},
                body: "",
                truncated: false,
                invalidUtf8: false,
              })
            : Effect.fail(
                new GitHubRequestPolicy.GitHubApiNotFoundError({
                  host: input.host,
                  operation: input.operation,
                }),
              );
        }),
    });
    return Effect.gen(function* () {
      const isStarred = yield* makeIsRepositoryStarred;
      const star = yield* makeStarRepository;
      assert.isTrue(yield* isStarred("github.com", "pingdotgg/t3code"));
      assert.isFalse(yield* isStarred("github.com", "pingdotgg/uploadthing"));
      assert.isFalse(yield* isStarred("github.com", "pingdotgg/t3code/../../user"));
      assert.isFalse(yield* isStarred("github.com", "../repos"));
      assert.isTrue(yield* star("github.com", "pingdotgg/t3code"));
      assert.isFalse(yield* star("github.com", "pingdotgg/uploadthing"));
      assert.isFalse(yield* star("github.com", "pingdotgg/t3code/../../user"));
      assert.isFalse(yield* star("github.com", "../repos"));
      assert.deepStrictEqual(paths, [
        "GET user/starred/pingdotgg/t3code for pingdotgg/t3code",
        "GET user/starred/pingdotgg/uploadthing for pingdotgg/uploadthing",
        "PUT user/starred/pingdotgg/t3code for pingdotgg/t3code",
        "PUT user/starred/pingdotgg/uploadthing for pingdotgg/uploadthing",
      ]);
    }).pipe(Effect.provide(api));
  });
});
