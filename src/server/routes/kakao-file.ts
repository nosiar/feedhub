// src/server/routes/kakao-file.ts
import type { FastifyInstance } from "fastify";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";

const HEADERS_TIMEOUT_MS = 15_000;
const MIME_RE = /^[\w.+-]+\/[\w.+-]+$/;

// Only proxy KakaoTalk's own CDN, so this route can't be used to fetch
// arbitrary (or internal) URLs through the server.
function isKakaoCdnUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:"
      && (u.hostname === "kakaocdn.net" || u.hostname.endsWith(".kakaocdn.net"));
  } catch {
    return false;
  }
}

function contentDisposition(name: string): string {
  const ext = /\.([A-Za-z0-9]{1,10})$/.exec(name)?.[1];
  const fallback = ext ? `file.${ext}` : "file";
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

// KakaoTalk's CDN serves attachments without a Content-Disposition, so a direct
// link downloads as "f_<hash>.pdf". Proxy it and restore the original name.
export function kakaoFileRoutes(app: FastifyInstance): void {
  app.get<{ Querystring: { url?: string; name?: string; type?: string } }>(
    "/api/kakao/file",
    async (req, reply) => {
      const { url, name, type } = req.query;
      if (!url || !isKakaoCdnUrl(url)) {
        return reply.status(400).send({ error: "url must be a kakaocdn.net https URL" });
      }

      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), HEADERS_TIMEOUT_MS);
      let res: Response;
      try {
        // Don't follow redirects: the target would skip the allowlist check above.
        res = await fetch(url, { signal: ctrl.signal, redirect: "manual" });
      } catch (err) {
        return reply.status(502).send({ error: `fetch failed: ${(err as Error).message}` });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok || !res.body) {
        return reply.status(res.status === 404 ? 404 : 502).send({ error: `upstream ${res.status}` });
      }

      const fileName = name?.trim() || new URL(url).pathname.split("/").pop() || "file";
      reply
        .header("Content-Type", type && MIME_RE.test(type) ? type : "application/octet-stream")
        .header("Content-Disposition", contentDisposition(fileName))
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "private, max-age=3600");
      const len = res.headers.get("content-length");
      if (len) reply.header("Content-Length", len);
      return reply.send(Readable.fromWeb(res.body as WebReadableStream));
    },
  );
}
