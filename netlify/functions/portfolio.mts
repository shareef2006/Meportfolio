import { getStore } from "@netlify/blobs";
import type { Config } from "@netlify/functions";

const STORE_NAME = "portfolio-data";
const DATA_KEY = "portfolio";

interface ProfileData {
  firstName: string;
  lastName: string;
  age: number | string;
  bio: string;
  phone: string;
  email: string;
  address: string;
  avatarDataUrl: string;
}

interface WorkItem {
  id: string;
  title: string;
  category: string;
  date: string;
  description: string;
  images: string[];
  createdAt: number;
}

interface PortfolioPayload {
  profile: ProfileData;
  works: WorkItem[];
  updatedAt: number;
}

const DEFAULT_PAYLOAD: PortfolioPayload = {
  profile: {
    firstName: "",
    lastName: "",
    age: "",
    bio: "",
    phone: "",
    email: "",
    address: "",
    avatarDataUrl: "",
  },
  works: [],
  updatedAt: 0,
};

function sanitizeString(value: unknown, maxLen = 5000): string {
  return typeof value === "string" ? value.slice(0, maxLen) : "";
}

function sanitizeImageUrl(value: unknown): string {
  if (typeof value !== "string") return "";
  if (value.startsWith("/api/images/") || value.startsWith("data:image/")) {
    return value;
  }
  return "";
}

function sanitizePayload(raw: unknown): PortfolioPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const input = raw as Partial<PortfolioPayload>;
  if (!input.profile || typeof input.profile !== "object" || !Array.isArray(input.works)) {
    return null;
  }

  const p = input.profile as Partial<ProfileData>;
  const ageVal =
    p.age === "" || p.age === null || p.age === undefined
      ? ""
      : Number.isFinite(Number(p.age))
        ? Number(p.age)
        : "";

  const works: WorkItem[] = input.works
    .filter((w) => w && typeof w === "object" && typeof w.id === "string")
    .map((w) => ({
      id: sanitizeString(w.id, 120),
      title: sanitizeString(w.title, 300),
      category: sanitizeString(w.category, 100),
      date: sanitizeString(w.date, 60),
      description: sanitizeString(w.description, 10000),
      images: Array.isArray(w.images)
        ? w.images.map(sanitizeImageUrl).filter(Boolean).slice(0, 40)
        : [],
      createdAt: Number.isFinite(Number(w.createdAt)) ? Number(w.createdAt) : Date.now(),
    }));

  return {
    profile: {
      firstName: sanitizeString(p.firstName, 200),
      lastName: sanitizeString(p.lastName, 200),
      age: ageVal,
      bio: sanitizeString(p.bio, 5000),
      phone: sanitizeString(p.phone, 100),
      email: sanitizeString(p.email, 200),
      address: sanitizeString(p.address, 1000),
      avatarDataUrl: sanitizeImageUrl(p.avatarDataUrl),
    },
    works,
    updatedAt: Date.now(),
  };
}

export default async (req: Request) => {
  const store = getStore({ name: STORE_NAME, consistency: "strong" });
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  };

  if (req.method === "GET") {
    const saved = await store.get(DATA_KEY, { type: "json", consistency: "strong" });
    return new Response(JSON.stringify(saved ?? DEFAULT_PAYLOAD), { status: 200, headers });
  }

  if (req.method === "PUT") {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return new Response(JSON.stringify({ error: "Invalid JSON body" }), { status: 400, headers });
    }

    const sanitized = sanitizePayload(body);
    if (!sanitized) {
      return new Response(JSON.stringify({ error: "Invalid portfolio payload" }), {
        status: 400,
        headers,
      });
    }

    await store.setJSON(DATA_KEY, sanitized);
    return new Response(JSON.stringify({ ok: true, updatedAt: sanitized.updatedAt }), {
      status: 200,
      headers,
    });
  }

  return new Response(JSON.stringify({ error: "Method not allowed" }), {
    status: 405,
    headers,
  });
};

export const config: Config = {
  path: "/api/portfolio",
  method: ["GET", "PUT"],
};
