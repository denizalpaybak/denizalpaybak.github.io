import fs from "fs";
import { chromium } from "playwright";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";

const R2_ACCOUNT_ID = process.env.R2_ACCOUNT_ID;
const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID;
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY;
const R2_BUCKET_NAME = process.env.R2_BUCKET_NAME;

const s3 = new S3Client({
  region: "auto",
  endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: R2_ACCESS_KEY_ID,
    secretAccessKey: R2_SECRET_ACCESS_KEY,
  },
});

const landingIndex = JSON.parse(fs.readFileSync("./landing-index.json", "utf8"));

async function waitForPageReady(page) {
  await page
    .waitForFunction(
      () => !document.documentElement.classList.contains("desktop-viewall-boot"),
      { timeout: 15000 }
    )
    .catch(() => {});

  await page.evaluate(async () => {
    const imgs = Array.from(document.querySelectorAll("img"));
    await Promise.all(
      imgs.map((img) =>
        img.complete
          ? Promise.resolve()
          : new Promise((res) => {
              img.addEventListener("load", res, { once: true });
              img.addEventListener("error", res, { once: true });
            })
      )
    );
    await document.fonts.ready;
  });
}

async function run() {
  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1440, height: 810 },
    deviceScaleFactor: 2,
  });

  for (const item of landingIndex) {
    const field = String(item.field || "").toLowerCase();
    const id = item.id;
    if (!id || (field !== "photography" && field !== "film")) continue;

    const baseUrl =
      field === "photography"
        ? "https://photography.denizalpaybak.com"
        : "https://film.denizalpaybak.com";

    const viewAllUrl = `${baseUrl}/?project=${encodeURIComponent(id)}&view=all`;
    const projectUrl = `${baseUrl}/?project=${encodeURIComponent(id)}`;
    const r2Key = `project-pdfs/${field}-${id}.pdf`;

    console.log(`Oluşturuluyor: ${r2Key} (${viewAllUrl})`);
    const page = await context.newPage();

    try {
      // 1. Tur: Her küçük resme tıklayıp sitenin ürettiği gerçek URL'yi dosya adıyla eşleştir
      await page.goto(viewAllUrl, { waitUntil: "networkidle", timeout: 45000 });
      await waitForPageReady(page);

      const urlMap = await page.evaluate(async (fallbackUrl) => {
        const map = {};
        const buttons = Array.from(
          document.querySelectorAll("#project-all-grid .project-all-thumb")
        );

        for (const btn of buttons) {
          const img = btn.querySelector("img");
          const src = img ? img.currentSrc || img.src || "" : "";
          if (!src) continue;

          btn.click();
          await new Promise((r) => setTimeout(r, 30));

          const u = new URL(window.location.href);
          u.searchParams.delete("view");
          map[src] = u.toString() || fallbackUrl;
        }
        return map;
      }, projectUrl);

      // 2. Tur: View All sayfasını temiz aç (görseller önbellekten anında gelir) ve doğru linkleri yerleştir
      await page.goto(viewAllUrl, { waitUntil: "networkidle", timeout: 45000 });
      await waitForPageReady(page);

      await page.evaluate(
        ({ linkMap, fallbackUrl }) => {
          const gridImgs = Array.from(
            document.querySelectorAll("#project-all-grid img")
          );
          const imgs = gridImgs.length
            ? gridImgs
            : Array.from(document.querySelectorAll("img"));

          imgs.forEach((img) => {
            const rect = img.getBoundingClientRect();
            if (rect.width < 10 || rect.height < 10) return;

            const src = img.currentSrc || img.src || "";
            const targetUrl = linkMap[src] || fallbackUrl;

            const a = document.createElement("a");
            a.href = targetUrl;
            a.target = "_blank";
            a.style.position = "fixed";
            a.style.left = `${rect.left}px`;
            a.style.top = `${rect.top}px`;
            a.style.width = `${rect.width}px`;
            a.style.height = `${rect.height}px`;
            a.style.display = "block";
            a.style.zIndex = "99999";
            a.style.background = "transparent";
            document.body.appendChild(a);
          });
        },
        { linkMap: urlMap, fallbackUrl: projectUrl }
      );

      await page.waitForTimeout(400);

      const pdfBuffer = await page.pdf({
        width: "1440px",
        height: "810px",
        printBackground: true,
        pageRanges: "1",
        margin: { top: "0px", right: "0px", bottom: "0px", left: "0px" },
      });

      await s3.send(
        new PutObjectCommand({
          Bucket: R2_BUCKET_NAME,
          Key: r2Key,
          Body: pdfBuffer,
          ContentType: "application/pdf",
          CacheControl: "public, max-age=3600",
        })
      );

      console.log(`Yüklendi: ${r2Key}`);
    } catch (err) {
      console.error(`HATA (${r2Key}):`, err.message);
    } finally {
      await page.close();
    }
  }

  await browser.close();
  console.log("Tüm PDF'ler tamamlandı.");
}

run();
