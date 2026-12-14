# Qees Alayya (قيس عليّ)

Virtual try-on for clothes you are about to buy: your photo plus a garment photo or a shop link, and you get a picture of yourself wearing it.

Built for **HackTheFashion Global '26**, track **Virtual Try-On Innovation**, on the Clothsy AI try-on API.

## What is here

```
index.html                 the page (Arabic, RTL, no framework, no build step)
functions/api/tryon.js     the server code: POST starts a try-on, GET reads its status
LICENSE                    MIT
```

The API key is never in this repository and never in the browser. It is stored as the Cloudflare environment variable `CLOTHSY_API_KEY`, and only `functions/api/tryon.js` reads it.

## How it works

1. The page sends the two images (or the shop link) to `/api/tryon`.
2. `POST /api/tryon` uploads the photos to Clothsy, starts a try-on with `consent: true`, and returns the try-on id.
3. The page asks `GET /api/tryon?id=...` every 3 seconds.
4. On success the finished image is shown. The link works for 24 hours.

A shop link is fetched on the server, because a browser cannot read another site's page. The product image (`og:image`) is taken from the page and uploaded to Clothsy, which avoids their "public HTTPS URL, no redirects" rules. If a shop blocks it, upload the garment photo instead.

## Setup

### 1. Get the API key (you, once)

Fill in the hackathon form: https://forms.gle/2vWGy3oZnfDJRQwv8

The key arrives by email within 96 hours, with 100 try-ons. Keep it secret. Never paste it into a file in this repository, into the page, or into a chat.

### 2. Put these files on GitHub

Easiest from a phone browser: on github.com create a **public** repository named `qees-alayya`, then use **Add file -> Create new file** and type the full path each time (typing `functions/api/tryon.js` creates the folders for you):

1. `index.html`
2. `functions/api/tryon.js`
3. `README.md`
4. `LICENSE`
5. `.gitignore`

Or from Termux:

```bash
pkg install git -y
git config --global user.name "Kasem Shehata"
git config --global user.email "kasemshehata90@gmail.com"
mkdir -p ~/qees-alayya && cd ~/qees-alayya
# put the five files here first
git init -b main
git add .
git commit -m "Qees Alayya v1"
git remote add origin https://github.com/kasemshehat/qees-alayya.git
git push -u origin main
```

Change `kasemshehat` if your GitHub username is different.

### 3. Connect Cloudflare Pages

1. Cloudflare dashboard -> **Workers & Pages** -> **Create** -> **Pages** -> **Connect to Git**.
2. Pick the `qees-alayya` repository.
3. Project name: `qees-alayya`. Production branch: `main`.
4. Framework preset: **None**. Build command: `exit 0`. Build output directory: `/`.
5. **Save and Deploy**. You get a link like `https://qees-alayya.pages.dev`.

No Git connection needed either: `npx wrangler pages deploy . --project-name qees-alayya` from a clone of the repository does the same job, and that is how this project was first deployed when the Git app handshake kept looping.

### 4. Add the key

1. The project -> **Settings** -> **Variables and Secrets** (in some accounts: **Environment variables**).
2. **Add**: name `CLOTHSY_API_KEY`, value = your key. Select **Encrypt** so it is stored as a secret, not plain text. Save. Make sure you are adding it to **Production** (add it to Preview too if the page offers the choice).
3. **Deployments** -> the latest one -> **Retry deployment** (or push any commit). Environment variables only apply to a new deployment.

### 5. Turn on the demo gate

The page is public, the photo intake is not. On the same project, before the key is used for real:

1. **DEMO_CODE** (Variables and Secrets, encrypted): the access code you give testers. Without it the function refuses every request, and a wrong code gets `403 BAD_CODE`.
2. A **KV namespace** bound as `USAGE` (Settings -> Bindings -> KV namespace). It holds the hard cap: 40 try-ons in total and 5 per IP per day by default. Change them with `USAGE_TOTAL_CAP` and `USAGE_PER_IP_DAY` if you want different numbers.

Redeploy after changing any of these. What the function enforces on its own, whatever the page does:

- the access code, on every POST;
- `consent=1` in the request, so a direct POST cannot skip the consent box;
- 4 MB and JPEG/PNG on both images, decided from the bytes;
- EXIF/GPS stripped from both images before they are uploaded;
- the KV cap above, checked before anything is sent to Clothsy;
- shop links only over https, no redirects, with byte caps on the page and the image.

### 6. Test it

Open the `pages.dev` link on your phone. Type the demo code, tick the consent box, then use a clear full-length photo of yourself, one adult, facing the camera, under 4 MB. The first image usually takes 20-40 seconds.

## If something goes wrong

| Message on screen | What it means |
| --- | --- |
| السيرفر مش متظبط: مفتاح الـ API ناقص | The variable is missing, or you did not redeploy after adding it. |
| السيرفر مش متظبط. جرّب بعد شوية | `DEMO_CODE` or the `USAGE` KV binding is missing on this deployment. |
| كود الدخول مش صح | Wrong access code. |
| التجارب المتاحة خلصت | The demo hit its total cap (40 by default). |
| جرّبت كتير النهاردة | This IP hit its daily cap (5 by default). |
| الصيغة لازم JPEG أو PNG | Only JPEG and PNG are accepted. |
| الصورة كبيرة | Over 4 MB. Resize to about 1600 px. |
| الرابط مش راضي يفتح | The shop blocked the fetch or has no product image. Upload the garment photo instead. |
| الصورة لازم تكون لشخص واحد بالغ وواضحة | Use one adult, clearly visible, full length. |
| مفيش تجارب كفاية في الحساب | No credits left. |
| طلبات كتير في وقت قصير | Rate limit. Wait a minute. |
| A 404 on `/api/tryon` | The file is not at `functions/api/tryon.js` in the repository root. |

## Limits

- This build: 40 try-ons in total and 5 per IP per day (KV `USAGE`), so a public link cannot burn the team's credits.
- 100 try-ons for the team. One credit per **finished** try-on; failed ones are refunded.
- 12 try-ons a minute, 30 photo uploads a minute, 60 status checks a minute per account.
- Result links expire after 24 hours. Uploaded photos expire after 24 hours.

## Not built yet

- A saved lookbook and a share link that keeps working after 24 hours (needs the image copied to Cloudflare KV).
- Any login or account.
- Sizes and fit advice.

## خطوات سريعة بالعربي

1. املا الفورم https://forms.gle/2vWGy3oZnfDJRQwv8 واستنى المفتاح على الإيميل (٩٦ ساعة).
2. اعمل ريبو جديد اسمه `qees-alayya` على GitHub وارفع الملفات الخمسة زي ما هي.
3. Cloudflare: Workers & Pages → Create → Pages → Import an existing Git repository → اختار الريبو → Framework: None → Build command: `exit 0` → Build output directory: `/` → Save and Deploy.
4. Settings → Variables and Secrets → ضيف `CLOTHSY_API_KEY` واضغط Encrypt عشان يبقى Secret → بعدها Deployments → Retry deployment.
5. افتح اللينك، ارفع صورتك وصورة اللبس، واضغط «جرّب اللبس».

المفتاح ميتحطش في أي ملف في الريبو ولا في الصفحة.
