import { getStore } from "@netlify/blobs";
import type { Config, Context } from "@netlify/functions";
import { randomUUID } from "node:crypto";

const STORE_NAME = "portfolio-images";
const MAX_BYTES = 4.2 * 1024 * 1024; // stay safely under 4.5 MB binary function limit
const KEY_PATTERN = /^[a-zA-Z0-9_-]{8,80}$/;

function isAllowedImageType(type: string): boolean {
  return type.startsWith("image/") && !type.includes("svg");
}

export default async (req: Request, context: Context) => {
  const store = getStore({ name: STORE_NAME, consistency: "strong" });

  if (req.method === "POST") {
    const contentType = req.headers.get("content-type") || "";
    if (!isAllowedImageType(contentType)) {
      return Response.json(
        { error: "Only raster image uploads are allowed (PNG, JPG, WebP, GIF)." },
        { status: 400, headers: { "cache-control": "no-store" } }
      );
    }

    const arrayBuffer = await req.arrayBuffer();
    if (arrayBuffer.byteLength === 0 || arrayBuffer.byteLength > MAX_BYTES) {
      return Response.json(
        { error: "Image size must be between 1 byte and 4 MB." },
        { status: 400, headers: { "cache-control": "no-store" } }
      );
    }

    const key = randomUUID();
    await store.set(key, arrayBuffer, {
      metadata: { contentType },
    });

    return Response.json(
      { key, url: `/api/images/${key}` },
      { status: 201, headers: { "cache-control": "no-store" } }
    );
  }

  const key = context.params.key || "";
  if (!KEY_PATTERN.test(key)) {
    return Response.json(
      { error: "Invalid image key" },
      { status: 400, headers: { "cache-control": "no-store" } }
    );
  }

  if (req.method === "GET") {
    const entry = await store.getWithMetadata(key, {
      type: "arrayBuffer",
      consistency: "strong",
    });
    if (entry === null) {
      return new Response("Image not found", {
        status: 404,
        headers: { "cache-control": "no-store" },
      });
    }

    const contentType =
      typeof entry.metadata?.contentType === "string" && isAllowedImageType(entry.metadata.contentType)
        ? entry.metadata.contentType
        : "image/webp";

    return new Response(entry.data, {
      status: 200,
      headers: {
        "content-type": contentType,
        "cache-control": "public, max-age=31536000, immutable",
      },
    });
  }

  if (req.method === "DELETE") {
    await store.delete(key);
    return Response.json({ ok: true }, { status: 200, headers: { "cache-control": "no-store" } });
  }

  return Response.json({ error: "Method not allowed" }, { status: 405 });
};

export const config: Config = {
  path: ["/api/images", "/api/images/:key"],
  method: ["GET", "POST", "DELETE"],
};
