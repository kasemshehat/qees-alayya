// Qees Alayya - Cloudflare Pages Function
// Two endpoints in this one file (no SDK, no npm install, no build step):
//   POST /api/tryon          uploads the photos and starts a try-on, returns { id }
//   GET  /api/tryon?id=...   returns { status, resultUrl, message }
//
// The Clothsy API key is NOT in this file. It lives in the Pages environment
// variable CLOTHSY_API_KEY (Settings -> Environment variables -> Secret).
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
const UA = "QeesAlayya/1.0 (+https://github.com/kasemshehat/qees-alayya)";

const MSG = {
  NO_KEY: "السيرفر مش متظبط: مفتاح الـ API ناقص.",
  BAD_REQUEST: "الطلب مش مفهوم. جرّب تاني.",
  NO_PERSON: "ارفع صورتك الأول.",
  NO_GARMENT: "ارفع صورة اللبس أو حط رابط.",
  NOT_IMAGE: "الصيغة لازم JPEG أو PNG.",
  TOO_BIG: "الصورة كبيرة. خليها أقل من ٤ ميجا.",
  BAD_LINK: "الرابط مش راضي يفتح. نزّل صورة اللبس وارفعها.",
  GENERIC: "حصلت مشكلة. جرّب تاني.",
  UNKNOWN_ID: "رقم التجربة مش صحيح.",
  PERSON_PHOTO_REJECTED: "الصورة لازم تكون لشخص واحد بالغ وواضحة. جرّب صورة تانية.",
  IMAGE_REJECTED: "الصورة مش مناسبة. جرّب صورة تانية.",
  GARMENT_REJECTED: "اللبس ده مش متاح للتجربة. جرّب حاجة تانية.",
  IMAGE_TOO_LARGE: "الصورة كبيرة. خليها أقل من ٤ ميجا.",
  UNSUPPORTED_IMAGE: "الصيغة لازم JPEG أو PNG.",
  INSUFFICIENT_CREDITS: "مفيش تجارب كفاية في الحساب.",
  CONSENT_REQUIRED: "الموافقة مطلوبة.",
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

async function asImageFile(blob, baseName) {
  if (blob.size > MAX_BYTES) throw new Upstream(413, { code: "TOO_BIG" });
  const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  const type = sniffType(head);
  if (!type) throw new Upstream(400, { code: "NOT_IMAGE" });
  const ext = type === "image/png" ? "png" : "jpg";
  return new File([blob], baseName + "." + ext, { type });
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

async function imageFile(res) {
  const type = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  // A shop that answers with a page instead of the image is a bad link, not a
  // bad format. Real image bytes are checked by asImageFile below.
  if (type.startsWith("text/") || type.includes("html")) throw new Upstream(400, { code: "BAD_LINK" });
  const bytes = await res.arrayBuffer();
  if (bytes.byteLength < 1024) throw new Upstream(400, { code: "BAD_LINK" });
  return asImageFile(new Blob([bytes]), "garment");
}

// A shop link is fetched here, on the server, because the browser cannot read
// another site's page. We take the product image (og:image) and upload the
// bytes to Clothsy, which skips their "public HTTPS URL, no redirects" rules.
async function garmentFromLink(link) {
  let url;
  try {
    url = new URL(link);
  } catch (e) {
    throw new Upstream(400, { code: "BAD_LINK" });
  }
  if (url.protocol !== "https:") throw new Upstream(400, { code: "BAD_LINK" });

  const page = await fetch(url.toString(), {
    headers: { "user-agent": UA, accept: "text/html,image/jpeg,image/png" },
    redirect: "follow",
  });
  if (!page.ok) throw new Upstream(400, { code: "BAD_LINK" });

  const pageType = (page.headers.get("content-type") || "").toLowerCase();
  if (pageType.startsWith("image/")) return imageFile(page);
  if (!pageType.includes("html")) throw new Upstream(400, { code: "BAD_LINK" });

  const html = (await page.text()).slice(0, 400000);
  const imageUrl = metaImage(html, url.toString());
  if (!imageUrl) throw new Upstream(400, { code: "BAD_LINK" });

  const img = await fetch(imageUrl, {
    headers: { "user-agent": UA, accept: "image/jpeg,image/png" },
    redirect: "follow",
  });
  if (!img.ok) throw new Upstream(400, { code: "IMAGE_DOWNLOAD_FAILED" });
  return imageFile(img);
}

// One key per shopper click, so a retried request returns the same try-on
// instead of starting (and paying for) a second one.
function idempotencyKey(value) {
  const given = String(value || "").trim();
  if (/^[A-Za-z0-9_-]{8,128}$/.test(given)) return given;
  return crypto.randomUUID();
}

export async function onRequestPost({ request, env }) {
  if (!env.CLOTHSY_API_KEY) return fail(500, MSG.NO_KEY, "NO_KEY");

  let form;
  try {
    form = await request.formData();
  } catch (e) {
    return fail(400, MSG.BAD_REQUEST, "BAD_REQUEST");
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

  try {
    const personImageId = await uploadImage(env, person, "person");

    let garmentFile = hasGarmentFile ? garment : null;
    if (!garmentFile) garmentFile = await garmentFromLink(garmentUrl);
    const garmentImageId = await uploadImage(env, garmentFile, "garment");

    const body = { personImageId, garmentImageId, consent: true };
    if (title) body.title = title;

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
