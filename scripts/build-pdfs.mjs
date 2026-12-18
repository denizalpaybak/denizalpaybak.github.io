import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync } from "child_process";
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

function normalizeBaseName(urlOrFile) {
  const clean = String(urlOrFile || "").split("?")[0].split("#")[0];
  const lastSegment = clean.split("/").pop() || "";
  const decoded = decodeURIComponent(lastSegment);
  return decoded
    .replace(/_preview\.mp4$/i, "")
    .replace(/_poster\.jpg$/i, "")
    .replace(/\.[a-z0-9]+$/i, "")
    .toLowerCase();
}

function compressPdfBuffer(rawBuffer) {
  const tmpDir = os.tmpdir();
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const inPath = path.join(tmpDir, `in-${stamp}.pdf`);
  const outPath = path.join(tmpDir, `out-${stamp}.pdf`);

  try {
    fs.writeFileSync(inPath, rawBuffer);
    execFileSync("gs", [
      "-sDEVICE=pdfwrite",
      "-dCompatibilityLevel=1.4",
      "-dPDFSETTINGS=/ebook",
      "-dDownsampleColorImages=true",
      "-dColorImageResolution=240",
      "-dColorImageDownsampleType=/Bicubic",
      "-dAutoFilterColorImages=false",
      "-dColorImageFilter=/DCTEncode",
      "-dJPEGQ=90",
      "-dAutoRotatePages=/None",
      "-dNOPAUSE",
      "-dQUIET",
      "-dBATCH",
      `-sOutputFile=${outPath}`,
      inPath,
    ]);
    return fs.readFileSync(outPath);
  } catch (err) {
    console.warn("Ghostscript sıkıştırma atlandı:", err.message);
    return rawBuffer;
  } finally {
    if (fs.existsSync(inPath)) fs.unlinkSync(inPath);
    if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
  }
}

async function run() {
  const [photoProjects, filmProjects] = await Promise.all([
    fetch("https://photography.denizalpaybak.com/projects.json").then((r) => r.json()),
    fetch("https://film.denizalpaybak.com/films.json").then((r) => r.json()),
  ]);

  const photoMap = new Map(
    photoProjects.map((p) => [p.id, (p.images || []).map(normalizeBaseName)])
  );
  const filmMap = new Map(
    filmProjects.map((p) => [p.id, (p.videos || []).map(normalizeBaseName)])
  );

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
    const originalList =
      field === "photography" ? photoMap.get(id) || [] : filmMap.get(id) || [];

    console.log(`Oluşturuluyor: ${r2Key} (${viewAllUrl})`);
    const page = await context.newPage();

    try {
      if (field === "film") {
        // Videoların oynayıp sonraki projeye otomatik atlamasını engelle; sadece posterler yüklensin
        await page.addInitScript(() => {
          HTMLMediaElement.prototype.play = function () {
            return Promise.resolve();
          };
        });
        await page.route(/\.mp4(\?|$)/i, (route) => route.abort());
      }

      await page.goto(viewAllUrl, { waitUntil: "networkidle", timeout: 45000 });

      if (field === "film") {
        // Pasif otomatik geçiş zamanlayıcısını da iptal et
        await page.keyboard.press("Home").catch(() => {});
      }

      await page
        .waitForFunction(
          () => !document.documentElement.classList.contains("desktop-viewall-boot"),
          { timeout: 15000 }
        )
        .catch(() => {});

      await page.evaluate(async () => {
        const imgs = Array.from(document.querySelectorAll("img"));
        const videos = Array.from(document.querySelectorAll("video"));

        const imgPromises = imgs.map((img) =>
          img.complete
            ? Promise.resolve()
            : new Promise((res) => {
                img.addEventListener("load", res, { once: true });
                img.addEventListener("error", res, { once: true });
              })
        );

        const posterPromises = videos
          .map((v) => v.poster)
          .filter(Boolean)
          .map(
            (src) =>
              new Promise((res) => {
                const probe = new Image();
                probe.onload = res;
                probe.onerror = res;
                probe.src = src;
              })
          );

        await Promise.all([...imgPromises, ...posterPromises]);
        await document.fonts.ready;
      });

      await page.waitForTimeout(400);

      await page.evaluate(
        ({ baseProjectUrl, projectField, origList }) => {
          const normalize = (urlOrFile) => {
            const clean = String(urlOrFile || "").split("?")[0].split("#")[0];
            const lastSegment = clean.split("/").pop() || "";
            const decoded = decodeURIComponent(lastSegment);
            return decoded
              .replace(/_preview\.mp4$/i, "")
              .replace(/_poster\.jpg$/i, "")
              .replace(/\.[a-z0-9]+$/i, "")
              .toLowerCase();
          };

          const mediaNodes = Array.from(
            document.querySelectorAll(
              "#project-all-grid img, #project-all-grid video"
            )
          );

          mediaNodes.forEach((el) => {
            const rect = el.getBoundingClientRect();
            if (rect.width < 10 || rect.height < 10) return;

            const rawSource =
              el.tagName === "VIDEO"
                ? el.dataset.masterSrc || el.poster || el.currentSrc || el.src || ""
                : el.currentSrc || el.src || "";

            const baseName = normalize(rawSource);
            const originalIndex = origList.indexOf(baseName);

            let targetUrl = baseProjectUrl;
            if (originalIndex >= 0) {
              const param = projectField === "photography" ? "image" : "video";
              targetUrl = `${baseProjectUrl}&${param}=${originalIndex + 1}`;
            }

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
        {
          baseProjectUrl: projectUrl,
          projectField: field,
          origList: originalList,
        }
      );

      await page.waitForTimeout(300);

      const rawPdfBuffer = await page.pdf({
        width: "1440px",
        height: "810px",
        printBackground: true,
        pageRanges: "1",
        margin: { top: "0px", right: "0px", bottom: "0px", left: "0px" },
      });

      const pdfBuffer = compressPdfBuffer(rawPdfBuffer);

      await s3.send(
        new PutObjectCommand({
          Bucket: R2_BUCKET_NAME,
          Key: r2Key,
          Body: pdfBuffer,
          ContentType: "application/pdf",
          CacheControl: "public, max-age=3600",
        })
      );

      console.log(`Yüklendi: ${r2Key} (${Math.round(pdfBuffer.length / 1024)} KB)`);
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
