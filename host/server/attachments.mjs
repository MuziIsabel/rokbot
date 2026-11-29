import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { validateAgentId } from "./library.mjs";
import { check } from "./security.mjs";

export const ATTACHMENT_CHUNK_BYTES = 4 * 1024 * 1024;
export const ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;
export const ATTACHMENT_VIDEO_MAX_BYTES = 200 * 1024 * 1024;
export const UPLOAD_ATTACHMENT_JSON_LIMIT = 36 * 1024 * 1024;
const VIDEO_EXT_RE = /\.(mp4|mov|webm|mkv|avi|m4v|mpeg|mpg|ogv)$/i;

export function validateAttachmentFilename(rawName) {
  check(
    typeof rawName === "string" &&
      rawName.length > 0 &&
      Buffer.byteLength(rawName) <= 220 &&
      ![".", ".."].includes(rawName) &&
      !/[\\/\x00-\x1f\x7f]/.test(rawName),
    400,
    "附件文件名无效",
  );
  return rawName;
}

/**
 * Adapts the 1.27 single-request POST /api/uploadAttachment JSON payload
 * ({ agentId, filename, bytesBase64 }) onto the Host's existing
 * uploadAttachmentChunk RPC and returns { path }.
 */
export async function uploadAttachmentViaChunks(
  body,
  callHost,
  { chunkBytes = ATTACHMENT_CHUNK_BYTES, signal } = {},
) {
  const agentId = validateAgentId(body?.agentId);
  const rawName = validateAttachmentFilename(body?.filename);
  const rawBase64 = body?.bytesBase64;
  check(
    typeof rawBase64 === "string" && rawBase64.length > 0,
    400,
    "附件内容不能为空",
  );
  const normalizedBase64 = rawBase64.replace(/\s+/g, "");
  check(
    normalizedBase64.length > 0 &&
      normalizedBase64.length % 4 === 0 &&
      /^[A-Za-z0-9+/]*={0,2}$/.test(normalizedBase64),
    400,
    "附件内容编码无效",
  );
  const bytes = Buffer.from(normalizedBase64, "base64");
  check(bytes.length > 0, 400, "附件内容不能为空");
  const limit = VIDEO_EXT_RE.test(rawName)
    ? ATTACHMENT_VIDEO_MAX_BYTES
    : ATTACHMENT_MAX_BYTES;
  check(
    bytes.length <= limit,
    413,
    `附件大小超过 ${VIDEO_EXT_RE.test(rawName) ? "200 MB" : "25 MB"} 限制`,
  );

  const uploadId = randomUUID();
  const step = Math.max(1, Math.floor(chunkBytes));
  let committedPath = null;
  for (let offset = 0; offset < bytes.length; offset += step) {
    const end = Math.min(bytes.length, offset + step);
    const slice = bytes.subarray(offset, end);
    const chunkSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(120_000)])
      : AbortSignal.timeout(120_000);
    chunkSignal.throwIfAborted();
    const result = await callHost(
      "uploadAttachmentChunk",
      {
        agentId,
        uploadId,
        filename: rawName,
        offset,
        totalSize: bytes.length,
        bytesBase64: slice.toString("base64"),
      },
      { signal: chunkSignal },
    );
    if (result?.committedPath || result?.path) {
      committedPath = result.committedPath ?? result.path;
    }
  }
  check(
    typeof committedPath === "string" && committedPath.length > 0,
    502,
    "附件上传未完成，请重试",
  );
  return { path: committedPath };
}

export async function attachmentDataUrl(
  source,
  root,
  urlRoot = root,
  { authorizeAgent = null } = {},
) {
  let url;
  try {
    url = new URL(source);
  } catch {
    check(false, 400, "附件地址无效");
  }
  check(
    url.protocol === "file:" && !url.hostname && !url.search && !url.hash,
    400,
    "附件需要本地文件地址",
  );
  const pathname = fileURLToPath(url);
  const suffix = relative(resolve(urlRoot), pathname);
  const match = /^agents\/([a-f0-9-]+)\/attachments\/([a-zA-Z0-9._-]+)$/.exec(
    suffix,
  );
  check(match, 403, "附件不在允许的目录内");
  if (authorizeAgent) {
    check(await authorizeAgent(match[1]), 404, "附件不存在");
  }
  const base = await realpath(root);
  let filename;
  try {
    filename = await realpath(join(base, suffix));
  } catch {
    check(false, 404, "附件不存在");
  }
  check(filename.startsWith(`${base}${sep}`), 403, "附件不在允许的目录内");
  const mime = {
    ".png": "image/png",
    ".webp": "image/webp",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
  }[extname(filename).toLowerCase()];
  check(mime, 415, "不支持的附件图片格式");
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    check(
      stat.isFile() && stat.size <= 32 * 1024 * 1024,
      413,
      "附件过大或不是普通文件",
    );
    return {
      dataUrl: `data:${mime};base64,${(await file.readFile()).toString("base64")}`,
    };
  } finally {
    await file.close();
  }
}
