import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import Fastify from "fastify";
import { kakaoFileRoutes } from "../../src/server/routes/kakao-file.js";

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

const CDN_URL =
  "https://talk.kakaocdn.net/dna/abc/f_f517c83b0321.pdf?credential=x&expires=1&signature=y";

function fileUrl(params: Record<string, string>): string {
  return `/api/kakao/file?${new URLSearchParams(params).toString()}`;
}

describe("GET /api/kakao/file", () => {
  let app: ReturnType<typeof Fastify>;
  beforeAll(async () => {
    app = Fastify({ logger: false });
    kakaoFileRoutes(app);
    await app.ready();
  });
  afterAll(async () => { await app.close(); });
  beforeEach(() => fetchMock.mockReset());

  it("streams the CDN file with the original file name and given mime type", async () => {
    fetchMock.mockResolvedValue(
      new Response("pdf-bytes", {
        status: 200,
        headers: { "content-type": "etc/pdf", "content-length": "9" },
      }),
    );
    const res = await app.inject({
      method: "GET",
      url: fileUrl({ url: CDN_URL, name: "2027 주택부동산전망.pdf", type: "application/pdf" }),
    });
    expect(fetchMock).toHaveBeenCalledWith(CDN_URL, expect.anything());
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/pdf");
    expect(res.headers["content-disposition"]).toBe(
      `attachment; filename="file.pdf"; filename*=UTF-8''${encodeURIComponent("2027 주택부동산전망.pdf")}`,
    );
    expect(res.body).toBe("pdf-bytes");
  });

  it("falls back to octet-stream for a malformed mime type", async () => {
    fetchMock.mockResolvedValue(new Response("x", { status: 200 }));
    const res = await app.inject({
      method: "GET",
      url: fileUrl({ url: CDN_URL, name: "a.pdf", type: "text/html\r\nX-Evil: 1" }),
    });
    expect(res.headers["content-type"]).toBe("application/octet-stream");
  });

  it.each([
    "https://evil.example.com/f.pdf",
    "https://kakaocdn.net.evil.com/f.pdf",
    "http://talk.kakaocdn.net/f.pdf",
    "http://localhost:3847/api/sync",
    "not a url",
  ])("rejects non-kakaocdn url %s without fetching", async (url) => {
    const res = await app.inject({ method: "GET", url: fileUrl({ url, name: "a.pdf" }) });
    expect(res.statusCode).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not follow redirects, which would bypass the host allowlist", async () => {
    fetchMock.mockResolvedValue(
      new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } }),
    );
    const res = await app.inject({ method: "GET", url: fileUrl({ url: CDN_URL, name: "a.pdf" }) });
    expect(fetchMock).toHaveBeenCalledWith(CDN_URL, expect.objectContaining({ redirect: "manual" }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(502);
  });

  it("sets nosniff so the proxied bytes are not reinterpreted", async () => {
    fetchMock.mockResolvedValue(new Response("x", { status: 200 }));
    const res = await app.inject({ method: "GET", url: fileUrl({ url: CDN_URL, name: "a.pdf" }) });
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("passes through an upstream 404 (e.g. expired link)", async () => {
    fetchMock.mockResolvedValue(new Response("nope", { status: 404 }));
    const res = await app.inject({ method: "GET", url: fileUrl({ url: CDN_URL, name: "a.pdf" }) });
    expect(res.statusCode).toBe(404);
  });
});
