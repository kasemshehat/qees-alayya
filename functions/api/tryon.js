// Qees Alayya - Cloudflare Pages Function
// Two endpoints in this one file (no SDK, no npm install, no build step):
//   POST /api/tryon          uploads the photos and starts a try-on, returns { id }
//   GET  /api/tryon?id=...   returns { status, resultUrl, message }
//
// The Clothsy API key is NOT in this file. It lives in the Pages environment
// variable CLOTHSY_API_KEY (Settings -> Environment variables -> Secret).
//
// This build is gated for a controlled demo: every POST must carry the access
// code from DEMO_CODE, the shopper must tick the consent box (the page sends
// consent=1), and a KV namespace (binding USAGE) holds a hard cap on try-ons.
//
// Contract checked against https://clothsyai.fabricvton.com/docs/api (Dec 2026):
//   POST /api/v1/images   multipart field "file" -> 201 { id: "img_...", expiresAt }
//   POST /api/v1/tryons   JSON, Idempotency-Key required -> 202 { id, status, pollUrl }
//     body: personImageId | personImageUrl, garmentImageId | garmentImageUrl,
//           title (optional, 120), consent: true
//   GET  /api/v1/tryons/{id} -> 200 { id, status: pending|success|failed, resultUrl, message }
//   Errors are { error, code }; image ids and result URLs last 24 hours.

const API = "https://api.clothsyai.fabricvton.com/api/v1";
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_PAGE_BYTES = 512 * 1024;
const UA = "QeesAlayya/1.0 (+https://github.com/kasemshehat/qees-alayya)";

const DEFAULT_TOTAL_CAP = 40;
const DEFAULT_IP_CAP = 5;

const MSG = {
  NO_KEY: "السيرفر مش متظبط: مفتاح الـ API ناقص.",
  NOT_CONFIGURED: "السيرفر مش متظبط. جرّب بعد شوية.",
  BAD_CODE: "كود الدخول مش صح.",
  CONSENT_REQUIRED: "الموافقة مطلوبة.",
  BAD_REQUEST: "الطلب مش مفهوم. جرّب تاني.",
  NO_PERSON: "ارفع صورتك الأول.",
  NO_GARMENT: "ارفع صورة اللبس أو حط رابط.",
  NOT_IMAGE: "الصيغة لازم JPEG أو PNG.",
  TOO_BIG: "الصورة كبيرة. خليها أقل من ٤ ميجا.",
  BAD_LINK: "الرابط مش راضي يفتح. نزّل صورة اللبس وارفعها.",
  GENERIC: "حصلت مشكلة. جرّب تاني.",
  UNKNOWN_ID: "رقم التجربة مش صح.",
  PERSON_PHOTO_REJECTED: "الصورة لازم تكون لشخص واحد بالغ وواضحة. جرّب صورة تانية.",
  IMAGE_REJECTED: "الصورة مش مناسبة. جرّب صورة تانية.",
  GARMENT_REJECTED: "اللبس ده مش متاح للتجربة. جرّب حاجة تانية.",
  IMAGE_TOO_LARGE: "الصورة كبيرة. خليها أقل من ٤ ميجا.",
  UNSUPPORTED_IMAGE: "الصيغة لازم JPEG أو PNG.",
  INSUFFICIENT_CREDITS: "مفيش تجارب كفاية في الحساب.",
  QUOTA_TOTAL: "التجارب المتاحة خلصت.",
  QUOTA_IP: "جرّبت كتير النهاردة. جرّب تاني بكرة.",
  INVALID_API_KEY: "مفتاح الـ API غلط أو متوقف.",
  RATE_LIMITED: "طلبات كتير في وقت قصير. استنى شوية وجرّب تاني.",
  INVALID_IMAGE_URL: "الرابط لازم يبدأ بـ https ويفتح الصورة على طول.",
  IMAGE_DOWNLOAD_FAILED: "مقدرناش نحمّل الصورة من الرابط. نزّلها وارفعها.",
  INVALID_IMAGE_ID: "الصورة انتهت صلاحيتها. ارفعها تاني.",
  MISSING_IDEMPOTENCY_KEY: "الطلب مش مكتمل. جرّب تاني.",
  METHOD_NOT_ALLOWED: "الطلب مش مفهوم. جرّب تاني.",
  INTERNAL_ERROR: "مشكلة مؤقتة من خدمة التجربة. جرّب تاني.",
  UNAVAILABLE: "الخدمة مش متاحة دلوقتي. جرّب بعد شوية.",
  START_FAILED: "التجربة ما بدأتش. جرّب تاني.",
  NOT_FOUND: "مفيش تجربة بالرقم ده.",
};

class Upstream extends Error {
  constructor(status, data) {
    super((data && data.error) || "upstream error");
    this.status = status || 502;
    this.code = (data && data.code) || "UPSTREAM_ERROR";
  }
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function fail(status, message, code) {
  return json({ message, code: code || null }, status);
}

function messageFor(err) {
  return MSG[err.code] || MSG.GENERIC;
}

function isFile(value) {
  return (
    value &&
    typeof value === "object" &&
    typeof value.arrayBuffer === "function" &&
    typeof value.size === "number"
  );
}

function concatBytes(parts) {
  let size = 0;
  for (const part of parts) size += part.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

// Clothsy only takes JPEG or PNG, so decide from the bytes, not from what the
// browser claimed. A phone picker can send an empty or wrong content type, and
// Clothsy would then answer 400 UNSUPPORTED_IMAGE for a perfectly good photo.
function sniffType(head) {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  if (
    head.length >= 8 &&
    head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 &&
    head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a
  ) return "image/png";
  return null;
}

// Phone photos carry EXIF: camera model, timestamps, and often GPS. None of it
// is needed to try on clothes, so drop the metadata segments before the bytes
// ever leave for the try-on service. JPEG: APP1-APP15 and COM (EXIF, XMP, GPS,
// IPTC, Photoshop blocks, comments). PNG: eXIf, tEXt, zTXt, iTXt chunks.
function stripJpeg(bytes) {
  const out = [bytes.subarray(0, 2)];
  let i = 2;
  let reachedScan = false;
  while (i + 4 <= bytes.length) {
    if (bytes[i] !== 0xff) return bytes;
    const marker = bytes[i + 1];
    if (marker === 0xda) {
      out.push(bytes.subarray(i));
      reachedScan = true;
      break;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      out.push(bytes.subarray(i, i + 2));
      i += 2;
      continue;
    }
    if (i + 4 > bytes.length) return bytes;
    const length = (bytes[i + 2] << 8) | bytes[i + 3];
    if (length < 2) return bytes;
    const end = i + 2 + length;
    if (end > bytes.length) return bytes;
    const drop = (marker >= 0xe1 && marker <= 0xef) || marker === 0xfe;
    if (!drop) out.push(bytes.subarray(i, end));
    i = end;
  }
  if (!reachedScan) return bytes;
  return concatBytes(out);
}

function stripPng(bytes) {
  const drop = { eXIf: 1, tEXt: 1, zTXt: 1, iTXt: 1 };
  const out = [bytes.subarray(0, 8)];
  let i = 8;
  while (i + 12 <= bytes.length) {
    const length =
      (bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3];
    if (length < 0) return bytes;
    const type = String.fromCharCode(bytes[i + 4], bytes[i + 5], bytes[i + 6], bytes[i + 7]);
    const end = i + 12 + length;
    if (end > bytes.length) return bytes;
    if (!drop[type]) out.push(bytes.subarray(i, end));
    if (type === "IEND") break;
    i = end;
  }
  return concatBytes(out);
}

async function asImageFile(blob, baseName) {
  if (blob.size > MAX_BYTES) throw new Upstream(413, { code: "TOO_BIG" });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const type = sniffType(bytes.subarray(0, 12));
  if (!type) throw new Upstream(400, { code: "NOT_IMAGE" });
  const clean = type === "image/jpeg" ? stripJpeg(bytes) : stripPng(bytes);
  const ext = type === "image/png" ? "png" : "jpg";
  return new File([clean], baseName + "." + ext, { type });
}

async function clothsy(env, path, init) {
  const options = Object.assign({}, init || {});
  options.headers = Object.assign(
    {
      authorization: "Bearer " + env.CLOTHSY_API_KEY,
      accept: "application/json",
    },
    (init && init.headers) || {}
  );
  const res = await fetch(API + path, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Upstream(res.status, data);
  return data;
}

// POST /images takes one multipart field called "file" and returns { id }.
// Uploading is free and the id works for 24 hours.
async function uploadImage(env, file, name) {
  const image = await asImageFile(file, name);
  const form = new FormData();
  form.append("file", image, image.name);
  const res = await fetch(API + "/images", {
    method: "POST",
    headers: {
      authorization: "Bearer " + env.CLOTHSY_API_KEY,
      accept: "application/json",
    },
    body: form,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.id) throw new Upstream(res.status, data);
  return data.id;
}

function metaImage(html, pageUrl) {
  const patterns = [
    /<meta[^>]+(?:property|name)=["']og:image(?::secure_url)?["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']og:image(?::secure_url)?["']/i,
    /<meta[^>]+name=["']twitter:image(?::src)?["'][^>]+content=["']([^"']+)["']/i,
    /<link[^>]+rel=["']image_src["'][^>]+href=["']([^"']+)["']/i,
  ];
  for (const pattern of patterns) {
    const found = html.match(pattern);
    if (found && found[1]) {
      try {
        return new URL(found[1], pageUrl).toString();
      } catch (e) {
        // keep trying the other patterns
      }
    }
  }
  return null;
}

// Read a response body but never past `limit` bytes, so a huge page or a
// mislabelled file cannot pull an unbounded amount into the Worker.
async function readCapped(res, limit) {
  const reader = res.body && typeof res.body.getReader === "function" ? res.body.getReader() : null;
  if (!reader) {
    const buf = new Uint8Array(await res.arrayBuffer());
    return buf.byteLength > limit ? null : buf;
  }
  const chunks = [];
  let size = 0;
  while (true) {
    const step = await reader.read();
    if (step.done) break;
    size += step.value.byteLength;
    if (size > limit) {
      try {
        await reader.cancel();
      } catch (e) {
        // already gone
      }
      return null;
    }
    chunks.push(step.value);
  }
  return concatBytes(chunks);
}

function declaredTooBig(res, limit) {
  const header = res.headers.get("content-length");
  if (!header) return false;
  const size = Number.parseInt(header, 10);
  return Number.isFinite(size) && size > limit;
}

async function garmentFromLink(link) {
  let url;
  try {
    url = new URL(link);
  } catch (e) {
    throw new Upstream(400, { code: "BAD_LINK" });
  }
  if (url.protocol !== "https:") throw new Upstream(400, { code: "BAD_LINK" });

  // No redirects: a shop that bounces elsewhere is treated as a bad link, so the
  // server never follows a link out of the https URL the shopper typed.
  const page = await fetch(url.toString(), {
    headers: { "user-agent": UA, accept: "text/html,image/jpeg,image/png" },
    redirect: "manual",
  });
  if (page.status >= 300 && page.status < 400) throw new Upstream(400, { code: "BAD_LINK" });
  if (!page.ok) throw new Upstream(400, { code: "BAD_LINK" });

  const pageType = (page.headers.get("content-type") || "").toLowerCase();
  if (pageType.startsWith("image/")) {
    if (declaredTooBig(page, MAX_BYTES)) throw new Upstream(413, { code: "TOO_BIG" });
    const bytes = await readCapped(page, MAX_BYTES);
    if (!bytes) throw new Upstream(413, { code: "TOO_BIG" });
    if (bytes.byteLength < 1024) throw new Upstream(400, { code: "BAD_LINK" });
    return asImageFile(new Blob([bytes]), "garment");
  }
  if (!pageType.includes("html")) throw new Upstream(400, { code: "BAD_LINK" });

  const pageBytes = await readCapped(page, MAX_PAGE_BYTES);
  if (!pageBytes) throw new Upstream(400, { code: "BAD_LINK" });
  const html = new TextDecoder("utf-8").decode(pageBytes);
  const imageUrl = metaImage(html, url.toString());
  if (!imageUrl) throw new Upstream(400, { code: "BAD_LINK" });

  const target = new URL(imageUrl);
  if (target.protocol !== "https:") throw new Upstream(400, { code: "BAD_LINK" });

  const img = await fetch(target.toString(), {
    headers: { "user-agent": UA, accept: "image/jpeg,image/png" },
    redirect: "manual",
  });
  if (img.status >= 300 && img.status < 400) throw new Upstream(400, { code: "BAD_LINK" });
  if (!img.ok) throw new Upstream(400, { code: "IMAGE_DOWNLOAD_FAILED" });
  if (declaredTooBig(img, MAX_BYTES)) throw new Upstream(413, { code: "TOO_BIG" });
  const bytes = await readCapped(img, MAX_BYTES);
  if (!bytes) throw new Upstream(413, { code: "TOO_BIG" });
  if (bytes.byteLength < 1024) throw new Upstream(400, { code: "BAD_LINK" });
  return asImageFile(new Blob([bytes]), "garment");
}

// One key per shopper click, so a retried request returns the same try-on
// instead of starting (and paying for) a second one.
function idempotencyKey(value) {
  const given = String(value || "").trim();
  if (/^[A-Za-z0-9_-]{8,128}$/.test(given)) return given;
  return crypto.randomUUID();
}

// Constant-time-ish compare so the access code is not checked by early exit.
function sameCode(given, expected) {
  const a = String(given || "");
  const b = String(expected || "");
  if (!b) return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function positiveInt(value, fallback) {
  const n = Number.parseInt(String(value || ""), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// Hard cap kept in KV (binding USAGE). Two counters: one for the whole demo and
// one per IP per day. KV is eventually consistent, so treat this as a firm
// budget, not a bank ledger.
async function quotaCheck(env, ip) {
  if (!env.USAGE) return fail(503, MSG.NOT_CONFIGURED, "NOT_CONFIGURED");
  const totalCap = positiveInt(env.USAGE_TOTAL_CAP, DEFAULT_TOTAL_CAP);
  const ipCap = positiveInt(env.USAGE_PER_IP_DAY, DEFAULT_IP_CAP);
  const day = new Date().toISOString().slice(0, 10);
  const totalKey = "tryons:total";
  const ipKey = "tryons:ip:" + (ip || "unknown") + ":" + day;
  const [totalRaw, ipRaw] = await Promise.all([
    env.USAGE.get(totalKey),
    env.USAGE.get(ipKey),
  ]);
  const total = Number.parseInt(totalRaw || "0", 10) || 0;
  const perIp = Number.parseInt(ipRaw || "0", 10) || 0;
  if (total >= totalCap) return fail(429, MSG.QUOTA_TOTAL, "QUOTA_TOTAL");
  if (perIp >= ipCap) return fail(429, MSG.QUOTA_IP, "QUOTA_IP");
  return null;
}

async function quotaSpend(env, ip) {
  if (!env.USAGE) return;
  const day = new Date().toISOString().slice(0, 10);
  const totalKey = "tryons:total";
  const ipKey = "tryons:ip:" + (ip || "unknown") + ":" + day;
  const [totalRaw, ipRaw] = await Promise.all([
    env.USAGE.get(totalKey),
    env.USAGE.get(ipKey),
  ]);
  const total = (Number.parseInt(totalRaw || "0", 10) || 0) + 1;
  const perIp = (Number.parseInt(ipRaw || "0", 10) || 0) + 1;
  await Promise.all([
    env.USAGE.put(totalKey, String(total)),
    env.USAGE.put(ipKey, String(perIp), { expirationTtl: 172800 }),
  ]);
}

export async function onRequestPost({ request, env }) {
  // 1. Access code: the page is public, the intake is not.
  if (!env.DEMO_CODE) return fail(503, MSG.NOT_CONFIGURED, "NOT_CONFIGURED");

  let form;
  try {
    form = await request.formData();
  } catch (e) {
    return fail(400, MSG.BAD_REQUEST, "BAD_REQUEST");
  }

  if (!sameCode(form.get("code"), env.DEMO_CODE)) return fail(403, MSG.BAD_CODE, "BAD_CODE");

  // 2. Consent has to arrive with the request, not just be ticked in the browser.
  const consent = String(form.get("consent") || "").toLowerCase();
  if (!["1", "true", "on", "yes"].includes(consent)) {
    return fail(400, MSG.CONSENT_REQUIRED, "CONSENT_REQUIRED");
  }

  const person = form.get("person");
  if (!isFile(person) || person.size === 0) return fail(400, MSG.NO_PERSON, "NO_PERSON");
  if (person.size > MAX_BYTES) return fail(413, MSG.TOO_BIG, "IMAGE_TOO_LARGE");

  const garment = form.get("garment");
  const garmentUrl = String(form.get("garmentUrl") || "").trim();
  const title = String(form.get("title") || "").trim().slice(0, 120);

  const hasGarmentFile = isFile(garment) && garment.size > 0;
  if (hasGarmentFile) {
    if (garment.size > MAX_BYTES) return fail(413, MSG.TOO_BIG, "IMAGE_TOO_LARGE");
  } else if (!garmentUrl) {
    return fail(400, MSG.NO_GARMENT, "NO_GARMENT");
  }

  // 3. Usage cap before any work that costs credits.
  const ip = request.headers.get("cf-connecting-ip") || "";
  const blocked = await quotaCheck(env, ip);
  if (blocked) return blocked;

  // 4. Key last: nothing reaches Clothsy without it.
  if (!env.CLOTHSY_API_KEY) return fail(500, MSG.NO_KEY, "NO_KEY");

  try {
    const personImageId = await uploadImage(env, person, "person");

    let garmentFile = hasGarmentFile ? garment : null;
    if (!garmentFile) garmentFile = await garmentFromLink(garmentUrl);
    const garmentImageId = await uploadImage(env, garmentFile, "garment");

    const body = { personImageId, garmentImageId, consent: true };
    if (title) body.title = title;

    await quotaSpend(env, ip);

    const started = await clothsy(env, "/tryons", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": idempotencyKey(form.get("requestId")),
      },
      body: JSON.stringify(body),
    });

    if (!started.id) return fail(502, MSG.GENERIC, "UPSTREAM_ERROR");
    return json({ id: started.id, status: started.status || "pending" });
  } catch (err) {
    if (err instanceof Upstream) {
      const passthrough = [400, 402, 403, 413, 422, 429];
      const status = passthrough.includes(err.status) ? err.status : 502;
      return fail(status, messageFor(err), err.code);
    }
    return fail(502, MSG.GENERIC, "UPSTREAM_ERROR");
  }
}

export async function onRequestGet({ request, env }) {
  if (!env.CLOTHSY_API_KEY) return fail(500, MSG.NO_KEY, "NO_KEY");

  const id = new URL(request.url).searchParams.get("id") || "";
  if (!/^[A-Za-z0-9-]{6,64}$/.test(id)) return fail(400, MSG.UNKNOWN_ID, "UNKNOWN_ID");

  try {
    const data = await clothsy(env, "/tryons/" + encodeURIComponent(id), { method: "GET" });
    return json({
      status: data.status || "pending",
      resultUrl: data.resultUrl || null,
      message: data.message || null,
    });
  } catch (err) {
    if (err instanceof Upstream && err.status === 404) {
      return fail(404, MSG.NOT_FOUND, "NOT_FOUND");
    }
    if (err instanceof Upstream && err.status === 429) {
      return fail(429, messageFor(err), err.code);
    }
    if (err instanceof Upstream) return fail(502, messageFor(err), err.code);
    return fail(502, MSG.GENERIC, "UPSTREAM_ERROR");
  }
}
