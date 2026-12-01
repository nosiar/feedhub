import { execFile } from "node:child_process";
import { fetchAndStoreImage } from "./kakao-image-fetcher.js";
import { listKakaoImagesByFeedItem } from "../db/kakao-images-repo.js";
import type { Connector, FeedItem, FileAttachment } from "./types.js";

export interface KakaoChat {
  id: string;
  name: string;
}

interface KakaocliMessage {
  id: string;
  chat_id: string;
  sender_id: string;
  sender: string;
  text: string;
  attachment?: string;
  type: string;
  is_from_me: boolean;
  timestamp: string;
}

interface ParsedAttachment {
  imageUrls: string[];
  videoUrl?: string;
  fileAttachments?: FileAttachment[];
  linkPreview?: { title: string; description: string; imageUrl: string; url: string };
}

const FETCH_CONCURRENCY = 4;
const ITEM_CONCURRENCY = 4;
const INTERNAL_PREFIX = "/api/kakao/image/";

const IMAGE_EXTS = new Set(["jpg", "jpeg", "png", "gif", "webp", "heic", "heif", "bmp"]);
const VIDEO_EXTS = new Set(["mp4", "mov", "m4v", "webm"]);

const MIME_BY_EXT: Record<string, string> = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  zip: "application/zip",
  txt: "text/plain",
  csv: "text/csv",
};

function isHttpUrl(value: unknown): value is string {
  return typeof value === "string" && /^https?:\/\//i.test(value);
}

// KakaoTalk open-chat "feed" events (member join/leave, deleted messages, …)
// arrive as a message whose text is a JSON object carrying a top-level
// feedType and no human-readable content. Drop these from the feed.
function isFeedMessage(text: string | undefined): boolean {
  const t = text?.trim();
  if (!t || !t.startsWith("{") || !t.includes('"feedType"')) return false;
  try {
    const o = JSON.parse(t);
    return o !== null && typeof o === "object" && "feedType" in o;
  } catch {
    return false;
  }
}

function extOf(url: string): string {
  try {
    const path = new URL(url).pathname;
    const dot = path.lastIndexOf(".");
    if (dot < 0) return "";
    return path.slice(dot + 1).toLowerCase();
  } catch {
    return "";
  }
}

function fileNameFromUrl(url: string): string {
  try {
    const path = new URL(url).pathname;
    const slash = path.lastIndexOf("/");
    return slash < 0 ? path : path.slice(slash + 1);
  } catch {
    return "file";
  }
}

function parseAttachment(attachment?: string, bodyText?: string): ParsedAttachment {
  if (!attachment) return { imageUrls: [] };
  try {
    const data = JSON.parse(attachment);
    const scrap = data.universalScrapData;
    let linkPreview: ParsedAttachment["linkPreview"];
    if (scrap) {
      const title = scrap.title ?? scrap.universal?.C?.TI?.txt ?? "";
      const description = scrap.description ?? "";
      const imageUrl = scrap.image_url ?? scrap.universal?.C?.TH?.src ?? "";
      const url = scrap.canonical_url ?? scrap.requested_url ?? "";
      if (title && url) linkPreview = { title, description, imageUrl, url };
    }
    let urls: string[] = [];
    if (Array.isArray(data.imageUrls)) urls = data.imageUrls.filter(isHttpUrl);
    else if (isHttpUrl(data.url) && !scrap) urls = [data.url];

    const imageUrls: string[] = [];
    let videoUrl: string | undefined;
    const fileUrls: string[] = [];
    for (const url of urls) {
      const ext = extOf(url);
      if (IMAGE_EXTS.has(ext) || ext === "") {
        imageUrls.push(url);
      } else if (VIDEO_EXTS.has(ext)) {
        videoUrl ??= url;
      } else {
        fileUrls.push(url);
      }
    }

    // A lone file is usually titled by the message text, and the message-level
    // size belongs to it. Neither can be split across several files, so those
    // only apply when there is exactly one.
    const single = fileUrls.length === 1;
    const fileAttachments: FileAttachment[] = fileUrls.map((url) => {
      const guessedName = fileNameFromUrl(url);
      return {
        fileName: single ? bodyText?.trim() || guessedName : guessedName,
        mimeType: MIME_BY_EXT[extOf(url)] ?? "application/octet-stream",
        fileUrl: url,
        ...(single && typeof data.size === "number" ? { fileSize: data.size } : {}),
      };
    });

    return {
      imageUrls,
      ...(videoUrl ? { videoUrl } : {}),
      ...(fileAttachments.length > 0 ? { fileAttachments } : {}),
      ...(linkPreview ? { linkPreview } : {}),
    };
  } catch {
    return { imageUrls: [] };
  }
}

function run(bin: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { maxBuffer: 50 * 1024 * 1024, timeout: 15_000 }, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout);
    });
  });
}

async function mapWithConcurrency<I, O>(
  items: I[],
  limit: number,
  fn: (item: I, index: number) => Promise<O>,
): Promise<O[]> {
  const out: O[] = new Array(items.length);
  let next = 0;
  const workers = Array(Math.min(limit, items.length)).fill(0).map(async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

async function rewriteImagesForItem(item: FeedItem): Promise<void> {
  const meta = item.metadata as {
    imageUrls?: string[];
    linkPreview?: { imageUrl: string };
    chatId?: string;
  };
  const chatId = String(meta.chatId ?? "");

  const hasInlineImages = Array.isArray(meta.imageUrls) && meta.imageUrls.length > 0;
  const hasLinkImage = !!(meta.linkPreview && meta.linkPreview.imageUrl);
  if (!hasInlineImages && !hasLinkImage) return;

  const cached = await listKakaoImagesByFeedItem(item.id);
  const cachedByOrigUrl = new Map(
    cached.map((c) => [c.originalUrl, `${INTERNAL_PREFIX}${c._id}`]),
  );

  if (hasInlineImages) {
    meta.imageUrls = await mapWithConcurrency(meta.imageUrls!, FETCH_CONCURRENCY, async (url) => {
      if (url.startsWith(INTERNAL_PREFIX)) return url;
      const reused = cachedByOrigUrl.get(url);
      if (reused) return reused;
      const internal = await fetchAndStoreImage({
        url, feedItemId: item.id, chatId, pinned: false,
      });
      return internal ?? url;
    });
  }

  if (hasLinkImage) {
    const original = meta.linkPreview!.imageUrl;
    if (!original.startsWith(INTERNAL_PREFIX)) {
      const reused = cachedByOrigUrl.get(original);
      if (reused) {
        meta.linkPreview!.imageUrl = reused;
      } else {
        const internal = await fetchAndStoreImage({
          url: original, feedItemId: item.id, chatId, pinned: false,
        });
        if (internal) meta.linkPreview!.imageUrl = internal;
      }
    }
  }
}

export class KakaotalkConnector implements Connector {
  name = "kakaotalk" as const;
  private bin: string;
  private chats: KakaoChat[];

  constructor(bin: string, chats: KakaoChat[]) {
    this.bin = bin;
    this.chats = chats;
  }

  async sync(cursor: string | null): Promise<{ items: FeedItem[]; newCursor: string }> {
    const results = await Promise.allSettled(
      this.chats.map(async (chat) => {
        const args = [
          "messages", "--chat-id", chat.id, "--json", "--limit",
          cursor ? "10000" : "100", "--since", "7d",
        ];
        if (cursor) args.push("--after-id", cursor);
        const output = await run(this.bin, args);
        const messages: KakaocliMessage[] = JSON.parse(output);
        return messages.map((msg) => ({
          item: {
            id: msg.id,
            source: "kakaotalk" as const,
            title: chat.name,
            body: msg.text,
            author: msg.sender ?? (msg.is_from_me ? "나" : ""),
            timestamp: new Date(msg.timestamp),
            metadata: {
              chatId: msg.chat_id,
              senderId: msg.sender_id,
              isFromMe: msg.is_from_me,
              ...parseAttachment(msg.attachment, msg.text),
            },
          } satisfies FeedItem,
          msgId: msg.id,
          skip: isFeedMessage(msg.text),
        }));
      }),
    );

    const allItems: FeedItem[] = [];
    let maxId = cursor ?? "0";
    let failed = 0;
    results.forEach((result, i) => {
      if (result.status !== "fulfilled") {
        failed++;
        const chat = this.chats[i];
        console.error(`[kakaotalk] chat "${chat.name}" (${chat.id}) sync failed:`, result.reason);
        return;
      }
      for (const { item, msgId, skip } of result.value) {
        // Advance the cursor past feed events too, so they are not re-fetched.
        if (BigInt(msgId) > BigInt(maxId)) maxId = msgId;
        if (!skip) allItems.push(item);
      }
    });

    // Every chat failing means the kakaocli call itself is broken (missing
    // binary, unreadable DB) rather than "no new messages" — surface it so the
    // scheduler logs an error and the cursor is not advanced past the gap.
    if (failed > 0 && failed === this.chats.length) {
      throw new Error(`[kakaotalk] all ${failed} chat(s) failed to sync`);
    }

    await mapWithConcurrency(allItems, ITEM_CONCURRENCY, (item) => rewriteImagesForItem(item));

    allItems.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
    // One cursor covers every chat, so advancing it past a failed chat would
    // permanently skip that chat's messages up to maxId. Hold it instead; the
    // surviving chats' items are re-fetched next time and upserted idempotently.
    const newCursor = failed > 0 ? (cursor ?? "0") : maxId;
    return { items: allItems, newCursor };
  }
}
