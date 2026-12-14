// Qees Alayya - Cloudflare Pages Function
// Two endpoints in this one file (no SDK, no npm install, no build step):
//   POST /api/tryon          uploads the photos and starts a try-on, returns { id }
//   GET  /api/tryon?id=...   returns { status, resultUrl, message }
//
// The Clothsy API key is NOT in this file. It lives in the Pages environment
// variable CLOTHSY_API_KEY (Settings -> Environment variables -> Secret).

const API = "https://api.clothsyai.fabricvton.com/api/v1";
const MAX_BYTES = 4 * 1024 * 1024;
const IMAGE_TYPES = ["image/jpeg", "image/png"];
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

function isImageFile(file) {
  if (IMAGE_TYPES.includes((file.type || "").toLowerCase())) return true;
  // Some Android pickers send an empty type; fall back to the file name.
  const name = (file.name || "").toLowerCase();
  return !file.type && (name.endsWith(".jpg") || name.endsWith(".jpeg") || name.endsWith(".png"));
}

async function clothsy(env, path, init) {
  const options = Object.assign({}, init || {});
  options.headers = Object.assign(
    { authorization: "Bearer " + env.CLOTHSY_API_KEY },
    (init && init.headers) || {}
  );
  const res = await fetch(API + path, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Upstream(res.status, data);
  return data;
}

async function uploadImage(env, file, name) {
  const form = new FormData();
  form.append("file", file, file.name || name);
  const res = await fetch(API + "/images", {
    method: "POST",
    headers: { authorization: "Bearer " + env.CLOTHSY_API_KEY },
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
  if (!IMAGE_TYPES.includes(type)) throw new Upstream(400, { code: "NOT_IMAGE" });
  const bytes = await res.arrayBuffer();
  if (bytes.byteLength > MAX_BYTES) throw new Upstream(413, { code: "TOO_BIG" });
  if (bytes.byteLength < 1024) throw new Upstream(400, { code: "BAD_LINK" });
  const ext = type === "image/png" ? "png" : "jpg";
  return new File([bytes], "garment." + ext, { type });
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
  if (!isImageFile(person)) return fail(400, MSG.NOT_IMAGE, "UNSUPPORTED_IMAGE");
  if (person.size > MAX_BYTES) return fail(413, MSG.TOO_BIG, "IMAGE_TOO_LARGE");

  const garment = form.get("garment");
  const garmentUrl = String(form.get("garmentUrl") || "").trim();
  const title = String(form.get("title") || "").trim().slice(0, 120);

  const hasGarmentFile = isFile(garment) && garment.size > 0;
  if (hasGarmentFile) {
    if (!isImageFile(garment)) return fail(400, MSG.NOT_IMAGE, "UNSUPPORTED_IMAGE");
    if (garment.size > MAX_BYTES) return fail(413, MSG.TOO_BIG, "IMAGE_TOO_LARGE");
  } else if (!garmentUrl) {
    return fail(400, MSG.NO_GARMENT, "NO_GARMENT");
  }

  try {
    const personImageId = await uploadImage(env, person, "person.jpg");

    let garmentFile = hasGarmentFile ? garment : null;
    if (!garmentFile) garmentFile = await garmentFromLink(garmentUrl);
    const garmentImageId = await uploadImage(env, garmentFile, "garment.jpg");

    const body = { personImageId, garmentImageId, consent: true };
    if (title) body.title = title;

    const started = await clothsy(env, "/tryons", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": crypto.randomUUID(),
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
    if (err instanceof Upstream) return fail(502, messageFor(err), err.code);
    return fail(502, MSG.GENERIC, "UPSTREAM_ERROR");
  }
}
