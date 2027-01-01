import {
  ATTACHMENT_UPLOAD_URL_TTL_MS,
  AttachmentCreateUploadUrlResult,
} from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { readImageDimensions } from "@t3tools/shared/imageDimensions";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as PendingUploadOwners from "../assets/PendingUploadOwners.ts";
import { PENDING_ATTACHMENT_MAX_AGE_MS, resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { attachmentIsPendingUpload } from "../orchestration-v2/AttachmentClaims.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

const refused = (message: string) =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: `${message} No thread was created.`,
  });

const notUploaded = (message: string) =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: `${message} No thread was created.`,
  });

interface Launch {
  /** Who prepared the uploads here. */
  readonly owner: string;
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  /** Calls a tool there with the caller's own limits. */
  readonly callPeer: <S extends Schema.Decoder<unknown>>(
    tool: string,
    input: Record<string, unknown>,
    success: S,
  ) => Effect.Effect<S["Type"], OrchestratorMcpFailure>;
}

/** Takes the images a caller uploaded here along to a launch in a linked environment. */
export const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const owners = yield* PendingUploadOwners.PendingUploadOwners;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const httpClient = yield* HttpClient.HttpClient;

  /** One message for a stranger's upload and an unknown id, so neither reveals the other. */
  const readImage = Effect.fn("LaunchImages.readImage")(function* (
    owner: string,
    image: ChatAttachment,
  ) {
    if (image.type !== "image") {
      return yield* refused(
        `'${image.name}' is not an image. A launch in a linked environment can carry only images.`,
      );
    }
    if (!attachmentIsPendingUpload(image) || !owners.owns(image.id, owner)) {
      return yield* refused(
        `Image '${image.name}' is not a pending upload you prepared here with t3_attachment_prepare_upload.`,
      );
    }
    const missing = refused(
      `Image '${image.name}' has not been uploaded here, or its upload expired. Prepare and upload it again.`,
    );
    const path = resolveAttachmentPathById({
      attachmentsDir: config.attachmentsDir,
      attachmentId: image.id,
    });
    if (path === null) return yield* missing;
    const info = yield* fileSystem.stat(path).pipe(Effect.mapError(() => missing));
    const uploadedAt = Option.match(info.mtime, {
      onNone: () => 0,
      onSome: (modified) => modified.getTime(),
    });
    if ((yield* Clock.currentTimeMillis) - uploadedAt > PENDING_ATTACHMENT_MAX_AGE_MS) {
      return yield* missing;
    }
    if (Number(info.size) !== image.sizeBytes) {
      return yield* refused(
        `Image '${image.name}' is ${info.size} bytes here, not the ${image.sizeBytes} given.`,
      );
    }
    const bytes = yield* fileSystem.readFile(path).pipe(Effect.mapError(() => missing));
    const mimeType = imageMimeTypeFromBytes(bytes);
    if (mimeType !== image.mimeType.toLowerCase() || readImageDimensions(bytes) === null) {
      return yield* refused(
        `Image '${image.name}' does not hold a readable ${image.mimeType} image. Upload a PNG, JPEG, GIF or WebP under its real type.`,
      );
    }
    return { image: { ...image, mimeType }, bytes };
  });

  const upload = Effect.fn("LaunchImages.upload")(function* (
    { environmentId, callPeer }: Launch,
    { image, bytes }: Effect.Success<ReturnType<typeof readImage>>,
    prepared: (attachmentId: string) => void,
  ) {
    const { name, mimeType, sizeBytes } = image;
    const target = yield* callPeer(
      "t3_attachment_prepare_upload",
      { upload: { type: "image", name, mimeType, sizeBytes } },
      AttachmentCreateUploadUrlResult,
    );
    prepared(target.attachmentId);
    const { url } = yield* links
      .resolve(environmentId)
      .pipe(Effect.mapError((error) => notUploaded(error.message)));
    // Neither an error nor a trace may hold the signed URL, and no redirect may take the picture
    // to an address that is not the link's.
    const response = yield* httpClient
      .execute(
        HttpClientRequest.post(`${url}${target.relativeUrl}`).pipe(
          HttpClientRequest.setBody(HttpBody.uint8Array(bytes, mimeType)),
        ),
      )
      .pipe(
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.timeout(ATTACHMENT_UPLOAD_URL_TTL_MS),
        Effect.mapError(() =>
          notUploaded(`The linked environment stopped answering while it received '${name}'.`),
        ),
      );
    if (response.status !== 204) {
      return yield* notUploaded(
        `The linked environment refused image '${name}' (HTTP ${response.status}).`,
      );
    }
    return { ...image, id: target.attachmentId };
  });

  /**
   * Runs `launch` with the images' ids there. Every image is checked before anything leaves. The
   * uploads there are discarded once the launch has answered, which has its own copies by then; a
   * launch that may still be running keeps them, and the sweep there takes them after a day. The
   * uploads here stay for a retry, as for a launch here.
   */
  const carry = Effect.fn("LaunchImages.carry")(function* <A>(
    input: Launch,
    launch: (
      attachments: ReadonlyArray<Record<string, unknown>>,
    ) => Effect.Effect<A, OrchestratorMcpFailure>,
  ) {
    const { attachments, owner, callPeer } = input;
    if (new Set(attachments.map(({ id }) => id)).size !== attachments.length) {
      return yield* refused("The same image is attached twice.");
    }
    const images = yield* Effect.forEach(attachments, (image) => readImage(owner, image));
    const there: Array<string> = [];
    let launching = false;
    const discard = Effect.suspend(() =>
      Effect.forEach(
        there,
        (attachmentId) =>
          callPeer("t3_attachment_discard", { attachmentId }, Schema.Struct({})).pipe(
            Effect.interruptible,
            Effect.timeout("10 seconds"),
            Effect.ignore,
          ),
        { concurrency: "unbounded", discard: true },
      ),
    );
    return yield* Effect.forEach(images, (image) =>
      upload(input, image, (attachmentId) => there.push(attachmentId)),
    ).pipe(
      Effect.tap(() => Effect.sync(() => (launching = true))),
      Effect.flatMap(launch),
      Effect.onExit((exit) => (launching && outcomeUnknown(exit) ? Effect.void : discard)),
    );
  });

  return { carry };
});

/** Whether a launch may still be running there: cut off here, or its reply was lost. */
const outcomeUnknown = (exit: Exit.Exit<unknown, OrchestratorMcpFailure>) => {
  if (Exit.isSuccess(exit)) return false;
  const failure = Cause.findErrorOption(exit.cause);
  return (
    Option.isNone(failure) ||
    (PeerMcpClient.isPeerTransportFailure(failure.value) && failure.value.mayHaveRun)
  );
};
