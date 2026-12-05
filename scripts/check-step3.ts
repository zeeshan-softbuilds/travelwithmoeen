import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import { del, head, list, put } from "@vercel/blob";
import { upload } from "@vercel/blob/client";
import { and, count, desc, eq, gt, inArray, like, max, sql as dsql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { db, sql } from "../lib/db";
import { activity, airExtras as airExtrasTable, dayPlans, dayPlanStops, guestRequests, guideRates, hotelRates, jeepLines, loginFailures, mealRates, packageOptions, packageSections, placeAirFares, placeHotelNames, pricingRules, photos, places, posts, quoteDays, quoteExtras, quoteNights, guestQuoteSaves, quotePackages, quotes, reviews, rolePermissions, roles, routeKm, seasonPlans, seasons, slides, startCities, tourDays, tourPlaces, tours, users, vehicleFuel, vehicleRates } from "../lib/db/schema";
import type { SessionUser } from "../lib/auth/session";
import { inferTourPlaceLinks, linkInferredTourPlaces } from "../lib/office/tour-places";
import { authenticate } from "../lib/auth/authenticate";
import { createUserAs, removeUserAs } from "../lib/office/users";
import { officeMediaPath } from "../lib/office/media";
import { BACKUP_TABLES, readBackupFile, type BackupFile } from "../lib/office/backup";
import { comfortWarnings, dayFlags, dayHours, FREE_DAY_LABEL, FREE_DAY_TEXT, freeDayTitle, hotelLine, hoursText, isHalfHour, isTripStyle, styleLabel, TRIP_STYLES, nightPricePlaces, nightsByOvernight, optionsFor, packageDays, packageExtras, packageMinimumDays, packagePrice, restDayCount, type DayPlanRow, type PackageOption } from "../lib/package";
import { GUEST_SAVE_DAY_LIMIT, GUEST_SAVE_HOUR_LIMIT, GUEST_SAVE_LIMIT_MESSAGE, hashAddress } from "../lib/guest-quotes";
import { readWorkbookSheets } from "../lib/excel-rates";
import { loadHelpManual, readHelpManual } from "../lib/help";
import { renderPackageHtml } from "../lib/package-document";
import { airFares, buildQuote, findStartCity, placeAirFare, quoteOptions, type QuoteInput } from "../lib/quote";
import { insertWithCode, newQuoteCode, QUOTE_CODE_ALPHABET, readQuoteCode } from "../lib/quote-code";
import { loadCatalog } from "../lib/rates";
import { isSeasonDay, lastTravelDate, overlappingSeason, pakistanToday, readTravelDate, seasonFor, STARTING_SEASONS } from "../lib/seasons";
import { GUEST_EMAIL_LIMIT, GUEST_MESSAGE_LIMIT, GUEST_NAME_LIMIT, GUEST_PHONE_LIMIT } from "../lib/requests";

const EDITOR_EMAIL = "editor-step3-requests@travelwithmoeen.test";
const EDITOR_PASSWORD = "Step3Editor-pass";
const MANAGER_EMAIL = "manager-step3-requests@travelwithmoeen.test";
const MANAGER_PASSWORD = "Step3Manager-pass";

const WHATSAPP = "https://wa.me/923339981177";
const PLACEHOLDER_PHONE = "tel:+1234567890";

function siteBase() {
  const configured = process.env.API_BASE_URL?.trim().replace(/\/$/, "");
  return configured || "http://localhost:3000";
}

function runStep2() {
  return new Promise<void>((resolve, reject) => {
    const child = spawn("npm", ["run", "check:step2"], {
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error("The Step 2 checks failed."));
    });
  });
}

async function postRequest(body: Record<string, string>) {
  let response: Response;
  try {
    response = await fetch(`${siteBase()}/api/requests`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error(`The site is not running at ${siteBase()}. Start it with npm run dev.`);
  }
  const text = await response.text();
  let parsed: { ok?: boolean; error?: string; id?: number; phone?: string; message?: string; name?: string; email?: string } = {};
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    parsed = {};
  }
  return { status: response.status, body: parsed, text };
}

function decodeHtml(value: string) {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"');
}

function bookNowHref(html: string) {
  const match = html.match(/<a\b[^>]*href="(https:\/\/wa\.me\/923339981177[^"]*)"[^>]*>Book Now<\/a>/);
  return match ? decodeHtml(match[1]) : "";
}

function sessionCookie(response: Response) {
  const lines = response.headers.getSetCookie?.() ?? [];
  const match = lines.find((line) => line.startsWith("twm_office="));
  return match ? match.split(";")[0] : "";
}

async function officePost(pathname: string, form: FormData, cookie: string) {
  const response = await fetch(`${siteBase()}${pathname}`, {
    method: "POST",
    body: form,
    headers: cookie ? { cookie } : {},
  });
  const text = await response.text();
  let body: { ok?: boolean; error?: string; href?: string } = {};
  try {
    body = JSON.parse(text) as { ok?: boolean; error?: string };
  } catch {
    body = {};
  }
  return { status: response.status, body, text, response };
}

async function signIn(email: string, password: string) {
  const form = new FormData();
  form.set("email", email);
  form.set("password", password);
  return officePost("/api/office/login", form, "");
}

async function officeGet(pathname: string, cookie: string) {
  const response = await fetch(`${siteBase()}${pathname}`, {
    headers: cookie ? { cookie } : {},
  });
  const text = await response.text();
  let body: { ok?: boolean; requests?: { id: number; kind?: string; phone?: string; message?: string; status?: string }[] } = {};
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    body = {};
  }
  return { status: response.status, body, text };
}

async function assertBookingOnOfficeList(id: number, message: string) {
  const ownerEmail = process.env.OWNER_EMAIL?.trim().toLowerCase();
  const ownerPassword = process.env.OWNER_PASSWORD;
  if (!ownerEmail || !ownerPassword) throw new Error("OWNER_EMAIL and OWNER_PASSWORD are required.");
  const login = await signIn(ownerEmail, ownerPassword);
  const cookie = sessionCookie(login.response);
  if (!cookie) throw new Error("The Owner did not get a session.");
  const list = await officeGet("/api/office/requests", cookie);
  const listed = list.body.requests?.find((row) => row.id === id);
  if (list.status !== 200 || !listed || listed.kind !== "booking" || listed.status !== "new" || listed.message !== message) {
    throw new Error("The saved booking is not in the office list.");
  }
}

const JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64",
);

function shippedFile(urlPath: string) {
  return path.join(process.cwd(), "public", urlPath.replace(/^\/+/, ""));
}

function assertMediaGuards() {
  if (officeMediaPath("https://example.public.blob.vercel-storage.com/backups/preview-2026.json") !== null) {
    throw new Error("A media check accepted a backup path.");
  }
  if (officeMediaPath("/images/tours/a.jpg") !== null) {
    throw new Error("A media check would delete a shipped picture.");
  }
  if (officeMediaPath("/pdfs/tour.pdf") !== null) {
    throw new Error("A media check would delete a shipped PDF.");
  }
  const kept = officeMediaPath("https://example.public.blob.vercel-storage.com/media/1710000000000-ab12cd34ef567890.jpg");
  if (kept !== "media/1710000000000-ab12cd34ef567890.jpg") {
    throw new Error("A public media file was not recognized.");
  }
}

function tourForm(
  tour: typeof tours.$inferSelect,
  extras: { image?: string; pdf?: string; gallery?: string[]; photo?: File; extra?: File; pdfFile?: File } = {},
) {
  const form = new FormData();
  form.set("id", tour.id);
  form.set("name", tour.name);
  form.set("location", tour.location);
  form.set("region", tour.region);
  form.set("description", tour.description);
  form.set("duration", String(tour.duration));
  form.set("image", extras.image ?? tour.image);
  form.set("pdf", extras.pdf ?? tour.pdf);
  form.set("categories", tour.categories.join("\n"));
  form.set("packageTypes", tour.packageTypes.join("\n"));
  form.set("transport", tour.transport);
  form.set("included", tour.included.join("\n"));
  form.set("notIncluded", tour.notIncluded.join("\n"));
  form.set("itinerary", "[]");
  form.set("galleryImageSet", "1");
  for (const photo of extras.gallery ?? tour.galleryImages) form.append("galleryImage", photo);
  if (extras.photo) form.set("photo", extras.photo);
  if (extras.extra) form.set("extraPhoto", extras.extra);
  if (extras.pdfFile) form.set("pdfFile", extras.pdfFile);
  return form;
}

function jpegFile(name: string) {
  return new File([new Uint8Array(JPEG)], name, { type: "image/jpeg" });
}

async function assertPlaceBlogReview(editorCookie: string, shipped: string) {
  const placeSlug = "office-media-place";
  const postSlug = "office-media-post";
  await db.delete(places).where(eq(places.slug, placeSlug));
  await db.delete(posts).where(eq(posts.slug, postSlug));
  await db.insert(places).values({
    slug: placeSlug,
    title: "Office media place",
    excerpt: "Office media place",
    bannerImage: shipped,
    location: "Check",
    listingNumber: 99001,
    content: [],
  });
  await db.insert(posts).values({
    slug: postSlug,
    title: "Office media post",
    excerpt: "Office media post",
    author: "Office",
    date: "2026-10-13",
    coverImage: shipped,
    content: [],
  });
  const [reviewRow] = await db
    .insert(reviews)
    .values({ name: "Office media review", avatar: "", location: "Check", text: "Office media review stays.", rating: 5 })
    .returning({ id: reviews.id });
  const reviewId = reviewRow.id;
  const uploaded: string[] = [];
  try {
    const placeForm = new FormData();
    placeForm.set("slug", placeSlug);
    placeForm.set("title", "Office media place");
    placeForm.set("excerpt", "Office media place");
    placeForm.set("location", "Check");
    placeForm.set("bannerImage", shipped);
    placeForm.set("content", "[]");
    placeForm.set("bannerPhoto", jpegFile("banner.jpg"));
    const placeSave = await officePost("/api/office/places", placeForm, editorCookie);
    if (placeSave.status !== 200 || !placeSave.body.ok) {
      throw new Error(`A place banner was not saved: ${placeSave.status} ${placeSave.body.error ?? ""}`);
    }
    const [place] = await db.select().from(places).where(eq(places.slug, placeSlug)).limit(1);
    if (!place?.bannerImage || !officeMediaPath(place.bannerImage)?.endsWith(".jpg")) {
      throw new Error("The place banner was not stored as a public media file.");
    }
    uploaded.push(place.bannerImage);
    const placePage = await fetch(`${siteBase()}/destinations/${placeSlug}`);
    if (!(await placePage.text()).includes(place.bannerImage)) {
      throw new Error("The public place page does not show the banner.");
    }
    const postForm = new FormData();
    postForm.set("slug", postSlug);
    postForm.set("title", "Office media post");
    postForm.set("excerpt", "Office media post");
    postForm.set("author", "Office");
    postForm.set("date", "2026-10-13");
    postForm.set("coverImage", shipped);
    postForm.set("content", "[]");
    postForm.set("coverPhoto", jpegFile("cover.jpg"));
    const postSave = await officePost("/api/office/posts", postForm, editorCookie);
    if (postSave.status !== 200 || !postSave.body.ok) {
      throw new Error(`A blog cover was not saved: ${postSave.status} ${postSave.body.error ?? ""}`);
    }
    const [post] = await db.select().from(posts).where(eq(posts.slug, postSlug)).limit(1);
    if (!post?.coverImage || !officeMediaPath(post.coverImage)?.endsWith(".jpg")) {
      throw new Error("The blog cover was not stored as a public media file.");
    }
    uploaded.push(post.coverImage);
    const postPage = await fetch(`${siteBase()}/blog/${postSlug}`);
    if (!(await postPage.text()).includes(post.coverImage)) {
      throw new Error("The public blog page does not show the cover.");
    }
    const reviewForm = new FormData();
    reviewForm.set("id", String(reviewId));
    reviewForm.set("name", "Office media review");
    reviewForm.set("location", "Check");
    reviewForm.set("text", "Office media review stays.");
    reviewForm.set("rating", "5");
    reviewForm.set("avatar", "");
    reviewForm.set("avatarPhoto", jpegFile("avatar.jpg"));
    const reviewSave = await officePost("/api/office/reviews", reviewForm, editorCookie);
    if (reviewSave.status !== 200 || !reviewSave.body.ok) {
      throw new Error(`A review photo was not saved: ${reviewSave.status} ${reviewSave.body.error ?? ""}`);
    }
    const [withAvatar] = await db.select().from(reviews).where(eq(reviews.id, reviewId)).limit(1);
    if (!withAvatar?.avatar || !officeMediaPath(withAvatar.avatar)?.endsWith(".jpg")) {
      throw new Error("The review photo was not stored as a public media file.");
    }
    uploaded.push(withAvatar.avatar);
    const home = await fetch(`${siteBase()}/`);
    if (!(await home.text()).includes(withAvatar.avatar)) {
      throw new Error("The public page does not show the review photo.");
    }
    const clearForm = new FormData();
    clearForm.set("id", String(reviewId));
    clearForm.set("name", "Office media review");
    clearForm.set("location", "Check");
    clearForm.set("text", "Office media review stays.");
    clearForm.set("rating", "5");
    clearForm.set("avatar", "");
    const cleared = await officePost("/api/office/reviews", clearForm, editorCookie);
    if (cleared.status !== 200 || !cleared.body.ok) {
      throw new Error(`The review photo could not be cleared: ${cleared.status} ${cleared.body.error ?? ""}`);
    }
    const [kept] = await db.select().from(reviews).where(eq(reviews.id, reviewId)).limit(1);
    if (!kept || kept.text !== "Office media review stays." || kept.avatar !== "") {
      throw new Error("Clearing the photo removed the review.");
    }
    if ((await fetch(withAvatar.avatar)).ok) {
      throw new Error("Clearing the photo left the office file in storage.");
    }
    if (!existsSync(shippedFile(shipped))) {
      throw new Error("An office upload deleted a shipped picture.");
    }
    const placeBack = new FormData();
    placeBack.set("slug", placeSlug);
    placeBack.set("title", "Office media place");
    placeBack.set("excerpt", "Office media place");
    placeBack.set("location", "Check");
    placeBack.set("bannerImage", shipped);
    placeBack.set("content", "[]");
    const placeRestored = await officePost("/api/office/places", placeBack, editorCookie);
    if (placeRestored.status !== 200 || !placeRestored.body.ok) {
      throw new Error(`The place banner could not be put back: ${placeRestored.status} ${placeRestored.body.error ?? ""}`);
    }
    const [placeKept] = await db.select().from(places).where(eq(places.slug, placeSlug)).limit(1);
    if (!placeKept || placeKept.bannerImage !== shipped) throw new Error("Replacing the banner removed the place.");
    if ((await fetch(place.bannerImage)).ok) throw new Error("Replacing the banner left the office file in storage.");
    const postBack = new FormData();
    postBack.set("slug", postSlug);
    postBack.set("title", "Office media post");
    postBack.set("excerpt", "Office media post");
    postBack.set("author", "Office");
    postBack.set("date", "2026-10-13");
    postBack.set("coverImage", shipped);
    postBack.set("content", "[]");
    const postRestored = await officePost("/api/office/posts", postBack, editorCookie);
    if (postRestored.status !== 200 || !postRestored.body.ok) {
      throw new Error(`The blog cover could not be put back: ${postRestored.status} ${postRestored.body.error ?? ""}`);
    }
    const [postKept] = await db.select().from(posts).where(eq(posts.slug, postSlug)).limit(1);
    if (!postKept || postKept.coverImage !== shipped) throw new Error("Replacing the cover removed the post.");
    if ((await fetch(post.coverImage)).ok) throw new Error("Replacing the cover left the office file in storage.");
  } finally {
    const placeBack = new FormData();
    placeBack.set("slug", placeSlug);
    placeBack.set("title", "Office media place");
    placeBack.set("excerpt", "Office media place");
    placeBack.set("location", "Check");
    placeBack.set("bannerImage", shipped);
    placeBack.set("content", "[]");
    await officePost("/api/office/places", placeBack, editorCookie);
    const postBack = new FormData();
    postBack.set("slug", postSlug);
    postBack.set("title", "Office media post");
    postBack.set("excerpt", "Office media post");
    postBack.set("author", "Office");
    postBack.set("date", "2026-10-13");
    postBack.set("coverImage", shipped);
    postBack.set("content", "[]");
    await officePost("/api/office/posts", postBack, editorCookie);
    const removeReview = new FormData();
    removeReview.set("id", String(reviewId));
    await officePost("/api/office/reviews/delete", removeReview, editorCookie);
    await db.delete(places).where(eq(places.slug, placeSlug));
    await db.delete(posts).where(eq(posts.slug, postSlug));
    await db.delete(reviews).where(eq(reviews.id, reviewId));
  }
}

async function assertOfficeMedia(editorCookie: string, managerCookie: string, ownerCookie: string) {
  assertMediaGuards();
  const rows = await db.select().from(tours);
  const shipped = rows.flatMap((tour) => [tour.image, ...tour.galleryImages]).find((item) => item.startsWith("/images/") && existsSync(shippedFile(item)));
  if (!shipped) throw new Error("The media check needs a shipped picture under /images/.");
  await db.delete(tours).where(eq(tours.id, "office-media-check"));
  const [sample] = rows;
  if (!sample) throw new Error("There is no tour to copy for the media check.");
  await db.insert(tours).values({
    id: "office-media-check",
    name: "Office media check",
    location: sample.location,
    region: sample.region,
    duration: 1,
    description: "Office media check",
    image: shipped,
    pdf: "",
    code: "office-media-check",
    galleryImages: [shipped],
    categories: sample.categories,
    packageTypes: sample.packageTypes,
    transport: sample.transport,
    basePrice: 0,
    packages: [],
    included: [],
    notIncluded: [],
    featured: false,
    priceSource: "website",
  });
  const [created] = await db.select().from(tours).where(eq(tours.id, "office-media-check")).limit(1);
  if (!created) throw new Error("The media check tour was not created.");
  try {
    const jpeg = new File([new Uint8Array(JPEG)], "photo.jpg", { type: "image/jpeg" });
    const managerPhoto = await officePost("/api/office/tours", tourForm(created, { extra: jpeg }), managerCookie);
    if (managerPhoto.status !== 403 || managerPhoto.body.error !== "You cannot edit a photo.") {
      throw new Error(`A Manager was not refused a photo upload: ${managerPhoto.status} ${managerPhoto.body.error ?? ""}`);
    }
    const textPdf = new File([Buffer.from("hello")], "notes.pdf", { type: "application/pdf" });
    const badPdf = await officePost("/api/office/tours", tourForm(created, { pdfFile: textPdf }), editorCookie);
    if (badPdf.status !== 400 || badPdf.body.error !== "Use a PDF file.") {
      throw new Error(`A text file in the PDF field was not refused: ${badPdf.status} ${badPdf.body.error ?? ""}`);
    }
    const oversized = Buffer.alloc(10 * 1024 * 1024 + 1);
    oversized.write("%PDF-");
    const bigPdf = new File([new Uint8Array(oversized)], "large.pdf", { type: "application/pdf" });
    const big = await officePost("/api/office/tours", tourForm(created, { pdfFile: bigPdf }), editorCookie);
    if (big.status !== 400 || big.body.error !== "The file is larger than 10 MB.") {
      throw new Error(`A PDF over 10 MB was not refused: ${big.status} ${big.body.error ?? ""}`);
    }
    const extra = await officePost("/api/office/tours", tourForm(created, { extra: jpeg }), editorCookie);
    if (extra.status !== 200 || !extra.body.ok) {
      throw new Error(`An Editor JPEG was not saved: ${extra.status} ${extra.body.error ?? ""}`);
    }
    const [withPhoto] = await db.select().from(tours).where(eq(tours.id, created.id)).limit(1);
    const photoUrl = withPhoto?.galleryImages.find((item) => officeMediaPath(item)?.endsWith(".jpg"));
    if (!photoUrl || !withPhoto.galleryImages.includes(shipped)) {
      throw new Error("The extra photo was not stored beside the shipped picture.");
    }
    const page = await fetch(`${siteBase()}/tours/${created.id}`);
    const html = await page.text();
    if (!html.includes(photoUrl) || !html.includes(shipped)) {
      throw new Error("The public tour page does not show the extra photo and the shipped picture.");
    }
    const cleared = await officePost("/api/office/tours", tourForm(withPhoto, { gallery: [shipped], image: shipped, pdf: "" }), editorCookie);
    if (cleared.status !== 200 || !cleared.body.ok) {
      throw new Error(`The extra photo could not be removed: ${cleared.status} ${cleared.body.error ?? ""}`);
    }
    const [withoutPhoto] = await db.select().from(tours).where(eq(tours.id, created.id)).limit(1);
    if (!withoutPhoto || withoutPhoto.galleryImages.includes(photoUrl)) {
      throw new Error("Removing a photo left it on the tour.");
    }
    if ((await fetch(photoUrl)).ok) {
      throw new Error("Removing a photo left the office file in storage.");
    }
    if (!existsSync(shippedFile(shipped))) {
      throw new Error("Removing an office photo deleted a shipped picture.");
    }
    const pdfBytes = Buffer.from("%PDF-1.1\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");
    const pdfFile = new File([new Uint8Array(pdfBytes)], "tour.pdf", { type: "application/pdf" });
    const pdfSave = await officePost("/api/office/tours", tourForm(withoutPhoto, { gallery: [shipped], pdfFile }), editorCookie);
    if (pdfSave.status !== 200 || !pdfSave.body.ok) {
      throw new Error(`An Editor PDF was not saved: ${pdfSave.status} ${pdfSave.body.error ?? ""}`);
    }
    const [withPdf] = await db.select().from(tours).where(eq(tours.id, created.id)).limit(1);
    if (!withPdf?.pdf || !officeMediaPath(withPdf.pdf)?.endsWith(".pdf")) {
      throw new Error("The tour PDF was not stored as a public media file.");
    }
    const pdfPage = await fetch(`${siteBase()}/tours/${created.id}`);
    if (!(await pdfPage.text()).includes(withPdf.pdf)) {
      throw new Error("The public tour page does not open the PDF.");
    }
    const replacement = new File([new Uint8Array(JPEG)], "main.jpg", { type: "image/jpeg" });
    const firstMain = await officePost("/api/office/tours", tourForm(withPdf, { gallery: [shipped], photo: replacement }), editorCookie);
    if (firstMain.status !== 200) throw new Error(`The main photo was not replaced: ${firstMain.body.error ?? firstMain.status}`);
    const [mainOne] = await db.select().from(tours).where(eq(tours.id, created.id)).limit(1);
    if (!mainOne?.image || !officeMediaPath(mainOne.image)) throw new Error("The replacement photo was not a public media file.");
    const secondMain = await officePost(
      "/api/office/tours",
      tourForm(mainOne, { gallery: [shipped], image: mainOne.image, photo: replacement }),
      editorCookie,
    );
    if (secondMain.status !== 200) throw new Error(`The main photo was not replaced again: ${secondMain.body.error ?? secondMain.status}`);
    const [mainTwo] = await db.select().from(tours).where(eq(tours.id, created.id)).limit(1);
    if (!mainTwo || mainTwo.image === mainOne.image) throw new Error("Replacing a photo kept the old file on the tour.");
    if ((await fetch(mainOne.image)).ok) throw new Error("Replacing a photo left the old office file in storage.");
    const deleteForm = new FormData();
    deleteForm.set("id", created.id);
    const editorDelete = await officePost("/api/office/tours/delete", deleteForm, editorCookie);
    if (editorDelete.status !== 200 || !editorDelete.body.ok) {
      throw new Error(`An Editor could not delete the media check tour: ${editorDelete.status} ${editorDelete.body.error ?? ""}`);
    }
    const [gone] = await db.select().from(tours).where(eq(tours.id, created.id)).limit(1);
    if (gone) throw new Error("Deleting the tour left the row.");
    if ((await fetch(mainTwo.image)).ok || (await fetch(withPdf.pdf)).ok) {
      throw new Error("Deleting the tour left an office file in storage.");
    }
    if (!existsSync(shippedFile(shipped))) {
      throw new Error("Deleting the tour deleted a shipped picture.");
    }
    await assertPlaceBlogReview(editorCookie, shipped);
  } finally {
    const form = new FormData();
    form.set("id", "office-media-check");
    await officePost("/api/office/tours/delete", form, ownerCookie);
    await db.delete(tours).where(eq(tours.id, "office-media-check"));
  }
}

function assertInferredLinks() {
  const known = new Set([
    "skardu-valley",
    "hunza-valley",
    "astor-valley-minimarg",
    "naran-kaghan-babusar-top",
    "kumrat-valley",
    "chitral-valley",
    "neelum-valley",
    "swat-valley-kalam-malam-jabba",
  ]);
  const cases: { tour: { name: string; region: string; location: string }; slugs: string[]; note: boolean }[] = [
    { tour: { name: "4 Days Trip to Skardu (By Air)", region: "Skardu Valley", location: "Skardu Valley" }, slugs: ["skardu-valley"], note: false },
    { tour: { name: "10 Days By Air Trip to Skardu & Hunza Valley", region: "Skardu & Hunza", location: "Deosai National Park" }, slugs: ["skardu-valley", "hunza-valley"], note: true },
    { tour: { name: "5 Days By Air Trip to Astor Minimarg and Skardu", region: "Minimarg Astor Valley", location: "Astor Minimarg" }, slugs: ["astor-valley-minimarg", "skardu-valley"], note: true },
    { tour: { name: "3 Days By Road Trip to Leepa Valley", region: "Neelum Valley Kashmir", location: "Leepa Valley" }, slugs: ["neelum-valley"], note: true },
    { tour: { name: "1 Day By Road Trip to Islamabad", region: "Islamabad", location: "Islamabad Capital Territory" }, slugs: [], note: true },
    { tour: { name: "3 Days Trip to Ratti Gali Lake", region: "Ratti Gali Lake", location: "Ratti Gali Lake" }, slugs: [], note: true },
    { tour: { name: "5 Days By Air Trip to Fairy Meadows + Skardu Valley", region: "Fairy Meadows Nanga Base Camp", location: "Fairy Meadows" }, slugs: [], note: true },
    { tour: { name: "1 Day By Road Trip to Murree", region: "Murree Patriata Galiyat", location: "Murree and Patriata" }, slugs: [], note: true },
  ];
  for (const item of cases) {
    const inferred = inferTourPlaceLinks(item.tour, known);
    if (inferred.slugs.join(",") !== item.slugs.join(",")) {
      throw new Error(`Links for ${item.tour.name} were ${inferred.slugs.join(",") || "none"}.`);
    }
    if (item.note && !inferred.note) throw new Error(`The note for ${item.tour.name} was missing.`);
    if (!item.note && inferred.note) throw new Error(`The note for ${item.tour.name} was unexpected.`);
  }
}

async function assertTourPlaceOffice(editorCookie: string, managerCookie: string, ownerCookie: string) {
  assertInferredLinks();
  const linked = await linkInferredTourPlaces();
  if (linked.unlinked.length === 0) throw new Error("The link pass linked every tour, including ones with no place page.");
  const [skardu] = await db.select().from(tours).where(eq(tours.region, "Skardu Valley")).limit(1);
  if (!skardu) throw new Error("A Skardu Valley tour was not loaded.");
  const skarduLinks = await db.select().from(tourPlaces).where(eq(tourPlaces.tourId, skardu.id));
  if (skarduLinks.length !== 1 || skarduLinks[0]?.placeSlug !== "skardu-valley") {
    throw new Error("A Skardu Valley tour was not linked to Skardu Valley.");
  }
  const [islamabad] = await db.select().from(tours).where(eq(tours.region, "Islamabad")).limit(1);
  if (!islamabad) throw new Error("An Islamabad tour was not loaded.");
  const islamabadLinks = await db.select().from(tourPlaces).where(eq(tourPlaces.tourId, islamabad.id));
  if (islamabadLinks.length !== 0) throw new Error("An Islamabad tour was linked without a place page.");
  const [combined] = await db.select().from(tours).where(eq(tours.region, "Skardu & Hunza")).limit(1);
  if (!combined) throw new Error("A Skardu and Hunza tour was not loaded.");
  const combinedLinks = await db.select().from(tourPlaces).where(eq(tourPlaces.tourId, combined.id));
  const combinedSlugs = combinedLinks.map((row) => row.placeSlug).sort();
  if (combinedSlugs.join(",") !== "hunza-valley,skardu-valley") {
    throw new Error("A Skardu and Hunza tour was not linked to both places.");
  }

  const placeSlug = "office-link-place";
  const otherSlug = "office-link-other";
  const shipped = skardu.image;
  await db.delete(tourPlaces).where(eq(tourPlaces.placeSlug, placeSlug));
  await db.delete(tourPlaces).where(eq(tourPlaces.placeSlug, otherSlug));
  await db.delete(places).where(eq(places.slug, placeSlug));
  await db.delete(places).where(eq(places.slug, otherSlug));
  await db.insert(places).values([
    {
      slug: placeSlug,
      title: "Link Valley",
      excerpt: "Link valley guide stays.",
      bannerImage: shipped,
      location: "Check",
      listingNumber: 99002,
      content: [{ heading: "Link Valley", body: "The place guide.", highlight: [], image: "" }],
    },
    {
      slug: otherSlug,
      title: "Other Valley",
      excerpt: "Other valley.",
      bannerImage: shipped,
      location: "Check",
      listingNumber: 99003,
      content: [],
    },
  ]);

  const createdNames = ["Office Link Check Tour", "Office Link Check Tour Amended"];
  const stale = await db.select({ id: tours.id }).from(tours).where(eq(tours.region, "Link Valley"));
  for (const row of stale) await db.delete(tours).where(eq(tours.id, row.id));
  try {
    // T-37c: the list links to the new-tour page, and each tour's editor offers Delete tour.
    const [anyTour] = await db.select({ id: tours.id }).from(tours).limit(1);
    if (!anyTour) throw new Error("No tour to open in the office.");
    for (const [who, cookie] of [["Editor", editorCookie], ["Owner", ownerCookie]] as const) {
      const list = await fetch(`${siteBase()}/office/tours`, { headers: { cookie } });
      const listHtml = await list.text();
      const editor = await fetch(`${siteBase()}/office/tours/${encodeURIComponent(anyTour.id)}`, { headers: { cookie } });
      const editorPageHtml = await editor.text();
      if (list.status !== 200 || !listHtml.includes('href="/office/tours/new"') || editor.status !== 200 || !editorPageHtml.includes("Delete tour")) {
        throw new Error(`The ${who} tours screens do not offer add and delete.`);
      }
    }
    const newPage = await fetch(`${siteBase()}/office/tours/new`, { headers: { cookie: editorCookie } });
    if (newPage.status !== 200 || !(await newPage.text()).includes("Add tour")) {
      throw new Error("The Editor could not open Add tour.");
    }

    const form = new FormData();
    form.set("name", "Office Link Check Tour");
    form.set("location", "Link Valley");
    form.set("region", "Link Valley");
    form.set("description", "Office link check.");
    form.set("duration", "2");
    form.set("image", shipped);
    form.set("pdf", "");
    form.set("transport", "By Road");
    form.set("itinerary", "[]");
    form.set("galleryImageSet", "1");
    form.set("placeSet", "1");
    form.append("placeSlug", placeSlug);
    const signedOut = await officePost("/api/office/tours/create", form, "");
    if (signedOut.status !== 401) throw new Error(`A tour create with no cookie returned ${signedOut.status}.`);
    const managerCreate = await officePost("/api/office/tours/create", form, managerCookie);
    if (managerCreate.status !== 403 || managerCreate.body.error !== "You cannot add a tour.") {
      throw new Error(`A Manager was not refused a new tour: ${managerCreate.status} ${managerCreate.body.error ?? ""}`);
    }
    const created = await officePost("/api/office/tours/create", form, editorCookie);
    if (created.status !== 200 || !created.body.ok || !created.body.href) {
      throw new Error(`An Editor could not add a tour: ${created.status} ${created.body.error ?? ""}`);
    }
    const [tour] = await db.select().from(tours).where(eq(tours.name, "Office Link Check Tour")).limit(1);
    if (!tour || tour.basePrice !== 0 || tour.region !== "Link Valley" || tour.location !== "Link Valley") {
      throw new Error("The new tour was not stored.");
    }
    const tourLinks = await db.select().from(tourPlaces).where(eq(tourPlaces.tourId, tour.id));
    if (tourLinks.length !== 1 || tourLinks[0]?.placeSlug !== placeSlug) throw new Error("The new tour was not linked to its place.");

    const tourPage = await fetch(`${siteBase()}/tours/${encodeURIComponent(tour.id)}`);
    const tourHtml = await tourPage.text();
    if (!tourPage.ok || !tourHtml.includes("Office Link Check Tour") || !tourHtml.includes(`/destinations/${placeSlug}`) || !tourHtml.includes("Link Valley")) {
      throw new Error("The public tour page does not show the linked place.");
    }
    const placePage = await fetch(`${siteBase()}/destinations/${placeSlug}`);
    const placeHtml = await placePage.text();
    if (!placePage.ok || !placeHtml.includes(`/tours/${tour.id}`) || !placeHtml.includes("Office Link Check Tour")) {
      throw new Error("The public place page does not show the linked tour.");
    }

    const placeForm = new FormData();
    placeForm.set("slug", placeSlug);
    placeForm.set("title", "Link Valley West");
    placeForm.set("excerpt", "Link valley guide stays.");
    placeForm.set("location", "Check");
    placeForm.set("bannerImage", shipped);
    placeForm.set("content", JSON.stringify([{ heading: "Link Valley", body: "The place guide.", highlight: [], image: "" }]));
    const renamed = await officePost("/api/office/places", placeForm, editorCookie);
    if (renamed.status !== 200 || !renamed.body.ok) {
      throw new Error(`The place title was not saved: ${renamed.status} ${renamed.body.error ?? ""}`);
    }
    const [moved] = await db.select().from(tours).where(eq(tours.id, tour.id)).limit(1);
    const [place] = await db.select().from(places).where(eq(places.slug, placeSlug)).limit(1);
    if (!moved || moved.location !== "Link Valley West" || moved.name !== "Office Link Check Tour" || moved.region !== "Link Valley") {
      throw new Error("Renaming the place did not update the single linked tour location.");
    }
    if (!place || place.excerpt !== "Link valley guide stays." || place.content[0]?.body !== "The place guide.") {
      throw new Error("Renaming the place changed the place guide.");
    }
    const renamedTourPage = await fetch(`${siteBase()}/tours/${encodeURIComponent(tour.id)}`);
    if (!(await renamedTourPage.text()).includes("Link Valley West")) {
      throw new Error("The public tour page does not show the new place title.");
    }

    const amend = new FormData();
    amend.set("id", tour.id);
    amend.set("name", "Office Link Check Tour Amended");
    amend.set("location", moved.location);
    amend.set("region", moved.region);
    amend.set("description", moved.description);
    amend.set("duration", String(moved.duration));
    amend.set("image", moved.image);
    amend.set("pdf", moved.pdf);
    amend.set("transport", moved.transport);
    amend.set("categories", moved.categories.join("\n"));
    amend.set("packageTypes", moved.packageTypes.join("\n"));
    amend.set("included", moved.included.join("\n"));
    amend.set("notIncluded", moved.notIncluded.join("\n"));
    amend.set("itinerary", "[]");
    amend.set("galleryImageSet", "1");
    amend.set("placeSet", "1");
    amend.append("placeSlug", placeSlug);
    amend.append("placeSlug", otherSlug);
    const amended = await officePost("/api/office/tours", amend, editorCookie);
    if (amended.status !== 200 || !amended.body.ok) {
      throw new Error(`An Editor could not amend the tour: ${amended.status} ${amended.body.error ?? ""}`);
    }
    const [placeAfterAmend] = await db.select().from(places).where(eq(places.slug, placeSlug)).limit(1);
    if (!placeAfterAmend || placeAfterAmend.title !== "Link Valley West" || placeAfterAmend.excerpt !== "Link valley guide stays.") {
      throw new Error("Amending the tour rewrote the place.");
    }
    const placeAfter = await fetch(`${siteBase()}/destinations/${placeSlug}`);
    if (!(await placeAfter.text()).includes("Office Link Check Tour Amended")) {
      throw new Error("The place page does not show the amended tour.");
    }

    const placeAgain = new FormData();
    placeAgain.set("slug", placeSlug);
    placeAgain.set("title", "Link Valley North");
    placeAgain.set("excerpt", "Link valley guide stays.");
    placeAgain.set("location", "Check");
    placeAgain.set("bannerImage", shipped);
    placeAgain.set("content", JSON.stringify([{ heading: "Link Valley", body: "The place guide.", highlight: [], image: "" }]));
    const secondRename = await officePost("/api/office/places", placeAgain, editorCookie);
    if (secondRename.status !== 200 || !secondRename.body.ok) {
      throw new Error(`The second place title was not saved: ${secondRename.status}`);
    }
    const [keptLocation] = await db.select().from(tours).where(eq(tours.id, tour.id)).limit(1);
    if (!keptLocation || keptLocation.location !== "Link Valley West") {
      throw new Error("A tour linked to two places took a single place title as its location.");
    }

    const managerDelete = await officePost("/api/office/tours/delete", deleteFormFor(tour.id), managerCookie);
    if (managerDelete.status !== 403 || managerDelete.body.error !== "You cannot delete a tour.") {
      throw new Error(`A Manager was not refused a tour delete: ${managerDelete.status} ${managerDelete.body.error ?? ""}`);
    }
    const editorDelete = await officePost("/api/office/tours/delete", deleteFormFor(tour.id), editorCookie);
    if (editorDelete.status !== 200 || !editorDelete.body.ok) {
      throw new Error(`An Editor could not delete the new tour: ${editorDelete.status} ${editorDelete.body.error ?? ""}`);
    }
    const [gone] = await db.select().from(tours).where(eq(tours.id, tour.id)).limit(1);
    if (gone) throw new Error("The deleted tour is still stored.");
    const leftover = await db.select().from(tourPlaces).where(eq(tourPlaces.tourId, tour.id));
    if (leftover.length !== 0) throw new Error("Deleting the tour left its place links.");
  } finally {
    for (const name of createdNames) {
      const rows = await db.select({ id: tours.id }).from(tours).where(eq(tours.name, name));
      for (const row of rows) await db.delete(tours).where(eq(tours.id, row.id));
    }
    const staleLeft = await db.select({ id: tours.id }).from(tours).where(eq(tours.region, "Link Valley"));
    for (const row of staleLeft) await db.delete(tours).where(eq(tours.id, row.id));
    await db.delete(places).where(eq(places.slug, placeSlug));
    await db.delete(places).where(eq(places.slug, otherSlug));
  }
}

function deleteFormFor(id: string) {
  const form = new FormData();
  form.set("id", id);
  return form;
}

async function assertOfficeRequests(savedIds: number[]) {
  const ownerEmail = process.env.OWNER_EMAIL?.trim().toLowerCase();
  const ownerPassword = process.env.OWNER_PASSWORD;
  if (!ownerEmail || !ownerPassword) throw new Error("OWNER_EMAIL and OWNER_PASSWORD are required.");
  await db.delete(loginFailures).where(eq(loginFailures.email, EDITOR_EMAIL));
  await db.delete(loginFailures).where(eq(loginFailures.email, MANAGER_EMAIL));
  await db.delete(users).where(eq(users.email, EDITOR_EMAIL));
  await db.delete(users).where(eq(users.email, MANAGER_EMAIL));
  const owner = await authenticate(ownerEmail, ownerPassword);
  if (!owner) throw new Error("The Owner password was refused.");
  const editorCreated = await createUserAs(owner, { email: EDITOR_EMAIL, password: EDITOR_PASSWORD, role: "editor" });
  if (!editorCreated.ok) throw new Error("The Owner could not create the Step 3 Editor.");
  const managerCreated = await createUserAs(owner, { email: MANAGER_EMAIL, password: MANAGER_PASSWORD, role: "manager" });
  if (!managerCreated.ok) throw new Error("The Owner could not create the Step 3 Manager.");

  const marker = `step3-office-${Date.now()}`;
  const phone = "03007770021";
  const message = `<b>${marker}</b>`;
  try {
    const saved = await postRequest({
      kind: "contact",
      name: "Office List Guest",
      email: "office-list@travelwithmoeen.test",
      phone,
      message,
    });
    if (saved.status !== 200 || !saved.body.id) throw new Error("The office test contact was not saved.");
    savedIds.push(saved.body.id);
    const requestId = String(saved.body.id);

    const signedOut = await officeGet("/api/office/requests", "");
    if (signedOut.status !== 401) throw new Error(`A request list with no cookie returned ${signedOut.status}.`);

    const editorLogin = await signIn(EDITOR_EMAIL, EDITOR_PASSWORD);
    const editorCookie = sessionCookie(editorLogin.response);
    if (!editorCookie) throw new Error("The Editor did not get a session.");
    const editorList = await officeGet("/api/office/requests", editorCookie);
    const listed = editorList.body.requests?.find((row) => row.id === saved.body.id);
    if (editorList.status !== 200 || !listed || listed.phone !== phone || listed.message !== message) {
      throw new Error("An Editor could not read the guest request.");
    }
    const statusForm = new FormData();
    statusForm.set("id", requestId);
    statusForm.set("status", "in_progress");
    const editorStatus = await officePost("/api/office/requests/status", statusForm, editorCookie);
    if (editorStatus.status !== 403) throw new Error(`An Editor status change returned ${editorStatus.status}.`);
    const deleteForm = new FormData();
    deleteForm.set("id", requestId);
    const editorDelete = await officePost("/api/office/requests/delete", deleteForm, editorCookie);
    if (editorDelete.status !== 403) throw new Error(`An Editor delete returned ${editorDelete.status}.`);

    const managerLogin = await signIn(MANAGER_EMAIL, MANAGER_PASSWORD);
    const managerCookie = sessionCookie(managerLogin.response);
    if (!managerCookie) throw new Error("The Manager did not get a session.");
    const managerStatus = await officePost("/api/office/requests/status", statusForm, managerCookie);
    if (managerStatus.status !== 200 || !managerStatus.body.ok) {
      throw new Error(`A Manager status change returned ${managerStatus.status}.`);
    }
    const [updated] = await db.select().from(guestRequests).where(eq(guestRequests.id, saved.body.id));
    if (!updated || updated.status !== "in_progress") throw new Error("The Manager status was not saved.");
    const badStatus = new FormData();
    badStatus.set("id", requestId);
    badStatus.set("status", "done");
    const refused = await officePost("/api/office/requests/status", badStatus, managerCookie);
    if (refused.status !== 400) throw new Error(`A bad status returned ${refused.status}.`);
    const managerDelete = await officePost("/api/office/requests/delete", deleteForm, managerCookie);
    if (managerDelete.status !== 403) throw new Error(`A Manager delete returned ${managerDelete.status}.`);

    const contentPaths = ["/api/content/tours", "/api/content/places", "/api/content/posts", "/api/content/photos", "/api/content/reviews", "/api/content/slides", "/api/content/site"];
    for (const path of contentPaths) {
      const read = await officeGet(path, "");
      if (read.status !== 200 || !read.body.ok) throw new Error(`${path} returned ${read.status}.`);
    }
    const missingTour = await officeGet("/api/content/tours/no-such-tour", "");
    if (missingTour.status !== 404) throw new Error(`A missing tour returned ${missingTour.status}.`);
    const ratesSignedOut = await officeGet("/api/office/rates", "");
    if (ratesSignedOut.status !== 401) throw new Error(`A rates read with no cookie returned ${ratesSignedOut.status}.`);
    const editorRates = await officeGet("/api/office/rates", editorCookie);
    if (editorRates.status !== 403) throw new Error(`An Editor rates read returned ${editorRates.status}.`);
    const managerRates = await officeGet("/api/office/rates", managerCookie);
    if (managerRates.status !== 200 || !managerRates.text.includes('"hotels"')) {
      throw new Error(`A Manager rates read returned ${managerRates.status}.`);
    }
    const officePages: [string, string][] = [
      ["/office/tours", editorCookie],
      ["/office/places", editorCookie],
      ["/office/blog", editorCookie],
      ["/office/gallery", editorCookie],
      ["/office/reviews", editorCookie],
      ["/office/slides", editorCookie],
      ["/office/site", editorCookie],
      ["/office/rates", managerCookie],
    ];
    for (const [path, cookie] of officePages) {
      const page = await fetch(`${siteBase()}${path}`, { headers: { cookie }, redirect: "manual" });
      if (page.status !== 200) throw new Error(`The office page ${path} returned ${page.status}.`);
    }

    const publicPaths = ["/", "/tours", "/contact", "/customize-trip", "/calculator"];
    for (const path of publicPaths) {
      const page = await fetch(`${siteBase()}${path}`);
      const html = await page.text();
      if (!page.ok || html.includes(phone) || html.includes(marker)) {
        throw new Error(`A public page includes the guest details: ${path}`);
      }
    }

    const ownerLogin = await signIn(ownerEmail, ownerPassword);
    const ownerCookie = sessionCookie(ownerLogin.response);
    if (!ownerCookie) throw new Error("The Owner did not get a session.");
    await assertOfficeMedia(editorCookie, managerCookie, ownerCookie);
    await assertTourPlaceOffice(editorCookie, managerCookie, ownerCookie);
    await assertOfficeShellLinks(editorCookie, managerCookie, ownerCookie);
    await assertMeadowRemoved(editorCookie, managerCookie, ownerCookie);
    await assertSessionRequestCount(ownerCookie);
    await assertProfitMargin(editorCookie, managerCookie);
    await assertQuoteEditsThroughRoutes(managerCookie);
    await assertPricingRules(editorCookie, managerCookie);
    await assertDeskPricing(managerCookie);
    await assertStartCities(editorCookie, managerCookie);
    await assertDayPlans(editorCookie, managerCookie);
    await assertJeepLinesAndAirFares(editorCookie, managerCookie, ownerCookie);
    await assertStopsAndHours(editorCookie, managerCookie);
    await assertSeasonPlans(editorCookie, managerCookie);
    await assertFuelByKm(editorCookie, managerCookie);
    await assertGuideByArea(editorCookie, managerCookie);
    await assertEntryTickets(editorCookie, managerCookie);
    await assertExcelExport(editorCookie, managerCookie, ownerCookie);
    await assertTripStyles(editorCookie, managerCookie, ownerCookie);
    await assertGuestSaves(editorCookie, managerCookie);
    await assertQuoteFiles(editorCookie, managerCookie);
    await assertPackageOptions(editorCookie, managerCookie);
    await assertPackageSections(editorCookie, managerCookie);
    assertPackagePriceRules();
    await assertPackageDocument(editorCookie, managerCookie, ownerCookie);
    await assertPackageCases(managerCookie);
    await assertQuoteScreenV2(editorCookie, managerCookie);
    await assertHotelChoices(editorCookie, managerCookie);
    await assertBadRecordIds(editorCookie, managerCookie, ownerCookie, saved.body.id);
    await assertTourDeleteNotFound(editorCookie, managerCookie);
    await assertNulText(editorCookie);
    await assertHelpPage(editorCookie, managerCookie, ownerCookie);
    await assertDirectUploads(editorCookie, managerCookie);
    await assertRefusedSaveCleanup(editorCookie);
    await assertEmptyOfficeSave(editorCookie);
    await assertOldFileRemovedAfterSave(editorCookie);
    await assertDeleteRemovesRecordAndFile(editorCookie);
    await assertActivity(editorCookie, managerCookie, ownerCookie, { id: saved.body.id, phone, message });
    await assertProfileSettings(editorCookie, managerCookie, ownerCookie);
    await assertRoles(owner, editorCookie, managerCookie, ownerCookie, requestId);
    await assertRoleSameMomentSaves(ownerCookie);
    await assertParallelPhotoAdds(editorCookie);
    const ownerDelete = await officePost("/api/office/requests/delete", deleteForm, ownerCookie);
    if (ownerDelete.status !== 200 || !ownerDelete.body.ok) {
      throw new Error(`An Owner delete returned ${ownerDelete.status}.`);
    }
    const [gone] = await db.select().from(guestRequests).where(eq(guestRequests.id, saved.body.id));
    if (gone) throw new Error("The Owner delete left the request in the list.");
  } finally {
    const editor = await authenticate(EDITOR_EMAIL, EDITOR_PASSWORD);
    if (editor) await removeUserAs(owner, editor.id);
    const manager = await authenticate(MANAGER_EMAIL, MANAGER_PASSWORD);
    if (manager) await removeUserAs(owner, manager.id);
    await db.delete(users).where(eq(users.email, EDITOR_EMAIL));
    await db.delete(users).where(eq(users.email, MANAGER_EMAIL));
  }
}

// T-63 (BR-123 to BR-130, design section 17): roles the Owner manages.
const ROLE_CHECK_NAME = "T63 Sales check";
const ROLE_CHECK_RENAMED = "T63 Sales renamed";
const SALES_EMAIL = "step3-sales@travelwithmoeen.test";
const SALES_PASSWORD = "Step3Sales-pass1";

function roleForm(values: Record<string, string | number>, permissions: string[] = []) {
  const form = formOf(values);
  for (const permission of permissions) form.append("permission", permission);
  return form;
}

type RolesReply = { ok?: boolean; roles?: { id: number; name: string; isOwner: boolean; permissions: string[]; logins: number }[] };

async function rolesGet(cookie: string) {
  const response = await fetch(`${siteBase()}/api/office/roles`, { headers: cookie ? { cookie } : {} });
  return { status: response.status, body: (await response.json().catch(() => ({}))) as RolesReply };
}

async function storedPermissions(roleId: number) {
  const rows = await db.select({ permission: rolePermissions.permission }).from(rolePermissions).where(eq(rolePermissions.roleId, roleId));
  return rows.map((row) => row.permission).sort();
}

async function removeRoleCheckRows() {
  await db.delete(users).where(eq(users.email, SALES_EMAIL));
  await db.delete(loginFailures).where(eq(loginFailures.email, SALES_EMAIL));
  for (const name of [ROLE_CHECK_NAME, ROLE_CHECK_RENAMED]) {
    await db.delete(roles).where(eq(dsql`lower(${roles.name})`, name.toLowerCase()));
  }
}

async function assertRoles(owner: SessionUser, editorCookie: string, managerCookie: string, ownerCookie: string, requestId: string) {
  await removeRoleCheckRows();
  const [editorRole] = await db.select().from(roles).where(eq(dsql`lower(${roles.name})`, "editor")).limit(1);
  const [ownerRole] = await db.select().from(roles).where(eq(roles.isOwner, true)).limit(1);
  if (!editorRole || !ownerRole) throw new Error("The Editor or Owner role is missing.");
  const editorBefore = await storedPermissions(editorRole.id);
  if (editorBefore.join(" ") !== "content.edit requests.read tours.delete") {
    throw new Error(`The Editor role starts with ${editorBefore.join(", ")}, not its T-63 starting permissions.`);
  }
  const [shipped] = await db.select({ image: tours.image }).from(tours).where(like(tours.image, "/images/%")).limit(1);
  let tourId = "";
  try {
    // A Manager and an Editor are refused with 403, for a read and for every change, and nothing changes.
    for (const [who, cookie] of [["Manager", managerCookie], ["Editor", editorCookie]] as const) {
      const read = await rolesGet(cookie);
      if (read.status !== 403 || read.body.roles) throw new Error(`A ${who} roles read returned ${read.status}.`);
      const refused = [
        roleForm({ action: "add", name: ROLE_CHECK_NAME }, ["rates.edit"]),
        roleForm({ action: "update", roleId: editorRole.id, name: editorRole.name }, ["requests.read", "content.edit", "tours.delete", "rates.edit"]),
        roleForm({ action: "update", roleId: ownerRole.id, name: "Boss" }),
        roleForm({ action: "delete", roleId: editorRole.id }),
      ];
      for (const form of refused) {
        const result = await officePost("/api/office/roles", form, cookie);
        if (result.status !== 403) throw new Error(`A ${who} roles change returned ${result.status}.`);
      }
    }
    if ((await storedPermissions(editorRole.id)).join(" ") !== editorBefore.join(" ")) throw new Error("A refused roles change changed the Editor role.");
    const [added] = await db.select({ id: roles.id }).from(roles).where(eq(dsql`lower(${roles.name})`, ROLE_CHECK_NAME.toLowerCase()));
    if (added) throw new Error("A refused add left a role.");
    const signedOut = await officePost("/api/office/roles", roleForm({ action: "add", name: ROLE_CHECK_NAME }), "");
    if (signedOut.status !== 401) throw new Error(`A roles change with no session returned ${signedOut.status}.`);

    // The Owner is refused an unknown key, an Owner-only action as a key, a bad name, and any Owner role change.
    const ownerRefused: [string, FormData, string][] = [
      ["an unknown key", roleForm({ action: "add", name: ROLE_CHECK_NAME }, ["rates.edit", "rates.everything"]), "That permission does not exist."],
      ["an Owner-only action", roleForm({ action: "add", name: ROLE_CHECK_NAME }, ["users.manage"]), "That permission does not exist."],
      ["a one-letter name", roleForm({ action: "add", name: "S" }, ["rates.edit"]), "Use a role name of 2 to 40 characters."],
      ["a 41-letter name", roleForm({ action: "add", name: "S".repeat(41) }, ["rates.edit"]), "Use a role name of 2 to 40 characters."],
      ["a taken name", roleForm({ action: "add", name: " MANAGER " }, ["rates.edit"]), "A role with that name already exists."],
      ["renaming Owner", roleForm({ action: "update", roleId: ownerRole.id, name: "Boss" }), "The Owner role cannot be changed."],
      ["changing Owner", roleForm({ action: "update", roleId: ownerRole.id, name: ownerRole.name }, ["rates.edit"]), "The Owner role cannot be changed."],
      ["deleting Owner", roleForm({ action: "delete", roleId: ownerRole.id }), "The Owner role cannot be changed."],
      ["no action", roleForm({ name: ROLE_CHECK_NAME }), "Choose add, update, or delete."],
    ];
    for (const [what, form, error] of ownerRefused) {
      const result = await officePost("/api/office/roles", form, ownerCookie);
      if (result.status !== 400 || result.body.error !== error) throw new Error(`An Owner roles save with ${what} returned ${result.status}: ${result.body.error}.`);
    }
    const [ownerNow] = await db.select().from(roles).where(eq(roles.id, ownerRole.id));
    if (ownerNow?.name !== ownerRole.name || !ownerNow.isOwner || (await storedPermissions(ownerRole.id)).length) throw new Error("A refused save changed the Owner role.");

    // A custom role with only rates.edit.
    const addedRole = await officePost("/api/office/roles", roleForm({ action: "add", name: ROLE_CHECK_NAME }, ["rates.edit"]), ownerCookie);
    if (addedRole.status !== 200 || !addedRole.body.ok) throw new Error(`The Owner could not add a role: ${addedRole.body.error ?? addedRole.status}.`);
    const [sales] = await db.select().from(roles).where(eq(roles.name, ROLE_CHECK_NAME));
    if (!sales || sales.isOwner || (await storedPermissions(sales.id)).join(" ") !== "rates.edit") throw new Error("The added role does not have only rates.edit.");
    const listed = await rolesGet(ownerCookie);
    const row = listed.body.roles?.find((item) => item.id === sales.id);
    if (listed.status !== 200 || listed.body.roles?.[0]?.isOwner !== true || listed.body.roles[0].permissions.length !== 5 || row?.permissions.join(" ") !== "rates.edit" || row.logins !== 0) {
      throw new Error("The roles list does not show the Owner first with every permission, and the new role with rates.edit and no logins.");
    }

    const created = await createUserAs(owner, { email: SALES_EMAIL, password: SALES_PASSWORD, role: String(sales.id) });
    if (!created.ok) throw new Error(`The Owner could not give the new role to a login: ${created.error}.`);
    const salesLogin = await signIn(SALES_EMAIL, SALES_PASSWORD);
    const salesCookie = sessionCookie(salesLogin.response);
    if (!salesCookie) throw new Error("The custom-role login did not get a session.");
    const [season] = await db.select({ percent: seasons.percent }).from(seasons).limit(1);
    const rateSave = await officePost("/api/office/rates", marginForm(String(season?.percent ?? 20)), salesCookie);
    if (rateSave.status !== 200 || !rateSave.body.ok) throw new Error(`The rates.edit role could not save a rate: ${rateSave.body.error ?? rateSave.status}.`);
    const [anyTour] = await db.select().from(tours).limit(1);
    if (!anyTour) throw new Error("There is no tour for the role check.");
    const salesTour = await officePost("/api/office/tours", tourForm(anyTour), salesCookie);
    if (salesTour.status !== 403) throw new Error(`The rates.edit role tour save returned ${salesTour.status}.`);
    const statusForm = formOf({ id: requestId, status: "closed" });
    const salesStatus = await officePost("/api/office/requests/status", statusForm, salesCookie);
    if (salesStatus.status !== 403) throw new Error(`The rates.edit role request status change returned ${salesStatus.status}.`);
    const salesRequests = await officeGet("/api/office/requests", salesCookie);
    if (salesRequests.status !== 403) throw new Error(`The rates.edit role request list returned ${salesRequests.status}.`);
    const salesHome = await officePage("/office", salesCookie);
    if (salesHome.status !== 200 || sidebarLinks(salesHome.html).join(" ") !== "/office /office/rates /office/help") {
      throw new Error(`The rates.edit role sidebar shows ${sidebarLinks(salesHome.html).join(" ")}.`);
    }
    if (salesHome.html.includes("Latest requests") || salesHome.html.includes("New requests")) throw new Error("The rates.edit role dashboard shows guest requests.");
    const salesInbox = await officePage("/office/requests", salesCookie);
    if (salesInbox.status < 300 || salesInbox.status >= 400) throw new Error(`The rates.edit role requests page returned ${salesInbox.status}.`);
    const salesFeed = await activityGet("?limit=100", salesCookie);
    if (salesFeed.status !== 200 || salesFeed.rows.some((item) => item.area !== "rates")) throw new Error("The rates.edit role reads activity outside rates.");

    // A role with a login is not deleted.
    const busyDelete = await officePost("/api/office/roles", roleForm({ action: "delete", roleId: sales.id }), ownerCookie);
    if (busyDelete.status !== 400 || busyDelete.body.error !== "Move these logins to another role first.") {
      throw new Error(`Deleting a role with a login returned ${busyDelete.status}: ${busyDelete.body.error}.`);
    }

    // Removing content.edit from Editor refuses that Editor's next tour save, with no sign-out.
    if (!shipped) throw new Error("No tour has a shipped photo for the T-63 tour.");
    const addForm = newTourForm("T-63 Valley", {});
    addForm.set("name", "T-63 check tour");
    addForm.set("image", shipped.image);
    const tourAdded = await officePost("/api/office/tours/create", addForm, editorCookie);
    if (tourAdded.status !== 200 || !tourAdded.body.ok) throw new Error(`The T-63 tour was not added: ${tourAdded.body.error ?? tourAdded.status}.`);
    const [checkTour] = await db.select().from(tours).where(eq(tours.location, "T-63 Valley")).limit(1);
    if (!checkTour) throw new Error("The T-63 tour is not in the database.");
    tourId = checkTour.id;
    const before = await officePost("/api/office/tours", tourForm(checkTour), editorCookie);
    if (before.status !== 200 || !before.body.ok) throw new Error(`The Editor could not save the T-63 tour: ${before.body.error ?? before.status}.`);
    const narrowed = await officePost("/api/office/roles", roleForm({ action: "update", roleId: editorRole.id, name: editorRole.name }, ["requests.read", "tours.delete"]), ownerCookie);
    if (narrowed.status !== 200 || !narrowed.body.ok) throw new Error(`The Owner could not take content.edit from Editor: ${narrowed.body.error ?? narrowed.status}.`);
    const after = await officePost("/api/office/tours", tourForm(checkTour), editorCookie);
    if (after.status !== 403) throw new Error(`The Editor's next tour save after losing content.edit returned ${after.status}.`);
    const editorSession = await officeGet("/api/office/session", editorCookie);
    const view = editorSession.body as { ok?: boolean; canEditContent?: boolean; canDeleteTour?: boolean };
    if (editorSession.status !== 200 || !view.ok || view.canEditContent !== false || view.canDeleteTour !== true) {
      throw new Error("The Editor was signed out, or the session still shows content.edit.");
    }
    const editorHome = await officePage("/office", editorCookie);
    if (editorHome.status !== 200 || sidebarLinks(editorHome.html).join(" ") !== "/office /office/requests /office/help") {
      throw new Error(`After losing content.edit the Editor sidebar shows ${sidebarLinks(editorHome.html).join(" ")}.`);
    }
    const editorTours = await officePage("/office/tours", editorCookie);
    if (editorTours.status < 300 || editorTours.status >= 400) throw new Error(`After losing content.edit the Editor tours page returned ${editorTours.status}.`);
    const restored = await officePost("/api/office/roles", roleForm({ action: "update", roleId: editorRole.id, name: editorRole.name }, editorBefore), ownerCookie);
    if (restored.status !== 200 || (await storedPermissions(editorRole.id)).join(" ") !== editorBefore.join(" ")) throw new Error("The Editor permissions were not put back.");
    const again = await officePost("/api/office/tours", tourForm(checkTour), editorCookie);
    if (again.status !== 200 || !again.body.ok) throw new Error(`With content.edit back, the Editor tour save returned ${again.status}.`);

    // Each change writes a roles row that only the Owner reads, with the keys added and removed.
    const ownerFeed = await activityGet("?limit=100", ownerCookie);
    const texts = ownerFeed.rows.filter((item) => item.kind === "role" && item.area === "roles").map((item) => item.text);
    const wanted = [
      `Added the role ${ROLE_CHECK_NAME} with rates.edit`,
      `Changed the role ${editorRole.name}: removed content.edit`,
      `Changed the role ${editorRole.name}: added content.edit`,
    ];
    for (const text of wanted) if (!texts.includes(text)) throw new Error(`The Owner activity has no row "${text}".`);
    for (const [who, cookie] of [["Manager", managerCookie], ["Editor", editorCookie], ["rates.edit role", salesCookie]] as const) {
      const feed = await activityGet("?limit=100", cookie);
      if (feed.rows.some((item) => item.area === "roles")) throw new Error(`The ${who} reads roles activity.`);
      const saved = await activityGet("?kind=role", cookie);
      if (saved.status !== 403) throw new Error(`The ${who} roles Saved by read returned ${saved.status}.`);
    }

    // Rename, then delete once it has no login. Its permissions go with it.
    const removed = await removeUserAs(owner, (await authenticate(SALES_EMAIL, SALES_PASSWORD))?.id ?? null);
    if (!removed.ok) throw new Error("The custom-role login was not removed.");
    const renamed = await officePost("/api/office/roles", roleForm({ action: "update", roleId: sales.id, name: ROLE_CHECK_RENAMED }, ["rates.edit", "requests.read"]), ownerCookie);
    if (renamed.status !== 200 || !renamed.body.ok) throw new Error(`The Owner could not rename the role: ${renamed.body.error ?? renamed.status}.`);
    const [renamedRow] = await db.select().from(roles).where(eq(roles.id, sales.id));
    if (renamedRow?.name !== ROLE_CHECK_RENAMED || (await storedPermissions(sales.id)).join(" ") !== "rates.edit requests.read") throw new Error("The rename did not save the name and permissions.");
    const deleted = await officePost("/api/office/roles", roleForm({ action: "delete", roleId: sales.id }), ownerCookie);
    if (deleted.status !== 200 || !deleted.body.ok) throw new Error(`Deleting an empty role returned ${deleted.status}: ${deleted.body.error}.`);
    const [gone] = await db.select().from(roles).where(eq(roles.id, sales.id));
    if (gone || (await storedPermissions(sales.id)).length) throw new Error("The deleted role or its permissions are still stored.");
    const finalFeed = await activityGet("?limit=100", ownerCookie);
    const finalTexts = finalFeed.rows.filter((item) => item.kind === "role").map((item) => item.text);
    for (const text of [`Renamed the role ${ROLE_CHECK_NAME} to ${ROLE_CHECK_RENAMED}: added requests.read`, `Deleted the role ${ROLE_CHECK_RENAMED}`]) {
      if (!finalTexts.includes(text)) throw new Error(`The Owner activity has no row "${text}".`);
    }
  } finally {
    await db.delete(rolePermissions).where(eq(rolePermissions.roleId, editorRole.id));
    await db.insert(rolePermissions).values(editorBefore.map((permission) => ({ roleId: editorRole.id, permission })));
    await removeRoleCheckRows();
    if (tourId) await db.delete(tours).where(eq(tours.id, tourId));
  }
}

// T-63 review: two saves of one role at the same moment both apply, one after the other, with no
// false "name taken" message. Each activity row names the keys that save really added and removed.
const SAME_MOMENT_ROLE = "T63 Same moment";

// The keys an activity row says were added and removed, such as "Changed the role X: added a, b; removed c".
function roleChange(text: string) {
  const detail = text.slice(text.indexOf(": ") + 2);
  const part = (word: string) => detail.split("; ").find((item) => item.startsWith(`${word} `))?.slice(word.length + 1).split(", ") ?? [];
  return { added: part("added"), removed: part("removed") };
}

async function assertRoleSameMomentSaves(ownerCookie: string) {
  // The role and its activity rows are removed before and after, by name and by the id it had.
  let roleId = 0;
  const removeRole = async () => {
    const [left] = await db.select({ id: roles.id }).from(roles).where(eq(dsql`lower(${roles.name})`, SAME_MOMENT_ROLE.toLowerCase()));
    for (const id of [left?.id, roleId].filter((value): value is number => Boolean(value))) {
      await db.delete(activity).where(and(eq(activity.kind, "role"), eq(activity.recordId, String(id))));
      await db.delete(roles).where(eq(roles.id, id));
    }
  };
  await removeRole();
  try {
    const added = await officePost("/api/office/roles", roleForm({ action: "add", name: SAME_MOMENT_ROLE }, ["rates.edit"]), ownerCookie);
    if (added.status !== 200) throw new Error(`The same-moment role was not added: ${added.body.error ?? added.status}.`);
    const [role] = await db.select({ id: roles.id }).from(roles).where(eq(roles.name, SAME_MOMENT_ROLE));
    if (!role) throw new Error("The same-moment role is not stored.");
    roleId = role.id;
    // Sets with no key in common could merge. Sets that share rates.edit collide on the
    // role_permissions key, which the review saw as "A role with that name already exists."
    const apart = [["rates.edit", "requests.read"], ["content.edit"]];
    const sharing = [["rates.edit", "requests.read"], ["rates.edit", "content.edit"]];
    for (let pair = 0; pair < 16; pair += 1) {
      const sets = pair % 2 === 0 ? apart : sharing;
      const replies = await Promise.all(sets.map((permissions) => officePost("/api/office/roles", roleForm({ action: "update", roleId: role.id, name: SAME_MOMENT_ROLE }, permissions), ownerCookie)));
      for (const reply of replies) {
        if (reply.status !== 200 || !reply.body.ok) throw new Error(`Two saves of one role at the same moment: one returned ${reply.status}: ${reply.body.error}.`);
      }
      const stored = (await storedPermissions(role.id)).join(" ");
      if (!sets.some((permissions) => [...permissions].sort().join(" ") === stored)) throw new Error(`After two saves at the same moment the role has ${stored}.`);
    }
    // Replaying the activity rows from the starting keys gives the stored keys, and no row adds a
    // key that was already there or removes one that was not.
    const rows = await db.select({ text: activity.text }).from(activity).where(and(eq(activity.kind, "role"), eq(activity.recordId, String(role.id)))).orderBy(activity.id);
    let state = new Set<string>();
    for (const [index, row] of rows.entries()) {
      if (index === 0) {
        if (row.text !== `Added the role ${SAME_MOMENT_ROLE} with rates.edit`) throw new Error(`The first activity row is "${row.text}".`);
        state = new Set(["rates.edit"]);
        continue;
      }
      const change = roleChange(row.text);
      if (change.added.some((key) => state.has(key)) || change.removed.some((key) => !state.has(key))) {
        throw new Error(`The activity row "${row.text}" does not match the keys the role had.`);
      }
      for (const key of change.removed) state.delete(key);
      for (const key of change.added) state.add(key);
    }
    if ([...state].sort().join(" ") !== (await storedPermissions(role.id)).join(" ")) throw new Error("The role activity rows do not add up to the stored keys.");
    if (rows.length < 17) throw new Error(`Thirty-two saves wrote only ${rows.length - 1} change rows.`);

    // An edit and a delete at the same moment: one runs after the other, never a 500 or a false message.
    const [edit, gone] = await Promise.all([
      officePost("/api/office/roles", roleForm({ action: "update", roleId: role.id, name: SAME_MOMENT_ROLE }, ["tours.delete"]), ownerCookie),
      officePost("/api/office/roles", roleForm({ action: "delete", roleId: role.id }), ownerCookie),
    ]);
    const editFine = edit.status === 200 || (edit.status === 400 && edit.body.error === "That role was not found.");
    if (gone.status !== 200 || !editFine) throw new Error(`An edit and a delete at the same moment returned ${edit.status} (${edit.body.error ?? "saved"}) and ${gone.status} (${gone.body.error ?? "deleted"}).`);
    const [after] = await db.select({ id: roles.id }).from(roles).where(eq(roles.id, role.id));
    if (after || (await storedPermissions(role.id)).length) throw new Error("After an edit and a delete at the same moment the role is still stored.");
  } finally {
    await removeRole();
  }
}

const OFFICE_LINKS_BY_ROLE = {
  owner: [
    "/office",
    "/office/requests",
    "/office/rates",
    "/office/tours",
    "/office/places",
    "/office/blog",
    "/office/gallery",
    "/office/reviews",
    "/office/slides",
    "/office/site",
    "/office/users",
    // T-63: the Roles page, next to Users (BR-123).
    "/office/roles",
    "/office/backup",
    // T-80: Help, for every role (BR-151).
    "/office/help",
  ],
  manager: ["/office", "/office/requests", "/office/rates", "/office/help"],
  editor: [
    "/office",
    "/office/requests",
    "/office/tours",
    "/office/places",
    "/office/blog",
    "/office/gallery",
    "/office/reviews",
    "/office/slides",
    "/office/site",
    "/office/help",
  ],
};

function sidebarLinks(html: string) {
  const links: string[] = [];
  for (const tag of html.match(/<a [^>]*class="nav-item"[^>]*>/g) ?? []) {
    const href = /href="([^"]+)"/.exec(tag)?.[1];
    if (href) links.push(href);
  }
  return links;
}

const SKARDU_QUOTE = {
  place: "Skardu Valley",
  startCity: "Islamabad",
  mode: "road",
  days: 5,
  adults: 2,
  children: 0,
  lapInfants: 0,
  seatInfants: 0,
  grade: "Deluxe",
  vehicle: "Gli Car",
  guide: false,
  meals: false,
};

// A Manager's quote sends no margin, so it uses the saved one and shows the subtotal and the profit.
// A guest's quote shows only the total.
async function skarduQuote(cookie: string) {
  const response = await fetch(`${siteBase()}/api/quote`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(SKARDU_QUOTE),
  });
  return (await response.json()) as { ok?: boolean; subtotal?: number; profit?: number; total?: number; seasonPercent?: number };
}

type QuoteReply = {
  ok?: boolean;
  error?: string;
  total?: number;
  subtotal?: number;
  profit?: number;
  averageNightly?: number;
  lines?: { label: string; amount: number; working: string }[];
  nights?: { night: number; rate: number }[];
  days?: { day: number; rent: number; fuel: number; toll: number; cleared: boolean }[];
};

async function quoteReply(extra: Record<string, unknown>, cookie: string) {
  const response = await fetch(`${siteBase()}/api/quote`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify({ ...SKARDU_QUOTE, ...extra }),
  });
  return (await response.json()) as QuoteReply;
}

// T-37g: the Quote screen prices through POST /api/quote and saves through POST /api/office/rates.
// Through those routes, a night-two edit changes only that night and the average, clearing one day
// removes only that day's rent, and a guest still sees one total.
async function assertQuoteEditsThroughRoutes(managerCookie: string) {
  const base = await quoteReply({}, managerCookie);
  if (!base.ok || !base.nights || !base.days || base.nights.length < 2) throw new Error("The T-37g base quote has no nights.");

  const night = await quoteReply({ nightEdits: [{ night: 2, rate: 20000 }] }, managerCookie);
  const otherNights = night.nights?.filter((row) => row.night !== 2) ?? [];
  const expectedAverage = (base.nights.reduce((sum, row) => sum + row.rate, 0) - base.nights[1].rate + 20000) / base.nights.length;
  if (
    !night.ok ||
    night.nights?.[1]?.rate !== 20000 ||
    otherNights.some((row) => row.rate !== base.nights?.find((b) => b.night === row.night)?.rate) ||
    night.averageNightly !== expectedAverage
  ) {
    throw new Error("Through /api/quote, a night-two edit changed another night or not the average.");
  }

  const cleared = await quoteReply({ dayEdits: [{ day: 1, cleared: true }] }, managerCookie);
  const dayOne = base.days[0];
  const otherDays = cleared.days?.filter((row) => row.day !== 1) ?? [];
  if (
    !cleared.ok ||
    !cleared.days?.[0]?.cleared ||
    cleared.days[0].rent !== 0 ||
    otherDays.some((row) => row.rent !== base.days?.find((b) => b.day === row.day)?.rent) ||
    cleared.days[0].fuel !== 0 ||
    // The toll is counted once for the trip, so clearing a day removes its rent and fuel.
    (base.subtotal ?? 0) - (cleared.subtotal ?? 0) !== dayOne.rent + dayOne.fuel
  ) {
    throw new Error("Through /api/quote, clearing day one did not remove only that day's rent.");
  }

  const guest = await quoteReply({ nightEdits: [{ night: 2, rate: 20000 }] }, "");
  if (!guest.ok || guest.total !== base.total || guest.lines !== undefined || guest.profit !== undefined || guest.nights !== undefined) {
    throw new Error("A guest quote did not show one total only.");
  }

  const [before] = await db.select({ value: max(quotes.id) }).from(quotes);
  const form = new FormData();
  for (const [key, value] of Object.entries({ kind: "quote", ...SKARDU_QUOTE, seasonPercent: "" })) {
    if (typeof value === "boolean") {
      if (value) form.set(key, "on");
    } else {
      form.set(key, String(value));
    }
  }
  // T-37h: Change per night sends each changed night as nightNumber, nightGrade, nightRate, and
  // nightHotel, in the same order.
  for (const [key, value] of [["nightNumber", "2"], ["nightGrade", ""], ["nightRate", "20000"], ["nightHotel", ""]]) form.append(key, value);
  const saved = await officePost("/api/office/rates", form, managerCookie);
  const [afterRow] = await db.select({ value: max(quotes.id) }).from(quotes);
  const savedId = afterRow?.value && afterRow.value !== before?.value ? afterRow.value : null;
  try {
    if (saved.status !== 200 || !saved.body.ok || !savedId) throw new Error(`The office quote save was refused: ${saved.body.error ?? saved.status}.`);
    const nights = await db.select().from(quoteNights).where(eq(quoteNights.quoteId, savedId));
    const two = nights.find((row) => row.night === 2);
    if (two?.rate !== 20000 || nights.some((row) => row.night !== 2 && row.rate !== base.nights?.find((b) => b.night === row.night)?.rate)) {
      throw new Error("The saved quote did not keep the night-two edit alone.");
    }
  } finally {
    if (savedId) {
      await db.delete(quoteNights).where(eq(quoteNights.quoteId, savedId));
      await db.delete(quoteDays).where(eq(quoteDays.quoteId, savedId));
      await db.delete(quoteExtras).where(eq(quoteExtras.quoteId, savedId));
      await db.delete(quotes).where(eq(quotes.id, savedId));
    }
  }
}

function marginForm(percent: string) {
  const form = new FormData();
  form.set("kind", "season");
  form.set("percent", percent);
  return form;
}

// T-37f: the margin is one whole percent from 0 to 100, saved by the Owner or a Manager only.
function formOf(values: Record<string, string | number>) {
  const form = new FormData();
  for (const [key, value] of Object.entries(values)) form.set(key, String(value));
  return form;
}

// T-52: an office save with a bad record id, or a well-formed id with no record (999999), returns
// 400 with its not-found message and changes nothing. A good id still saves. A role that may not
// make the save gets 403 for any id.
async function assertBadRecordIds(editorCookie: string, managerCookie: string, ownerCookie: string, requestId: number) {
  const badIds = ["abc", "1.5", "0", "-1", "", "2147483648", "999999"];
  const [hotel] = await db.select().from(hotelRates).limit(1);
  const [vehicle] = await db.select().from(vehicleRates).limit(1);
  const [jeep] = await db.select().from(jeepLines).limit(1);
  const [meal] = await db.select().from(mealRates).limit(1);
  if (!hotel || !vehicle || !jeep || !meal) throw new Error("The T-52 check needs a hotel rate, a vehicle rate, a jeep line, and a meal rate.");
  const hotelValues = { kind: "hotel", twin: hotel.twin, triple: hotel.triple, hotelName: hotel.hotelName, ...(hotel.offered ? { offered: "on" } : {}) };
  const vehicleValues = { kind: "vehicle", rent: vehicle.rent, fuel: vehicle.fuel, toll: vehicle.toll, seats: vehicle.seats, ...(vehicle.live ? { live: "on" } : {}) };
  const jeepValues = { kind: "jeep", amount: jeep.amount, ...(jeep.live ? { live: "on" } : {}) };
  const mealValues = { kind: "meal_rate", dinner: meal.dinner, lunch: meal.lunch };
  const saves: { what: string; path: string; field: string; values: Record<string, string | number>; cookie: string; error: string }[] = [
    { what: "hotel rate save", path: "/api/office/rates", field: "id", values: hotelValues, cookie: managerCookie, error: "That hotel rate was not found." },
    { what: "vehicle rate save", path: "/api/office/rates", field: "id", values: vehicleValues, cookie: managerCookie, error: "That vehicle rate was not found." },
    { what: "jeep line save", path: "/api/office/rates", field: "id", values: jeepValues, cookie: managerCookie, error: "That jeep line was not found." },
    { what: "meal rate save", path: "/api/office/rates", field: "id", values: mealValues, cookie: managerCookie, error: "That meal rate was not found." },
    { what: "photo delete", path: "/api/office/photos/delete", field: "id", values: {}, cookie: editorCookie, error: "That photo was not found." },
    { what: "review delete", path: "/api/office/reviews/delete", field: "id", values: {}, cookie: editorCookie, error: "That review was not found." },
    { what: "slide delete", path: "/api/office/slides/delete", field: "id", values: {}, cookie: editorCookie, error: "That slide was not found." },
    { what: "login removal", path: "/api/office/users/remove", field: "userId", values: {}, cookie: ownerCookie, error: "That login was not found." },
    { what: "role change", path: "/api/office/users/role", field: "userId", values: { role: "manager" }, cookie: ownerCookie, error: "That login was not found." },
    { what: "request status", path: "/api/office/requests/status", field: "id", values: { status: "closed" }, cookie: managerCookie, error: "That request was not found." },
    { what: "request delete", path: "/api/office/requests/delete", field: "id", values: {}, cookie: ownerCookie, error: "That request was not found." },
  ];
  const snapshot = async () =>
    JSON.stringify([
      await db.select().from(hotelRates).orderBy(hotelRates.id),
      await db.select().from(vehicleRates).orderBy(vehicleRates.id),
      await db.select().from(jeepLines).orderBy(jeepLines.id),
      await db.select().from(mealRates).orderBy(mealRates.id),
      await db.select().from(photos).orderBy(photos.id),
      await db.select().from(reviews).orderBy(reviews.id),
      await db.select().from(slides).orderBy(slides.id),
      await db.select({ id: users.id, email: users.email, roleId: users.roleId }).from(users).orderBy(users.id),
      await db.select().from(guestRequests).orderBy(guestRequests.id),
      await activityCount(),
    ]);
  for (const table of [hotelRates, vehicleRates, jeepLines, mealRates, photos, reviews, slides, users, guestRequests]) {
    const [taken] = await db.select({ id: table.id }).from(table).where(eq(table.id, 999999)).limit(1);
    if (taken) throw new Error("A record has id 999999, so the missing-id case cannot run.");
  }
  const before = await snapshot();
  for (const save of saves) {
    for (const badId of badIds) {
      const reply = await officePost(save.path, formOf({ ...save.values, [save.field]: badId }), save.cookie);
      if (reply.status !== 400 || reply.body.error !== save.error) {
        throw new Error(`A ${save.what} with id "${badId}" returned ${reply.status} (${reply.body.error ?? ""}), not 400 with "${save.error}".`);
      }
    }
  }
  // The request saves check the role before the id, like the others.
  for (const [what, pathname, values] of [
    ["request status", "/api/office/requests/status", { status: "closed" }],
    ["request delete", "/api/office/requests/delete", {}],
  ] as const) {
    const reply = await officePost(pathname, formOf({ ...values, id: "abc" }), editorCookie);
    if (reply.status !== 403) throw new Error(`An Editor's ${what} with id "abc" returned ${reply.status}, not 403.`);
  }
  if ((await snapshot()) !== before) throw new Error("A save with a bad record id changed something.");

  // A good id still saves.
  const good: [string, string, FormData, string][] = [
    ["hotel rate save", "/api/office/rates", formOf({ ...hotelValues, id: hotel.id }), managerCookie],
    ["vehicle rate save", "/api/office/rates", formOf({ ...vehicleValues, id: vehicle.id }), managerCookie],
    ["jeep line save", "/api/office/rates", formOf({ ...jeepValues, id: jeep.id }), managerCookie],
    ["meal rate save", "/api/office/rates", formOf({ ...mealValues, id: meal.id }), managerCookie],
    ["request status", "/api/office/requests/status", formOf({ id: requestId, status: "in_progress" }), managerCookie],
  ];
  const [manager] = await db.select({ id: users.id }).from(users).where(eq(users.email, MANAGER_EMAIL)).limit(1);
  if (manager) good.push(["role change", "/api/office/users/role", formOf({ userId: manager.id, role: "manager" }), ownerCookie]);
  for (const [what, pathname, form, cookie] of good) {
    const reply = await officePost(pathname, form, cookie);
    if (reply.status !== 200 || !reply.body.ok) throw new Error(`A ${what} with a good id returned ${reply.status} (${reply.body.error ?? ""}).`);
  }
  const [shipped] = await db.select({ image: tours.image }).from(tours).where(like(tours.image, "/images/%")).limit(1);
  const [photo] = await db.insert(photos).values({ src: shipped?.image ?? "/images/x.jpg", alt: "T-52 check photo", category: "private" }).returning({ id: photos.id });
  const [review] = await db.insert(reviews).values({ name: "T-52 check review", avatar: "", location: "", text: "x", rating: 5 }).returning({ id: reviews.id });
  const [slide] = await db.insert(slides).values({ image: shipped?.image ?? "/images/x.jpg", title: "T-52 check slide", rotation: 0, sortOrder: 999 }).returning({ id: slides.id });
  const loginAdded = await officePost("/api/office/users", formOf({ email: "t52-check@travelwithmoeen.test", password: "T52Check-pass1", role: "editor" }), ownerCookie);
  const [login] = await db.select({ id: users.id }).from(users).where(eq(users.email, "t52-check@travelwithmoeen.test")).limit(1);
  try {
    if (loginAdded.status !== 200 || !login) throw new Error("The T-52 check login was not added.");
    const deletes: [string, string, FormData, string, () => Promise<unknown[]>][] = [
      ["photo delete", "/api/office/photos/delete", formOf({ id: photo.id }), editorCookie, () => db.select().from(photos).where(eq(photos.id, photo.id))],
      ["review delete", "/api/office/reviews/delete", formOf({ id: review.id }), editorCookie, () => db.select().from(reviews).where(eq(reviews.id, review.id))],
      ["slide delete", "/api/office/slides/delete", formOf({ id: slide.id }), editorCookie, () => db.select().from(slides).where(eq(slides.id, slide.id))],
      ["login removal", "/api/office/users/remove", formOf({ userId: login.id }), ownerCookie, () => db.select().from(users).where(eq(users.id, login.id))],
    ];
    for (const [what, pathname, form, cookie, left] of deletes) {
      const reply = await officePost(pathname, form, cookie);
      if (reply.status !== 200 || !reply.body.ok || (await left()).length) throw new Error(`A ${what} with a good id did not delete it (${reply.status}).`);
    }
  } finally {
    await db.delete(photos).where(eq(photos.alt, "T-52 check photo"));
    await db.delete(reviews).where(eq(reviews.name, "T-52 check review"));
    await db.delete(slides).where(eq(slides.title, "T-52 check slide"));
    await db.delete(users).where(eq(users.email, "t52-check@travelwithmoeen.test"));
  }
}

// T-51 (design section 14): an office file goes from the browser straight to the media store with
// a short-lived permission, and the save checks the stored file before the record changes.
async function assertDirectUploads(editorCookie: string, managerCookie: string) {
  const uploadsPath = `${siteBase()}/api/office/uploads`;
  const permission = async (pathname: string, kind: string, cookie: string) => {
    const response = await fetch(uploadsPath, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify({ type: "blob.generate-client-token", payload: { pathname, clientPayload: JSON.stringify({ kind }), multipart: false } }),
    });
    return { status: response.status, body: (await response.json().catch(() => ({}))) as { clientToken?: string; error?: string } };
  };
  const sent: string[] = [];
  const direct = async (bytes: Uint8Array, extension: string, kind: string, contentType: string) => {
    const stored = await upload(`media/upload.${extension}`, new Blob([new Uint8Array(bytes)], { type: contentType }), {
      access: "public",
      handleUploadUrl: uploadsPath,
      clientPayload: JSON.stringify({ kind }),
      contentType,
      headers: { cookie: editorCookie },
    });
    sent.push(stored.url);
    return stored.url;
  };
  const jpegBytes = (size: number) => {
    const bytes = new Uint8Array(size);
    bytes.set([0xff, 0xd8, 0xff, 0xe0]);
    return bytes;
  };
  const photoCount = async () => (await db.select({ total: count() }).from(photos))[0]?.total ?? 0;
  const [shipped] = await db.select({ image: tours.image }).from(tours).where(like(tours.image, "/images/%")).limit(1);
  let tourId = "";
  try {
    // The permission route: no session 401, a Manager 403, an Editor a permission.
    const signedOut = await permission("media/upload.jpg", "image", "");
    const manager = await permission("media/upload.jpg", "image", managerCookie);
    const editor = await permission("media/upload.jpg", "image", editorCookie);
    if (signedOut.status !== 401 || manager.status !== 403 || editor.status !== 200 || !editor.body.clientToken) {
      throw new Error(`The upload permission answered ${signedOut.status} signed out, ${manager.status} for a Manager, and ${editor.status} for an Editor.`);
    }
    // A path with a folder or another name, a kind that is not image or pdf, and an SVG are refused.
    for (const [pathname, kind] of [
      ["media/folder/upload.jpg", "image"],
      ["media/../upload.jpg", "image"],
      ["images/upload.jpg", "image"],
      ["media/photo.jpg", "image"],
      ["media/upload.jpg", "video"],
      ["media/upload.svg", "image"],
      ["media/upload.pdf", "image"],
    ]) {
      const refused = await permission(pathname, kind, editorCookie);
      if (refused.status !== 400 || refused.body.clientToken) throw new Error(`An upload permission for ${pathname} as ${kind} returned ${refused.status}, not 400.`);
    }

    // A save naming a file that is not in this store, or not under media/, is refused and changes nothing.
    const store = new URL(await direct(jpegBytes(1024), "jpg", "image", "image/jpeg"));
    const before = await photoCount();
    for (const url of [
      `https://example.com${store.pathname}`,
      `https://another-store.public.blob.vercel-storage.com${store.pathname}`,
      `${store.origin}/images/no-such-photo.jpg`,
      `${store.origin}/media/no-such-photo.jpg`,
    ]) {
      const reply = await officePost("/api/office/photos", galleryForm({ alt: "T-51 check photo", category: "private", src: "", photoUploaded: url }), editorCookie);
      if (reply.status !== 400) throw new Error(`A gallery save naming ${url} returned ${reply.status}, not 400.`);
    }
    if ((await photoCount()) !== before) throw new Error("A save naming a file outside this store added a photo.");
    if (!(await mediaFileExists(store.href))) throw new Error("A refused save naming another file removed this store's file.");

    // Only a fresh direct upload is accepted. An existing office file, named the older way, is refused
    // and kept, whatever else is wrong with the save, so a record that still uses it keeps it.
    const olderName = (extension: string) => `media/${Date.now()}-${Math.random().toString(16).slice(2, 18)}.${extension}`;
    const olderPhoto = (await put(olderName("jpg"), Buffer.from(JPEG), { access: "public", token: process.env.MEDIA_READ_WRITE_TOKEN, contentType: "image/jpeg", addRandomSuffix: false })).url;
    const olderPdf = (await put(olderName("pdf"), Buffer.from("%PDF-1.7\nT-51 older PDF"), { access: "public", token: process.env.MEDIA_READ_WRITE_TOKEN, contentType: "application/pdf", addRandomSuffix: false })).url;
    sent.push(olderPhoto, olderPdf);
    const notInStore = "That file is not in the office media store. Choose it again.";
    const emptyDescription = await officePost("/api/office/photos", galleryForm({ alt: "", category: "private", src: "", photoUploaded: olderPhoto }), editorCookie);
    if (emptyDescription.status !== 400 || emptyDescription.body.error !== notInStore || !(await mediaFileExists(olderPhoto))) {
      throw new Error(`A gallery save with an empty description, naming an existing office photo, returned ${emptyDescription.status} (${emptyDescription.body.error ?? ""}), or the photo was deleted.`);
    }
    const pdfAsPhoto = await officePost("/api/office/photos", galleryForm({ alt: "T-51 check photo", category: "private", src: "", photoUploaded: olderPdf }), editorCookie);
    if (pdfAsPhoto.status !== 400 || pdfAsPhoto.body.error !== notInStore || !(await mediaFileExists(olderPdf))) {
      throw new Error(`A gallery save naming an existing tour PDF returned ${pdfAsPhoto.status} (${pdfAsPhoto.body.error ?? ""}), or the PDF was deleted.`);
    }
    if ((await photoCount()) !== before) throw new Error("A save naming an existing office file added a photo.");

    // A file uploaded as image/jpeg whose bytes are not an image is refused and deleted.
    const fake = await direct(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), "jpg", "image", "image/jpeg");
    const fakeSave = await officePost("/api/office/photos", galleryForm({ alt: "T-51 check photo", category: "private", src: "", photoUploaded: fake }), editorCookie);
    if (fakeSave.status !== 400 || fakeSave.body.error !== "Use a JPEG, PNG, or WebP file.") throw new Error(`A fake JPEG upload returned ${fakeSave.status} (${fakeSave.body.error ?? ""}).`);
    if (await mediaFileExists(fake)) throw new Error("A fake JPEG upload was not deleted.");

    // A refused save deletes the file it uploaded, as T-40 does.
    const unsaved = await direct(jpegBytes(2048), "jpg", "image", "image/jpeg");
    const noAlt = await officePost("/api/office/photos", galleryForm({ alt: "", category: "private", src: "", photoUploaded: unsaved }), editorCookie);
    if (noAlt.status !== 400 || (await mediaFileExists(unsaved))) throw new Error("A refused save kept the file it uploaded.");

    // A Manager naming an uploaded file is refused with 403, and the file is not touched.
    const kept = await direct(jpegBytes(2048), "jpg", "image", "image/jpeg");
    if (!shipped) throw new Error("No tour has a shipped photo for the T-51 tour.");
    const tourAdded = await officePost("/api/office/tours/create", (() => { const form = newTourForm("T-51 Valley", {}); form.set("image", shipped.image); return form; })(), editorCookie);
    const [tour] = await db.select().from(tours).where(eq(tours.location, "T-51 Valley")).limit(1);
    if (tourAdded.status !== 200 || !tour) throw new Error("The T-51 tour was not added.");
    tourId = tour.id;
    const managerForm = tourForm(tour);
    managerForm.set("photoUploaded", kept);
    const managerSave = await officePost("/api/office/tours", managerForm, managerCookie);
    if (managerSave.status !== 403 || !(await mediaFileExists(kept))) throw new Error(`A Manager's tour save naming an upload returned ${managerSave.status}, or the file was removed.`);

    // T-56: the extension must fit the kind. A fresh upload-<suffix>.pdf holding JPEG bytes, named as
    // a gallery photo, and a fresh upload-<suffix>.jpg holding PDF bytes, named as a tour PDF, are
    // refused and deleted.
    const pdfNamedPhoto = await direct(jpegBytes(2048), "pdf", "pdf", "application/pdf");
    const pdfNamedSave = await officePost("/api/office/photos", galleryForm({ alt: "T-51 check photo", category: "private", src: "", photoUploaded: pdfNamedPhoto }), editorCookie);
    if (pdfNamedSave.status !== 400 || pdfNamedSave.body.error !== notInStore || (await mediaFileExists(pdfNamedPhoto))) {
      throw new Error(`A gallery save naming a fresh .pdf upload with JPEG bytes returned ${pdfNamedSave.status} (${pdfNamedSave.body.error ?? ""}), or the file was kept.`);
    }
    if ((await photoCount()) !== before) throw new Error("A gallery save naming a .pdf upload added a photo.");
    const jpgNamedPdf = await direct(new TextEncoder().encode("%PDF-1.7\nT-56 PDF named .jpg"), "jpg", "image", "image/jpeg");
    const jpgNamedForm = tourForm(tour);
    jpgNamedForm.set("pdfFileUploaded", jpgNamedPdf);
    const jpgNamedSave = await officePost("/api/office/tours", jpgNamedForm, editorCookie);
    const [unchanged] = await db.select({ pdf: tours.pdf }).from(tours).where(eq(tours.id, tour.id)).limit(1);
    if (jpgNamedSave.status !== 400 || jpgNamedSave.body.error !== notInStore || (await mediaFileExists(jpgNamedPdf)) || unchanged?.pdf !== tour.pdf) {
      throw new Error(`A tour save naming a fresh .jpg upload with PDF bytes as its PDF returned ${jpgNamedSave.status} (${jpgNamedSave.body.error ?? ""}), or the file was kept.`);
    }

    // The stand-in refuses what Vercel refuses: a photo over 5 MB, and a type the permission does not allow.
    const refusedUpload = async (bytes: Uint8Array, extension: string, kind: string, contentType: string) => {
      try {
        await direct(bytes, extension, kind, contentType);
        return false;
      } catch {
        return true;
      }
    };
    if (!(await refusedUpload(jpegBytes(6 * 1024 * 1024), "jpg", "image", "image/jpeg"))) throw new Error("A 6 MB photo upload was not refused.");
    if (!(await refusedUpload(jpegBytes(1024), "jpg", "image", "image/gif"))) throw new Error("A GIF upload under a photo permission was not refused.");

    // A 4.8 MB JPEG and a 9 MB PDF save through the direct upload.
    const bigPhoto = await direct(jpegBytes(Math.round(4.8 * 1024 * 1024)), "jpg", "image", "image/jpeg");
    const photoSave = await officePost("/api/office/photos", galleryForm({ alt: "T-51 check photo", category: "private", src: "", photoUploaded: bigPhoto }), editorCookie);
    const [bigRow] = await db.select().from(photos).where(eq(photos.alt, "T-51 check photo")).limit(1);
    if (photoSave.status !== 200 || bigRow?.src !== bigPhoto) throw new Error(`A 4.8 MB photo did not save through the direct upload (${photoSave.status} ${photoSave.body.error ?? ""}).`);
    const pdfBytes = new Uint8Array(9 * 1024 * 1024);
    pdfBytes.set(new TextEncoder().encode("%PDF-1.7\n"));
    const bigPdf = await direct(pdfBytes, "pdf", "pdf", "application/pdf");
    const pdfForm = tourForm(tour);
    pdfForm.set("pdfFileUploaded", bigPdf);
    const pdfSave = await officePost("/api/office/tours", pdfForm, editorCookie);
    const [withPdf] = await db.select({ pdf: tours.pdf }).from(tours).where(eq(tours.id, tour.id)).limit(1);
    if (pdfSave.status !== 200 || withPdf?.pdf !== bigPdf) throw new Error(`A 9 MB PDF did not save through the direct upload (${pdfSave.status} ${pdfSave.body.error ?? ""}).`);
  } finally {
    const [row] = await db.select({ id: photos.id }).from(photos).where(eq(photos.alt, "T-51 check photo")).limit(1);
    if (row) await officePost("/api/office/photos/delete", galleryForm({ id: String(row.id) }), editorCookie);
    if (tourId) await officePost("/api/office/tours/delete", formOf({ id: tourId }), editorCookie);
    await db.delete(photos).where(eq(photos.alt, "T-51 check photo"));
    await db.delete(tours).where(eq(tours.location, "T-51 Valley"));
    // Every file this check uploaded is removed, used or not.
    const left = [];
    for (const url of sent) if (await mediaFileExists(url)) left.push(url);
    if (left.length) await del(left, { token: process.env.MEDIA_READ_WRITE_TOKEN });
  }
}

// T-54: text with a NUL character is refused before any query, instead of Postgres failing with a
// 500. Text without it, including Urdu and emoji, still saves.
// T-80 (BR-151, BR-153): every role opens the office manual, and the reader turns nothing in the
// file into HTML.
async function assertHelpPage(editorCookie: string, managerCookie: string, ownerCookie: string) {
  const signedOut = await officePage("/office/help", "");
  if (signedOut.status < 300 || signedOut.status >= 400) throw new Error(`The Help page with no cookie returned ${signedOut.status}.`);
  const manual = loadHelpManual();
  const headings = manual.blocks.flatMap((block) => (block.kind === "heading" && block.level > 1 ? [block.id] : []));
  const pictures = manual.blocks.filter((block) => block.kind === "picture").length;
  if (manual.sections.length < 5 || pictures < 12) {
    throw new Error(`The office manual has ${manual.sections.length} sections and ${pictures} pictures.`);
  }
  for (const [who, cookie] of [["Owner", ownerCookie], ["Manager", managerCookie], ["Editor", editorCookie]] as const) {
    const page = await officePage("/office/help", cookie);
    if (page.status !== 200) throw new Error(`The Help page for the ${who} returned ${page.status}.`);
    const missing = headings.filter((id) => !page.html.includes(`id="${id}"`));
    if (missing.length > 0) throw new Error(`The Help page for the ${who} is missing ${missing.join(", ")}.`);
    if (!page.html.includes('href="/office/help"')) throw new Error(`The ${who} has no Help item in the side menu.`);
    if (!page.html.includes("Download PDF")) throw new Error(`The Help page for the ${who} has no Download PDF button.`);
    if (!page.html.includes('dir="rtl" lang="ur"')) throw new Error(`The Help page for the ${who} has no Urdu note.`);
  }

  const test = readHelpManual(
    "# Test\n\n## One\n\n<script>alert(1)</script>\n\n![Outside](https://example.com/x.png)\n\n![Missing](/help/missing.png)\n\n> **اردو:** نوٹ\n",
    () => null,
  );
  const kinds = test.blocks.map((block) => block.kind).join(",");
  if (kinds !== "heading,heading,paragraph,paragraph,paragraph,note") throw new Error(`The test manual read as ${kinds}.`);
  const script = test.blocks[2];
  if (script.kind !== "paragraph" || script.text[0].text !== "<script>alert(1)</script>") throw new Error("A script line in the manual was not kept as text.");
  const outside = test.blocks[3];
  if (outside.kind !== "paragraph" || !outside.text[0].text.includes("example.com")) throw new Error("A picture outside /help/ was not shown as text.");
  const note = test.blocks[5];
  if (note.kind !== "note" || !note.urdu) throw new Error("An Urdu note was not read right to left.");
  console.log("Help page: signed out goes to login; Owner, Manager, and Editor see every heading; the reader keeps HTML as text.");
}

async function assertNulText(editorCookie: string) {
  const NUL = "\u0000";
  const nulError = "Some text has a character that cannot be saved.";
  const [review] = await db
    .insert(reviews)
    .values({ name: "T-54 check review", avatar: "", location: "", text: "T-54", rating: 5 })
    .returning({ id: reviews.id });
  const reviewForm = (name: string, text: string) => formOf({ id: review.id, name, avatar: "", location: "", text, rating: 5 });
  const savedIds: number[] = [];
  try {
    const snapshot = async () =>
      JSON.stringify([
        await db.select({ id: tours.id }).from(tours).orderBy(tours.id),
        await db.select().from(reviews).orderBy(reviews.id),
        await db.select({ id: guestRequests.id }).from(guestRequests).orderBy(guestRequests.id),
        await activityCount(),
      ]);
    const before = await snapshot();
    const refused: [string, { status: number; body: { error?: string } }][] = [
      ["a tour delete with id a\\0b", await officePost("/api/office/tours/delete", formOf({ id: `a${NUL}b` }), editorCookie)],
      ["a review save with a name holding \\0", await officePost("/api/office/reviews", reviewForm(`T-54${NUL}name`, "T-54"), editorCookie)],
      ["a guest request with a message holding \\0", await postRequest({ kind: "contact", name: "T-54 Guest", email: "t54@travelwithmoeen.test", message: `Hello${NUL}there` })],
    ];
    for (const [what, reply] of refused) {
      if (reply.status !== 400 || reply.body.error !== nulError) throw new Error(`${what} returned ${reply.status} (${reply.body.error ?? ""}), not 400 "${nulError}".`);
    }
    // A guest request reads only its five text fields, so deep nesting cannot crash the check, and a
    // body that is not a plain object is not read at all.
    const rawRequest = async (raw: string) => {
      const response = await fetch(`${siteBase()}/api/requests`, { method: "POST", headers: { "Content-Type": "application/json" }, body: raw });
      return { status: response.status, body: (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string } };
    };
    const deep = (depth: number) => "[".repeat(depth) + "]".repeat(depth);
    for (const [what, raw] of [
      ["a kind nested 10,000 deep", `{"kind":${deep(10_000)}}`],
      ["a message nested 10,000 deep", `{"kind":"contact","name":"T-54 Guest","email":"t54@travelwithmoeen.test","message":${deep(10_000)}}`],
    ]) {
      const reply = await rawRequest(raw);
      if (reply.status !== 400) throw new Error(`A guest request with ${what} returned ${reply.status}, not 400.`);
    }
    for (const raw of ["null", "[]", "5"]) {
      const reply = await rawRequest(raw);
      if (reply.status !== 400 || reply.body.error !== "The request could not be read.") {
        throw new Error(`A guest request with the body ${raw} returned ${reply.status} (${reply.body.error ?? ""}), not 400 "The request could not be read.".`);
      }
    }
    const signedOut = await officePost("/api/office/tours/delete", formOf({ id: `a${NUL}b` }), "");
    if (signedOut.status !== 401) throw new Error(`A signed-out office save with \\0 returned ${signedOut.status}, not 401.`);
    if ((await snapshot()) !== before) throw new Error("A request with a NUL character changed a tour, a review, a guest request, or the activity record.");

    // The sign-in gives its usual refusal, for a NUL character and for no body at all.
    const nulSignIn = await signIn(`owner${NUL}@travelwithmoeen.test`, "T54-any-password");
    const noBody = await fetch(`${siteBase()}/api/office/login`, { method: "POST" });
    const noBodyReply = (await noBody.json().catch(() => ({}))) as { error?: string };
    if (nulSignIn.status !== 401 || noBody.status !== 401 || nulSignIn.body.error !== noBodyReply.error || noBodyReply.error !== "That email or password is not right.") {
      throw new Error(`A sign-in with \\0 returned ${nulSignIn.status} and one with no body ${noBody.status}, not the usual 401.`);
    }

    // A content route with NUL in its id answers as for a missing record.
    for (const kind of ["tours", "places", "posts"]) {
      const reply = await fetch(`${siteBase()}/api/content/${kind}/a%00b`);
      if (reply.status !== 404) throw new Error(`GET /api/content/${kind}/a%00b returned ${reply.status}, not 404.`);
    }

    // Text without NUL, such as Urdu and emoji, still saves exactly.
    const urduName = "سلیم خان 😊";
    const urduText = "بہت اچھا سفر تھا ✈️🏔️";
    const urduSave = await officePost("/api/office/reviews", reviewForm(urduName, urduText), editorCookie);
    const [kept] = await db.select().from(reviews).where(eq(reviews.id, review.id)).limit(1);
    if (urduSave.status !== 200 || kept?.name !== urduName || kept?.text !== urduText) throw new Error("A review in Urdu with emoji did not save exactly.");
    const guest = await postRequest({ kind: "contact", name: urduName, email: "t54@travelwithmoeen.test", message: urduText });
    if (guest.status !== 200 || !guest.body.id) throw new Error("A guest request in Urdu with emoji was not saved.");
    savedIds.push(guest.body.id);
    const [stored] = await db.select().from(guestRequests).where(eq(guestRequests.id, guest.body.id)).limit(1);
    if (stored?.name !== urduName || stored?.message !== urduText) throw new Error("A guest request in Urdu with emoji did not save exactly.");
  } finally {
    await db.delete(reviews).where(eq(reviews.id, review.id));
    for (const id of savedIds) await db.delete(guestRequests).where(eq(guestRequests.id, id));
  }
}

// T-53: a tour delete with an id no tour has, or an empty id, returns 400 and changes nothing. A
// Manager still gets 403 for any id, and a real tour still goes with its day plan, place links, and
// office files, with one activity row.
async function assertTourDeleteNotFound(editorCookie: string, managerCookie: string) {
  const snapshot = async () =>
    JSON.stringify([
      await db.select({ id: tours.id }).from(tours).orderBy(tours.id),
      await db.select({ id: tourDays.id }).from(tourDays).orderBy(tourDays.id),
      await db.select().from(tourPlaces).orderBy(tourPlaces.tourId, tourPlaces.placeSlug),
      await activityCount(),
    ]);
  const before = await snapshot();
  for (const id of ["no-such-tour-t53", ""]) {
    const reply = await officePost("/api/office/tours/delete", formOf({ id }), editorCookie);
    if (reply.status !== 400 || reply.body.error !== "That tour was not found.") {
      throw new Error(`An Editor's tour delete with id "${id}" returned ${reply.status} (${reply.body.error ?? ""}), not 400 "That tour was not found.".`);
    }
  }
  const [anyTour] = await db.select({ id: tours.id }).from(tours).limit(1);
  for (const id of ["no-such-tour-t53", "", anyTour?.id ?? "x"]) {
    const reply = await officePost("/api/office/tours/delete", formOf({ id }), managerCookie);
    if (reply.status !== 403) throw new Error(`A Manager's tour delete with id "${id}" returned ${reply.status}, not 403.`);
  }
  if ((await snapshot()) !== before) throw new Error("A tour delete with no tour changed a tour, day plan, place link, or activity row.");

  // A real tour still goes with everything that belongs to it.
  const [place] = await db.select({ slug: places.slug }).from(places).limit(1);
  if (!place) throw new Error("The T-53 check needs a place to link.");
  const form = newTourForm("T-53 Valley", { photo: jpegFile("t53.jpg") });
  form.set("itinerary", JSON.stringify([{ title: "Day one", description: "T-53", highlights: [] }]));
  form.append("placeSlug", place.slug);
  const added = await officePost("/api/office/tours/create", form, editorCookie);
  const [tour] = await db.select().from(tours).where(eq(tours.location, "T-53 Valley")).limit(1);
  try {
    if (added.status !== 200 || !tour) throw new Error(`The T-53 tour was not added: ${added.body.error ?? added.status}.`);
    const days = await db.select().from(tourDays).where(eq(tourDays.tourId, tour.id));
    const links = await db.select().from(tourPlaces).where(eq(tourPlaces.tourId, tour.id));
    if (days.length !== 1 || links.length !== 1 || !(await mediaFileExists(tour.image))) throw new Error("The T-53 tour does not have its day, place link, and office photo.");
    const deleted = await officePost("/api/office/tours/delete", formOf({ id: tour.id }), editorCookie);
    if (deleted.status !== 200 || !deleted.body.ok) throw new Error(`An Editor could not delete the T-53 tour (${deleted.status}).`);
    const [left] = await db.select({ id: tours.id }).from(tours).where(eq(tours.id, tour.id));
    const daysLeft = await db.select({ id: tourDays.id }).from(tourDays).where(eq(tourDays.tourId, tour.id));
    const linksLeft = await db.select().from(tourPlaces).where(eq(tourPlaces.tourId, tour.id));
    if (left || daysLeft.length || linksLeft.length || (await mediaFileExists(tour.image))) {
      throw new Error("Deleting a real tour left the tour, its day plan, a place link, or its office photo.");
    }
    const rows = await db.select().from(activity).where(eq(activity.recordId, tour.id));
    const deleteRows = rows.filter((row) => row.text === `Deleted tour ${tour.name}`);
    if (deleteRows.length !== 1) throw new Error(`Deleting a real tour wrote ${deleteRows.length} delete rows, not one.`);
  } finally {
    if (tour) await db.delete(tours).where(eq(tours.id, tour.id));
  }
}

function rulesForm(values: Record<string, string | number>) {
  const form = new FormData();
  form.set("kind", "pricing_rule");
  for (const [key, value] of Object.entries(values)) form.set(key, String(value));
  return form;
}

function mealForm(id: number, dinner: string | number, lunch: string | number) {
  const form = new FormData();
  form.set("kind", "meal_rate");
  form.set("id", String(id));
  form.set("dinner", String(dinner));
  form.set("lunch", String(lunch));
  return form;
}

// T-47 (BR-87, BR-88): the pricing rules and meal rates are read from the database, an Owner or a
// Manager changes them on the Pricing rules tab, and an office quote can add lunch.
async function assertPricingRules(editorCookie: string, managerCookie: string) {
  const [rules] = await db.select().from(pricingRules).limit(1);
  const meals = await db.select().from(mealRates);
  const deluxe = meals.find((row) => row.grade === "Deluxe");
  if (!rules || !deluxe || meals.length !== 4) throw new Error("The pricing rules and the four meal rates are not stored.");
  const current = {
    guidePerDay: rules.guidePerDay,
    breakfastPerPerson: rules.breakfastPerPerson,
    childFarePercent: rules.childFarePercent,
    lapInfantFare: rules.lapInfantFare,
    seatInfantFare: rules.seatInfantFare,
    peoplePerRoom: rules.peoplePerRoom,
  };
  const stored = async () => JSON.stringify([await db.select().from(pricingRules).orderBy(pricingRules.id), await db.select().from(mealRates).orderBy(mealRates.id)]);
  const before = await stored();
  try {
    // An Editor cannot open the tab, and the server refuses the saves.
    const tab = await fetch(`${siteBase()}/office/rates/rules`, { headers: { cookie: editorCookie }, redirect: "manual" });
    if (tab.status === 200) throw new Error("An Editor opened the Pricing rules tab.");
    const managerTab = await fetch(`${siteBase()}/office/rates/rules`, { headers: { cookie: managerCookie }, redirect: "manual" });
    const managerHtml = await managerTab.text();
    if (managerTab.status !== 200 || !managerHtml.includes("Pricing rules") || !managerHtml.includes("Meal rates")) {
      throw new Error(`A Manager could not open the Pricing rules tab (${managerTab.status}).`);
    }
    const editorRules = await officePost("/api/office/rates", rulesForm({ ...current, guidePerDay: 6000 }), editorCookie);
    const editorMeal = await officePost("/api/office/rates", mealForm(deluxe.id, 1, 1), editorCookie);
    if (editorRules.status !== 403 || editorMeal.status !== 403) {
      throw new Error(`An Editor's pricing rule save returned ${editorRules.status}, and a meal rate save ${editorMeal.status}.`);
    }

    // Blank, negative, and non-numeric amounts, a child fare over 100, and 0 or 7 people per room are refused.
    const refused: [string, FormData][] = [
      ["a blank guide", rulesForm({ ...current, guidePerDay: "" })],
      ["a negative guide", rulesForm({ ...current, guidePerDay: "-5" })],
      ["a guide of abc", rulesForm({ ...current, guidePerDay: "abc" })],
      ["a child fare of 101", rulesForm({ ...current, childFarePercent: 101 })],
      ["a child fare of 12.5", rulesForm({ ...current, childFarePercent: "12.5" })],
      ["0 people per room", rulesForm({ ...current, peoplePerRoom: 0 })],
      ["7 people per room", rulesForm({ ...current, peoplePerRoom: 7 })],
      ["a negative lunch", mealForm(deluxe.id, deluxe.dinner, "-1")],
      ["a blank dinner", mealForm(deluxe.id, "", deluxe.lunch)],
    ];
    for (const [what, form] of refused) {
      const reply = await officePost("/api/office/rates", form, managerCookie);
      if (reply.status !== 400) throw new Error(`The rates save accepted ${what} (${reply.status}).`);
    }
    if ((await stored()) !== before) throw new Error("A refused pricing rule or meal rate save changed the stored values.");

    // A Manager changes the guide to 6,000 a day, and a quote with a guide uses 6,000.
    const saved = await officePost("/api/office/rates", rulesForm({ ...current, guidePerDay: 6000 }), managerCookie);
    if (saved.status !== 200 || !saved.body.ok) throw new Error(`A Manager could not save the pricing rules (${saved.status}).`);
    const withGuide = await quoteReply({ guide: true, seasonPercent: 20 }, managerCookie);
    const guideLine = withGuide.lines?.find((line) => line.label === "Guide");
    if (guideLine?.amount !== 6000 * SKARDU_QUOTE.days) throw new Error(`A quote with a guide used ${guideLine?.amount}, not 6,000 a day.`);

    // Each save writes one activity row, which a Manager can read and an Editor cannot.
    const ruleRows = await db.select().from(activity).where(eq(activity.kind, "pricing_rule"));
    const managerRows = ruleRows.filter((row) => row.userEmail === MANAGER_EMAIL);
    if (managerRows.length !== 1 || managerRows[0].text !== "Saved the pricing rules" || managerRows[0].area !== "rates") {
      throw new Error(`The pricing rule save wrote ${managerRows.length} activity rows.`);
    }
    const managerRead = await activityGet("?kind=pricing_rule", managerCookie);
    const editorRead = await activityGet("?kind=pricing_rule", editorCookie);
    if (managerRead.status !== 200 || managerRead.rows[0]?.userEmail !== MANAGER_EMAIL || editorRead.status !== 403) {
      throw new Error(`The pricing rule row read as ${managerRead.status} for a Manager and ${editorRead.status} for an Editor.`);
    }

    // Lunch is the grade's lunch rate times adults and children times days. Infants are not counted.
    // Dinner, the meal rule per night, is labelled Dinner.
    const party = { children: 1, lapInfants: 1, seatInfants: 0, seasonPercent: 20 };
    const plain = await quoteReply(party, managerCookie);
    const lunch = await quoteReply({ ...party, lunch: true }, managerCookie);
    const lunchLine = lunch.lines?.find((line) => line.label === "Lunch");
    const lunchAmount = deluxe.lunch * 3 * SKARDU_QUOTE.days;
    if (lunchLine?.amount !== lunchAmount || (lunch.subtotal ?? 0) - (plain.subtotal ?? 0) !== lunchAmount) {
      throw new Error(`Lunch for 2 adults and a child over 5 days was ${lunchLine?.amount}, not ${lunchAmount}.`);
    }
    const dinner = await quoteReply({ ...party, meals: true }, managerCookie);
    const dinnerLine = dinner.lines?.find((line) => line.label === "Dinner");
    if (dinnerLine?.amount !== deluxe.dinner * 3 * (SKARDU_QUOTE.days - 1) || dinner.lines?.some((line) => line.label === "Meals")) {
      throw new Error(`Dinner for 3 people over 4 nights was ${dinnerLine?.amount}, or the line was still called Meals.`);
    }
    const mealSaved = await officePost("/api/office/rates", mealForm(deluxe.id, deluxe.dinner, 2000), managerCookie);
    const newLunch = await quoteReply({ ...party, lunch: true }, managerCookie);
    if (mealSaved.status !== 200 || newLunch.lines?.find((line) => line.label === "Lunch")?.amount !== 2000 * 3 * SKARDU_QUOTE.days) {
      throw new Error("A changed Deluxe lunch rate was not used.");
    }
    const [mealRow] = await db.select().from(activity).where(eq(activity.kind, "meal_rate"));
    if (!mealRow || mealRow.text !== "Saved the meal rates for Deluxe" || mealRow.recordId !== String(deluxe.id)) {
      throw new Error("The meal rate save did not write its activity row.");
    }

    // A guest cannot add lunch.
    const guestPlain = await quoteReply({}, "");
    const guestLunch = await quoteReply({ lunch: true }, "");
    if (!guestLunch.ok || guestLunch.total !== guestPlain.total || guestLunch.lines !== undefined) {
      throw new Error("A guest quote added lunch.");
    }

    // A saved office quote keeps lunch.
    const quoteForm = new FormData();
    for (const [key, value] of Object.entries({ kind: "quote", ...SKARDU_QUOTE, seasonPercent: "", lunch: "on" })) quoteForm.set(key, String(value));
    const [top] = await db.select({ id: max(quotes.id) }).from(quotes);
    const savedQuote = await officePost("/api/office/rates", quoteForm, managerCookie);
    const [kept] = await db.select().from(quotes).where(gt(quotes.id, top?.id ?? 0));
    try {
      if (savedQuote.status !== 200 || !kept?.lunch) throw new Error("A saved office quote did not keep lunch.");
    } finally {
      if (kept) await db.delete(quotes).where(eq(quotes.id, kept.id));
    }
  } finally {
    await db.update(pricingRules).set(current).where(eq(pricingRules.id, rules.id));
    await db.update(mealRates).set({ dinner: deluxe.dinner, lunch: deluxe.lunch }).where(eq(mealRates.id, deluxe.id));
  }
  if ((await stored()) !== before) throw new Error("The pricing rules were not put back.");

  // With the starting values, the Skardu test is still 140,400.
  const skardu = await quoteReply({ seasonPercent: 20 }, managerCookie);
  if (skardu.subtotal !== 117000 || skardu.total !== 140400) throw new Error(`The Skardu quote is ${skardu.total}, not 140,400.`);

  // Both tables are backed up, before activity.
  const names = BACKUP_TABLES.map(([name]) => name);
  if (names.indexOf("pricing_rules") < 0 || names.indexOf("meal_rates") < 0 || names.indexOf("meal_rates") > names.indexOf("activity") || names.indexOf("pricing_rules") > names.indexOf("activity")) {
    throw new Error("pricing_rules and meal_rates are not in BACKUP_TABLES before activity.");
  }
}

// T-55 (BR-41, BR-84, BR-27, sign-off rows S-10 to S-12): the sticker is per vehicle, only the rooms
// with a third guest use the 3-share rate, and jeeps count adults and children, not infants. The
// amounts come from the stored rates, so the cases hold when the v1.2 rates are loaded.
async function assertDeskPricing(managerCookie: string) {
  const catalog = await loadCatalog();
  const road: QuoteInput = {
    place: "Skardu Valley",
    startCity: "Islamabad",
    mode: "road",
    days: 5,
    adults: 2,
    children: 0,
    lapInfants: 0,
    seatInfants: 0,
    grade: "Deluxe",
    vehicle: "Gli Car",
    guide: false,
    meals: false,
    seasonPercent: 20,
  };
  const hotel = catalog.hotels.find((row) => row.place === "Skardu Valley" && row.startCity === "Islamabad" && row.grade === "Deluxe" && row.offered);
  if (!hotel || hotel.triple === hotel.twin) throw new Error("The T-55 check needs a Skardu Deluxe hotel rate with different twin and 3-share rates.");
  const priced = (input: QuoteInput) => {
    const quote = buildQuote(input, catalog);
    if (!quote.ok) throw new Error(`A T-55 quote could not be priced: ${quote.error}`);
    return quote;
  };
  const hotelLine = (input: QuoteInput) => {
    const line = priced(input).lines.find((row) => row.label === "Hotel");
    if (!line) throw new Error("A T-55 quote has no hotel line.");
    return line;
  };
  const nights = road.days - 1;
  const twin = hotel.twin.toLocaleString("en-US");
  const triple = hotel.triple.toLocaleString("en-US");

  // 5 adults in 2 rooms: 1 room at 3-share and 1 at twin, and the working shows both.
  const five = hotelLine({ ...road, adults: 5, roomCount: 2 });
  if (five.amount !== (hotel.triple + hotel.twin) * nights || five.working !== `(1 room × ${triple} 3-share + 1 room × ${twin} twin) × ${nights} nights`) {
    throw new Error(`5 adults in 2 rooms priced the hotel at ${five.amount} (${five.working ?? ""}).`);
  }
  // 6 adults in 2 rooms: both at 3-share. 4 adults in 2 rooms: all twin.
  const six = hotelLine({ ...road, adults: 6, roomCount: 2 });
  if (six.amount !== hotel.triple * 2 * nights || six.working !== `2 rooms × ${triple} 3-share × ${nights} nights`) {
    throw new Error(`6 adults in 2 rooms priced the hotel at ${six.amount} (${six.working ?? ""}).`);
  }
  const four = hotelLine({ ...road, adults: 4, roomCount: 2 });
  if (four.amount !== hotel.twin * 2 * nights || four.working !== `2 rooms × ${twin} twin × ${nights} nights`) {
    throw new Error(`4 adults in 2 rooms priced the hotel at ${four.amount} (${four.working ?? ""}).`);
  }
  // Lap infants take no room: 4 adults and 2 lap infants in 2 rooms is still all twin.
  if (hotelLine({ ...road, adults: 4, lapInfants: 2, roomCount: 2 }).amount !== four.amount) throw new Error("Lap infants changed the hotel rooms.");
  // A typed share prices every room at that rate, and a typed night rate is for every room that night.
  if (hotelLine({ ...road, adults: 5, roomCount: 2, share: "twin" }).amount !== hotel.twin * 2 * nights) throw new Error("A typed twin share did not price every room at twin.");
  if (hotelLine({ ...road, adults: 4, roomCount: 2, share: "triple" }).amount !== hotel.triple * 2 * nights) throw new Error("A typed triple share did not price every room at 3-share.");
  const editedNight = hotelLine({ ...road, adults: 5, roomCount: 2, nightEdits: [{ night: 2, rate: 30000 }] });
  if (editedNight.amount !== (hotel.triple + hotel.twin) * (nights - 1) + 30000 * 2) {
    throw new Error(`A typed night rate with 5 adults in 2 rooms priced the hotel at ${editedNight.amount}.`);
  }
  const mixedNight = priced({ ...road, adults: 5, roomCount: 2 }).nights[0];
  if (mixedNight?.rate !== Math.round((hotel.triple + hotel.twin) / 2)) throw new Error("A night with both kinds of room did not keep the average room rate.");

  // An air quote with 2 vehicles and 3 rooms has a sticker of 2 vehicles, not 3 rooms.
  const air = priced({ ...road, mode: "air", days: 4, adults: 6, vehicle: "Prado", vehicleCount: 2, roomCount: 3 });
  const sticker = air.lines.find((line) => line.label === "Sticker");
  if (sticker?.amount !== catalog.air.sticker * 2) throw new Error(`The sticker for 2 vehicles and 3 rooms is ${sticker?.amount ?? 0}, not ${catalog.air.sticker * 2}.`);
  if (catalog.air.sticker === 500 && sticker.amount !== 1000) throw new Error("The sticker for 2 vehicles is not 1,000.");

  // 6 adults and 2 infants on a jeep line add 1 jeep, and 7 adults add 2.
  const jeepPlace = "Kalash Valley & Chitral";
  const jeep = catalog.jeeps.find((line) => line.live && line.place === jeepPlace && (line.mode === "both" || line.mode === "road"));
  if (!jeep || jeep.people !== 6) throw new Error("The T-55 check needs a live Kalash jeep line for 6 people.");
  const jeepAmount = (input: QuoteInput) => priced(input).lines.find((line) => line.label === jeep.label)?.amount;
  const jeepTrip = { ...road, place: jeepPlace, days: 6, vehicleCount: 2 };
  const withInfants = jeepAmount({ ...jeepTrip, adults: 6, lapInfants: 1, seatInfants: 1 });
  if (withInfants !== jeep.amount) throw new Error(`6 adults and 2 infants added ${withInfants ?? 0}, not 1 jeep.`);
  const seven = jeepAmount({ ...jeepTrip, adults: 7 });
  if (seven !== jeep.amount * 2) throw new Error(`7 adults added ${seven ?? 0}, not 2 jeeps.`);

  // The Skardu test is still 140,400, and the office quote route shows the hotel working.
  const skardu = priced(road);
  if (skardu.subtotal !== 117000 || skardu.total !== 140400) throw new Error(`The Skardu quote is ${skardu.total}, not 140,400.`);
  const office = await quoteReply({ seasonPercent: 20 }, managerCookie);
  const officeHotel = office.lines?.find((line) => line.label === "Hotel");
  if (office.total !== 140400 || officeHotel?.working !== `1 room × ${twin} twin × ${nights} nights`) {
    throw new Error(`The office Skardu quote is ${office.total ?? 0} with hotel working "${officeHotel?.working ?? ""}".`);
  }
}

type DeskReply = {
  hotels: { place: string; startCity: string; offered: boolean }[];
  vehicles: { place: string; startCity: string; mode: string; live: boolean }[];
  startCities: { id: number; name: string; road: boolean; air: boolean; airExtra: number; longRouteAfterDays: number | null; longRoutePerVehicleDay: number }[];
};

// The office Quote screen's lists, from GET /api/office/rates and the one lib/ function the page uses.
async function officeQuoteOptions(managerCookie: string) {
  const response = await fetch(`${siteBase()}/api/office/rates`, { headers: { cookie: managerCookie } });
  const body = (await response.json()) as { ok?: boolean; desk?: DeskReply };
  if (!body.ok || !body.desk) throw new Error(`A Manager could not read the rates (${response.status}).`);
  return { desk: body.desk, options: quoteOptions(body.desk.hotels, body.desk.vehicles, body.desk.startCities) };
}

// The options of one select on a server-rendered office page.
function selectOptions(html: string, id: string) {
  const select = new RegExp(`<select[^>]*id="${id}"[^>]*>([\\s\\S]*?)</select>`).exec(html);
  if (!select) return null;
  return [...select[1].matchAll(/<option[^>]*value="([^"]*)"/g)].map((match) => decodeHtml(match[1]));
}

// T-48 (BR-90, BR-91, BR-19 to BR-21, BR-42, BR-86): the start cities and the rate places. The Lahore
// and Karachi amounts come from the start city, a place is offered only with a hotel rate and a
// vehicle rate, a rename moves every rate row, and only an Owner or a Manager can save.
async function assertStartCities(editorCookie: string, managerCookie: string) {
  const stamp = Date.now();
  const place = `T48 Place ${stamp}`;
  const renamed = `T48 Renamed ${stamp}`;
  const city = `T48 City ${stamp}`;
  const town = `T48 Town ${stamp}`;
  const twinCity = `T48 Twin ${stamp}`;
  const [lahore] = await db.select().from(startCities).where(eq(startCities.name, "Lahore"));
  const [karachi] = await db.select().from(startCities).where(eq(startCities.name, "Karachi"));
  const [islamabad] = await db.select().from(startCities).where(eq(startCities.name, "Islamabad"));
  if (!lahore || !karachi || !islamabad) throw new Error("The start cities Islamabad, Lahore, and Karachi are not stored.");
  if (!islamabad.road || !islamabad.air || islamabad.airExtra !== 0) throw new Error("Islamabad does not start road and air trips with no air extra.");
  if (!lahore.road || !lahore.air || lahore.longRouteAfterDays !== 3 || lahore.longRoutePerVehicleDay !== 5000) throw new Error("Lahore does not have the 5,000 long-route extra after 3 days.");
  if (karachi.road || !karachi.air || karachi.airExtra !== 30000) throw new Error("Karachi is not air only with a 30,000 air extra.");
  const lahoreForm = (airExtra: number) =>
    formOf({ kind: "start_city", id: lahore.id, name: lahore.name, road: "on", air: "on", airExtra, longRouteAfterDays: lahore.longRouteAfterDays ?? "", longRoutePerVehicleDay: lahore.longRoutePerVehicleDay });
  // A good save writes one activity row, and a refused save writes none.
  const saves = async (form: FormData, cookie: string, status: number, what: string) => {
    const before = await activityCount();
    const result = await officePost("/api/office/rates", form, cookie);
    if (result.status !== status) throw new Error(`${what} returned ${result.status}, not ${status}: ${result.body.error ?? ""}`);
    const written = (await activityCount()) - before;
    if (written !== (status === 200 ? 1 : 0)) throw new Error(`${what} wrote ${written} activity rows.`);
    return result;
  };
  const quote = (extra: Record<string, unknown>) => quoteReply({ seasonPercent: 20, ...extra }, managerCookie);
  const line = (reply: QuoteReply, label: string) => reply.lines?.find((row) => row.label === label)?.amount;

  try {
    // Karachi is not offered for a road trip, on the screen or in its lists, and a road quote from
    // Karachi is refused with 400 through the quote route and the office save.
    const page = await officePage("/office/rates/quote", managerCookie);
    const shownCities = selectOptions(page.html, "quote-startCity");
    if (page.status !== 200 || !shownCities || shownCities.includes("Karachi") || !shownCities.includes("Islamabad") || !shownCities.includes("Lahore")) {
      throw new Error(`The office Quote screen offers these road start cities: ${shownCities?.join(", ") ?? "none"}.`);
    }
    const start = await officeQuoteOptions(managerCookie);
    if (start.options.startCities.road.includes("Karachi") || !start.options.startCities.air.includes("Karachi")) throw new Error("Karachi is offered for a road trip, or not for an air trip.");
    if (!start.options.places.road.Islamabad?.includes("Skardu Valley")) throw new Error("Skardu Valley is not offered from Islamabad by road.");
    const karachiRoad = await fetch(`${siteBase()}/api/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: managerCookie },
      body: JSON.stringify({ ...SKARDU_QUOTE, startCity: "Karachi" }),
    });
    if (karachiRoad.status !== 400) throw new Error(`A road quote from Karachi returned ${karachiRoad.status}.`);
    const savedKarachi = await officePost("/api/office/rates", formOf({ kind: "quote", place: SKARDU_QUOTE.place, mode: "road", startCity: "Karachi", days: 5, adults: 2, grade: "Deluxe", vehicle: "Gli Car" }), managerCookie);
    if (savedKarachi.status !== 400) throw new Error(`An office save of a road quote from Karachi returned ${savedKarachi.status}.`);
    const unknown = await quote({ startCity: "Nowhere" });
    if (unknown.ok) throw new Error("A quote from a city that is not a start city was priced.");

    // A Lahore 5-day road trip adds 10,000 for one vehicle, as before.
    const lahoreRoad = await quote({ startCity: "Lahore" });
    if (line(lahoreRoad, "Lahore road extra") !== 10000) throw new Error(`A Lahore 5-day road trip added ${line(lahoreRoad, "Lahore road extra") ?? 0}, not 10,000.`);
    const lahoreFour = await quote({ startCity: "Lahore", adults: 5 });
    if (line(lahoreFour, "Lahore road extra") !== 10000 * Math.ceil(5 / 4)) throw new Error(`A Lahore 5-day trip for 5 adults added ${line(lahoreFour, "Lahore road extra") ?? 0}, not 10,000 for each vehicle.`);
    if (line(await quote({ startCity: "Lahore", days: 3 }), "Lahore road extra") !== undefined) throw new Error("A 3-day Lahore trip added the long-route extra.");
    const islamabadRoad = await quote({});
    if (line(islamabadRoad, "Islamabad road extra") !== undefined || islamabadRoad.total !== 140400) throw new Error("The Islamabad Skardu quote changed.");

    // Changing Lahore's air extra changes a Lahore air quote, and only by that amount per adult.
    const air = { startCity: "Lahore", mode: "air", vehicle: "Prado", days: 4, adults: 1 };
    const airBefore = line(await quote(air), "Air tickets");
    const [ticket] = await db.select({ islamabadTicket: airExtrasTable.islamabadTicket }).from(airExtrasTable).limit(1);
    if (airBefore !== (ticket?.islamabadTicket ?? 0) + lahore.airExtra) throw new Error(`A Lahore air ticket is ${airBefore ?? 0}, not the Islamabad ticket plus Lahore's air extra.`);
    await saves(lahoreForm(lahore.airExtra + 2500), editorCookie, 403, "An Editor's start city save");
    await saves(lahoreForm(lahore.airExtra + 2500), managerCookie, 200, "A Manager's Lahore air extra save");
    const airAfter = line(await quote(air), "Air tickets");
    if (airAfter !== (airBefore ?? 0) + 2500) throw new Error(`After a 2,500 change to Lahore's air extra, the Lahore air ticket is ${airAfter ?? 0}.`);
    const karachiAir = line(await quote({ ...air, startCity: "Karachi" }), "Air tickets");
    if (karachiAir !== (ticket?.islamabadTicket ?? 0) + karachi.airExtra) throw new Error("Changing Lahore's air extra changed a Karachi air ticket.");
    await saves(lahoreForm(lahore.airExtra), managerCookie, 200, "Putting Lahore's air extra back");

    // The Air extras tab saves without the old Lahore and Karachi adds, and leaves them as they were.
    const [airRow] = await db.select().from(airExtrasTable).limit(1);
    if (!airRow) throw new Error("The air extras are not stored.");
    const airPage = await officePage("/office/rates/air", managerCookie);
    if (airPage.html.includes('name="lahoreAdd"') || airPage.html.includes('name="karachiAdd"')) throw new Error("The Air extras tab still shows the Lahore and Karachi adds.");
    await saves(
      formOf({ kind: "air", islamabadTicket: airRow.islamabadTicket, welcomePack: airRow.welcomePack, entry: airRow.entry, infantExtra: airRow.infantExtra, sticker: airRow.sticker }),
      managerCookie,
      200,
      "An Air extras save without the Lahore and Karachi adds",
    );
    const [airKept] = await db.select().from(airExtrasTable).limit(1);
    if (JSON.stringify(airKept) !== JSON.stringify(airRow)) throw new Error("An unchanged Air extras save changed the row.");

    // The Start cities tab: Owner and Manager only.
    const editorTab = await officePage("/office/rates/start-cities", editorCookie);
    if (editorTab.status === 200) throw new Error("An Editor opened the Start cities tab.");
    const managerTab = await officePage("/office/rates/start-cities", managerCookie);
    if (managerTab.status !== 200 || !managerTab.html.includes("Karachi") || !managerTab.html.includes("Add start city")) throw new Error(`A Manager could not open the Start cities tab (${managerTab.status}).`);

    // A start city save checks every field.
    const cityForm = (values: Record<string, string | number>) => formOf({ kind: "start_city", name: city, road: "on", airExtra: 0, longRoutePerVehicleDay: 0, ...values });
    const refusedCities: [Record<string, string | number>, string][] = [
      [{ name: "Air" }, "the name Air"],
      [{ name: "lahore" }, "a second Lahore"],
      [{ name: "" }, "no name"],
      [{ road: "" }, "neither road nor air"],
      [{ airExtra: "-1" }, "a negative air extra"],
      [{ airExtra: "abc" }, "an air extra that is not a number"],
      [{ longRoutePerVehicleDay: 100 }, "a long-route extra with no days"],
      [{ longRouteAfterDays: "1.5", longRoutePerVehicleDay: 100 }, "1.5 days"],
      [{ id: "abc" }, "the id abc"],
      [{ id: 999999 }, "a start city that is not stored"],
    ];
    for (const [values, what] of refusedCities) {
      const form = cityForm(values);
      if (values.road === "") form.delete("road");
      await saves(form, managerCookie, 400, `A start city with ${what}`);
    }
    if ((await db.select().from(startCities).where(like(startCities.name, `T48 % ${stamp}`))).length) throw new Error("A refused start city was stored.");

    // Two saves of one new start city at the same moment: one is stored, and the other gets 400 with
    // the clash message, not a 500. The same holds for two renames of different places onto one name.
    const twin = await Promise.all([1, 2].map(() => officePost("/api/office/rates", cityForm({ name: twinCity }), managerCookie)));
    const twinStatuses = twin.map((reply) => reply.status).sort();
    if (twinStatuses.join() !== "200,400" || !twin.some((reply) => reply.body.error === "A start city with that name already exists.")) {
      throw new Error(`Two saves of one new start city at the same moment returned ${twinStatuses.join(" and ")}.`);
    }
    if ((await db.select().from(startCities).where(eq(startCities.name, twinCity))).length !== 1) throw new Error("Two saves at the same moment stored two start cities.");

    // A new road start city is offered for road trips only, with no place until it has rates.
    await saves(cityForm({}), editorCookie, 403, "An Editor's new start city");
    await saves(cityForm({}), managerCookie, 200, "A Manager's new start city");
    const [added] = await db.select().from(startCities).where(eq(startCities.name, city));
    if (!added || !added.road || added.air || added.longRouteAfterDays !== null) throw new Error("The new start city was not stored as sent.");
    const withCity = await officeQuoteOptions(managerCookie);
    if (!withCity.options.startCities.road.includes(city) || withCity.options.startCities.air.includes(city)) throw new Error("The new road start city is not offered for road trips only.");
    if ((withCity.options.places.road[city] ?? []).length !== 0) throw new Error("A start city with no rates offers a place.");
    const airFromCity = await quote({ ...air, startCity: city });
    if (airFromCity.ok || !airFromCity.error?.includes("air trip")) throw new Error("An air quote from a road-only start city was priced.");

    // A place with hotel rates only is not offered. A new place name adds the place.
    const hotelForm = (values: Record<string, string | number>) =>
      formOf({ kind: "hotel_rate_add", place, startCity: "Islamabad", grade: "Deluxe", twin: 7000, triple: 9000, hotelName: "T48 Hotel", offered: "on", ...values });
    await saves(hotelForm({}), editorCookie, 403, "An Editor's new hotel rate");
    for (const [values, what] of [
      [{ place: "" }, "no place"],
      [{ startCity: "Karachi" }, "a start city with no road trips"],
      [{ startCity: "Nowhere" }, "a city that is not a start city"],
      [{ grade: "Budget" }, "a grade that is not stored"],
      [{ twin: "-5" }, "a negative twin rate"],
      [{ triple: "" }, "no 3-share rate"],
    ] as [Record<string, string | number>, string][]) {
      await saves(hotelForm(values), managerCookie, 400, `A new hotel rate with ${what}`);
    }
    await saves(hotelForm({}), managerCookie, 200, "A Manager's first hotel rate for a new place");
    await saves(hotelForm({ place: place.toUpperCase() }), managerCookie, 400, "The same hotel rate again, in capitals");
    const hotelOnly = await officeQuoteOptions(managerCookie);
    if (hotelOnly.options.places.road.Islamabad?.includes(place)) throw new Error("A place with hotel rates only is offered.");
    const noVehicle = await quote({ place });
    if (noVehicle.ok) throw new Error("A place with hotel rates only was quoted.");

    // A place given a vehicle rate as well is offered, and quotes from its rates.
    const vehicleForm = (values: Record<string, string | number>) =>
      formOf({ kind: "vehicle_rate_add", place, startCity: "Islamabad", vehicle: "Gli Car", rent: 10000, fuel: 3000, toll: 1000, seats: 4, live: "on", ...values });
    await saves(vehicleForm({}), editorCookie, 403, "An Editor's new vehicle rate");
    for (const [values, what] of [
      [{ place: "T48 Never Added" }, "a place with no rates"],
      [{ vehicle: "Other" }, "the vehicle Other"],
      [{ seats: 0 }, "no seats"],
      [{ rent: "1.5" }, "a rent of 1.5"],
      [{ startCity: "Karachi" }, "a start city with no road trips"],
    ] as [Record<string, string | number>, string][]) {
      await saves(vehicleForm(values), managerCookie, 400, `A new vehicle rate with ${what}`);
    }
    await saves(vehicleForm({}), managerCookie, 200, "A Manager's vehicle rate for the new place");
    await saves(vehicleForm({ vehicle: "gli  car" }), managerCookie, 400, "The same vehicle rate again, in another case");
    const offeredPlace = await officeQuoteOptions(managerCookie);
    if (!offeredPlace.options.places.road.Islamabad?.includes(place)) throw new Error("A place with a hotel rate and a vehicle rate is not offered.");
    if (offeredPlace.options.places.road.Lahore?.includes(place)) throw new Error("A place with Islamabad rates only is offered from Lahore.");
    const trip = { place, days: 3, adults: 2 };
    const priced = await quote(trip);
    if (!priced.ok || line(priced, "Hotel") !== 7000 * 2 || line(priced, "Vehicle") !== 3 * 13000 + 1000) {
      throw new Error(`The new place quoted ${priced.total ?? priced.error}, with hotel ${line(priced, "Hotel") ?? 0} and vehicle ${line(priced, "Vehicle") ?? 0}.`);
    }

    // Renaming a place renames its hotel rates, vehicle rates, and jeep lines, and its quote still works.
    await db.insert(jeepLines).values({ place, mode: "both", label: "T48 jeep", people: 6, amount: 4000, live: true });
    const withJeep = await quote(trip);
    if (line(withJeep, "T48 jeep") !== 4000) throw new Error("The new place's jeep line was not priced.");
    const renameForm = (values: Record<string, string>) => formOf({ kind: "place_rename", place, name: renamed, ...values });
    await saves(renameForm({}), editorCookie, 403, "An Editor's place rename");
    await saves(renameForm({ name: "Skardu Valley" }), managerCookie, 400, "A rename onto Skardu Valley");
    await saves(renameForm({ name: "skardu valley" }), managerCookie, 400, "A rename onto Skardu Valley in lower case");
    await saves(renameForm({ name: place }), managerCookie, 400, "A rename to the same name");
    await saves(renameForm({ name: "" }), managerCookie, 400, "A rename to no name");
    await saves(renameForm({ place: "T48 Never Added" }), managerCookie, 400, "A rename of a place with no rates");
    await saves(renameForm({}), managerCookie, 200, "A Manager's place rename");
    const rowsNamed = async (name: string) =>
      [
        (await db.select({ id: hotelRates.id }).from(hotelRates).where(eq(hotelRates.place, name))).length,
        (await db.select({ id: vehicleRates.id }).from(vehicleRates).where(eq(vehicleRates.place, name))).length,
        (await db.select({ id: jeepLines.id }).from(jeepLines).where(eq(jeepLines.place, name))).length,
      ].join(",");
    if ((await rowsNamed(place)) !== "0,0,0" || (await rowsNamed(renamed)) !== "1,1,1") throw new Error("The rename did not move every hotel rate, vehicle rate, and jeep line.");
    const afterRename = await quote({ ...trip, place: renamed });
    if (afterRename.total !== withJeep.total || line(afterRename, "T48 jeep") !== 4000) throw new Error("The renamed place does not quote as before.");
    if ((await quote(trip)).ok) throw new Error("The old place name still quotes.");
    const skarduRows = await rowsNamed("Skardu Valley");

    // A road start city with its own hotel and vehicle rates offers the place. Renaming the city
    // renames it on those rate rows in the same save.
    await saves(hotelForm({ place: renamed, startCity: city }), managerCookie, 200, "A hotel rate from the new start city");
    await saves(vehicleForm({ place: renamed, startCity: city }), managerCookie, 200, "A vehicle rate from the new start city");
    const fromCity = await officeQuoteOptions(managerCookie);
    if (!fromCity.options.places.road[city]?.includes(renamed)) throw new Error("A start city with its own rates does not offer the place.");
    if (!(await quote({ ...trip, place: renamed, startCity: city })).ok) throw new Error("A quote from the new start city was not priced.");
    await saves(cityForm({ id: added.id, name: "Islamabad" }), managerCookie, 400, "A start city renamed onto Islamabad");
    await saves(cityForm({ id: added.id, name: town }), managerCookie, 200, "A start city rename");
    const cityRows = async (name: string) =>
      [
        (await db.select({ id: hotelRates.id }).from(hotelRates).where(eq(hotelRates.startCity, name))).length,
        (await db.select({ id: vehicleRates.id }).from(vehicleRates).where(eq(vehicleRates.startCity, name))).length,
      ].join(",");
    if ((await cityRows(city)) !== "0,0" || (await cityRows(town)) !== "1,1") throw new Error("Renaming the start city did not rename its hotel and vehicle rates.");
    if (!(await quote({ ...trip, place: renamed, startCity: town })).ok) throw new Error("A quote from the renamed start city was not priced.");
    if ((await rowsNamed("Skardu Valley")) !== skarduRows) throw new Error("The T-48 checks changed the Skardu Valley rates.");
  } finally {
    await db.delete(hotelRates).where(inArray(hotelRates.place, [place, renamed]));
    await db.delete(vehicleRates).where(inArray(vehicleRates.place, [place, renamed]));
    await db.delete(jeepLines).where(inArray(jeepLines.place, [place, renamed]));
    await db.delete(startCities).where(and(like(startCities.name, "T48 %"), inArray(startCities.name, [city, town, twinCity])));
    await db.update(startCities).set({ airExtra: lahore.airExtra, road: lahore.road, air: lahore.air, longRouteAfterDays: lahore.longRouteAfterDays, longRoutePerVehicleDay: lahore.longRoutePerVehicleDay }).where(eq(startCities.id, lahore.id));
  }

  // The Skardu test is still 140,400, and start_cities is backed up before activity.
  const skardu = await quote({});
  if (skardu.subtotal !== 117000 || skardu.total !== 140400) throw new Error(`The Skardu quote is ${skardu.total}, not 140,400.`);
  const names = BACKUP_TABLES.map(([name]) => name);
  if (names.indexOf("start_cities") < 0 || names.indexOf("start_cities") > names.indexOf("activity")) throw new Error("start_cities is not in BACKUP_TABLES before activity.");
}

// T-49 (BR-93): a line's working read as a sum, with the words and "on night 2" left out. NaN when it
// is not a sum.
function workingValue(text: string) {
  const sum = text
    .replace(/\b(?:on |after )?(?:night|day) \d+/g, " ")
    .replace(/[A-Za-z0-9-]*[A-Za-z][A-Za-z0-9-]*/g, " ")
    .replace(/[·,]/g, "")
    .replace(/×/g, "*");
  const tokens = sum.match(/\d+|[+*()]|\S/g) ?? [];
  let at = 0;
  // sum := product ("+" product)*, product := part ("*" part)*, part := number | "(" sum ")"
  const part = (): number => {
    const token = tokens[at++];
    if (token === "(") {
      const value = add();
      return tokens[at++] === ")" ? value : Number.NaN;
    }
    return token !== undefined && /^\d+$/.test(token) ? Number(token) : Number.NaN;
  };
  const multiply = (): number => {
    let value = part();
    while (tokens[at] === "*") {
      at += 1;
      value *= part();
    }
    return value;
  };
  const add = (): number => {
    let value = multiply();
    while (tokens[at] === "+") {
      at += 1;
      value += multiply();
    }
    return value;
  };
  const value = add();
  return at === tokens.length ? value : Number.NaN;
}

// T-49 (BR-89, BR-92, BR-93, BR-94, BR-50): each line's working adds up to its amount, the office can
// leave the air tickets out and type the rooms and vehicles, a guest cannot, and a saved quote keeps
// the typed counts and the tickets.
// T-61 (BR-110, S-13): the rounding and the night helpers, checked on their own.
function assertPackagePriceRules() {
  const cases: [number, number, number, number | null][] = [
    [332_999, 2, 340_000, 170_000],
    [586_800, 2, 590_000, 295_000],
    [141_533, 2, 150_000, 75_000],
    [337_680, 3, 340_000, 113_334],
    [300_000, 2, 300_000, 150_000],
    [1, 1, 10_000, 10_000],
    [250_000, 0, 250_000, null],
  ];
  for (const [total, payers, rounded, perPerson] of cases) {
    const price = packagePrice(total, payers);
    if (price.total !== rounded || price.perPerson !== perPerson) throw new Error(`packagePrice(${total}, ${payers}) gave ${price.total} and ${price.perPerson}.`);
  }
  const day = (overnight: string, pricePlace: string) => ({ day: 0, title: "", overnight, pricePlace, sections: [], free: false, driveHours: 0, stops: [] });
  const days = [day("Skardu", "Skardu Valley"), day("Khaplu", "Khaplu"), day("Skardu", "Skardu Valley"), day("Skardu", "Skardu Valley"), day("End of services", "Skardu Valley")];
  if (JSON.stringify(nightPricePlaces(days)) !== JSON.stringify(["Skardu Valley", "Khaplu", "Skardu Valley", "Skardu Valley"])) throw new Error("The night priced-as places are wrong.");
  if (JSON.stringify(nightsByOvernight(days)) !== JSON.stringify([{ place: "Skardu", nights: 3 }, { place: "Khaplu", nights: 1 }])) throw new Error("The nights by overnight place are wrong.");
  const page = renderPackageHtml(
    {
      title: `<script>alert("x")</script>`,
      badge: null,
      style: null,
      intro: null,
      route: "a",
      routeOptions: null,
      headline: "h",
      duration: "d",
      accommodation: "a",
      transport: "t",
      travellers: "p",
      meals: "m",
      pictures: [],
      days: [],
      priceHeading: "Price",
      prices: [],
      included: [],
      notIncluded: [],
      flightNote: null,
      sections: [],
    },
    { origin: "http://localhost" },
  );
  if (page.includes(`<script>alert`) || !page.includes("&lt;script&gt;")) throw new Error("The package document did not escape its text.");
}

// Letters only, so a temporary place name has no digits for the working check to read as a number.
function lettersOf(value: number) {
  return String(value)
    .split("")
    .map((digit) => "abcdefghij"[Number(digit)])
    .join("");
}

// T-61 (BR-109 to BR-116, BR-66): the package document of a saved quote. Temporary rate rows and day
// plans for an air trip with a Khaplu night, made-up round prices, and everything removed after.
async function assertPackageDocument(editorCookie: string, managerCookie: string, ownerCookie: string) {
  const tag = lettersOf(Date.now());
  const valley = `Tpkg Valley ${tag}`;
  const khaplu = `Tpkg Khaplu ${tag}`;
  const grades = ["Deluxe", "Executive", "Luxury", "Ultra Luxury"] as const;
  const valleyTwin = { Deluxe: 10_000, Executive: 20_000, Luxury: 40_000, "Ultra Luxury": 60_000 };
  const khapluTwin = { Deluxe: 8_000, Executive: 16_000, Luxury: 30_000, "Ultra Luxury": 50_000 };
  const made: number[] = [];
  const optionIds: number[] = [];
  const sectionIds: number[] = [];
  const uploaded: string[] = [];
  const uploadsPath = `${siteBase()}/api/office/uploads`;
  const docPath = (id: number, query = "") => `${siteBase()}/api/office/quotes/${id}/package${query}`;
  const getDoc = async (id: number, cookie: string, query = "") => {
    const response = await fetch(docPath(id, query), { headers: cookie ? { cookie } : {} });
    return { status: response.status, type: response.headers.get("content-type") ?? "", disposition: response.headers.get("content-disposition") ?? "", cache: response.headers.get("cache-control") ?? "", text: await response.text() };
  };
  const plain = (html: string) => html.replace(/<!-- -->/g, "");
  const saveQuote = async (values: Record<string, string>) => {
    const form = formOf({ kind: "quote", place: valley, startCity: "Islamabad", mode: "air", days: "5", adults: "2", children: "0", lapInfants: "0", seatInfants: "0", grade: "Deluxe", vehicle: "Prado", seasonPercent: "20", ...values });
    const saved = await officePost("/api/office/rates", form, managerCookie);
    if (saved.status !== 200 || !saved.body.href) throw new Error(`The package quote save was refused: ${saved.body.error ?? saved.status}.`);
    const id = Number(saved.body.href.split("/").at(-1));
    if (saved.body.href !== `/office/rates/quotes/${id}`) throw new Error(`The quote save linked to ${saved.body.href}.`);
    made.push(id);
    return id;
  };
  const savePackage = async (id: number, values: Record<string, string>, repeated: Record<string, string[]>, cookie: string, status: number, what: string, error?: string) => {
    const form = formOf(values);
    for (const [key, list] of Object.entries(repeated)) for (const value of list) form.append(key, value);
    const rowsBefore = await activityCount();
    const stored = JSON.stringify(await db.select().from(quotePackages).where(eq(quotePackages.quoteId, id)));
    const result = await officePost(`/api/office/quotes/${id}/package`, form, cookie);
    if (result.status !== status) throw new Error(`${what} returned ${result.status}, not ${status}: ${result.body.error ?? ""}`);
    if (error && result.body.error !== error) throw new Error(`${what} said "${result.body.error ?? ""}", not "${error}".`);
    const written = (await activityCount()) - rowsBefore;
    if (written !== (status === 200 ? 1 : 0)) throw new Error(`${what} wrote ${written} activity rows.`);
    if (status !== 200 && JSON.stringify(await db.select().from(quotePackages).where(eq(quotePackages.quoteId, id))) !== stored) throw new Error(`${what} changed the package.`);
  };
  const ownerUpload = async () => {
    const bytes = new Uint8Array(2048);
    bytes.set([0xff, 0xd8, 0xff, 0xe0]);
    const stored = await upload("media/upload.jpg", new Blob([bytes], { type: "image/jpeg" }), {
      access: "public",
      handleUploadUrl: uploadsPath,
      clientPayload: JSON.stringify({ kind: "image" }),
      contentType: "image/jpeg",
      headers: { cookie: ownerCookie },
    });
    uploaded.push(stored.url);
    return stored.url;
  };
  const stillStored = async (url: string) => {
    try {
      await head(officeMediaPath(url) ?? "", { token: process.env.MEDIA_READ_WRITE_TOKEN });
      return true;
    } catch {
      return false;
    }
  };

  try {
    await db.insert(hotelRates).values([
      ...grades.map((grade) => ({ place: valley, startCity: "Air", grade, twin: valleyTwin[grade], triple: valleyTwin[grade] + 3_000, hotelName: `${grade} rate row Skardu` })),
      ...grades.map((grade) => ({ place: khaplu, startCity: "Air", grade, twin: khapluTwin[grade], triple: khapluTwin[grade] + 2_000, hotelName: `${grade} rate row Khaplu` })),
    ]);
    await db.insert(vehicleRates).values({ place: valley, startCity: "Air", mode: "air", vehicle: "Prado", rent: 7_000, fuel: 8_000, toll: 500, seats: 5 });
    const plan = (part: "out_air" | "middle" | "back_air", position: number, title: string, overnight: string, pricePlace: string | null, text: string) => ({
      place: valley,
      part,
      position,
      title,
      overnight,
      pricePlace,
      sections: [{ label: "Morning", text }],
    });
    await db.insert(dayPlans).values([
      plan("out_air", 0, "Fly to Skardu & Shangrila Lake", "Skardu", null, "Fly from {ORIGIN} to Skardu."),
      plan("middle", 0, "Manthokha Waterfall & Khaplu", "Khaplu", khaplu, "Head towards Ghanche."),
      plan("middle", 1, "Machlu, Saling & Ghowari to Skardu", "Skardu", null, "Drive through Machlu Valley."),
      plan("middle", 2, "Shigar Valley & Sarfaranga Desert", "Skardu", null, "A relaxed drive north."),
      plan("middle", 3, "Deosai Plains", "Skardu", null, "Up to the plains."),
      plan("back_air", 0, "Departure Day", "End of services", null, "Fly back to {ORIGIN}."),
    ]);
    await db.insert(placeHotelNames).values([
      { place: valley, grade: "Deluxe", names: "Hotel Himalaya – Kesar Place Skardu" },
      { place: khaplu, grade: "Deluxe", names: "Khaplu: North Palace Khaplu" },
      { place: khaplu, grade: "Executive", names: "Destination Hotel Khaplu" },
    ]);
    const [autumn] = await db
      .insert(packageOptions)
      .values({ name: `Tpkg Autumn ${tag}`, places: [valley], dayOne: { label: "Autumn", text: "The valleys turn gold." }, badge: "Autumn couple tour", intro: "Gilgit-Baltistan turns gold.", notIncluded: ["Boating and optional excursions"], sortOrder: 900 })
      .returning({ id: packageOptions.id });
    const [elsewhere] = await db.insert(packageOptions).values({ name: `Tpkg Hunza only ${tag}`, places: ["Hunza Valley"], sortOrder: 901 }).returning({ id: packageOptions.id });
    optionIds.push(autumn.id, elsewhere.id);
    const [rowsSection] = await db
      .insert(packageSections)
      .values({ title: `Tpkg Cancellation Policy ${tag}`, kind: "rows", body: [{ label: "Airline cancels the flight", value: "100% full refund." }], sortOrder: 900 })
      .returning({ id: packageSections.id });
    const [stepsSection] = await db
      .insert(packageSections)
      .values({ title: `Tpkg Code of Conduct ${tag}`, kind: "steps", body: ["No drugs.", "No smoking during the drive."], sortOrder: 901 })
      .returning({ id: packageSections.id });
    sectionIds.push(rowsSection.id, stepsSection.id);

    // BR-112: priced-as places in buildQuote. Without them the quote is priced at its own place.
    const catalog = await loadCatalog();
    const base: QuoteInput = { place: valley, startCity: "Islamabad", mode: "air", days: 5, adults: 2, children: 0, lapInfants: 0, seatInfants: 0, grade: "Deluxe", vehicle: "Prado", guide: false, meals: false, seasonPercent: 20 };
    const own = buildQuote(base, catalog);
    const priced = buildQuote({ ...base, pricePlaces: [valley, khaplu, valley, valley] }, catalog);
    if (!own.ok || !priced.ok) throw new Error("The package test quote did not price.");
    const hotelOf = (result: typeof priced) => (result.ok ? result.lines.find((line) => line.label === "Hotel") : undefined);
    if (hotelOf(own)?.amount !== 40_000 || hotelOf(priced)?.amount !== 38_000) throw new Error(`The priced-as hotel was ${hotelOf(priced)?.amount}, not 38,000.`);
    if (hotelOf(priced)?.working !== `1 room × 10,000 twin × 3 nights + 1 room × 8,000 twin × 1 night in ${khaplu}`) throw new Error(`The priced-as working was "${hotelOf(priced)?.working}".`);
    if (priced.nights[1]?.hotelName !== "Deluxe rate row Khaplu" || priced.nights[1]?.rate !== 8_000) throw new Error("Night 2 did not use the Khaplu rate row.");
    // A place with no row for this trip, and a blank place, use the quote's place.
    const fallback = buildQuote({ ...base, pricePlaces: ["", "Nowhere Valley", valley, valley] }, catalog);
    if (!fallback.ok || hotelOf(fallback)?.amount !== 40_000) throw new Error("A priced-as place with no row did not use the quote's place.");

    // The expected prices follow the stored air items and pricing rules: hotel + vehicle 75,500 + 2
    // tickets + 2 welcome packs + 2 entries + 1 sticker, plus 20 percent, rounded up to 10,000.
    if (!catalog.rules) throw new Error("The package check needs the pricing rules.");
    const adultFare = catalog.air.islamabadTicket;
    const childFare = Math.round((adultFare * catalog.rules.childFarePercent) / 100);
    const fixedCost = 75_500 + 2 * adultFare + 2 * catalog.air.welcomePack + 2 * catalog.air.entry + catalog.air.sticker;
    const shown = (hotel: number) => {
      const subtotal = hotel + fixedCost;
      const price = packagePrice(subtotal + Math.round(subtotal * 0.2), 2);
      return [`>${price.total.toLocaleString("en-US")}<`, `${(price.perPerson ?? 0).toLocaleString("en-US")} per person`];
    };
    const hotelFor = (grade: (typeof grades)[number]) => valleyTwin[grade] * 3 + khapluTwin[grade];
    const [deluxePrice] = shown(hotelFor("Deluxe"));

    // A Manager saves the couple quote, and it links to the saved quote page.
    const id = await saveQuote({});
    const page = await officePage(`/office/rates/quotes/${id}`, managerCookie);
    if (page.status !== 200 || !plain(page.html).includes(`Quote ${id}`)) throw new Error(`The saved quote page returned ${page.status}.`);
    const packagePage = await officePage(`/office/rates/quotes/${id}?tab=package`, managerCookie);
    if (packagePage.status !== 200 || !plain(packagePage.html).includes("Download Word")) throw new Error("The Package tab did not show the downloads.");
    const editorPage = await officePage(`/office/rates/quotes/${id}`, editorCookie);
    if (editorPage.status < 300 || editorPage.status >= 400) throw new Error(`The saved quote page gave an Editor ${editorPage.status}.`);
    const missingPage = await officePage("/office/rates/quotes/999999", managerCookie);
    if (missingPage.status !== 404) throw new Error(`A missing saved quote page returned ${missingPage.status}.`);

    // Reads: no session 401, an Editor 403, a missing quote 404, a Manager the page.
    if ((await getDoc(id, "")).status !== 401) throw new Error("A package read with no session was not 401.");
    if ((await getDoc(id, editorCookie)).status !== 403) throw new Error("An Editor read a package.");
    if ((await getDoc(999999, managerCookie)).status !== 404) throw new Error("A missing quote's package was not 404.");
    if ((await getDoc(Number.NaN, managerCookie)).status !== 404) throw new Error("A bad quote id's package was not 404.");
    const editorJson = await fetch(`${siteBase()}/api/office/quotes/${id}`, { headers: { cookie: editorCookie } });
    if (editorJson.status !== 403) throw new Error(`An Editor read a saved quote with ${editorJson.status}.`);

    // All categories off: only the quote's grade. Deluxe is 245,000 + 20 percent = 294,000, so 300,000.
    const first = await getDoc(id, managerCookie);
    if (first.status !== 200 || !first.type.startsWith("text/html") || !first.cache.includes("no-store")) throw new Error(`The package page returned ${first.status} ${first.type} ${first.cache}.`);
    const deluxeOnly = first.text;
    const expect = (html: string, texts: string[], what: string) => {
      for (const text of texts) if (!html.includes(text)) throw new Error(`${what} is missing "${text}".`);
    };
    expect(deluxeOnly, ["5 Days " + valley + " By Air from Islamabad (Couple)", "Price for couple", ...shown(hotelFor("Deluxe")), "Hotel Himalaya – Kesar Place Skardu / Khaplu: North Palace Khaplu", `Rs. ${adultFare.toLocaleString("en-US")} per adult and Rs. ${childFare.toLocaleString("en-US")} per child`, "4 nights’ accommodation — 3 in Skardu, 1 in Khaplu", "4 × breakfast", "Overnight: Khaplu", ">End of services<", "Fly from Islamabad to Skardu.", "Air tickets both sides — Islamabad to Skardu and back", "Lunch &amp; dinner, Tour guide, Travel insurance", "Options available from Lahore and Karachi", "2 adults • Prado • Deluxe category", "1 room, 4 nights", "breakfast only"], "The Deluxe package");
    if (deluxeOnly.includes(">Executive<") || deluxeOnly.includes("Deosai Plains")) throw new Error("The Deluxe package shows another grade or a day that does not fit.");
    if (deluxeOnly.indexOf("Flight Ticket Note") > deluxeOnly.indexOf(`Tpkg Cancellation Policy ${tag}`) || deluxeOnly.indexOf(`Tpkg Cancellation Policy ${tag}`) > deluxeOnly.indexOf(`Tpkg Code of Conduct ${tag}`)) {
      throw new Error("The fixed sections are not after the flight note, in order.");
    }
    // BR-66: no subtotal, line, or profit.
    const [savedRow] = await db.select().from(quotes).where(eq(quotes.id, id));
    for (const hidden of [savedRow.subtotal, savedRow.profit, savedRow.total, 75_500, 2 * adultFare, 38_000]) {
      for (const text of [String(hidden), hidden.toLocaleString("en-US")]) if (deluxeOnly.includes(text)) throw new Error(`The package holds ${text}, a staff amount.`);
    }
    if (/subtotal|profit|working/i.test(deluxeOnly.replace(/<[^>]+>/g, " "))) throw new Error("The package names the subtotal, the profit, or the working.");

    // The package choices: refused saves change nothing and write no activity row.
    const title = `Skardu & Khaplu by Air ${tag}`;
    // The document escapes its text, so the & is &amp; there.
    const titleHtml = title.replace("&", "&amp;");
    const good = { title, allGrades: "on", flightNote: "on" };
    await savePackage(id, good, {}, editorCookie, 403, "An Editor's package save");
    await savePackage(id, { ...good, title: " " }, {}, managerCookie, 400, "A package with no title", "Enter the package title.");
    await savePackage(id, { ...good, title: "t".repeat(121) }, {}, managerCookie, 400, "A title of 121 characters");
    await savePackage(id, good, { optionId: [String(elsewhere.id)] }, managerCookie, 400, "An option for another place", "Choose options offered for this place.");
    await savePackage(id, good, { optionId: ["abc"] }, managerCookie, 400, "A bad option id", "Choose options offered for this place.");
    await savePackage(id, { ...good, picture1: "https://example.com/x.jpg" }, {}, managerCookie, 400, "A picture not in the gallery", "Choose a picture from the gallery.");
    const [galleryPhoto] = await db.select({ src: photos.src }).from(photos).limit(1);
    if (!galleryPhoto) throw new Error("The package check needs a gallery photo.");
    await savePackage(id, { ...good, picture1: galleryPhoto.src, picture2: galleryPhoto.src }, {}, managerCookie, 400, "The same picture twice", "Choose each picture once.");
    const fresh = await ownerUpload();
    await savePackage(id, { ...good, picture1FileUploaded: fresh }, {}, managerCookie, 403, "A Manager's uploaded picture");
    // The role is checked before the file, so a refused role never touches a stored file.
    if (!(await stillStored(fresh))) throw new Error("A Manager's refused save removed a stored file.");

    // A Manager saves: All categories on, Autumn ticked, one gallery picture.
    await savePackage(id, { ...good, picture1: galleryPhoto.src }, { optionId: [String(autumn.id)] }, managerCookie, 200, "A Manager's package save");
    const [stored] = await db.select().from(quotePackages).where(eq(quotePackages.quoteId, id));
    if (stored?.title !== title || !stored.allGrades || !stored.flightNote || JSON.stringify(stored.optionIds) !== JSON.stringify([autumn.id]) || JSON.stringify(stored.pictures) !== JSON.stringify([galleryPhoto.src])) {
      throw new Error("The package choices were not stored as sent.");
    }
    const [row] = await db.select().from(activity).orderBy(desc(activity.id)).limit(1);
    if (row?.kind !== "quote_package" || row.area !== "rates" || row.recordId !== String(id)) throw new Error("The package save wrote the wrong activity row.");

    // BR-109 and BR-110: every grade, rounded up, with the hotel line of each grade.
    const all = (await getDoc(id, managerCookie)).text;
    expect(all, [titleHtml, "Autumn couple tour", "Gilgit-Baltistan turns gold.", "The valleys turn gold.", "Boating and optional excursions", ...grades.flatMap((grade) => shown(hotelFor(grade))), ">Destination Hotel Khaplu<"], "The all-categories package");
    const order = ["Deluxe", "Executive", "Luxury", "Ultra Luxury"].map((grade) => all.indexOf(`>${grade}</td>`));
    if (order.some((at, index) => at < 0 || (index > 0 && at < order[index - 1]))) throw new Error("The grades are not in order.");
    if (!all.includes(galleryPhoto.src.startsWith("http") ? galleryPhoto.src : `${siteBase()}${galleryPhoto.src}`)) throw new Error("The package does not show its picture.");

    // BR-112: a typed night rate changes the quote's own grade only: Deluxe nights of 10,000, 20,000
    // typed, 10,000, and 10,000. Executive, Luxury, and Ultra Luxury do not change.
    const typedId = await saveQuote({ nightNumber: "2", nightGrade: "", nightRate: "20000", nightHotel: "Typed Hotel" });
    const typedNights = await db.select().from(quoteNights).where(eq(quoteNights.quoteId, typedId)).orderBy(quoteNights.night);
    if (typedNights.map((night) => night.typed).join() !== "false,true,false,false") throw new Error("The typed night was not marked.");
    await savePackage(typedId, good, {}, managerCookie, 200, "The typed quote's package save");
    const typed = (await getDoc(typedId, managerCookie)).text;
    expect(typed, [...shown(50_000), ...shown(hotelFor("Executive")), ...shown(hotelFor("Luxury")), ...shown(hotelFor("Ultra Luxury"))], "The typed-night package");
    if (shown(50_000)[0] === deluxePrice || typed.includes(deluxePrice)) throw new Error("The typed night rate did not change the Deluxe price.");

    // The flight note can be left off. Word gets the same page as a .doc file, and Download PDF
    // opens the print dialog.
    await savePackage(id, { title, allGrades: "on", picture1: galleryPhoto.src }, { optionId: [String(autumn.id)] }, managerCookie, 200, "A package with no flight note");
    const noNote = (await getDoc(id, managerCookie)).text;
    if (noNote.includes("Flight Ticket Note")) throw new Error("The flight note was not left off.");
    const word = await getDoc(id, managerCookie, "?format=word");
    if (word.status !== 200 || !word.type.startsWith("application/msword") || !/attachment; filename=".+\.doc"/.test(word.disposition) || !word.text.includes(titleHtml) || !word.cache.includes("no-store")) {
      throw new Error(`The Word download returned ${word.status} ${word.type} ${word.disposition}.`);
    }
    if ((await getDoc(id, editorCookie, "?format=word")).status !== 403) throw new Error("An Editor downloaded the Word file.");
    const print = (await getDoc(id, managerCookie, "?print=1")).text;
    if (!print.includes("window.print()") || noNote.includes("window.print()")) throw new Error("Only Download PDF opens the print dialog.");
    if (!print.includes("size: A4")) throw new Error("The print style sheet is not A4.");

    // BR-114: the Owner uploads a picture. When the package drops it, it is removed from storage.
    // A gallery picture is never removed.
    const ownerPicture = await ownerUpload();
    await savePackage(id, { ...good, picture1: galleryPhoto.src, picture2FileUploaded: ownerPicture }, {}, ownerCookie, 200, "The Owner's uploaded picture");
    const [withUpload] = await db.select().from(quotePackages).where(eq(quotePackages.quoteId, id));
    if (JSON.stringify(withUpload?.pictures) !== JSON.stringify([galleryPhoto.src, ownerPicture])) throw new Error("The uploaded picture was not stored second.");
    // The Manager keeps it by sending its address back, then drops it.
    await savePackage(id, { ...good, picture1: ownerPicture }, {}, managerCookie, 200, "Keeping the uploaded picture");
    if (!(await stillStored(ownerPicture))) throw new Error("A kept package picture was removed.");
    await savePackage(id, { ...good, picture1: galleryPhoto.src }, {}, managerCookie, 200, "Dropping the uploaded picture");
    if (await stillStored(ownerPicture)) throw new Error("A dropped package picture is still stored.");
    if ((await db.select().from(photos).where(eq(photos.src, galleryPhoto.src))).length !== 1) throw new Error("The gallery photo changed.");

    // BR-106: a trip too short for the way out and the way back has no package.
    const shortId = await saveQuote({ days: "1" });
    const short = await getDoc(shortId, managerCookie);
    if (short.status !== 400 || !short.text.includes(`A ${valley} trip by air needs at least 2 days.`)) throw new Error(`A 1-day package returned ${short.status}.`);
    const shortJson = (await (await fetch(`${siteBase()}/api/office/quotes/${shortId}`, { headers: { cookie: managerCookie } })).json()) as { packageError?: string };
    if (shortJson.packageError !== `A ${valley} trip by air needs at least 2 days.`) throw new Error("The Package tab did not say the trip is too short.");
  } finally {
    for (const url of uploaded) {
      try {
        await del(officeMediaPath(url) ?? url, { token: process.env.MEDIA_READ_WRITE_TOKEN });
      } catch {
        // Already removed by the check.
      }
    }
    if (made.length > 0) await db.delete(quotes).where(inArray(quotes.id, made));
    if (sectionIds.length > 0) await db.delete(packageSections).where(inArray(packageSections.id, sectionIds));
    if (optionIds.length > 0) await db.delete(packageOptions).where(inArray(packageOptions.id, optionIds));
    await db.delete(placeHotelNames).where(inArray(placeHotelNames.place, [valley, khaplu]));
    await db.delete(dayPlans).where(eq(dayPlans.place, valley));
    await db.delete(vehicleRates).where(eq(vehicleRates.place, valley));
    await db.delete(hotelRates).where(inArray(hotelRates.place, [valley, khaplu]));
  }
}

// T-61: more package cases on their own temporary rows: a road trip, children and infants, saved day
// changes, an Other vehicle with a typed count, a quote saved before the typed column, and options
// with rest days and a swap shown in the document. Everything is removed after.
async function assertPackageCases(managerCookie: string) {
  const tag = lettersOf(Date.now());
  const valley = `Tcase Valley ${tag}`;
  const khaplu = `Tcase Khaplu ${tag}`;
  const grades = ["Deluxe", "Executive", "Luxury", "Ultra Luxury"] as const;
  const twin = { Deluxe: 10_000, Executive: 20_000, Luxury: 40_000, "Ultra Luxury": 60_000 };
  const made: number[] = [];
  const optionIds: number[] = [];
  const getDoc = async (id: number) => {
    const response = await fetch(`${siteBase()}/api/office/quotes/${id}/package`, { headers: { cookie: managerCookie } });
    return { status: response.status, text: await response.text() };
  };
  // The prices on the document, by grade.
  const pricesOf = (html: string) => {
    const found: Record<string, { total: number; perPerson: number | null }> = {};
    const pattern = />(Deluxe|Executive|Luxury|Ultra Luxury)<\/td>[\s\S]*?font-size:16px;">([\d,]+)<\/div>(<div[^>]*>([\d,]+) per person<\/div>)?/g;
    for (const match of html.matchAll(pattern)) found[match[1]] = { total: Number(match[2].replace(/,/g, "")), perPerson: match[4] ? Number(match[4].replace(/,/g, "")) : null };
    return found;
  };
  const base = { place: valley, startCity: "Islamabad", mode: "air", days: "5", adults: "2", children: "0", lapInfants: "0", seatInfants: "0", grade: "Deluxe", vehicle: "Prado", seasonPercent: "20" };
  const saveQuote = async (values: Record<string, string>) => {
    const saved = await officePost("/api/office/rates", formOf({ kind: "quote", ...base, ...values }), managerCookie);
    if (saved.status !== 200 || !saved.body.href) throw new Error(`A package case quote was refused: ${saved.body.error ?? saved.status}.`);
    const id = Number(saved.body.href.split("/").at(-1));
    made.push(id);
    return id;
  };
  const savePackage = async (id: number, values: Record<string, string>, optionList: number[] = []) => {
    const form = formOf({ title: `Case ${id}`, flightNote: "on", ...values });
    for (const optionId of optionList) form.append("optionId", String(optionId));
    const result = await officePost(`/api/office/quotes/${id}/package`, form, managerCookie);
    if (result.status !== 200) throw new Error(`A package case save returned ${result.status}: ${result.body.error ?? ""}`);
  };
  // The document's Deluxe price must be the hand-built quote, priced at the package's places.
  const catalogNow = async () => loadCatalog();
  const expectPrice = async (id: number, input: QuoteInput, pricePlaces: string[], payers: number, what: string) => {
    const catalog = await catalogNow();
    const [saved] = await db.select().from(quotes).where(eq(quotes.id, id));
    const plain = buildQuote(input, catalog);
    if (!plain.ok || plain.total !== saved.total) throw new Error(`${what}: the hand-built quote is ${plain.ok ? plain.total : plain.error}, but ${saved.total} was saved.`);
    const priced = buildQuote({ ...input, pricePlaces }, catalog);
    if (!priced.ok) throw new Error(`${what}: ${priced.error}`);
    const want = packagePrice(priced.total, payers);
    const doc = await getDoc(id);
    const got = pricesOf(doc.text)[input.grade];
    if (doc.status !== 200 || got?.total !== want.total || got.perPerson !== want.perPerson) throw new Error(`${what}: the document shows ${JSON.stringify(got)}, not ${JSON.stringify(want)}.`);
    return doc.text;
  };
  const input = (values: Partial<QuoteInput>): QuoteInput => ({ place: valley, startCity: "Islamabad", mode: "air", days: 5, adults: 2, children: 0, lapInfants: 0, seatInfants: 0, grade: "Deluxe", vehicle: "Prado", guide: false, meals: false, lunch: false, tickets: true, seasonPercent: 20, ...values });
  const airPlaces = [valley, khaplu, valley, valley];

  try {
    await db.insert(hotelRates).values([
      ...grades.flatMap((grade) => ["Air", "Islamabad"].map((startCity) => ({ place: valley, startCity, grade, twin: twin[grade], triple: twin[grade] + 3_000, hotelName: `${grade} ${startCity} Skardu` }))),
      ...grades.flatMap((grade) => ["Air", "Islamabad"].map((startCity) => ({ place: khaplu, startCity, grade, twin: twin[grade] - 2_000, triple: twin[grade], hotelName: `${grade} ${startCity} Khaplu` }))),
    ]);
    await db.insert(vehicleRates).values([
      { place: valley, startCity: "Air", mode: "air", vehicle: "Prado", rent: 7_000, fuel: 8_000, toll: 500, seats: 5 },
      { place: valley, startCity: "Air", mode: "air", vehicle: "Coaster", rent: 19_000, fuel: 15_000, toll: 500, seats: 21 },
      { place: valley, startCity: "Islamabad", mode: "road", vehicle: "Prado", rent: 9_000, fuel: 12_000, toll: 3_000, seats: 5 },
    ]);
    const day = (part: "out_air" | "out_road" | "middle" | "back_air" | "back_road", position: number, title: string, overnight: string, pricePlace: string | null) => ({ place: valley, part, position, title, overnight, pricePlace, sections: [{ label: "Morning", text: `${title} from {ORIGIN}.` }] });
    const [, , , , , basho] = await db
      .insert(dayPlans)
      .values([
        day("out_air", 0, "Fly to Skardu", "Skardu", null),
        day("middle", 0, "Manthokha and Khaplu", "Khaplu", khaplu),
        day("middle", 1, "Machlu to Skardu", "Skardu", null),
        day("middle", 2, "Shigar Valley", "Skardu", null),
        day("middle", 3, "Deosai Plains", "Skardu", null),
        day("middle", 4, "Basho Valley", "Skardu", null),
        day("back_air", 0, "Departure Day", "End of services", null),
        day("out_road", 0, "Drive to Chilas", "Chilas", null),
        day("back_road", 0, "Drive home", "End of services", null),
      ])
      .returning({ id: dayPlans.id });
    const [swap] = await db.insert(packageOptions).values({ name: `Tcase Basho ${tag}`, places: [valley], swapFrom: "Deosai Plains", swapTo: basho.id, sortOrder: 950 }).returning({ id: packageOptions.id });
    const [relaxed] = await db.insert(packageOptions).values({ name: `Tcase Relaxed ${tag}`, places: [valley], restDays: true, sortOrder: 951 }).returning({ id: packageOptions.id });
    optionIds.push(swap.id, relaxed.id);
    const catalog = await catalogNow();
    if (!catalog.rules) throw new Error("The package cases need the pricing rules.");
    const rules = catalog.rules;

    // 1. A road trip: road services, no air tickets, no flight note even when it is ticked, and the
    // price by hand: 4 nights × 10,000 + (9,000 + 12,000) × 5 days + 3,000 toll + 2 breakfasts.
    const road = await saveQuote({ mode: "road" });
    await savePackage(road, {});
    const roadHotel = 4 * 10_000;
    const roadSubtotal = roadHotel + 21_000 * 5 + 3_000 + 2 * rules.breakfastPerPerson;
    const roadWant = packagePrice(roadSubtotal + Math.round(roadSubtotal * 0.2), 2);
    const roadDoc = await expectPrice(road, input({ mode: "road" }), [valley, valley, valley, valley], 2, "The road package");
    if (pricesOf(roadDoc).Deluxe?.total !== roadWant.total) throw new Error(`The road package is ${pricesOf(roadDoc).Deluxe?.total}, not ${roadWant.total} by hand.`);
    for (const text of ["Private transport — Prado", "Fuel &amp; toll tax", "Islamabad – Chilas – Islamabad, by road", "Overnight: Chilas", "Drive to Chilas from Islamabad."]) {
      if (!roadDoc.includes(text)) throw new Error(`The road package is missing "${text}".`);
    }
    for (const text of ["Air tickets", "Flight Ticket Note", "Entry tickets", "at the destination"]) if (roadDoc.includes(text)) throw new Error(`The road package shows "${text}".`);
    if (!roadDoc.includes("Options available from Lahore") || roadDoc.includes("Options available from Lahore and Karachi")) throw new Error("The road package names the wrong start cities.");

    // 2. Children and infants: 2 adults, 1 child, 1 lap infant. One room with 3 seats is a 3-share
    // room. Per person is the rounded total over 3, and the flight note shows the child fare.
    const family = await saveQuote({ children: "1", lapInfants: "1" });
    await savePackage(family, {});
    const familyDoc = await expectPrice(family, input({ children: 1, lapInfants: 1 }), airPlaces, 3, "The family package");
    const childFare = Math.round((catalog.air.islamabadTicket * rules.childFarePercent) / 100);
    for (const text of ["Price for 2 adults, 1 child, 1 infant", "2 adults, 1 child, 1 infant • Prado • Deluxe category", `Rs. ${childFare.toLocaleString("en-US")} per child`]) {
      if (!familyDoc.includes(text)) throw new Error(`The family package is missing "${text}".`);
    }
    const familyPrice = pricesOf(familyDoc).Deluxe;
    if (!familyPrice?.perPerson || familyPrice.perPerson !== Math.ceil(familyPrice.total / 3)) throw new Error("The family per person price is not the total over 3.");

    // 3. Saved day changes, one a quote: a cleared day, a jeep day, and a higher vehicle on one day.
    const cleared = await saveQuote({ dayChange: "clear", day: "3" });
    await expectPrice(cleared, input({ dayEdits: [{ day: 3, cleared: true }] }), airPlaces, 2, "The cleared-day package");
    const jeep = await saveQuote({ dayChange: "jeep", day: "2", dayRent: "11000", dayFuel: "4000" });
    await expectPrice(jeep, input({ dayEdits: [{ day: 2, jeep: true, rent: 11_000, fuel: 4_000 }] }), airPlaces, 2, "The jeep-day package");
    const bigger = await saveQuote({ dayChange: "vehicle", day: "4", dayVehicle: "Coaster" });
    await expectPrice(bigger, input({ dayEdits: [{ day: 4, vehicle: "Coaster" }] }), airPlaces, 2, "The higher-vehicle package");
    const plainPrice = pricesOf((await getDoc(road)).text).Deluxe?.total;
    if (!plainPrice) throw new Error("The road package has no price.");

    // 4. An Other vehicle with a typed count of 2: the package prices 2 vehicles, as the quote did.
    const other = await saveQuote({ vehicle: "Other", otherNote: "Two cars", otherRent: "8000", otherFuel: "2000", otherToll: "1000", otherSeats: "2", vehicleCount: "2", adults: "4" });
    const otherInput = input({ vehicle: "Other", otherNote: "Two cars", otherRent: 8_000, otherFuel: 2_000, otherToll: 1_000, otherSeats: 2, vehicleCount: 2, adults: 4 });
    const otherDoc = await expectPrice(other, otherInput, airPlaces, 4, "The Other-vehicle package");
    if (!otherDoc.includes("2 × Two cars")) throw new Error("The Other-vehicle package does not name 2 × Two cars.");

    // The lead's example: 4 people with a 2-seat Other vehicle and the automatic count give 2 vehicles
    // in the quote and in the package. The seats are saved on the quote, and only on an Other quote.
    const autoOther = await saveQuote({ vehicle: "Other", otherNote: "Two cars", otherRent: "8000", otherFuel: "2000", otherToll: "1000", otherSeats: "2", adults: "4" });
    const autoInput = input({ vehicle: "Other", otherNote: "Two cars", otherRent: 8_000, otherFuel: 2_000, otherToll: 1_000, otherSeats: 2, adults: 4 });
    const autoQuote = buildQuote(autoInput, catalog);
    if (!autoQuote.ok || autoQuote.vehicleCount !== 2) throw new Error("The automatic Other quote is not 2 vehicles.");
    const [autoRow] = await db.select().from(quotes).where(eq(quotes.id, autoOther));
    if (autoRow.otherSeats !== 2 || autoRow.vehicleCount !== null) throw new Error(`The Other quote saved seats ${autoRow.otherSeats} and count ${autoRow.vehicleCount}.`);
    const autoDoc = await expectPrice(autoOther, autoInput, airPlaces, 4, "The automatic Other-vehicle package");
    if (!autoDoc.includes("2 × Two cars")) throw new Error("The automatic Other-vehicle package does not price 2 vehicles.");
    const [roadRow] = await db.select().from(quotes).where(eq(quotes.id, road));
    if (roadRow.otherSeats !== null) throw new Error("A quote without an Other vehicle saved seats.");

    // An Other quote saved before the seats were kept: with no typed count there is no package, and
    // the Package tab says to save it again with the count typed. With a typed count it builds.
    const olderOther = async (vehicleCount: number | null) => {
      const [row] = await db
        .insert(quotes)
        .values({ ...autoRow, id: undefined, code: newQuoteCode(), otherSeats: null, vehicleCount, createdAt: undefined })
        .returning({ id: quotes.id });
      made.push(row.id);
      const days = await db.select().from(quoteDays).where(eq(quoteDays.quoteId, autoOther));
      await db.insert(quoteDays).values(days.map((line) => ({ ...line, id: undefined, quoteId: row.id })));
      const nights = await db.select().from(quoteNights).where(eq(quoteNights.quoteId, autoOther));
      await db.insert(quoteNights).values(nights.map((night) => ({ ...night, id: undefined, quoteId: row.id })));
      return row.id;
    };
    const noCount = await olderOther(null);
    const refused = await getDoc(noCount);
    const needsCount = "This quote has an Other vehicle saved before its seats were kept. Save the quote again with the vehicle count typed to build its package.";
    if (refused.status !== 400 || !refused.text.includes(needsCount)) throw new Error(`An older Other quote with no count gave ${refused.status}.`);
    const refusedJson = (await (await fetch(`${siteBase()}/api/office/quotes/${noCount}`, { headers: { cookie: managerCookie } })).json()) as { packageError?: string };
    if (refusedJson.packageError !== needsCount) throw new Error("The Package tab did not ask for a typed vehicle count.");
    const refusedPage = (await officePage(`/office/rates/quotes/${noCount}?tab=package`, managerCookie)).html.replace(/<!-- -->/g, "");
    if (!refusedPage.includes("No package for this quote") || !refusedPage.includes(needsCount) || refusedPage.includes("Download Word")) throw new Error("The Package tab page did not show the typed-count message without downloads.");
    const seatsPage = (await officePage(`/office/rates/quotes/${autoOther}`, managerCookie)).html.replace(/<!-- -->/g, "");
    if (!/Seats in each vehicle<\/dt><dd>2<\/dd>/.test(seatsPage)) throw new Error("The Quote tab does not show the Other vehicle's 2 seats.");
    const typedCount = await olderOther(2);
    if ((await getDoc(typedCount)).status !== 200) throw new Error("An older Other quote with a typed count did not build.");

    // 5. A quote saved before T-61: its nights have no typed mark, and before T-49 tickets was null,
    // which means the tickets were in. It still builds, priced like a quote with no typed night.
    const before = buildQuote(input({}), catalog);
    if (!before.ok) throw new Error(before.error);
    const [old] = await db
      .insert(quotes)
      .values({ code: newQuoteCode(), place: valley, startCity: "Islamabad", mode: "air", days: 5, adults: 2, children: 0, lapInfants: 0, seatInfants: 0, grade: "Deluxe", vehicle: "Prado", guide: false, meals: false, tickets: null, seasonPercent: 20, subtotal: before.subtotal, profit: before.profit, total: before.total })
      .returning({ id: quotes.id });
    made.push(old.id);
    await db.insert(quoteNights).values(before.nights.map((night) => ({ quoteId: old.id, night: night.night, rate: night.rate, hotelName: night.hotelName })));
    await db.insert(quoteDays).values(before.days.map((row) => ({ quoteId: old.id, day: row.day, vehicle: row.vehicle, rent: row.rent, fuel: row.fuel, toll: row.toll })));
    const oldNights = await db.select().from(quoteNights).where(eq(quoteNights.quoteId, old.id));
    if (oldNights.some((night) => night.typed)) throw new Error("A night saved without the typed mark is typed.");
    const oldDoc = await expectPrice(old.id, input({}), airPlaces, 2, "The package of an older quote");
    if (!oldDoc.includes("Air tickets both sides")) throw new Error("An older quote with no tickets value lost its air tickets.");
    const page = await officePage(`/office/rates/quotes/${old.id}?tab=package`, managerCookie);
    if (page.status !== 200 || !page.html.replace(/<!-- -->/g, "").includes(`5 Days ${valley} By Air from Islamabad (Couple)`)) throw new Error("An older quote's Package tab did not open with its title.");

    // 6. Options in the document. A 6-day trip has 4 middle days. With the swap, Basho Valley takes
    // Deosai's place; without it Basho never shows. With Relaxed pace on 7 days, 5 middle days give 4
    // sightseeing days and a rest day after the third, at the overnight place of the day before.
    const six = await saveQuote({ days: "6" });
    await savePackage(six, {});
    const plainSix = (await getDoc(six)).text;
    if (!plainSix.includes(">Deosai Plains<") || plainSix.includes("Basho Valley")) throw new Error("Without the swap the package should show Deosai and not Basho.");
    await savePackage(six, {}, [swap.id]);
    const swapped = (await getDoc(six)).text;
    if (!swapped.includes(">Basho Valley<") || swapped.includes("Deosai Plains")) throw new Error("With the swap Basho should take Deosai's place.");
    const order = ["Fly to Skardu", "Manthokha and Khaplu", "Machlu to Skardu", "Shigar Valley", "Basho Valley", "Departure Day"].map((title) => swapped.indexOf(`>${title}<`));
    if (order.some((at, index) => at < 0 || (index > 0 && at < order[index - 1]))) throw new Error("The swapped package days are out of order.");
    const seven = await saveQuote({ days: "7" });
    await savePackage(seven, {}, [relaxed.id]);
    const relaxedDoc = (await getDoc(seven)).text;
    const titles = [...relaxedDoc.matchAll(/DAY \d\d<\/div>\s*<div style="font-weight:bold;margin-top:4px;">([^<]+)<\/div>/g)].map((match) => match[1]);
    const wantTitles = ["Fly to Skardu", "Manthokha and Khaplu", "Machlu to Skardu", "Shigar Valley", "Free day in Skardu", "Deosai Plains", "Departure Day"];
    if (JSON.stringify(titles) !== JSON.stringify(wantTitles)) throw new Error(`The relaxed package days are ${JSON.stringify(titles)}.`);
    if (!relaxedDoc.includes(FREE_DAY_TEXT) || !relaxedDoc.includes("6 nights’ accommodation — 5 in Skardu, 1 in Khaplu")) throw new Error("The rest day text or the nights are wrong.");
    await expectPrice(seven, input({ days: 7 }), [valley, khaplu, valley, valley, valley, valley], 2, "The relaxed package");
  } finally {
    if (made.length > 0) await db.delete(quotes).where(inArray(quotes.id, made));
    if (optionIds.length > 0) await db.delete(packageOptions).where(inArray(packageOptions.id, optionIds));
    await db.delete(dayPlans).where(eq(dayPlans.place, valley));
    await db.delete(vehicleRates).where(eq(vehicleRates.place, valley));
    await db.delete(hotelRates).where(inArray(hotelRates.place, [valley, khaplu]));
  }
}

async function assertQuoteScreenV2(editorCookie: string, managerCookie: string) {
  const office = (extra: Record<string, unknown>) => quoteReply({ seasonPercent: 20, ...extra }, managerCookie);
  const guest = (extra: Record<string, unknown>) => quoteReply(extra, "");
  const line = (reply: QuoteReply, label: string) => reply.lines?.find((row) => row.label === label);
  const air = { mode: "air", vehicle: "Prado", days: 4 };

  // Each line has a working, and its numbers add up to the amount.
  const cases: [string, Record<string, unknown>][] = [
    ["Skardu", {}],
    ["Lahore road, 6 days, guide, dinner, lunch", { startCity: "Lahore", days: 6, guide: true, meals: true, lunch: true }],
    ["5 adults, typed rooms and vehicles", { adults: 5, roomCount: 2, vehicleCount: 2 }],
    ["a night edit, a cleared day, and a jeep day", { days: 6, nightEdits: [{ night: 2, rate: 30000 }], dayEdits: [{ day: 3, jeep: true, rent: 20000, fuel: 1000 }] }],
    ["Karachi air with a child and two infants", { ...air, startCity: "Karachi", children: 1, lapInfants: 1, seatInfants: 1, meals: true }],
    ["Lahore air with the tickets off", { ...air, startCity: "Lahore", tickets: false }],
    ["Kalash with jeeps and a paid extra", { place: "Kalash Valley & Chitral", days: 6, adults: 7, paidExtras: [{ name: "T49 permit", amount: 3500 }] }],
  ];
  for (const [name, extra] of cases) {
    const reply = await office(extra);
    if (!reply.ok || !reply.lines?.length) throw new Error(`The T-49 quote "${name}" was not priced: ${reply.error ?? ""}`);
    for (const row of reply.lines) {
      if (!row.working) throw new Error(`The ${row.label} line of "${name}" has no working.`);
      const value = workingValue(row.working);
      if (value !== row.amount) throw new Error(`The ${row.label} working of "${name}" reads ${value}, not ${row.amount}: ${row.working}`);
    }
  }

  // An air quote with the tickets off has no ticket line and keeps the welcome pack, entry, infant
  // extra, and sticker. On by default.
  const withTickets = await office({ ...air, lapInfants: 1 });
  const noTickets = await office({ ...air, lapInfants: 1, tickets: false });
  if (!line(withTickets, "Air tickets") || line(noTickets, "Air tickets")) throw new Error("Turning the tickets off did not remove the ticket line.");
  for (const label of ["Welcome pack", "Entry", "Infant extra", "Sticker"]) {
    if (line(noTickets, label)?.amount !== line(withTickets, label)?.amount) throw new Error(`With the tickets off, the ${label} line changed.`);
  }
  if ((noTickets.subtotal ?? 0) !== (withTickets.subtotal ?? 0) - (line(withTickets, "Air tickets")?.amount ?? 0)) throw new Error("With the tickets off, more than the ticket line changed.");

  // Typing 3 rooms for 2 adults prices 3 rooms. Leaving the count out goes back to 1.
  const auto = await office({});
  const autoHotel = line(auto, "Hotel");
  const threeRooms = await office({ roomCount: 3 });
  const threeHotel = line(threeRooms, "Hotel");
  if (!autoHotel || !threeHotel || threeHotel.amount !== autoHotel.amount * 3 || !threeHotel.working.startsWith("3 rooms × ")) {
    throw new Error(`3 typed rooms priced the hotel at ${threeHotel?.amount ?? 0} (${threeHotel?.working ?? ""}).`);
  }
  const back = (await office({})) as QuoteReply & { rooms?: number; autoRooms?: number };
  if (back.rooms !== 1 || back.autoRooms !== 1 || line(back, "Hotel")?.amount !== autoHotel.amount) throw new Error("Back to auto counts did not return to 1 room.");

  // Typing 2 vehicles doubles the vehicle line.
  const twoVehicles = await office({ vehicleCount: 2 });
  if (line(twoVehicles, "Vehicle")?.amount !== (line(auto, "Vehicle")?.amount ?? 0) * 2) throw new Error("2 typed vehicles did not double the vehicle line.");
  for (const bad of ["0", "61", "abc", "1.5"]) {
    const refused = await fetch(`${siteBase()}/api/quote`, { method: "POST", headers: { "content-type": "application/json", cookie: managerCookie }, body: JSON.stringify({ ...SKARDU_QUOTE, vehicleCount: bad }) });
    if (refused.status !== 400) throw new Error(`A typed vehicle count of "${bad}" returned ${refused.status}, not 400.`);
  }

  // A guest who sends a vehicle count or tickets off gets the normal quote, with no lines or profit.
  const guestPlain = await guest({});
  const guestTyped = await guest({ vehicleCount: 2 });
  const guestAir = await guest({ ...air });
  const guestAirOff = await guest({ ...air, tickets: false });
  if (guestTyped.total !== guestPlain.total || guestAirOff.total !== guestAir.total) throw new Error("A guest changed the quote with a vehicle count or tickets off.");
  if (guestTyped.lines !== undefined || guestAirOff.lines !== undefined || guestAirOff.profit !== undefined) throw new Error("A guest quote showed the lines or the profit.");

  // A night-two edit still changes only that night and the average.
  const night = await office({ nightEdits: [{ night: 2, rate: 20000 }] });
  if (night.nights?.[1]?.rate !== 20000 || night.nights.some((row, index) => index !== 1 && row.rate !== auto.nights?.[index]?.rate)) throw new Error("A night-two edit changed another night.");
  if (night.averageNightly !== ((auto.averageNightly ?? 0) * 4 - (auto.nights?.[1]?.rate ?? 0) + 20000) / 4) throw new Error("A night-two edit did not move the average.");

  // A saved quote keeps the typed counts and the tickets, and rebuilt from the saved row it prices
  // the same. Without typed counts the columns are empty and the tickets are on.
  const [before] = await db.select({ id: max(quotes.id) }).from(quotes);
  const saveForm = (values: Record<string, string | number>) =>
    formOf({ kind: "quote", place: "Skardu Valley", startCity: "Islamabad", mode: "air", days: 4, adults: 2, grade: "Deluxe", vehicle: "Prado", seasonPercent: 20, ...values });
  try {
    const editorSave = await officePost("/api/office/rates", saveForm({ roomCount: 3, vehicleCount: 2, tickets: "off" }), editorCookie);
    if (editorSave.status !== 403) throw new Error(`An Editor's quote save returned ${editorSave.status}.`);
    const typedSave = await officePost("/api/office/rates", saveForm({ roomCount: 3, vehicleCount: 2, tickets: "off" }), managerCookie);
    const plainSave = await officePost("/api/office/rates", saveForm({}), managerCookie);
    const badSave = await officePost("/api/office/rates", saveForm({ roomCount: "abc" }), managerCookie);
    if (typedSave.status !== 200 || plainSave.status !== 200 || badSave.status !== 400) throw new Error(`The quote saves returned ${typedSave.status}, ${plainSave.status}, and ${badSave.status}.`);
    const saved = await db.select().from(quotes).where(gt(quotes.id, before?.id ?? 0)).orderBy(quotes.id);
    const [typed, plain] = saved;
    if (saved.length !== 2 || !typed || !plain) throw new Error(`The quote saves stored ${saved.length} quotes, not 2.`);
    if (typed.roomCount !== 3 || typed.vehicleCount !== 2 || typed.tickets !== false) throw new Error(`A saved quote kept rooms ${typed.roomCount}, vehicles ${typed.vehicleCount}, tickets ${typed.tickets}.`);
    if (plain.roomCount !== null || plain.vehicleCount !== null || plain.tickets !== true) throw new Error("A saved quote without typed counts did not keep empty counts and the tickets on.");
    const catalog = await loadCatalog();
    for (const row of saved) {
      const rebuilt = buildQuote(
        {
          place: row.place,
          startCity: row.startCity,
          mode: row.mode === "air" ? "air" : "road",
          days: row.days,
          adults: row.adults,
          children: row.children,
          lapInfants: row.lapInfants,
          seatInfants: row.seatInfants,
          grade: row.grade,
          vehicle: row.vehicle,
          guide: row.guide,
          meals: row.meals,
          lunch: row.lunch,
          tickets: row.tickets !== false,
          roomCount: row.roomCount ?? undefined,
          vehicleCount: row.vehicleCount ?? undefined,
          seasonPercent: row.seasonPercent,
        },
        catalog,
      );
      if (!rebuilt.ok || rebuilt.total !== row.total) throw new Error(`Saved quote ${row.id} rebuilt to ${rebuilt.ok ? rebuilt.total : rebuilt.error}, not ${row.total}.`);
    }
  } finally {
    const made = await db.select({ id: quotes.id }).from(quotes).where(gt(quotes.id, before?.id ?? 0));
    for (const { id } of made) {
      await db.delete(quoteNights).where(eq(quoteNights.quoteId, id));
      await db.delete(quoteDays).where(eq(quoteDays.quoteId, id));
      await db.delete(quoteExtras).where(eq(quoteExtras.quoteId, id));
      await db.delete(quotes).where(eq(quotes.id, id));
    }
  }

  // The Skardu test is still 140,400.
  if (auto.subtotal !== 117000 || auto.total !== 140400) throw new Error(`The Skardu quote is ${auto.total}, not 140,400.`);
}

// T-37h (BR-31, BR-32, BR-38, BR-39, BR-41, BR-42, BR-50, BR-84, design section 5): With hotel, No
// hotel, and Hotel only, Change per night, and the saved choice. The checks add their own rate rows,
// at places named in letters only, and remove them and the quotes they save afterwards.
async function assertHotelChoices(editorCookie: string, managerCookie: string) {
  const tag = lettersOf(Date.now());
  const valley = `Tchoice Valley ${tag}`;
  const airOnly = `Tchoice Airstay ${tag}`;
  const lahoreOnly = `Tchoice Lahorestay ${tag}`;
  const grades = ["Deluxe", "Executive", "Luxury", "Ultra Luxury"] as const;
  const twin = { Deluxe: 10_000, Executive: 20_000, Luxury: 40_000, "Ultra Luxury": 60_000 };
  const jeepLabel = `Tchoice jeeps ${tag}`;
  const send = async (body: Record<string, unknown>, cookie: string) => {
    const response = await fetch(`${siteBase()}/api/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as QuoteReply & { hotelChoice?: string; rooms?: number; vehicleCount?: number; hotelName?: string; totals?: Record<string, { total?: number; error?: string }> } };
  };
  const base = { place: valley, startCity: "Islamabad", mode: "road", days: 5, adults: 2, children: 0, lapInfants: 0, seatInfants: 0, grade: "Deluxe", vehicle: "Prado", guide: false, meals: false, seasonPercent: 20 };
  const office = async (extra: Record<string, unknown>) => {
    const reply = await send({ ...base, ...extra }, managerCookie);
    if (reply.status !== 200 || !reply.body.ok) throw new Error(`The T-37h quote ${JSON.stringify(extra)} was refused: ${reply.body.error ?? reply.status}`);
    for (const row of reply.body.lines ?? []) {
      const value = workingValue(row.working);
      if (value !== row.amount) throw new Error(`The ${row.label} working of ${JSON.stringify(extra)} reads ${value}, not ${row.amount}: ${row.working}`);
    }
    return reply.body;
  };
  const refused = async (extra: Record<string, unknown>, what: string, cookie = managerCookie) => {
    const reply = await send({ ...base, ...extra }, cookie);
    if (reply.status !== 400 || reply.body.ok !== false || !reply.body.error) throw new Error(`${what} returned ${reply.status}, not 400.`);
    return reply.body.error;
  };
  const labels = (reply: QuoteReply) => (reply.lines ?? []).map((row) => row.label);
  const amount = (reply: QuoteReply, label: string) => reply.lines?.find((row) => row.label === label)?.amount ?? 0;
  const [before] = await db.select({ id: max(quotes.id) }).from(quotes);
  try {
    await db.insert(hotelRates).values([
      ...grades.flatMap((grade) => ["Islamabad", "Lahore", "Air"].map((startCity) => ({ place: valley, startCity, grade, twin: twin[grade] + (startCity === "Air" ? 1_000 : 0), triple: twin[grade] + 3_000, hotelName: `${grade} ${startCity} Valley` }))),
      ...grades.map((grade) => ({ place: airOnly, startCity: "Air", grade, twin: twin[grade] + 500, triple: twin[grade] + 4_000, hotelName: `${grade} Air Airstay` })),
      ...grades.map((grade) => ({ place: lahoreOnly, startCity: "Lahore", grade, twin: twin[grade], triple: twin[grade] + 3_000, hotelName: `${grade} Lahore Lahorestay` })),
    ]);
    await db.insert(vehicleRates).values([
      { place: valley, startCity: "Islamabad", mode: "road", vehicle: "Prado", rent: 9_000, fuel: 12_000, toll: 3_000, seats: 5 },
      { place: valley, startCity: "Lahore", mode: "road", vehicle: "Prado", rent: 11_000, fuel: 14_000, toll: 4_000, seats: 5 },
      { place: valley, startCity: "Air", mode: "air", vehicle: "Prado", rent: 7_000, fuel: 8_000, toll: 500, seats: 5 },
      { place: lahoreOnly, startCity: "Lahore", mode: "road", vehicle: "Prado", rent: 11_000, fuel: 14_000, toll: 4_000, seats: 5 },
    ]);
    await db.insert(jeepLines).values({ place: valley, mode: "both", label: jeepLabel, people: 4, amount: 6_000 });
    // Road day plans, so the With hotel quote builds its package.
    const plan = (part: "out_road" | "middle" | "back_road", position: number, title: string) => ({ place: valley, part, position, title, overnight: "Valley", pricePlace: null, sections: [{ label: "Morning", text: title }] });
    await db.insert(dayPlans).values([plan("out_road", 0, "Drive in"), plan("middle", 0, "Lake day"), plan("middle", 1, "Fort day"), plan("middle", 2, "Meadow day"), plan("back_road", 0, "Drive home")]);
    const catalog = await loadCatalog();
    const rules = catalog.rules;
    const deluxeMeal = catalog.meals.find((row) => row.grade === "Deluxe");
    if (!rules || !deluxeMeal) throw new Error("The T-37h checks need the pricing rules and the Deluxe meal rate.");
    const lahore = catalog.startCities.find((row) => row.name === "Lahore");
    if (!lahore || lahore.longRouteAfterDays === null) throw new Error("The T-37h checks need Lahore's long-route extra.");

    // 1. One road quote in each choice, by hand: 5 days, 2 adults, guide, dinner, and lunch, with the
    // place's jeeps (2 people need 1 jeep). With hotel has everything.
    const services = { guide: true, meals: true, lunch: true };
    const withHotel = await office({ hotelChoice: "with", ...services });
    const vehicle = (9_000 + 12_000) * 5 + 3_000;
    const hotel = 4 * 10_000;
    const guide = rules.guidePerDay * 5;
    const dinner = deluxeMeal.dinner * 2 * 4;
    const lunch = deluxeMeal.lunch * 2 * 5;
    const breakfast = rules.breakfastPerPerson * 2;
    const withWant = vehicle + hotel + guide + dinner + lunch + breakfast + 6_000;
    if (withHotel.subtotal !== withWant || withHotel.hotelChoice !== "with") throw new Error(`With hotel is ${withHotel.subtotal}, not ${withWant} by hand.`);
    // No hotel keeps the vehicle, the guide, and the jeeps, and drops the hotel, the meals, and the
    // breakfast.
    const noHotel = await office({ hotelChoice: "none", ...services });
    const noWant = vehicle + guide + 6_000;
    if (noHotel.subtotal !== noWant || JSON.stringify(labels(noHotel)) !== JSON.stringify(["Vehicle", "Guide", jeepLabel])) throw new Error(`No hotel is ${noHotel.subtotal} with ${labels(noHotel).join(", ")}, not ${noWant}.`);
    if ((noHotel.nights ?? []).length !== 0 || noHotel.rooms !== 0 || noHotel.hotelName !== "") throw new Error("No hotel kept nights, rooms, or a hotel name.");
    // Hotel only, 4 nights, is the Islamabad road row, Dinner for each night, and Lunch for the nights
    // plus one. No vehicle, guide, jeeps, or breakfast.
    const hotelOnly = await office({ hotelChoice: "only", nights: 4, ...services });
    // Hotel only has no trip, so a start city, travel mode, and vehicle that price nothing change
    // nothing. The other two choices cannot be priced from them, and staff see why.
    const noTrip = await office({ hotelChoice: "only", nights: 4, ...services, startCity: "Nowhere", mode: "air", vehicle: "Nothing" });
    if (noTrip.subtotal !== hotelOnly.subtotal || noTrip.totals?.with?.error !== "Choose a start city." || noTrip.totals?.only?.total !== hotelOnly.total) throw new Error(`Hotel only with no trip gave ${noTrip.subtotal} and ${JSON.stringify(noTrip.totals)}.`);
    const onlyWant = hotel + dinner + lunch;
    if (hotelOnly.subtotal !== onlyWant || JSON.stringify(labels(hotelOnly)) !== JSON.stringify(["Hotel", "Dinner", "Lunch"])) throw new Error(`Hotel only is ${hotelOnly.subtotal} with ${labels(hotelOnly).join(", ")}, not ${onlyWant}.`);
    if ((hotelOnly.days ?? []).length !== 0 || hotelOnly.vehicleCount !== 0 || hotelOnly.nights?.length !== 4) throw new Error("Hotel only kept days or a vehicle, or did not have 4 nights.");
    if (hotelOnly.hotelName !== "Deluxe Islamabad Valley") throw new Error(`Hotel only used the hotel "${hotelOnly.hotelName}", not the Islamabad row.`);
    // BR-50: staff see one total for each choice, the same as pricing each one alone.
    for (const reply of [withHotel, noHotel, hotelOnly]) {
      if (reply.totals?.with?.total !== withHotel.total || reply.totals?.none?.total !== noHotel.total || reply.totals?.only?.total !== hotelOnly.total) throw new Error(`The totals for each choice were ${JSON.stringify(reply.totals)}.`);
    }

    // 2. An air quote from Lahore with a lap infant. No hotel keeps the tickets, welcome pack, entry,
    // and infant extra and has no sticker (BR-41). Hotel only has none of them (BR-39).
    const air = { mode: "air", startCity: "Lahore", days: 4, lapInfants: 1 };
    const airWith = await office({ ...air, hotelChoice: "with" });
    const airNone = await office({ ...air, hotelChoice: "none" });
    const airOnlyReply = await office({ ...air, hotelChoice: "only", nights: 3 });
    for (const label of ["Air tickets", "Welcome pack", "Entry", "Infant extra", "Sticker"]) {
      if (!amount(airWith, label)) throw new Error(`The With hotel air quote has no ${label} line.`);
      if (label !== "Sticker" && amount(airNone, label) !== amount(airWith, label)) throw new Error(`The No hotel air quote changed the ${label} line.`);
    }
    if (labels(airNone).includes("Sticker") || labels(airNone).includes("Hotel")) throw new Error(`The No hotel air quote has ${labels(airNone).join(", ")}.`);
    if (JSON.stringify(labels(airOnlyReply)) !== JSON.stringify(["Hotel"])) throw new Error(`The Hotel only air quote has ${labels(airOnlyReply).join(", ")}.`);
    // Hotel only is the Islamabad road row even when the request says air: 3 nights × 10,000.
    if (airOnlyReply.subtotal !== 30_000) throw new Error(`The Hotel only air quote is ${airOnlyReply.subtotal}, not 30,000.`);

    // 3. Lahore road, 6 days: the long-route extra is on With hotel and No hotel, not on Hotel only
    // (BR-42). The arrival breakfast is on With hotel only (BR-38).
    const longRoute = { startCity: "Lahore", days: 6 };
    const extra = `${lahore.name} road extra`;
    const longWith = await office({ ...longRoute, hotelChoice: "with" });
    const longNone = await office({ ...longRoute, hotelChoice: "none" });
    const longOnly = await office({ ...longRoute, hotelChoice: "only", nights: 5 });
    const extraWant = lahore.longRoutePerVehicleDay * (6 - lahore.longRouteAfterDays);
    if (amount(longWith, extra) !== extraWant || amount(longNone, extra) !== extraWant || labels(longOnly).includes(extra)) throw new Error("The long-route extra is not on With hotel and No hotel only.");
    if (!labels(longWith).includes("Arrival breakfast") || labels(longNone).includes("Arrival breakfast") || labels(longOnly).includes("Arrival breakfast")) throw new Error("The arrival breakfast is not on With hotel only.");

    // 4. Hotel only drops the day edits and the paid extras. Its rooms come from the party: 2 adults
    // use 1 room, and 5 use 2, one at 3-share.
    const onlyEdits = await office({ hotelChoice: "only", nights: 2, dayEdits: [{ day: 1, cleared: true }], paidExtras: [{ name: "Tchoice permit", amount: 2_000 }] });
    if (onlyEdits.subtotal !== 20_000 || (onlyEdits.days ?? []).length !== 0) throw new Error(`Hotel only with day edits and an extra is ${onlyEdits.subtotal}, not 20,000.`);
    const onlyFive = await office({ hotelChoice: "only", nights: 2, adults: 5 });
    if (onlyFive.rooms !== 2 || onlyFive.subtotal !== 2 * (13_000 + 10_000)) throw new Error(`Hotel only for 5 adults is ${onlyFive.rooms} rooms and ${onlyFive.subtotal}.`);
    // A place with no Islamabad road row uses its Air row. A place with neither is not offered.
    const airStay = await office({ hotelChoice: "only", nights: 2, place: airOnly });
    if (airStay.subtotal !== 2 * 10_500 || airStay.hotelName !== "Deluxe Air Airstay") throw new Error(`Hotel only at a place with an Air row only is ${airStay.subtotal} at "${airStay.hotelName}".`);
    await refused({ hotelChoice: "only", nights: 2, place: lahoreOnly }, "Hotel only at a place with a Lahore row only");
    const offered = quoteOptions(catalog.hotels, catalog.vehicles, catalog.startCities);
    if (!offered.hotelOnly.includes(valley) || !offered.hotelOnly.includes(airOnly) || offered.hotelOnly.includes(lahoreOnly)) throw new Error("The Hotel only places are not the ones with an Islamabad road or an Air row.");

    // 5. Refused with 400: a package with neither a hotel nor other services. Hotel only with 0 nights,
    // and No hotel with no line above 0. A bad choice, and bad nights, too.
    const zeroNights = await refused({ hotelChoice: "only", nights: 0 }, "Hotel only with 0 nights");
    if (!zeroNights.includes("at least one night")) throw new Error(`Hotel only with 0 nights said "${zeroNights}".`);
    for (const nights of ["", "-1", "1.5", "60", "abc"]) await refused({ hotelChoice: "only", nights }, `Hotel only with nights "${nights}"`);
    await refused({ hotelChoice: "both" }, "The hotel choice both");
    const cleared = [1, 2].map((day) => ({ day, cleared: true }));
    const empty = await refused({ hotelChoice: "none", days: 2, place: lahoreOnly, startCity: "Lahore", dayEdits: cleared }, "No hotel with every day cleared and nothing else");
    if (!empty.includes("No hotel needs")) throw new Error(`No hotel with nothing priced said "${empty}".`);
    // Any line above 0 counts: the guide alone, or the jeeps alone.
    const guideOnly = await office({ hotelChoice: "none", days: 2, place: lahoreOnly, startCity: "Lahore", dayEdits: cleared, guide: true });
    if (guideOnly.subtotal !== rules.guidePerDay * 2) throw new Error(`No hotel with the guide alone is ${guideOnly.subtotal}.`);
    const jeepsOnly = await office({ hotelChoice: "none", days: 2, dayEdits: cleared });
    if (jeepsOnly.subtotal !== 6_000) throw new Error(`No hotel with the jeeps alone is ${jeepsOnly.subtotal}.`);
    // A one-day With hotel trip, with no night, is allowed, as today.
    const oneDay = await office({ hotelChoice: "with", days: 1 });
    if ((oneDay.nights ?? []).length !== 0 || amount(oneDay, "Hotel") !== 0) throw new Error("A one-day With hotel trip had a hotel night.");

    // 6. Change per night (BR-46, BR-84): a picked grade uses that grade's row, a typed rate is for
    // every room, and the other nights stay. 5 adults use 2 rooms, one at 3-share.
    const perNight = await office({ hotelChoice: "with", adults: 5, nightEdits: [{ night: 2, grade: "Luxury", hotelName: "Tchoice Lux" }, { night: 3, rate: 15_000 }] });
    const plainNight = 13_000 + 10_000;
    const luxuryNight = 43_000 + 40_000;
    if (amount(perNight, "Hotel") !== plainNight * 2 + luxuryNight + 15_000 * 2) throw new Error(`Change per night priced the hotel at ${amount(perNight, "Hotel")}.`);
    if (perNight.nights?.[1]?.rate !== Math.round(luxuryNight / 2) || perNight.nights?.[2]?.rate !== 15_000 || perNight.nights?.[0]?.rate !== Math.round(plainNight / 2)) throw new Error(`Change per night gave the nights ${JSON.stringify(perNight.nights)}.`);
    const hotelWorking = perNight.lines?.find((row) => row.label === "Hotel")?.working ?? "";
    if (!hotelWorking.includes("on night 2, Luxury") || !hotelWorking.includes("2 rooms × 15,000 on night 3")) throw new Error(`The Change per night working is "${hotelWorking}".`);
    await refused({ nightEdits: [{ night: 2, grade: "Premier" }] }, "A night at Premier");
    await refused({ nightEdits: [{ night: 2 }] }, "A night with no grade and no rate");
    await refused({ nightEdits: [{ night: 2, rate: 5_000 }, { night: 2, grade: "Luxury" }] }, "A night changed twice");
    await refused({ nightEdits: [{ night: 2, rate: "-5" }] }, "A negative night rate");
    // A grade with no rate row for that night is refused.
    const noLuxury = buildQuote({ ...input37h(valley), nightEdits: [{ night: 1, grade: "Luxury" }] }, { ...catalog, hotels: catalog.hotels.filter((row) => !(row.place === valley && row.grade === "Luxury")) });
    if (noLuxury.ok || !noLuxury.error.includes("No Luxury hotel rate")) throw new Error("A night picked at a grade with no rate row was priced.");
    // The night changes are With hotel only, so No hotel and Hotel only ignore them.
    const onlyWithEdits = await office({ hotelChoice: "only", nights: 4, nightEdits: [{ night: 2, rate: 99_000 }] });
    if (onlyWithEdits.subtotal !== hotel) throw new Error("Hotel only used a night change.");

    // 7. A guest gets one total for each choice, with no lines, no profit, and no totals, and the same
    // total staff see at the saved margin. A guest's night changes are ignored.
    const guestBase = { ...base, seasonPercent: undefined };
    for (const [choice, extraFields] of [["with", {}], ["none", {}], ["only", { nights: 4 }]] as const) {
      const staff = await send({ ...guestBase, hotelChoice: choice, ...extraFields }, managerCookie);
      const guest = await send({ ...guestBase, hotelChoice: choice, ...extraFields, nightEdits: [{ night: 1, rate: 99_000 }] }, "");
      const keys = Object.keys(guest.body).sort().join(",");
      if (guest.status !== 200 || guest.body.total !== staff.body.total || keys !== "hotelName,ok,total,vehicleCount") throw new Error(`The guest ${choice} quote was ${guest.status} with ${keys} and ${guest.body.total}, not ${staff.body.total}.`);
    }
    const guestZero = await send({ ...guestBase, hotelChoice: "only", nights: 0 }, "");
    if (guestZero.status !== 400) throw new Error(`A guest Hotel only quote with 0 nights returned ${guestZero.status}.`);

    // 8. The Skardu test is still 140,400 with With hotel, sent or left out.
    for (const extraFields of [{}, { hotelChoice: "with" }]) {
      const skardu = await send({ ...SKARDU_QUOTE, ...extraFields }, managerCookie);
      if (skardu.body.subtotal !== 117_000 || skardu.body.total !== 140_400) throw new Error(`The Skardu quote with ${JSON.stringify(extraFields)} is ${skardu.body.total}.`);
    }

    // 9. Saving keeps the choice. Hotel only keeps its days as the nights plus one and no trip. No
    // hotel keeps no meals or rooms. A picked or typed night is marked. An Editor is refused.
    const { guide: unusedGuide, meals: unusedMeals, ...formBase } = base;
    if (unusedGuide || unusedMeals) throw new Error("The T-37h base quote has services on.");
    const form = (values: Record<string, string | number>) => formOf({ kind: "quote", ...formBase, ...values });
    const withNights = form({ hotelChoice: "with", adults: 3 });
    for (const [night, grade, rate, name] of [["2", "Executive", "", "Tchoice Exec"], ["3", "", "12345", "Tchoice Typed"]]) {
      withNights.append("nightNumber", night);
      withNights.append("nightGrade", grade);
      withNights.append("nightRate", rate);
      withNights.append("nightHotel", name);
    }
    const editorSave = await officePost("/api/office/rates", form({ hotelChoice: "none" }), editorCookie);
    if (editorSave.status !== 403) throw new Error(`An Editor's No hotel save returned ${editorSave.status}.`);
    const saves = [
      await officePost("/api/office/rates", withNights, managerCookie),
      await officePost("/api/office/rates", form({ hotelChoice: "none", meals: "on", lunch: "on", roomCount: 2, guide: "on" }), managerCookie),
      await officePost("/api/office/rates", form({ hotelChoice: "only", nights: 3, meals: "on", guide: "on", vehicleCount: 2, extraName: "Tchoice permit", extraAmount: 500 }), managerCookie),
    ];
    const ids = saves.map((saved) => Number(saved.body.href?.split("/").at(-1)));
    if (saves.some((saved) => saved.status !== 200) || ids.some((id) => !id)) throw new Error(`The T-37h saves returned ${saves.map((saved) => `${saved.status} ${saved.body.error ?? ""}`).join(", ")}.`);
    for (const [values, what] of [[{ hotelChoice: "only", nights: 0 }, "Hotel only with 0 nights"], [{ hotelChoice: "only", nights: "" }, "Hotel only with no nights"], [{ hotelChoice: "both" }, "The choice both"]] as const) {
      const bad = await officePost("/api/office/rates", form(values), managerCookie);
      if (bad.status !== 400) throw new Error(`Saving ${what} returned ${bad.status}.`);
    }
    const badNight = form({});
    for (const [field, value] of [["nightNumber", "2"], ["nightGrade", "Premier"], ["nightRate", ""], ["nightHotel", ""]]) badNight.append(field, value);
    if ((await officePost("/api/office/rates", badNight, managerCookie)).status !== 400) throw new Error("Saving a night at Premier was not refused.");
    const [savedWith, savedNone, savedOnly] = await Promise.all(ids.map(async (id) => (await db.select().from(quotes).where(eq(quotes.id, id)))[0]));
    if (savedWith.hotelChoice !== "with" || savedNone.hotelChoice !== "none" || savedOnly.hotelChoice !== "only") throw new Error("A saved quote did not keep its hotel choice.");
    const withRows = await db.select().from(quoteNights).where(eq(quoteNights.quoteId, savedWith.id)).orderBy(quoteNights.night);
    if (withRows.map((row) => row.typed).join(",") !== "false,true,true,false") throw new Error(`The saved nights are marked ${withRows.map((row) => row.typed).join(",")}.`);
    if (withRows[1].hotelName !== "Tchoice Exec" || withRows[2].rate !== 12_345 || withRows[2].hotelName !== "Tchoice Typed") throw new Error("The changed nights were not saved with their rates and hotels.");
    if (savedNone.meals || savedNone.lunch || savedNone.roomCount !== null || !savedNone.guide) throw new Error("A saved No hotel quote kept meals or rooms, or lost the guide.");
    if ((await db.select().from(quoteNights).where(eq(quoteNights.quoteId, savedNone.id))).length !== 0) throw new Error("A saved No hotel quote has nights.");
    if (savedOnly.days !== 4 || savedOnly.startCity !== "" || savedOnly.vehicle !== "" || savedOnly.guide || savedOnly.vehicleCount !== null || !savedOnly.meals) throw new Error(`A saved Hotel only quote kept days ${savedOnly.days}, start city "${savedOnly.startCity}", vehicle "${savedOnly.vehicle}".`);
    if ((await db.select().from(quoteDays).where(eq(quoteDays.quoteId, savedOnly.id))).length !== 0 || (await db.select().from(quoteExtras).where(eq(quoteExtras.quoteId, savedOnly.id))).length !== 0) throw new Error("A saved Hotel only quote has days or extras.");
    if ((await db.select().from(quoteNights).where(eq(quoteNights.quoteId, savedOnly.id))).length !== 3) throw new Error("A saved Hotel only quote does not have 3 nights.");
    const [activityRow] = await db.select().from(activity).where(and(eq(activity.kind, "quote"), eq(activity.recordId, String(savedOnly.id))));
    if (!activityRow?.text.includes("Hotel only")) throw new Error(`The Hotel only save activity says "${activityRow?.text ?? ""}".`);

    // 10. Only a With hotel quote builds a package. The other two say why, and their package save is
    // refused. The saved quote page shows the choice.
    const document = await fetch(`${siteBase()}/api/office/quotes/${savedWith.id}/package`, { headers: { cookie: managerCookie } });
    const documentText = await document.text();
    if (document.status !== 200) throw new Error(`The With hotel package returned ${document.status}: ${documentText.replace(/<[^>]+>/g, " ").trim().slice(0, 200)}`);
    // The picked night keeps its saved rate on the quote's own grade, as a typed night does (BR-112).
    const packageInput = { ...input37h(valley), adults: 3, nightEdits: withRows.filter((row) => row.typed).map((row) => ({ night: row.night, rate: row.rate })) };
    const packageQuote = buildQuote(packageInput, await loadCatalog());
    const shownPrice = packageQuote.ok ? packagePrice(packageQuote.total, 3).total.toLocaleString("en-US") : "";
    if (!packageQuote.ok || !documentText.includes(`>${shownPrice}</div>`)) throw new Error(`The With hotel package does not show ${shownPrice}.`);
    for (const row of [savedNone, savedOnly]) {
      const refusedDocument = await fetch(`${siteBase()}/api/office/quotes/${row.id}/package`, { headers: { cookie: managerCookie } });
      const text = await refusedDocument.text();
      if (refusedDocument.status !== 400 || !text.includes("Packages are for quotes with a hotel and transport.")) throw new Error(`The ${row.hotelChoice} package returned ${refusedDocument.status}.`);
      const save = await officePost(`/api/office/quotes/${row.id}/package`, formOf({ title: "Tchoice" }), managerCookie);
      if (save.status !== 400) throw new Error(`Saving the ${row.hotelChoice} package returned ${save.status}.`);
      const desk = (await officeGet(`/api/office/quotes/${row.id}`, managerCookie)).body as { quote?: { hotelChoice?: string } };
      if (desk.quote?.hotelChoice !== row.hotelChoice) throw new Error(`The saved ${row.hotelChoice} quote read back as ${desk.quote?.hotelChoice}.`);
      const page = await (await fetch(`${siteBase()}/office/rates/quotes/${row.id}?tab=package`, { headers: { cookie: managerCookie } })).text();
      if (!page.includes("Packages are for quotes with a hotel and transport.")) throw new Error(`The ${row.hotelChoice} Package tab does not say why there is no package.`);
    }
    if ((await db.select().from(quotePackages).where(inArray(quotePackages.quoteId, [savedNone.id, savedOnly.id]))).length !== 0) throw new Error("A package was saved for a quote with no hotel.");
    const summary = await (await fetch(`${siteBase()}/office/rates/quotes/${savedOnly.id}`, { headers: { cookie: managerCookie } })).text();
    if (!summary.includes("Hotel only") || !summary.includes("<dt>Nights</dt><dd>3</dd>") || summary.includes("<dt>Start city</dt>")) throw new Error("The saved Hotel only quote page does not show its choice and nights.");
  } finally {
    const made = await db.select({ id: quotes.id }).from(quotes).where(gt(quotes.id, before?.id ?? 0));
    for (const { id } of made) {
      await db.delete(quotePackages).where(eq(quotePackages.quoteId, id));
      await db.delete(quoteNights).where(eq(quoteNights.quoteId, id));
      await db.delete(quoteDays).where(eq(quoteDays.quoteId, id));
      await db.delete(quoteExtras).where(eq(quoteExtras.quoteId, id));
      await db.delete(quotes).where(eq(quotes.id, id));
    }
    await db.delete(jeepLines).where(eq(jeepLines.label, jeepLabel));
    await db.delete(dayPlans).where(eq(dayPlans.place, valley));
    await db.delete(vehicleRates).where(inArray(vehicleRates.place, [valley, airOnly, lahoreOnly]));
    await db.delete(hotelRates).where(inArray(hotelRates.place, [valley, airOnly, lahoreOnly]));
  }
}

// A plain With hotel road quote at a place, for the buildQuote checks.
function input37h(place: string): QuoteInput {
  return { place, startCity: "Islamabad", mode: "road", days: 5, adults: 2, children: 0, lapInfants: 0, seatInfants: 0, grade: "Deluxe", vehicle: "Prado", guide: false, meals: false, seasonPercent: 20 };
}

// T-62 (BR-117 to BR-119): each person sets, changes, and clears only their own name, and the office
// shows it in the account menu, the Users list, and "Saved by", with the email when it is cleared.
async function assertProfileSettings(editorCookie: string, managerCookie: string, ownerCookie: string) {
  const people = [["Owner", ownerCookie], ["Manager", managerCookie], ["Editor", editorCookie]] as const;
  const sessionOf = async (cookie: string) => (await (await fetch(`${siteBase()}/api/office/session`, { headers: { cookie } })).json()) as { id: number; email: string; name?: string | null };
  const sessions = await Promise.all(people.map(([, cookie]) => sessionOf(cookie)));
  const ids = sessions.map((session) => session.id);
  const before = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids));
  const nameOf = async (id: number) => (await db.select({ name: users.name }).from(users).where(eq(users.id, id)))[0]?.name ?? null;
  const save = (form: Record<string, string>, cookie: string) => officePost("/api/office/settings/profile", formOf(form), cookie);
  const stamp = Date.now();
  try {
    // The Settings page opens for every role, from the Settings item in the account menu.
    for (const [role, cookie] of people) {
      const page = await officePage("/office/settings", cookie);
      if (page.status !== 200 || !page.html.includes("Profile") || !page.html.includes("Appearance") || !page.html.includes("Density")) throw new Error(`The ${role} could not open the Settings page (${page.status}).`);
      if (!page.html.includes('href="/office/settings"')) throw new Error(`The ${role}'s account menu has no Settings item.`);
    }
    // No session: 401, and nothing changes.
    const signedOut = await officePost("/api/office/settings/profile", formOf({ name: "Nobody" }), "");
    if (signedOut.status !== 401) throw new Error(`A name save with no session returned ${signedOut.status}.`);
    for (const [index, [role, cookie]] of people.entries()) {
      const id = ids[index];
      const name = `T62 ${role} ${stamp}`;
      const activityBefore = await activityCount();
      // Set: the name is trimmed and saved, and one activity row is written.
      const set = await save({ name: `  ${name}  ` }, cookie);
      if (set.status !== 200 || (await nameOf(id)) !== name) throw new Error(`The ${role} could not set a name (${set.status}).`);
      if ((await activityCount()) - activityBefore !== 1) throw new Error(`The ${role}'s name save did not write one activity row.`);
      const [row] = await db.select().from(activity).where(and(eq(activity.kind, "profile"), eq(activity.userId, id))).orderBy(desc(activity.id)).limit(1);
      if (row?.text !== "Changed their name" || row.area !== "users" || row.recordId !== String(id)) throw new Error(`The ${role}'s name change activity row is wrong: ${JSON.stringify(row)}`);
      // The session reply carries the name, for the account menu.
      if ((await sessionOf(cookie)).name !== name) throw new Error(`The ${role}'s session does not carry the name.`);
      const dashboard = await officePage("/office", cookie);
      if (!dashboard.html.includes(name)) throw new Error(`The ${role}'s account menu does not show the name.`);
      // Change, with another login's id sent: still only the signed-in person's own name changes.
      const otherId = ids[(index + 1) % ids.length];
      const otherBefore = await nameOf(otherId);
      const changed = await save({ name: `${name} changed`, id: String(otherId), userId: String(otherId) }, cookie);
      if (changed.status !== 200 || (await nameOf(id)) !== `${name} changed` || (await nameOf(otherId)) !== otherBefore) throw new Error(`A ${role} name save with another login's id changed the wrong row.`);
      // 60 characters is allowed. 61 returns 400 and changes nothing.
      const sixty = "N".repeat(60);
      if ((await save({ name: sixty }, cookie)).status !== 200 || (await nameOf(id)) !== sixty) throw new Error(`The ${role} could not save a 60-character name.`);
      const tooLong = await save({ name: "N".repeat(61) }, cookie);
      if (tooLong.status !== 400 || tooLong.body.error !== "A name can be up to 60 characters." || (await nameOf(id)) !== sixty) throw new Error(`A 61-character name returned ${tooLong.status} or changed the name.`);
      // Clear: an empty name is no name, and the email shows again.
      const cleared = await save({ name: "   " }, cookie);
      if (cleared.status !== 200 || (await nameOf(id)) !== null || (await sessionOf(cookie)).name !== null) throw new Error(`The ${role} could not clear the name.`);
      await save({ name }, cookie);
    }
    // The Users list shows the names above the emails.
    const list = (await (await fetch(`${siteBase()}/api/office/users`, { headers: { cookie: ownerCookie } })).json()) as { users?: { id: number; name: string | null }[] };
    for (const [index, [role]] of people.entries()) {
      if (list.users?.find((user) => user.id === ids[index])?.name !== `T62 ${role} ${stamp}`) throw new Error(`The Users list does not show the ${role}'s name.`);
    }
    const usersPage = await officePage("/office/users", ownerCookie);
    if (!usersPage.html.includes(`T62 Manager ${stamp}`) || !usersPage.html.includes(sessions[1].email)) throw new Error("The Users page does not show the name with the email.");
    // "Saved by" shows the current name, with the email kept on the row and shown on hover.
    const feed = (await (await fetch(`${siteBase()}/api/office/activity?kind=profile`, { headers: { cookie: ownerCookie } })).json()) as { rows?: { userEmail: string; userName: string | null; recordId: string }[] };
    const editorRow = feed.rows?.find((row) => row.recordId === String(ids[2]));
    if (editorRow?.userName !== `T62 Editor ${stamp}` || editorRow.userEmail !== sessions[2].email) throw new Error(`"Saved by" does not show the Editor's current name: ${JSON.stringify(editorRow)}`);
    const ownerDashboard = await officePage("/office", ownerCookie);
    if (!ownerDashboard.html.includes(`title="${sessions[2].email}"`)) throw new Error("The activity feed does not keep the email on hover.");
    // The name change rows are for the Owner: a Manager and an Editor cannot read them.
    const managerFeed = await fetch(`${siteBase()}/api/office/activity?kind=profile`, { headers: { cookie: managerCookie } });
    const editorFeed = await fetch(`${siteBase()}/api/office/activity?kind=profile`, { headers: { cookie: editorCookie } });
    if (managerFeed.status !== 403 || editorFeed.status !== 403) throw new Error(`A Manager or an Editor read the name change rows (${managerFeed.status}, ${editorFeed.status}).`);
    // Cleared: "Saved by" falls back to the email.
    await save({ name: "" }, editorCookie);
    const after = (await (await fetch(`${siteBase()}/api/office/activity?kind=profile`, { headers: { cookie: ownerCookie } })).json()) as { rows?: { userName: string | null; recordId: string }[] };
    if (after.rows?.find((row) => row.recordId === String(ids[2]))?.userName !== null) throw new Error('"Saved by" did not fall back to the email for a cleared name.');
  } finally {
    for (const row of before) await db.update(users).set({ name: row.name }).where(eq(users.id, row.id));
  }
}

async function assertProfitMargin(editorCookie: string, managerCookie: string) {
  const [saved] = await db.select({ percent: seasons.percent }).from(seasons).limit(1);
  if (saved?.percent !== 20) throw new Error(`The profit margin starts at ${saved?.percent ?? "nothing"}, not 20.`);
  try {
    const editorSave = await officePost("/api/office/rates", marginForm("16"), editorCookie);
    if (editorSave.status !== 403) throw new Error(`An Editor margin save returned ${editorSave.status}.`);
    for (const refused of ["101", "12.5", "-1", ""]) {
      const result = await officePost("/api/office/rates", marginForm(refused), managerCookie);
      if (result.status !== 400 || result.body.ok) throw new Error(`The margin "${refused}" was not refused: ${result.status}.`);
    }
    const [unchanged] = await db.select({ percent: seasons.percent }).from(seasons).limit(1);
    if (unchanged?.percent !== 20) throw new Error("A refused margin changed the saved margin.");

    const atTwenty = await skarduQuote(managerCookie);
    if (atTwenty.subtotal !== 117000 || atTwenty.profit !== 23400 || atTwenty.total !== 140400) {
      throw new Error(`The Skardu quote at 20 percent was ${atTwenty.total}.`);
    }
    for (const [percent, profit] of [["16", 18720], ["30", 35100]] as const) {
      const result = await officePost("/api/office/rates", marginForm(percent), managerCookie);
      if (result.status !== 200 || !result.body.ok) throw new Error(`The margin ${percent} was not saved: ${result.body.error ?? result.status}.`);
      const quote = await skarduQuote(managerCookie);
      if (quote.seasonPercent !== Number(percent) || quote.subtotal !== 117000 || quote.profit !== profit || quote.total !== 117000 + profit) {
        throw new Error(`At ${percent} percent the Skardu quote was ${quote.subtotal} plus ${quote.profit}.`);
      }
      const guest = await skarduQuote("");
      if (guest.total !== 117000 + profit || guest.profit !== undefined) {
        throw new Error(`At ${percent} percent the guest total was ${guest.total}.`);
      }
    }
  } finally {
    await db.update(seasons).set({ percent: 20 });
  }
  const [back] = await db.select({ percent: seasons.percent }).from(seasons).limit(1);
  if (back?.percent !== 20) throw new Error("The profit margin was not put back to 20.");
}

async function mediaFiles() {
  const token = process.env.MEDIA_READ_WRITE_TOKEN;
  if (!token) throw new Error("The T-40 check needs MEDIA_READ_WRITE_TOKEN.");
  const names = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await list({ prefix: "media/", token, cursor });
    for (const blob of page.blobs) names.add(blob.pathname);
    cursor = page.cursor;
  } while (cursor);
  return names;
}

async function mediaFileExists(url: string) {
  try {
    await head(url, { token: process.env.MEDIA_READ_WRITE_TOKEN });
    return true;
  } catch {
    return false;
  }
}

function newTourForm(location: string, files: { photo?: File; pdf?: File }) {
  const form = new FormData();
  form.set("name", "T-40 check tour");
  form.set("location", location);
  form.set("region", "T-40 Valley");
  form.set("description", "T-40 check.");
  form.set("duration", "1");
  form.set("image", "");
  form.set("pdf", "");
  form.set("transport", "By Road");
  form.set("itinerary", "[]");
  form.set("galleryImageSet", "1");
  form.set("placeSet", "1");
  if (files.photo) form.set("photo", files.photo);
  if (files.pdf) form.set("pdfFile", files.pdf);
  return form;
}

// T-40: a refused save deletes the files it stored. An accepted save keeps them.
async function assertRefusedSaveCleanup(editorCookie: string) {
  const jpeg = () => new File([new Uint8Array(JPEG)], "t40.jpg", { type: "image/jpeg" });
  const before = await mediaFiles();
  const refusedSaves: [string, string, FormData][] = [
    ["a tour with no location", "/api/office/tours/create", newTourForm("", { photo: jpeg() })],
    ["a tour whose PDF is not a PDF", "/api/office/tours/create", newTourForm("T-40 Valley", { photo: jpeg(), pdf: new File([Buffer.from("hello")], "t40.pdf", { type: "application/pdf" }) })],
  ];
  const photoForm = new FormData();
  photoForm.set("alt", "");
  photoForm.set("category", "private");
  photoForm.set("photo", jpeg());
  refusedSaves.push(["a gallery photo with no description", "/api/office/photos", photoForm]);
  for (const [what, path, form] of refusedSaves) {
    const refused = await officePost(path, form, editorCookie);
    if (refused.status !== 400 || refused.body.ok) throw new Error(`Saving ${what} was not refused: ${refused.status}.`);
  }
  const after = await mediaFiles();
  const left = [...after].filter((name) => !before.has(name));
  if (left.length > 0) throw new Error(`A refused save left ${left.length} file(s) in the media store: ${left.join(", ")}`);

  const accepted = await officePost("/api/office/tours/create", newTourForm("T-40 Valley", { photo: jpeg() }), editorCookie);
  if (accepted.status !== 200 || !accepted.body.ok) throw new Error(`The accepted T-40 tour was refused: ${accepted.body.error ?? accepted.status}.`);
  const [tour] = await db.select().from(tours).where(eq(tours.name, "T-40 check tour")).limit(1);
  try {
    if (!tour || !tour.image.includes("/media/")) throw new Error("The accepted T-40 tour did not keep its photo.");
    if (!(await mediaFileExists(tour.image))) throw new Error("The accepted T-40 tour's photo is not in the media store.");
  } finally {
    if (tour) {
      const form = new FormData();
      form.set("id", tour.id);
      await officePost("/api/office/tours/delete", form, editorCookie);
      await db.delete(tours).where(eq(tours.id, tour.id));
    }
  }
}

function galleryForm(fields: Record<string, string>, photo?: File) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  if (photo) form.set("photo", photo);
  return form;
}

// T-42: a save deletes the old file only after the new record is written. Replacing a photo still
// removes the old office file, and a refused save leaves the current file in the record and the store.
async function assertOldFileRemovedAfterSave(editorCookie: string) {
  const jpeg = () => new File([new Uint8Array(JPEG)], "t42.jpg", { type: "image/jpeg" });
  const added = await officePost("/api/office/photos", galleryForm({ alt: "T-42 check photo", category: "private", src: "" }, jpeg()), editorCookie);
  if (added.status !== 200 || !added.body.ok) throw new Error(`The T-42 photo was not added: ${added.body.error ?? added.status}.`);
  const [photo] = await db.select().from(photos).where(eq(photos.alt, "T-42 check photo")).limit(1);
  if (!photo || !photo.src.includes("/media/")) throw new Error("The T-42 photo did not keep its upload.");
  try {
    const first = photo.src;
    const replaced = await officePost("/api/office/photos", galleryForm({ id: String(photo.id), alt: "T-42 check photo", category: "private", src: first }, jpeg()), editorCookie);
    if (replaced.status !== 200 || !replaced.body.ok) throw new Error(`Replacing the T-42 photo was refused: ${replaced.body.error ?? replaced.status}.`);
    const [afterReplace] = await db.select({ src: photos.src }).from(photos).where(eq(photos.id, photo.id)).limit(1);
    if (!afterReplace || afterReplace.src === first) throw new Error("Replacing the T-42 photo did not store the new file.");
    if (await mediaFileExists(first)) throw new Error("Replacing a photo left the old office file in the media store.");
    if (!(await mediaFileExists(afterReplace.src))) throw new Error("The replaced photo is not in the media store.");

    const refused = await officePost("/api/office/photos", galleryForm({ id: String(photo.id), alt: "", category: "private", src: afterReplace.src }, jpeg()), editorCookie);
    if (refused.status !== 400) throw new Error(`A T-42 save with no description returned ${refused.status}.`);
    const [afterRefused] = await db.select({ src: photos.src }).from(photos).where(eq(photos.id, photo.id)).limit(1);
    if (afterRefused?.src !== afterReplace.src) throw new Error("A refused save changed the photo the record points at.");
    if (!(await mediaFileExists(afterReplace.src))) throw new Error("A refused save removed the record's current file.");
  } finally {
    await officePost("/api/office/photos/delete", galleryForm({ id: String(photo.id) }), editorCookie);
    await db.delete(photos).where(eq(photos.id, photo.id));
  }
}

// T-43: a delete removes the record, then its office file, and leaves nothing in the media store.
async function assertDeleteRemovesRecordAndFile(editorCookie: string) {
  const jpeg = () => new File([new Uint8Array(JPEG)], "t43.jpg", { type: "image/jpeg" });
  const before = await mediaFiles();

  const added = await officePost("/api/office/photos", galleryForm({ alt: "T-43 check photo", category: "private", src: "" }, jpeg()), editorCookie);
  if (added.status !== 200 || !added.body.ok) throw new Error(`The T-43 photo was not added: ${added.body.error ?? added.status}.`);
  const [photo] = await db.select().from(photos).where(eq(photos.alt, "T-43 check photo")).limit(1);
  try {
    if (!photo || !(await mediaFileExists(photo.src))) throw new Error("The T-43 photo is not in the media store.");
    const photoDeleted = await officePost("/api/office/photos/delete", galleryForm({ id: String(photo.id) }), editorCookie);
    if (photoDeleted.status !== 200 || !photoDeleted.body.ok) throw new Error(`Deleting the T-43 photo was refused: ${photoDeleted.body.error ?? photoDeleted.status}.`);
    const [photoLeft] = await db.select({ id: photos.id }).from(photos).where(eq(photos.id, photo.id)).limit(1);
    if (photoLeft) throw new Error("Deleting a gallery photo left its record.");
    if (await mediaFileExists(photo.src)) throw new Error("Deleting a gallery photo left its office file.");
  } finally {
    await db.delete(photos).where(eq(photos.alt, "T-43 check photo"));
  }

  const tourAdded = await officePost("/api/office/tours/create", newTourForm("T-43 Valley", { photo: jpeg() }), editorCookie);
  if (tourAdded.status !== 200 || !tourAdded.body.ok) throw new Error(`The T-43 tour was not added: ${tourAdded.body.error ?? tourAdded.status}.`);
  const [tour] = await db.select().from(tours).where(eq(tours.location, "T-43 Valley")).limit(1);
  try {
    if (!tour || !(await mediaFileExists(tour.image))) throw new Error("The T-43 tour's photo is not in the media store.");
    const tourForm = new FormData();
    tourForm.set("id", tour.id);
    const tourDeleted = await officePost("/api/office/tours/delete", tourForm, editorCookie);
    if (tourDeleted.status !== 200 || !tourDeleted.body.ok) throw new Error(`Deleting the T-43 tour was refused: ${tourDeleted.body.error ?? tourDeleted.status}.`);
    const [tourLeft] = await db.select({ id: tours.id }).from(tours).where(eq(tours.id, tour.id)).limit(1);
    if (tourLeft) throw new Error("Deleting a tour left its record.");
    if (await mediaFileExists(tour.image)) throw new Error("Deleting a tour left its office photo.");
  } finally {
    if (tour) await db.delete(tours).where(eq(tours.id, tour.id));
  }

  const after = await mediaFiles();
  const left = [...after].filter((name) => !before.has(name));
  if (left.length > 0) throw new Error(`The T-43 deletes left ${left.length} file(s) in the media store.`);
}

type ActivityReplyRow = { id: number; at: string; userEmail: string; area: string; kind: string; recordId: string; text: string };

async function activityGet(query: string, cookie: string) {
  const response = await fetch(`${siteBase()}/api/office/activity${query}`, { headers: cookie ? { cookie } : {} });
  const body = (await response.json().catch(() => ({}))) as { ok?: boolean; rows?: ActivityReplyRow[] };
  return { status: response.status, rows: body.rows ?? [] };
}

async function activityCount() {
  const [row] = await db.select({ total: count() }).from(activity);
  return row?.total ?? 0;
}

async function officePage(pathname: string, cookie: string) {
  const response = await fetch(`${siteBase()}${pathname}`, { headers: { cookie }, redirect: "manual" });
  return { status: response.status, html: await response.text() };
}

// T-37k (BR-86): each office save writes one activity row, and a person reads only the rows for
// areas their role can open.
async function assertActivity(editorCookie: string, managerCookie: string, ownerCookie: string, request: { id: number; phone: string; message: string }) {
  const signedOut = await activityGet("", "");
  if (signedOut.status !== 401) throw new Error(`An activity read with no cookie returned ${signedOut.status}.`);

  // An Editor saves a tour, and the dashboard and the tour screen show who saved it and when.
  const [shipped] = await db.select({ image: tours.image }).from(tours).where(like(tours.image, "/images/%")).limit(1);
  if (!shipped) throw new Error("No tour has a shipped photo for the T-37k tour.");
  const addForm = newTourForm("T-37k Valley", {});
  addForm.set("name", "T-37k check tour");
  addForm.set("image", shipped.image);
  const added = await officePost("/api/office/tours/create", addForm, editorCookie);
  if (added.status !== 200 || !added.body.ok) throw new Error(`The T-37k tour was not added: ${added.body.error ?? added.status}.`);
  const [tour] = await db.select().from(tours).where(eq(tours.location, "T-37k Valley")).limit(1);
  try {
    if (!tour) throw new Error("The T-37k tour is not in the database.");
    const savedAt = Date.now();
    const saved = await officePost("/api/office/tours", tourForm(tour), editorCookie);
    if (saved.status !== 200 || !saved.body.ok) throw new Error(`The Editor could not save the T-37k tour: ${saved.body.error ?? saved.status}.`);
    const feed = await activityGet("?limit=20", editorCookie);
    const row = feed.rows.find((item) => item.kind === "tour" && item.recordId === tour.id && item.text === "Saved tour T-37k check tour");
    if (feed.status !== 200 || !row || row.userEmail !== EDITOR_EMAIL || row.area !== "content") {
      throw new Error("The Editor's tour save is not in the activity feed with the Editor's login.");
    }
    if (Math.abs(Date.parse(row.at) - savedAt) > 60_000) throw new Error("The tour save's activity time is not the time of the save.");
    const addedRow = feed.rows.find((item) => item.kind === "tour" && item.recordId === tour.id && item.text === "Added tour T-37k check tour");
    if (!addedRow || addedRow.id >= row.id) throw new Error("Adding the T-37k tour did not write its own activity row first.");
    const screen = await activityGet(`?kind=tour&record=${encodeURIComponent(tour.id)}`, editorCookie);
    if (screen.status !== 200 || screen.rows.length !== 1 || screen.rows[0].id !== row.id) {
      throw new Error("Saved by for the T-37k tour is not its newest save.");
    }
    const dashboard = await officePage("/office", editorCookie);
    if (dashboard.status !== 200 || !dashboard.html.includes("Saved tour T-37k check tour") || !dashboard.html.includes(EDITOR_EMAIL)) {
      throw new Error("The dashboard does not show the Editor's tour save.");
    }
    const tourScreen = await officePage(`/office/tours/${encodeURIComponent(tour.id)}`, editorCookie);
    if (tourScreen.status !== 200 || !tourScreen.html.includes(`by ${EDITOR_EMAIL}`) || !tourScreen.html.includes("Last saved")) {
      throw new Error("The tour screen does not show who saved the T-37k tour.");
    }
  } finally {
    if (tour) await db.delete(tours).where(eq(tours.id, tour.id));
  }

  // A Manager reads rate and request rows and no content rows. An Editor reads no rate rows.
  const [season] = await db.select({ percent: seasons.percent }).from(seasons).limit(1);
  const marginForm = new FormData();
  marginForm.set("kind", "season");
  marginForm.set("percent", String(season?.percent ?? 20));
  const marginSaved = await officePost("/api/office/rates", marginForm, managerCookie);
  if (marginSaved.status !== 200) throw new Error(`The Manager's margin save returned ${marginSaved.status}.`);
  const managerFeed = await activityGet("?limit=100", managerCookie);
  if (managerFeed.status !== 200 || managerFeed.rows.some((item) => item.area !== "rates" && item.area !== "requests")) {
    throw new Error("A Manager received activity rows outside rates and requests.");
  }
  if (!managerFeed.rows.some((item) => item.kind === "margin" && item.userEmail === MANAGER_EMAIL)) {
    throw new Error("The Manager's margin save is not in the Manager's activity feed.");
  }
  const requestText = `Moved request ${request.id} to In progress`;
  for (const cookie of [managerCookie, editorCookie]) {
    const requestRows = await activityGet(`?kind=request&record=${request.id}`, cookie);
    if (requestRows.status !== 200 || requestRows.rows[0]?.text !== requestText || requestRows.rows[0]?.userEmail !== MANAGER_EMAIL) {
      throw new Error("The request status change is not readable as a request row.");
    }
  }
  const managerTours = await activityGet("?kind=tour", managerCookie);
  if (managerTours.status !== 403 || managerTours.rows.length) throw new Error(`A Manager content activity read returned ${managerTours.status}.`);
  const editorFeed = await activityGet("?limit=100", editorCookie);
  if (editorFeed.status !== 200 || editorFeed.rows.some((item) => item.area !== "content" && item.area !== "requests")) {
    throw new Error("An Editor received activity rows outside content and requests.");
  }
  for (const kind of ["margin", "hotel_rate", "quote", "user", "backup"]) {
    const refused = await activityGet(`?kind=${kind}`, editorCookie);
    if (refused.status !== 403 || refused.rows.length) throw new Error(`An Editor ${kind} activity read returned ${refused.status}.`);
  }
  for (const kind of ["user", "backup"]) {
    const refused = await activityGet(`?kind=${kind}`, managerCookie);
    if (refused.status !== 403) throw new Error(`A Manager ${kind} activity read returned ${refused.status}.`);
  }
  const ownerUsers = await activityGet("?kind=user", ownerCookie);
  if (ownerUsers.status !== 200 || !ownerUsers.rows.some((item) => item.text === `Created a login for ${EDITOR_EMAIL} as Editor`)) {
    throw new Error("The Owner cannot read the login rows.");
  }
  const badKind = await activityGet("?kind=password", ownerCookie);
  if (badKind.status !== 400) throw new Error(`An unknown activity kind returned ${badKind.status}.`);

  // A failed or refused save writes no row.
  const before = await activityCount();
  const refusedSaves: [string, FormData, string][] = [];
  const editorMargin = new FormData();
  editorMargin.set("kind", "season");
  editorMargin.set("percent", "30");
  refusedSaves.push(["/api/office/rates", editorMargin, editorCookie]);
  const badMargin = new FormData();
  badMargin.set("kind", "season");
  badMargin.set("percent", "101");
  refusedSaves.push(["/api/office/rates", badMargin, managerCookie]);
  const noLocation = newTourForm("", {});
  noLocation.set("image", shipped.image);
  refusedSaves.push(["/api/office/tours/create", noLocation, editorCookie]);
  refusedSaves.push(["/api/office/tours/create", addForm, managerCookie]);
  const editorStatus = new FormData();
  editorStatus.set("id", String(request.id));
  editorStatus.set("status", "closed");
  refusedSaves.push(["/api/office/requests/status", editorStatus, editorCookie]);
  const badStatus = new FormData();
  badStatus.set("id", String(request.id));
  badStatus.set("status", "done");
  refusedSaves.push(["/api/office/requests/status", badStatus, managerCookie]);
  for (const [pathname, form, cookie] of refusedSaves) {
    const refused = await officePost(pathname, form, cookie);
    if (refused.status === 200) throw new Error(`A save that should be refused was accepted: ${pathname}.`);
  }
  if ((await activityCount()) !== before) throw new Error("A refused save wrote an activity row.");

  // No row holds a password, a token, a secret, or a guest phone or message.
  const secrets = [
    EDITOR_PASSWORD,
    MANAGER_PASSWORD,
    process.env.OWNER_PASSWORD,
    process.env.SESSION_SECRET,
    process.env.MEDIA_READ_WRITE_TOKEN,
    process.env.BLOB_READ_WRITE_TOKEN,
    process.env.BACKUP_SECRET,
    request.phone,
    request.message,
    "Office List Guest",
  ].filter((value): value is string => Boolean(value && value.length >= 6));
  const everyRow = await db.select().from(activity);
  for (const row of everyRow) {
    const stored = `${row.userEmail} ${row.kind} ${row.recordId} ${row.text}`;
    if (secrets.some((secret) => stored.includes(secret))) throw new Error(`Activity row ${row.id} holds a password, a secret, or guest details.`);
  }

  // Rows older than 365 days go when a new row is written. A row of 364 days stays.
  const day = 24 * 60 * 60 * 1000;
  const old = await db
    .insert(activity)
    .values([
      { at: new Date(Date.now() - 366 * day), userId: 0, userEmail: "t37k@travelwithmoeen.test", area: "rates", kind: "margin", text: "T-37k row of 366 days" },
      { at: new Date(Date.now() - 364 * day), userId: 0, userEmail: "t37k@travelwithmoeen.test", area: "rates", kind: "margin", text: "T-37k row of 364 days" },
    ])
    .returning({ id: activity.id, text: activity.text });
  try {
    const pruneSave = await officePost("/api/office/rates", marginForm, managerCookie);
    if (pruneSave.status !== 200) throw new Error(`The Manager's margin save returned ${pruneSave.status}.`);
    const left = await db.select({ text: activity.text }).from(activity).where(eq(activity.userEmail, "t37k@travelwithmoeen.test"));
    if (left.length !== 1 || left[0].text !== "T-37k row of 364 days") throw new Error("Activity rows older than 365 days were not removed, or a newer one was.");
  } finally {
    await db.delete(activity).where(eq(activity.userEmail, "t37k@travelwithmoeen.test"));
  }
  if (old.length !== 2) throw new Error("The old T-37k activity rows were not written.");

  // A backup and a restore keep the activity table.
  if (BACKUP_TABLES.at(-1)?.[0] !== "activity") throw new Error("The activity table is not the last backup table.");
}

// T-45: the database assigns a new photo's id, so adds sent at the same moment all save, each with its
// own id and one activity row.
async function assertParallelPhotoAdds(editorCookie: string) {
  const [shipped] = await db.select({ image: tours.image }).from(tours).where(like(tours.image, "/images/%")).limit(1);
  if (!shipped) throw new Error("No tour has a shipped photo for the T-45 photos.");
  const alts = [1, 2, 3, 4, 5, 6, 7, 8].map((number) => `T-45 parallel photo ${number}`);
  try {
    const replies = await Promise.all(alts.map((alt) => officePost("/api/office/photos", galleryForm({ alt, category: "private", src: shipped.image }), editorCookie)));
    const refused = replies.filter((reply) => reply.status !== 200 || !reply.body.ok);
    if (refused.length) throw new Error(`${refused.length} of ${alts.length} gallery photo adds sent at the same time failed (${refused[0].status}).`);
    const added = await db.select({ id: photos.id, alt: photos.alt }).from(photos).where(like(photos.alt, "T-45 parallel photo %"));
    if (added.length !== alts.length || new Set(added.map((photo) => photo.id)).size !== alts.length) {
      throw new Error(`The parallel adds made ${added.length} photos with ${new Set(added.map((photo) => photo.id)).size} distinct ids.`);
    }
    const rows = await db.select({ recordId: activity.recordId, text: activity.text }).from(activity).where(like(activity.text, "Added gallery photo T-45 parallel photo %"));
    for (const photo of added) {
      const own = rows.filter((row) => row.recordId === String(photo.id));
      if (own.length !== 1 || own[0].text !== `Added gallery photo ${photo.alt}`) throw new Error(`Photo ${photo.id} does not have exactly one activity row.`);
    }
    if (rows.length !== alts.length) throw new Error(`The parallel adds wrote ${rows.length} activity rows for ${alts.length} photos.`);
  } finally {
    await db.delete(photos).where(like(photos.alt, "T-45 parallel photo %"));
    await db.delete(activity).where(like(activity.text, "Added gallery photo T-45 parallel photo %"));
  }
}

const RESTORE_COPY = "travelwithmoeen_restore_check";

function runWithDatabase(command: string, args: string[], databaseUrl: string) {
  return new Promise<{ code: number | null; output: string }>((resolve) => {
    const child = spawn(command, args, { env: { ...process.env, DATABASE_URL: databaseUrl }, shell: process.platform === "win32" });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("close", (code) => resolve({ code, output }));
  });
}

// One table's rows in a fixed order, so the backup and the copy compare whatever order they come in.
function sortedRows(rows: Record<string, unknown>[]) {
  return rows.map((row) => JSON.stringify(row)).sort();
}

// Restores a backup file into a copy database made for the check, with the real npm run db:restore, runs
// the checks on the copy, then removes the copy.
async function restoreIntoCopy(file: BackupFile, run: (copy: ReturnType<typeof drizzle>, copySql: postgres.Sql) => Promise<void>) {
  const copyUrl = new URL(process.env.DATABASE_URL ?? "");
  copyUrl.pathname = `/${RESTORE_COPY}`;
  // The file holds logins, so it is readable only by this user and removed at the end.
  const folder = mkdtempSync(path.join(os.tmpdir(), "twm-restore-check-"));
  const filePath = path.join(folder, "backup.json");
  writeFileSync(filePath, JSON.stringify(file), { mode: 0o600 });
  await sql.unsafe(`drop database if exists ${RESTORE_COPY} with (force)`);
  await sql.unsafe(`create database ${RESTORE_COPY}`);
  const copySql = postgres(copyUrl.toString(), { max: 1, onnotice: () => {} });
  try {
    const pushed = await runWithDatabase("npx", ["drizzle-kit", "push", "--force"], copyUrl.toString());
    if (pushed.code !== 0) throw new Error(`The copy database did not get its tables: ${pushed.output.slice(-300)}`);
    const restored = await runWithDatabase("npm", ["run", "-s", "db:restore", "--", filePath, "--yes"], copyUrl.toString());
    if (!restored.output.includes(`into ${copyUrl.hostname}/${RESTORE_COPY}`)) throw new Error("The restore did not name the copy database.");
    if (restored.code !== 0 || !restored.output.includes("Restore finished.")) {
      const reason = restored.output.split("\n").find((line) => /(Error|error):/.test(line) && !line.trim().startsWith("at ")) ?? restored.output.slice(-300);
      throw new Error(`The backup did not restore into a copy database: ${reason.trim()}`);
    }
    await run(drizzle(copySql), copySql);
  } finally {
    await copySql.end({ timeout: 5 });
    await sql.unsafe(`drop database if exists ${RESTORE_COPY} with (force)`);
    rmSync(folder, { recursive: true, force: true });
  }
}

// T-44: a backup restores into a copy database with every table and row, tours included. T-70 runs it
// again with the stops in the file.
async function assertBackupRestoresIntoCopy(given?: BackupFile) {
  const file = given ?? (await readBackupFile());
  if (file.tables.tours.length === 0) throw new Error("The backup has no tours to restore.");
  await restoreIntoCopy(file, async (copy, copySql) => {
    for (const [name, table] of BACKUP_TABLES) {
      const backedUp = sortedRows(JSON.parse(JSON.stringify(file.tables[name])));
      const inCopy = sortedRows(JSON.parse(JSON.stringify(await copy.select().from(table))));
      if (inCopy.length !== backedUp.length) throw new Error(`The copy has ${inCopy.length} ${name} rows. The backup has ${backedUp.length}.`);
      if (inCopy.some((row, index) => row !== backedUp[index])) throw new Error(`The restored ${name} rows differ from the backup.`);
    }
    // Every table with a serial id carries on after the restored rows. Photos, reviews, and slides
    // have one since T-45.
    const sequenced: string[] = [];
    for (const [name] of BACKUP_TABLES) {
      const [row] = await copySql`select pg_get_serial_sequence(${name}, 'id') as seq`.catch(() => [{ seq: null }]);
      if (!row?.seq) continue;
      sequenced.push(name);
      const [next] = await copySql.unsafe(`select nextval('${row.seq}')::int as id, (select max(id) from ${name})::int as top`);
      if (next.top !== null && next.id <= next.top) throw new Error(`After a restore, a new ${name} row would reuse an id.`);
    }
    if (!["photos", "reviews", "slides", "users"].every((name) => sequenced.includes(name))) {
      throw new Error(`After a restore, these tables have an id sequence: ${sequenced.join(", ")}.`);
    }
  });
}

// T-58 (BR-105, BR-106, BR-111, BR-116, design section 15): the days a package is built from, and
// the Day plans screen and its route.
function assertPackageDaysRules() {
  const place = "T58 Rules Place";
  const section = (text: string) => [{ label: "Morning", text }];
  const plan = (id: number, part: DayPlanRow["part"], position: number, title: string, overnight: string, pricePlace: string | null = null): DayPlanRow => ({
    id,
    place,
    part,
    position,
    title,
    overnight,
    pricePlace,
    sections: section(`${title} from {ORIGIN}.`),
    driveHours: 0,
    stops: [],
  });
  const plans: DayPlanRow[] = [
    plan(1, "out_air", 0, "Fly {ORIGIN} to Skardu", "Skardu"),
    // Stored out of order on purpose: position decides, not the id.
    plan(5, "middle", 3, "Khaplu", "Khaplu", "T58 Khaplu"),
    plan(2, "middle", 0, "Shigar", "Skardu"),
    plan(3, "middle", 1, "Deosai", "Skardu"),
    plan(4, "middle", 2, "Basho", "Skardu"),
    plan(6, "back_air", 0, "Fly home to {ORIGIN}", "Home"),
    plan(7, "out_road", 0, "Drive {ORIGIN} to Chilas", "Chilas"),
    plan(8, "out_road", 1, "Chilas to Skardu", "Skardu"),
    plan(9, "back_road", 0, "Skardu to Chilas", "Chilas"),
    plan(10, "back_road", 1, "Chilas to {ORIGIN}", "Home"),
    // Another place's day is never used.
    { ...plan(11, "middle", 0, "Other place day", "Hunza"), place: "T58 Other" },
  ];
  const trip = (mode: "air" | "road", days: number) => ({ place, mode, days, startCity: "Lahore" });

  const five = packageDays(trip("air", 5), plans);
  if (!five.ok) throw new Error(`A 5-day air plan was refused: ${five.error}`);
  const fiveTitles = five.days.map((day) => day.title).join(" | ");
  if (fiveTitles !== "Fly Lahore to Skardu | Shigar | Deosai | Basho | Fly home to Lahore") throw new Error(`A 5-day air plan gave: ${fiveTitles}`);
  if (five.days.some((day, index) => day.day !== index + 1 || day.free)) throw new Error("A 5-day air plan numbered its days wrongly or added a free day.");

  const nine = packageDays(trip("air", 9), plans);
  if (!nine.ok) throw new Error(`A 9-day air plan was refused: ${nine.error}`);
  const nineTitles = nine.days.map((day) => day.title);
  const free = nine.days.filter((day) => day.free);
  if (nine.days.length !== 9 || free.length !== 3) throw new Error(`A 9-day air plan gave ${nine.days.length} days with ${free.length} free days.`);
  if (nineTitles.slice(0, 5).join(" | ") !== "Fly Lahore to Skardu | Shigar | Deosai | Basho | Khaplu" || nineTitles[8] !== "Fly home to Lahore") {
    throw new Error(`A 9-day air plan gave: ${nineTitles.join(" | ")}`);
  }
  // The free days come after the middle days, at the last overnight place, priced as that day was.
  for (const [index, day] of nine.days.slice(5, 8).entries()) {
    if (!day.free || day.day !== 6 + index || day.title !== freeDayTitle("Khaplu") || day.overnight !== "Khaplu" || day.pricePlace !== "T58 Khaplu") {
      throw new Error(`Day ${6 + index} of a 9-day plan is not a free day in Khaplu: ${JSON.stringify(day)}`);
    }
    if (day.sections.length !== 1 || day.sections[0].label !== FREE_DAY_LABEL || day.sections[0].text !== FREE_DAY_TEXT) throw new Error("A free day does not have the agreed text.");
  }
  if (freeDayTitle("Khaplu") !== "Free day in Khaplu") throw new Error("The free day title changed.");

  // {ORIGIN} becomes the start city in titles and paragraphs, and nothing is left behind.
  if (JSON.stringify(nine.days).includes("{ORIGIN}")) throw new Error("{ORIGIN} was left in a package day.");
  if (nine.days[0].sections[0].text !== "Fly Lahore to Skardu from Lahore.") throw new Error(`{ORIGIN} was not replaced in a paragraph: ${nine.days[0].sections[0].text}`);
  // A day with no "priced as" is priced at the quote's own place.
  if (nine.days[1].pricePlace !== place || nine.days[4].pricePlace !== "T58 Khaplu") throw new Error("A day's priced-as place is wrong.");

  // By road, the road parts are used. 6 days: 2 out, 2 middle, 2 back.
  const road = packageDays(trip("road", 6), plans);
  if (!road.ok || road.days.map((day) => day.title).join(" | ") !== "Drive Lahore to Chilas | Chilas to Skardu | Shigar | Deosai | Skardu to Chilas | Chilas to Lahore") {
    throw new Error(`A 6-day road plan gave: ${road.ok ? road.days.map((day) => day.title).join(" | ") : road.error}`);
  }
  // Exactly the way out and the way back is allowed, with no middle day.
  const two = packageDays(trip("air", 2), plans);
  if (!two.ok || two.days.map((day) => day.title).join(" | ") !== "Fly Lahore to Skardu | Fly home to Lahore") throw new Error("A 2-day air plan is not the way out and the way back.");
  // Shorter than the way out and the way back: no package, with the lead's message.
  const short = packageDays(trip("road", 3), plans);
  if (short.ok || short.error !== `A ${place} trip by road needs at least 4 days.` || short.minimumDays !== 4) throw new Error(`A 3-day road plan gave: ${JSON.stringify(short)}`);
  if (packageMinimumDays(plans, { place, mode: "road" }) !== 4 || packageMinimumDays(plans, { place, mode: "air" }) !== 2) throw new Error("The fewest days of a trip are wrong.");
  const none = packageDays({ place: "T58 No Plans", mode: "air", days: 5, startCity: "Lahore" }, plans);
  if (none.ok || none.error !== "T58 No Plans has no day plans by air yet.") throw new Error(`A place with no day plans gave: ${JSON.stringify(none)}`);
  // PR 69 review: a place with no way out or no way back for the trip's mode builds no package, so
  // it never starts or ends at a middle day. With only road days, an air trip is refused, and the
  // other way round.
  const roadOnly = plans.filter((row) => row.part !== "out_air" && row.part !== "back_air");
  const airOnRoadDays = packageDays(trip("air", 6), roadOnly);
  if (airOnRoadDays.ok || airOnRoadDays.error !== `${place} has no day plans by air yet.` || airOnRoadDays.minimumDays !== undefined) {
    throw new Error(`An air trip at a place with only road days gave: ${JSON.stringify(airOnRoadDays)}`);
  }
  if (!packageDays(trip("road", 6), roadOnly).ok) throw new Error("A road trip at a place with only road days was refused.");
  const airOnly = plans.filter((row) => row.part !== "out_road" && row.part !== "back_road");
  const roadOnAirDays = packageDays(trip("road", 6), airOnly);
  if (roadOnAirDays.ok || roadOnAirDays.error !== `${place} has no day plans by road yet.`) throw new Error(`A road trip at a place with only air days gave: ${JSON.stringify(roadOnAirDays)}`);
  const noBack = packageDays(trip("air", 5), plans.filter((row) => row.part !== "back_air"));
  if (noBack.ok || noBack.error !== `${place} has no day plans by air yet.`) throw new Error("An air trip with no way back by air was not refused.");
  const noOut = packageDays(trip("air", 5), plans.filter((row) => row.part !== "out_air"));
  if (noOut.ok || noOut.error !== `${place} has no day plans by air yet.`) throw new Error("An air trip with no way out by air was not refused.");
  const middleOnly = packageDays(trip("air", 3), plans.filter((row) => row.part === "middle"));
  if (middleOnly.ok) throw new Error("A place with only middle days built a package.");
  // With no middle days, the free days are at the way out's last overnight place.
  const noMiddle = packageDays(trip("air", 4), plans.filter((row) => row.part !== "middle"));
  if (!noMiddle.ok || noMiddle.days.map((day) => day.title).join(" | ") !== "Fly Lahore to Skardu | Free day in Skardu | Free day in Skardu | Fly home to Lahore") {
    throw new Error("A plan with no middle days did not add free days at the way out's overnight place.");
  }

  // BR-111: a grade's hotel line joins the lines of the places the nights are priced at, in order,
  // once each, and leaves out a blank line and another grade's line.
  const names = [
    { place, grade: "Deluxe", names: "Hotel Himalaya – Kesar Place Skardu" },
    { place: "T58 Khaplu", grade: "Deluxe", names: "North Palace Khaplu" },
    { place, grade: "Luxury", names: "Shangrila Resort" },
  ];
  if (hotelLine(nine.days, "Deluxe", names) !== "Hotel Himalaya – Kesar Place Skardu / North Palace Khaplu") throw new Error(`The Deluxe hotel line is ${hotelLine(nine.days, "Deluxe", names)}.`);
  if (hotelLine(nine.days, "Luxury", names) !== "Shangrila Resort") throw new Error("A place with a blank line was not left out of the hotel line.");
  if (hotelLine(five.days, "Deluxe", names) !== "Hotel Himalaya – Kesar Place Skardu") throw new Error("A place the trip does not stay at is in the hotel line.");
}

type DayPlanReply = { ok?: boolean; error?: string; desk?: { places: string[]; place: string | null; days: DayPlanRow[]; hotelNames: { grade: string; names: string }[]; comfortHours: number } };

async function dayPlansGet(query: string, cookie: string) {
  const response = await fetch(`${siteBase()}/api/office/day-plans${query}`, { headers: cookie ? { cookie } : {} });
  return { status: response.status, body: (await response.json().catch(() => ({}))) as DayPlanReply };
}

function dayForm(values: Record<string, string | number>, sections: [string, string][] = []) {
  const form = formOf(values);
  for (const [label, text] of sections) {
    form.append("sectionLabel", label);
    form.append("sectionText", text);
  }
  return form;
}

async function assertDayPlans(editorCookie: string, managerCookie: string) {
  assertPackageDaysRules();
  const place = "Skardu Valley";
  const stamp = Date.now();
  const [hotel] = await db.select({ id: hotelRates.id }).from(hotelRates).where(eq(hotelRates.place, place)).limit(1);
  if (!hotel) throw new Error("Skardu Valley has no hotel rate, so it is not a rate place.");
  const [savedLine] = await db.select().from(placeHotelNames).where(and(eq(placeHotelNames.place, place), eq(placeHotelNames.grade, "Deluxe")));
  const before = await db.select({ id: dayPlans.id }).from(dayPlans);
  const testPlace = `T58 Place ${stamp}`;
  const renamedPlace = `T58 Renamed ${stamp}`;
  // A good save writes one activity row. A refused save changes no day and writes no row.
  const saves = async (form: FormData, cookie: string, status: number, what: string, error?: string) => {
    const rowsBefore = await activityCount();
    const daysBefore = JSON.stringify(await db.select().from(dayPlans).orderBy(dayPlans.id));
    const namesBefore = JSON.stringify(await db.select().from(placeHotelNames).orderBy(placeHotelNames.place, placeHotelNames.grade));
    const result = await officePost("/api/office/day-plans", form, cookie);
    if (result.status !== status) throw new Error(`${what} returned ${result.status}, not ${status}: ${result.body.error ?? ""}`);
    if (error && result.body.error !== error) throw new Error(`${what} said "${result.body.error ?? ""}", not "${error}".`);
    const written = (await activityCount()) - rowsBefore;
    if (written !== (status === 200 ? 1 : 0)) throw new Error(`${what} wrote ${written} activity rows.`);
    if (status !== 200) {
      const daysAfter = JSON.stringify(await db.select().from(dayPlans).orderBy(dayPlans.id));
      const namesAfter = JSON.stringify(await db.select().from(placeHotelNames).orderBy(placeHotelNames.place, placeHotelNames.grade));
      if (daysAfter !== daysBefore || namesAfter !== namesBefore) throw new Error(`${what} changed a stored day or hotel line.`);
    }
    return result;
  };
  const middleDays = async () =>
    db.select().from(dayPlans).where(and(eq(dayPlans.place, place), eq(dayPlans.part, "middle"))).orderBy(dayPlans.position, dayPlans.id);
  const lastActivity = async () => (await db.select().from(activity).orderBy(desc(activity.id)).limit(1))[0];

  try {
    // Only a role with the rates permission reads or changes day plans.
    const editorRead = await dayPlansGet("", editorCookie);
    if (editorRead.status !== 403) throw new Error(`An Editor read the day plans with ${editorRead.status}.`);
    const signedOut = await dayPlansGet("", "");
    if (signedOut.status !== 401) throw new Error(`A signed-out read of the day plans returned ${signedOut.status}.`);
    await saves(dayForm({ action: "add", place, part: "middle", title: "T58 Editor day", overnight: "Skardu" }), editorCookie, 403, "An Editor's day add");
    await saves(dayForm({ action: "hotel_names", place, grade: "Deluxe", names: "T58 Editor hotel" }), editorCookie, 403, "An Editor's hotel-names save");
    const editorPage = await officePage("/office/rates/day-plans", editorCookie);
    if (editorPage.status < 300 || editorPage.status >= 400) throw new Error(`The Day plans page gave an Editor ${editorPage.status}, not a redirect.`);

    const read = await dayPlansGet(`?place=${encodeURIComponent(place)}`, managerCookie);
    if (read.status !== 200 || read.body.desk?.place !== place || !read.body.desk.places.includes("Hunza Valley")) throw new Error(`A Manager could not read the Skardu Valley day plans: ${read.status}.`);
    if (read.body.desk.hotelNames.map((row) => row.grade).join(", ") !== "Deluxe, Executive, Luxury, Ultra Luxury") throw new Error("The hotel-names lines are not the four guest grades.");
    const unknown = await dayPlansGet("?place=T58%20Nowhere", managerCookie);
    if (unknown.status !== 400) throw new Error(`A read of a place that is not a rate place returned ${unknown.status}.`);

    // Refused saves, each with its message.
    const good = { action: "add", place, part: "middle", title: `T58 Shigar ${stamp}`, overnight: "Skardu" };
    await saves(dayForm({ ...good, title: " " }), managerCookie, 400, "A day with no title", "Enter the day title.");
    await saves(dayForm({ ...good, title: "t".repeat(121) }), managerCookie, 400, "A title of 121 characters", "Enter the day title of 120 characters or less.");
    await saves(dayForm({ ...good, overnight: "" }), managerCookie, 400, "A day with no overnight place", "Enter the overnight place.");
    await saves(dayForm({ ...good, overnight: "o".repeat(61) }), managerCookie, 400, "An overnight place of 61 characters");
    await saves(dayForm({ ...good, pricePlace: "Skardu" }), managerCookie, 400, "A day priced as a place with no rates", "Choose a rate place to price the night at, or leave it blank.");
    await saves(dayForm({ ...good, part: "middle_air" }), managerCookie, 400, "A day in an unknown part", "Choose a part of the trip.");
    await saves(dayForm({ ...good, place: "T58 Nowhere" }), managerCookie, 400, "A day for a place with no rates", "That place was not found.");
    await saves(dayForm(good, [1, 2, 3, 4, 5, 6, 7].map((number) => [`Part ${number}`, "Text"] as [string, string])), managerCookie, 400, "A day with 7 paragraphs", "A day can have up to 6 paragraphs.");
    await saves(dayForm(good, [["", "Text with no label"]]), managerCookie, 400, "A paragraph with no label");
    await saves(dayForm(good, [["Morning", ""]]), managerCookie, 400, "A label with no paragraph");
    await saves(dayForm(good, [["l".repeat(31), "Text"]]), managerCookie, 400, "A label of 31 characters");
    await saves(dayForm(good, [["Morning", "p".repeat(2001)]]), managerCookie, 400, "A paragraph of 2,001 characters");
    await saves(dayForm({ ...good, action: "rename" }), managerCookie, 400, "An unknown action", "Choose what to save.");
    const lopsided = dayForm(good, [["Morning", "Text"]]);
    lopsided.append("sectionLabel", "Evening");
    await saves(lopsided, managerCookie, 400, "Labels and paragraphs that do not pair up", "Send the form again.");
    await saves(dayForm({ action: "update", id: "abc", title: "T58", overnight: "Skardu" }), managerCookie, 400, "A change with a bad id", "That day was not found.");
    await saves(dayForm({ action: "delete", id: 999999 }), managerCookie, 400, "A delete of a missing day", "That day was not found.");

    // A Manager adds two middle days, the second with labelled paragraphs, {ORIGIN}, and a
    // priced-as place. Blank paragraph pairs are dropped and line breaks kept.
    const first = await saves(dayForm(good, [["Morning", "Shigar Fort."], ["", ""]]), managerCookie, 200, "A Manager's first day add");
    if (first.body.ok !== true) throw new Error("A Manager's day add did not answer ok.");
    const secondTitle = `T58 Khaplu ${stamp}`;
    await saves(
      dayForm({ ...good, title: `  ${secondTitle}  `, overnight: "Khaplu", pricePlace: "Hunza Valley" }, [["Morning", "Leave {ORIGIN}\r\nearly."], ["Evening", "Khaplu Palace."]]),
      managerCookie,
      200,
      "A Manager's second day add",
    );
    let middle = await middleDays();
    const firstRow = middle.find((row) => row.title === good.title);
    const secondRow = middle.find((row) => row.title === secondTitle);
    if (!firstRow || !secondRow) throw new Error("The added days were not stored.");
    if (firstRow.sections.length !== 1 || firstRow.pricePlace !== null) throw new Error("A blank paragraph pair was stored, or a blank priced-as was not stored as none.");
    if (secondRow.overnight !== "Khaplu" || secondRow.pricePlace !== "Hunza Valley" || secondRow.sections.map((section) => `${section.label}: ${section.text}`).join(" | ") !== "Morning: Leave {ORIGIN}\nearly. | Evening: Khaplu Palace.") {
      throw new Error(`The second day was stored as ${JSON.stringify(secondRow)}.`);
    }
    if (middle.indexOf(secondRow) !== middle.indexOf(firstRow) + 1) throw new Error("A new day was not added at the end of its part.");
    const added = await lastActivity();
    if (added?.area !== "rates" || added.kind !== "day_plan" || added.recordId !== String(secondRow.id) || added.text !== `Added day ${secondTitle} to ${place}, middle days`) {
      throw new Error(`The add activity row is ${JSON.stringify(added)}.`);
    }

    // The second day moves up, above the first, and the part is numbered again from 0.
    await saves(dayForm({ action: "move", id: secondRow.id, direction: "up" }), managerCookie, 200, "Moving a day up");
    middle = await middleDays();
    if (middle.findIndex((row) => row.id === secondRow.id) !== middle.findIndex((row) => row.id === firstRow.id) - 1) throw new Error("Moving a day up did not put it above the day before.");
    if (middle.some((row, index) => row.position !== index)) throw new Error(`After a move, the middle days are at ${middle.map((row) => row.position).join(", ")}.`);
    const moved = await lastActivity();
    if (moved?.kind !== "day_plan" || !moved.text.startsWith(`Moved day ${secondTitle} up to day `)) throw new Error(`The move activity row is ${moved?.text}.`);
    await saves(dayForm({ action: "move", id: middle[0].id, direction: "up" }), managerCookie, 400, "Moving the first day up", "That day is already first.");
    await saves(dayForm({ action: "move", id: middle.at(-1)?.id ?? 0, direction: "down" }), managerCookie, 400, "Moving the last day down", "That day is already last.");
    await saves(dayForm({ action: "move", id: secondRow.id, direction: "sideways" }), managerCookie, 400, "A move with no direction", "Choose up or down.");

    // It is changed: a new title, no priced-as place, one paragraph. Its part and place stay.
    const changedTitle = `T58 Khaplu changed ${stamp}`;
    await saves(dayForm({ action: "update", id: secondRow.id, place: "Hunza Valley", part: "out_air", title: changedTitle, overnight: "Khaplu", pricePlace: "" }, [["Day", "One paragraph."]]), managerCookie, 200, "Changing a day");
    const [changed] = await db.select().from(dayPlans).where(eq(dayPlans.id, secondRow.id));
    if (!changed || changed.title !== changedTitle || changed.pricePlace !== null || changed.place !== place || changed.part !== "middle" || changed.sections.length !== 1) {
      throw new Error(`The changed day is ${JSON.stringify(changed)}.`);
    }
    const changeRow = await lastActivity();
    if (changeRow?.text !== `Changed day ${changedTitle}, ${place}, middle days` || changeRow.recordId !== String(secondRow.id)) throw new Error(`The change activity row is ${changeRow?.text}.`);

    // The screen lists the day, and the Day plans tab is on the rates pages.
    const page = await officePage(`/office/rates/day-plans?place=${encodeURIComponent(place)}`, managerCookie);
    if (page.status !== 200 || !page.html.includes(changedTitle) || !page.html.includes("Way out by air") || !page.html.includes("Hotel names")) throw new Error(`The Day plans page for a Manager returned ${page.status} without the day.`);
    const ratesPage = await officePage("/office/rates", managerCookie);
    if (!ratesPage.html.includes('href="/office/rates/day-plans"')) throw new Error("The rates pages have no Day plans tab.");
    const otherPlace = await officePage("/office/rates/day-plans?place=T58%20Nowhere", managerCookie);
    if (otherPlace.status < 300 || otherPlace.status >= 400) throw new Error(`The Day plans page for an unknown place returned ${otherPlace.status}, not a redirect.`);

    // Both days are deleted, each with one activity row.
    await saves(dayForm({ action: "delete", id: secondRow.id }), managerCookie, 200, "Deleting a day");
    const deleted = await lastActivity();
    if (deleted?.text !== `Deleted day ${changedTitle}, ${place}, middle days`) throw new Error(`The delete activity row is ${deleted?.text}.`);
    await saves(dayForm({ action: "delete", id: firstRow.id }), managerCookie, 200, "Deleting the other day");
    if ((await db.select().from(dayPlans).where(inArray(dayPlans.id, [firstRow.id, secondRow.id]))).length !== 0) throw new Error("A deleted day is still stored.");

    // BR-111: the Skardu Valley Deluxe line is set, changed, and cleared, one row each. Premier and
    // an unknown grade are refused, and a line of 301 characters.
    const names = (value: string, grade = "Deluxe") => dayForm({ action: "hotel_names", place, grade, names: value });
    await saves(names("x", "Premier"), managerCookie, 400, "A Premier hotel-names line", "Choose Deluxe, Executive, Luxury, or Ultra Luxury.");
    await saves(names("x", "Gold"), managerCookie, 400, "A hotel-names line for an unknown grade");
    await saves(names("h".repeat(301)), managerCookie, 400, "A hotel-names line of 301 characters", "Enter the hotel names of 300 characters or less.");
    await saves(dayForm({ action: "hotel_names", place: "T58 Nowhere", grade: "Deluxe", names: "x" }), managerCookie, 400, "A hotel-names line for a place with no rates");
    const line = "Hotel Himalaya – Kesar Place Skardu";
    await saves(names(`  ${line}  `), managerCookie, 200, "Setting the Skardu Valley Deluxe hotel names");
    const stored = async () => (await db.select().from(placeHotelNames).where(and(eq(placeHotelNames.place, place), eq(placeHotelNames.grade, "Deluxe"))))[0];
    if ((await stored())?.names !== line) throw new Error("The Skardu Valley Deluxe hotel names were not stored, trimmed.");
    const setRow = await lastActivity();
    if (setRow?.kind !== "hotel_names" || setRow.area !== "rates" || setRow.recordId !== `${place}: Deluxe` || setRow.text !== `Saved the hotel names for ${place}, Deluxe`) throw new Error(`The hotel-names activity row is ${JSON.stringify(setRow)}.`);
    const shown = await dayPlansGet(`?place=${encodeURIComponent(place)}`, managerCookie);
    if (shown.body.desk?.hotelNames.find((row) => row.grade === "Deluxe")?.names !== line) throw new Error("GET /api/office/day-plans does not show the saved hotel names.");
    await saves(names(`${line} / North Palace`), managerCookie, 200, "Changing the Skardu Valley Deluxe hotel names");
    if ((await stored())?.names !== `${line} / North Palace`) throw new Error("A changed hotel-names line was not stored.");
    await saves(names("   "), managerCookie, 200, "Clearing the Skardu Valley Deluxe hotel names");
    if (await stored()) throw new Error("A blank hotel-names line is still stored.");
    if ((await lastActivity())?.text !== `Cleared the hotel names for ${place}, Deluxe`) throw new Error("Clearing a hotel-names line did not write its own activity row.");

    // BR-90: renaming a rate place renames its days, the days priced as it, and its hotel names.
    await db.insert(hotelRates).values({ place: testPlace, startCity: "Air", grade: "Deluxe", twin: 1000, triple: 1200 });
    await saves(dayForm({ action: "add", place: testPlace, part: "middle", title: `T58 Rename day ${stamp}`, overnight: "Town", pricePlace: testPlace }), managerCookie, 200, "A day for the place to rename");
    await saves(dayForm({ action: "add", place, part: "back_air", title: `T58 Priced elsewhere ${stamp}`, overnight: "Town", pricePlace: testPlace }), managerCookie, 200, "A Skardu Valley day priced as the place to rename");
    await saves(dayForm({ action: "hotel_names", place: testPlace, grade: "Luxury", names: "T58 Rename Hotel" }), managerCookie, 200, "Hotel names for the place to rename");
    const rename = await officePost("/api/office/rates", formOf({ kind: "place_rename", place: testPlace, name: renamedPlace }), managerCookie);
    if (rename.status !== 200) throw new Error(`Renaming the test place returned ${rename.status}: ${rename.body.error ?? ""}`);
    const renamedDays = await db.select().from(dayPlans).where(like(dayPlans.title, `T58 % ${stamp}`));
    if (renamedDays.length !== 2 || renamedDays.some((row) => row.pricePlace !== renamedPlace) || !renamedDays.some((row) => row.place === renamedPlace)) {
      throw new Error(`After a rename, the days are ${JSON.stringify(renamedDays)}.`);
    }
    const renamedNames = await db.select().from(placeHotelNames).where(eq(placeHotelNames.place, renamedPlace));
    if (renamedNames.length !== 1 || renamedNames[0].names !== "T58 Rename Hotel") throw new Error("A rename did not move the hotel-names line.");

    // The package tables are backed up before activity, and quote_packages after quotes.
    const tables: string[] = BACKUP_TABLES.map(([name]) => name);
    for (const name of ["day_plans", "place_hotel_names", "package_options", "package_sections", "quote_packages"]) {
      if (tables.indexOf(name) < 0 || tables.indexOf(name) > tables.indexOf("activity")) throw new Error(`${name} is not in BACKUP_TABLES before activity.`);
    }
    if (tables.indexOf("quote_packages") < tables.indexOf("quotes")) throw new Error("quote_packages is backed up before the quotes it points at.");
  } finally {
    const kept = before.map((row) => row.id);
    const added = await db.select({ id: dayPlans.id }).from(dayPlans);
    const extra = added.map((row) => row.id).filter((id) => !kept.includes(id));
    if (extra.length) await db.delete(dayPlans).where(inArray(dayPlans.id, extra));
    await db.delete(placeHotelNames).where(inArray(placeHotelNames.place, [testPlace, renamedPlace]));
    await db.delete(hotelRates).where(inArray(hotelRates.place, [testPlace, renamedPlace]));
    await db.delete(placeHotelNames).where(and(eq(placeHotelNames.place, place), eq(placeHotelNames.grade, "Deluxe")));
    if (savedLine) await db.insert(placeHotelNames).values(savedLine);
  }
}

// T-72 (BR-136 to BR-138, BR-113, BR-90): add and delete a jeep line, a place's own air fare, and the place rename.
// The check makes its own place, with air hotel and vehicle rows, as the T-72 row does for Kalash Valley & Chitral.
async function assertJeepLinesAndAirFares(editorCookie: string, managerCookie: string, ownerCookie: string) {
  const stamp = Date.now();
  const place = `T72 Place ${stamp}`;
  const other = `T72 Other ${stamp}`;
  const renamed = `T72 Renamed ${stamp}`;
  const names = [place, other, renamed];
  const baseQuoteIds = (await db.select({ id: quotes.id }).from(quotes)).map((row) => row.id);
  const basePlanIds = (await db.select({ id: dayPlans.id }).from(dayPlans)).map((row) => row.id);
  const rows = async () =>
    JSON.stringify([
      await db.select().from(jeepLines).orderBy(jeepLines.id),
      await db.select().from(placeAirFares).orderBy(placeAirFares.place),
      await db.select().from(hotelRates).where(inArray(hotelRates.place, names)).orderBy(hotelRates.id),
    ]);
  // A good save writes one activity row. A refused save changes nothing and writes none.
  const saves = async (form: FormData, cookie: string, status: number, what: string, error?: string) => {
    const rowsBefore = await activityCount();
    const snapshot = await rows();
    const result = await officePost("/api/office/rates", form, cookie);
    if (result.status !== status) throw new Error(`${what} returned ${result.status}, not ${status}: ${result.body.error ?? ""}`);
    if (error && result.body.error !== error) throw new Error(`${what} said "${result.body.error ?? ""}", not "${error}".`);
    const written = (await activityCount()) - rowsBefore;
    if (written !== (status === 200 ? 1 : 0)) throw new Error(`${what} wrote ${written} activity rows.`);
    if (status !== 200 && (await rows()) !== snapshot) throw new Error(`${what} changed a stored row.`);
    return result;
  };
  const lastActivity = async () => (await db.select().from(activity).orderBy(desc(activity.id)).limit(1))[0];
  const jeepForm = (values: Record<string, string>) => formOf({ kind: "jeep_add", place, mode: "air", label: `T72 air jeep ${stamp}`, people: "6", amount: "20000", live: "on", ...values });
  const fareForm = (fare: string, target = place) => formOf({ kind: "air_fare_save", place: target, fare });
  const airQuote = (target: string, cookie: string) => quoteReply({ place: target, startCity: "Islamabad", mode: "air", days: 3, vehicle: "Gli Car" }, cookie);
  const ticketLine = (reply: QuoteReply) => reply.lines?.find((line) => line.label === "Air tickets");
  const made: number[] = [];

  try {
    // BR-137, BR-113: the fare in the quote and in the flight ticket note comes from airFares.
    const catalog = await loadCatalog();
    const lahore = findStartCity(catalog.startCities, "Lahore");
    if (!lahore || !catalog.rules) throw new Error("The T-72 check needs the Lahore start city and the pricing rules.");
    const plain = airFares(catalog.air, lahore, catalog.rules);
    const own = airFares(catalog.air, lahore, catalog.rules, 30_000);
    if (plain.adultFare !== catalog.air.islamabadTicket + lahore.airExtra || own.adultFare !== 30_000 + lahore.airExtra || own.childFare !== Math.round((own.adultFare * catalog.rules.childFarePercent) / 100)) throw new Error("airFares does not put a place's own fare in place of the Islamabad ticket, with the start city extra on top.");
    if (placeAirFare({ airFares: [{ place: "A", fare: 5 }] }, "A") !== 5 || placeAirFare({ airFares: [] }, "A") !== null || placeAirFare({}, "A") !== null) throw new Error("placeAirFare is wrong.");

    // The place has air hotel and vehicle rows, so it can be quoted by air (BR-90).
    await saves(formOf({ kind: "hotel_rate_add", place, startCity: "Air", grade: "Deluxe", twin: "9000", triple: "11000", hotelName: "", offered: "on" }), managerCookie, 200, "The air hotel row");
    await saves(formOf({ kind: "vehicle_rate_add", place, startCity: "Air", vehicle: "Gli Car", seats: "4", rent: "8000", fuel: "7000", toll: "5000", live: "on" }), managerCookie, 200, "The air vehicle row");
    const baseline = await airQuote(place, managerCookie);
    const baseTicket = ticketLine(baseline);
    if (!baseline.ok || baseTicket?.amount !== 2 * catalog.air.islamabadTicket) throw new Error(`The air quote to the test place has the ticket line ${JSON.stringify(baseTicket)}, not 2 × the Islamabad ticket.`);

    // BR-136: a jeep line. Refused saves return 400 with their messages and change nothing.
    await saves(jeepForm({}), editorCookie, 403, "An Editor's jeep line");
    await saves(jeepForm({ place: "T72 Nowhere" }), managerCookie, 400, "A jeep line for a place with no rates", "Choose a place that has rates. Add a new place on the Hotels tab first.");
    await saves(jeepForm({ people: "0" }), managerCookie, 400, "A jeep line for 0 people", "Enter at least 1 person for each jeep.");
    await saves(jeepForm({ people: "21" }), managerCookie, 400, "A jeep line for 21 people", "Enter the people for each jeep of 20 or less.");
    await saves(jeepForm({ people: "six" }), managerCookie, 400, "A jeep line for six people");
    await saves(jeepForm({ label: "   " }), managerCookie, 400, "A jeep line with a blank label", "Enter the jeep line's label.");
    await saves(jeepForm({ label: "j".repeat(81) }), managerCookie, 400, "A jeep line with an 81 character label", "Enter a label of 80 characters or less.");
    await saves(jeepForm({ amount: "" }), managerCookie, 400, "A jeep line with a blank amount", "Enter an amount.");
    await saves(jeepForm({ amount: "-5" }), managerCookie, 400, "A jeep line with a negative amount");
    await saves(jeepForm({ amount: "10000001" }), managerCookie, 400, "A jeep line over the limit");
    await saves(jeepForm({ mode: "sea" }), managerCookie, 400, "A jeep line for an unknown mode", "Choose Road, Air, or Both.");
    const label = `T72 air jeep ${stamp}`;
    await saves(jeepForm({ place: place.toUpperCase() }), managerCookie, 200, "A Manager's air jeep line, the place typed in capitals");
    const [jeep] = await db.select().from(jeepLines).where(eq(jeepLines.label, label));
    if (!jeep || jeep.place !== place || jeep.mode !== "air" || jeep.people !== 6 || jeep.amount !== 20_000 || !jeep.live) throw new Error(`The jeep line is stored as ${JSON.stringify(jeep)}.`);
    const added = await lastActivity();
    if (added?.kind !== "jeep_line" || added.area !== "rates" || added.recordId !== String(jeep.id) || added.text !== `Added jeep line ${label}, ${place}, by air`) throw new Error(`The jeep add activity row is ${JSON.stringify(added)}.`);
    await saves(jeepForm({ label: label.toLowerCase() }), managerCookie, 400, "A second jeep line with the same label and mode", `${place} already has a jeep line named ${label.toLowerCase()} for that mode. Change it in the table.`);
    // A road jeep line is not added to an air quote, and the air jeep line is, for a guest too.
    await saves(jeepForm({ mode: "road", label: `T72 road jeep ${stamp}` }), managerCookie, 200, "A road jeep line");
    const withJeep = await airQuote(place, managerCookie);
    const jeepLine = withJeep.lines?.find((line) => line.label === label);
    if (jeepLine?.amount !== 20_000 || withJeep.lines?.some((line) => line.label.includes("road jeep"))) throw new Error(`The air quote has the jeep lines ${JSON.stringify(withJeep.lines?.map((line) => line.label))}.`);
    const guestJeep = await airQuote(place, "");
    if (guestJeep.total !== withJeep.total) throw new Error("A guest air quote does not add the jeep line the way a staff quote does.");

    // BR-137, BR-138: the Air fares tab. Refused saves, an Editor, and the fare in the quote.
    await saves(fareForm("30000"), editorCookie, 403, "An Editor's air fare");
    await saves(fareForm("30000", "T72 Nowhere"), managerCookie, 400, "An air fare for a place with no rates", "That place was not found. Choose a place that has rates.");
    for (const bad of ["abc", "-5", "10000001", "30 000"]) await saves(fareForm(bad), managerCookie, 400, `An air fare of "${bad}"`);
    await saves(fareForm("30000", place.toLowerCase()), managerCookie, 200, "A Manager's air fare of 30,000");
    const [fare] = await db.select().from(placeAirFares).where(eq(placeAirFares.place, place));
    if (fare?.fare !== 30_000) throw new Error("The air fare was not stored under the place's spelling.");
    const setRow = await lastActivity();
    if (setRow?.kind !== "air_fare" || setRow.area !== "rates" || setRow.recordId !== place || setRow.text !== `Set the air fare of ${place}, 30000`) throw new Error(`The air fare activity row is ${JSON.stringify(setRow)}.`);
    const priced = await airQuote(place, managerCookie);
    const pricedTicket = ticketLine(priced);
    if (pricedTicket?.amount !== 2 * 30_000 || !pricedTicket.working.includes("30,000") || !pricedTicket.working.includes(place)) throw new Error(`With a fare of 30,000, the ticket line is ${JSON.stringify(pricedTicket)}.`);
    const guestPriced = await airQuote(place, "");
    if (guestPriced.total !== priced.total || !guestPriced.total || guestPriced.total >= (withJeep.total ?? 0)) throw new Error(`The guest air quote with the fare is ${guestPriced.total}, the staff quote ${priced.total}.`);
    // A Skardu air quote still uses the Islamabad ticket.
    const skardu = await airQuote("Skardu Valley", managerCookie);
    if (!skardu.ok || ticketLine(skardu)?.amount !== 2 * catalog.air.islamabadTicket || ticketLine(skardu)?.working.includes(place)) throw new Error(`A Skardu air quote has the ticket line ${JSON.stringify(ticketLine(skardu))}.`);
    await saves(fareForm("35000"), managerCookie, 200, "Changing the air fare");
    if ((await lastActivity())?.text !== `Saved the air fare of ${place}, 35000`) throw new Error("Changing a fare did not write its own activity row.");
    await saves(fareForm("30000"), managerCookie, 200, "Setting the air fare back to 30,000");

    // BR-113: the flight ticket note of a package shows the place's own fare.
    for (const part of ["out_air", "back_air"] as const) await db.insert(dayPlans).values({ place, part, position: 0, title: `T72 ${part} ${stamp}`, overnight: "Town", sections: [] });
    const savedQuote = await officePost("/api/office/rates", formOf({ kind: "quote", place, startCity: "Islamabad", mode: "air", days: "3", adults: "2", children: "0", lapInfants: "0", seatInfants: "0", grade: "Deluxe", vehicle: "Gli Car", seasonPercent: "20" }), managerCookie);
    if (savedQuote.status !== 200 || !savedQuote.body.href) throw new Error(`The air quote save was refused: ${savedQuote.body.error ?? savedQuote.status}.`);
    const quoteId = Number(savedQuote.body.href.split("/").at(-1));
    made.push(quoteId);
    const note = (await (await fetch(`${siteBase()}/api/office/quotes/${quoteId}/package`, { headers: { cookie: managerCookie } })).text()).replace(/<!-- -->/g, "");
    const childFare = Math.round((30_000 * catalog.rules.childFarePercent) / 100);
    if (!note.includes("Rs. 30,000 per adult") || !note.includes(`Rs. ${childFare.toLocaleString("en-US")} per child`)) throw new Error("The flight ticket note does not show the place's own fare.");

    // Clearing a fare is an edit: the Islamabad ticket applies again. Clearing a place with none changes nothing.
    await saves(fareForm(""), managerCookie, 200, "Clearing the air fare");
    if ((await lastActivity())?.text !== `Cleared the air fare of ${place}, it uses the Islamabad ticket` || (await db.select().from(placeAirFares).where(eq(placeAirFares.place, place))).length !== 0) throw new Error("A cleared fare is still stored, or it wrote no activity row.");
    if (ticketLine(await airQuote(place, managerCookie))?.amount !== baseTicket.amount) throw new Error("After the fare is cleared, the ticket is not the Islamabad ticket again.");
    const rowsBeforeNoop = await activityCount();
    const noop = await officePost("/api/office/rates", fareForm(""), managerCookie);
    if (noop.status !== 200 || (await activityCount()) !== rowsBeforeNoop) throw new Error("Clearing a fare that is not set did not change nothing.");

    // BR-136, BR-03: only the Owner deletes a jeep line. A Manager and an Editor are refused with 403.
    await saves(formOf({ kind: "jeep_delete", id: jeep.id }), managerCookie, 403, "A Manager's jeep line delete", "Only the Owner can delete a price row.");
    await saves(formOf({ kind: "jeep_delete", id: jeep.id }), editorCookie, 403, "An Editor's jeep line delete");
    await saves(formOf({ kind: "jeep_delete", id: 999999 }), ownerCookie, 400, "A delete of a missing jeep line", "That jeep line was not found.");
    await saves(formOf({ kind: "jeep_delete", id: "abc" }), ownerCookie, 400, "A delete with a bad id");
    await saves(formOf({ kind: "jeep_delete", id: jeep.id }), ownerCookie, 200, "The Owner's jeep line delete");
    if ((await lastActivity())?.text !== `Deleted jeep line ${label}, ${place}` || (await db.select().from(jeepLines).where(eq(jeepLines.id, jeep.id))).length !== 0) throw new Error("The Owner's delete did not remove the jeep line or write its row.");
    const jeepsPage = (await officePage("/office/rates/jeeps", ownerCookie)).html.replace(/<!-- -->/g, "");
    const managerJeepsPage = (await officePage("/office/rates/jeeps", managerCookie)).html.replace(/<!-- -->/g, "");
    if (!jeepsPage.includes("Add jeep line") || !jeepsPage.includes("Delete") || !managerJeepsPage.includes("Add jeep line") || managerJeepsPage.includes("Delete<span")) throw new Error("The Jeep lines tab does not show Add jeep line to both and Delete to the Owner only.");
    const faresPage = (await officePage("/office/rates/air-fares", managerCookie)).html.replace(/<!-- -->/g, "");
    if (!faresPage.includes("Air fares by place") || !faresPage.includes(place) || !faresPage.includes('href="/office/rates/air-fares"')) throw new Error("The Air fares tab is missing, or does not list the place.");
    const editorFares = await fetch(`${siteBase()}/office/rates/air-fares`, { headers: { cookie: editorCookie }, redirect: "manual" });
    if (editorFares.status < 300 || editorFares.status >= 400) throw new Error(`The Air fares tab gave an Editor ${editorFares.status}, not a redirect.`);

    // BR-90: the place rename keeps the place's fare. A rename onto a place that already has a fare is refused
    // first, and changes no hotel, vehicle, or jeep row.
    await saves(fareForm("30000"), managerCookie, 200, "The fare again, before the rename");
    // A fare with no rate rows under its name, as a deleted place can leave, so the name is free as a place but taken
    // as a fare. The office screen cannot make one, so it is put in the table directly.
    await db.insert(placeAirFares).values({ place: other, fare: 41_000 });
    await saves(formOf({ kind: "place_rename", place, name: other }), managerCookie, 400, "A rename onto a place that has a fare", "An air fare already uses that place name. Choose another name.");
    await saves(formOf({ kind: "place_rename", place, name: renamed }), managerCookie, 200, "Renaming the place");
    const afterRename = await db.select().from(placeAirFares).where(inArray(placeAirFares.place, [place, renamed]));
    if (afterRename.length !== 1 || afterRename[0].place !== renamed || afterRename[0].fare !== 30_000) throw new Error(`After a rename, the fare is ${JSON.stringify(afterRename)}.`);
    if ((await db.select().from(hotelRates).where(eq(hotelRates.place, place))).length !== 0) throw new Error("A hotel row kept the old place name after the rename.");

    // A backup with the air fares restores into a copy.
    const file = await readBackupFile();
    if ((file.tables.place_air_fares?.length ?? 0) < 2) throw new Error("The backup does not hold the air fares.");
    await assertBackupRestoresIntoCopy(file);
  } finally {
    if (made.length > 0) await db.delete(quotes).where(inArray(quotes.id, made));
    const quoteIds = (await db.select({ id: quotes.id }).from(quotes)).map((row) => row.id).filter((id) => !baseQuoteIds.includes(id));
    if (quoteIds.length > 0) await db.delete(quotes).where(inArray(quotes.id, quoteIds));
    const planIds = (await db.select({ id: dayPlans.id }).from(dayPlans)).map((row) => row.id).filter((id) => !basePlanIds.includes(id));
    if (planIds.length > 0) await db.delete(dayPlans).where(inArray(dayPlans.id, planIds));
    await db.delete(placeAirFares).where(inArray(placeAirFares.place, names));
    await db.delete(jeepLines).where(inArray(jeepLines.place, names));
    await db.delete(vehicleRates).where(inArray(vehicleRates.place, names));
    await db.delete(hotelRates).where(inArray(hotelRates.place, names));
  }
}

// T-70 (BR-132 to BR-134, BR-138, design section 19): the hours rules, without the database.
function assertStopRules() {
  const stop = (hours: number, extra = false) => ({ hours, extra });
  if (hoursText(0.5, true) !== "about half an hour" || hoursText(1, true) !== "about 1 hour" || hoursText(1.5, true) !== "about 1.5 hours" || hoursText(2, true) !== "about 2 hours") {
    throw new Error("The hours text is not 'about half an hour', 'about 1 hour', 'about 1.5 hours', and 'about 2 hours'.");
  }
  if (hoursText(6.5) !== "6.5 hours" || hoursText(0.5) !== "half an hour" || hoursText(0) !== "0 hours") throw new Error("The plain hours text is wrong.");
  for (const bad of [0.3, 16.5, -1, 17, Number.NaN]) if (isHalfHour(bad)) throw new Error(`${bad} hours were accepted.`);
  for (const good of [0, 0.5, 1, 1.5, 16]) if (!isHalfHour(good)) throw new Error(`${good} hours were refused.`);
  // BR-132: 3 hours driving, about 2 at Shangrila, and about 1.5 at Upper Kachura make 6.5.
  if (dayHours({ driveHours: 3, stops: [stop(2), stop(1.5)] }) !== 6.5) throw new Error("A 3 hour drive and stops of 2 and 1.5 hours are not 6.5 hours.");
  if (dayHours({ driveHours: 0, stops: [] }) !== 0) throw new Error("A day with no hours has a total.");
  // BR-133: Long day is over the limit, not at it. Rushed day is any extra stop.
  const skardu = { driveHours: 3, stops: [stop(2), stop(1.5), stop(1)] };
  const flags = (day: { driveHours: number; stops: { hours: number; extra: boolean }[] }, limit: number) => JSON.stringify(dayFlags(day, limit));
  if (flags(skardu, 8) !== '{"long":false,"rushed":false}') throw new Error("A 7.5 hour day is Long or Rushed at an 8 hour limit.");
  if (flags(skardu, 7) !== '{"long":true,"rushed":false}') throw new Error("A 7.5 hour day is not Long at a 7 hour limit.");
  if (flags({ driveHours: 4, stops: [stop(2), stop(2)] }, 8) !== '{"long":false,"rushed":false}') throw new Error("An 8 hour day is Long at an 8 hour limit.");
  if (flags({ driveHours: 1, stops: [stop(1, true)] }, 8) !== '{"long":false,"rushed":true}') throw new Error("A day with an extra stop is not Rushed.");
  // packageDays carries the drive hours and stops of a day plan, and a free day has none.
  const plan = (id: number, part: DayPlanRow["part"], position: number, title: string, driveHours: number, stops: DayPlanRow["stops"]): DayPlanRow => ({
    id, place: "T70 Rules Place", part, position, title, overnight: "Town", pricePlace: null, sections: [], driveHours, stops,
  });
  const built = packageDays(
    { place: "T70 Rules Place", mode: "road", days: 4, startCity: "Lahore" },
    [plan(1, "out_road", 0, "Out", 5, []), plan(2, "middle", 0, "Middle", 3, [{ id: 1, name: "Shangrila from {ORIGIN}", hours: 2, extra: false, ticket: 0 }]), plan(3, "back_road", 0, "Back", 4, [])],
    [],
    [],
  );
  if (!built.ok || built.days.length !== 4) throw new Error("The T70 rules trip did not build 4 days.");
  const [out, middle, free] = built.days;
  if (out.driveHours !== 5 || middle.driveHours !== 3 || middle.stops.map((item) => `${item.name} ${item.hours}`).join() !== "Shangrila from Lahore 2") throw new Error("A package day lost its drive hours or its stops.");
  if (free.driveHours !== 0 || free.stops.length !== 0 || !free.free) throw new Error("A free day has drive hours or stops.");
}

type StopsReply = { ok?: boolean; error?: string; dayNotes?: { day: number; title: string; hours: number; long: boolean; rushed: boolean }[]; comfortHours?: number };

// T-70: the stops and hours of a day plan, through the routes. The Skardu Valley example of the T-70 row:
// a middle day with 3 drive hours and stops of 2, 1.5, and 1 hours, which is moved, changed, and deleted.
async function assertStopsAndHours(editorCookie: string, managerCookie: string) {
  assertStopRules();
  const place = "Skardu Valley";
  const stamp = Date.now();
  const before = (await db.select({ id: dayPlans.id }).from(dayPlans)).map((row) => row.id);
  const [rules] = await db.select().from(pricingRules).limit(1);
  if (!rules) throw new Error("The pricing rules are not stored.");
  if (rules.comfortHours !== 8) throw new Error(`The comfort limit starts at ${rules.comfortHours}, not 8.`);
  const current = {
    guidePerDay: rules.guidePerDay,
    breakfastPerPerson: rules.breakfastPerPerson,
    childFarePercent: rules.childFarePercent,
    lapInfantFare: rules.lapInfantFare,
    seatInfantFare: rules.seatInfantFare,
    peoplePerRoom: rules.peoplePerRoom,
  };
  const testPlace = `T70 Place ${stamp}`;
  const renamedPlace = `T70 Renamed ${stamp}`;
  const made: number[] = [];
  const middleTitle = `T70 Skardu middle ${stamp}`;
  const where = `day ${middleTitle}, ${place}, middle days`;
  const hoursError = (label: string) => `Enter ${label} from 0 to 16, in half hours, such as 1.5.`;
  const stored = async () => JSON.stringify([await db.select().from(dayPlans).orderBy(dayPlans.id), await db.select().from(dayPlanStops).orderBy(dayPlanStops.id), await db.select().from(pricingRules)]);
  // A good save writes one activity row. A refused save changes no day, stop, or rule and writes no row.
  const saves = async (form: FormData, cookie: string, status: number, what: string, error?: string, path = "/api/office/day-plans") => {
    const rowsBefore = await activityCount();
    const snapshot = await stored();
    const result = await officePost(path, form, cookie);
    if (result.status !== status) throw new Error(`${what} returned ${result.status}, not ${status}: ${result.body.error ?? ""}`);
    if (error && result.body.error !== error) throw new Error(`${what} said "${result.body.error ?? ""}", not "${error}".`);
    const written = (await activityCount()) - rowsBefore;
    if (written !== (status === 200 ? 1 : 0)) throw new Error(`${what} wrote ${written} activity rows.`);
    if (status !== 200 && (await stored()) !== snapshot) throw new Error(`${what} changed a stored day, stop, or rule.`);
    return result;
  };
  const lastActivity = async () => (await db.select().from(activity).orderBy(desc(activity.id)).limit(1))[0];
  const dayAdd = (part: string, title: string, driveHours: string | number) => dayForm({ action: "add", place, part, title, overnight: "Skardu", driveHours }, [["Morning", `${title}.`]]);
  const stopForm = (action: string, values: Record<string, string | number>) => formOf({ action, ...values });
  const stopsOf = async (dayId: number) => db.select().from(dayPlanStops).where(eq(dayPlanStops.dayPlanId, dayId)).orderBy(dayPlanStops.position, dayPlanStops.id);
  const names = async (dayId: number) => (await stopsOf(dayId)).map((row) => row.name).join(", ");
  const inOrder = async (dayId: number) => (await stopsOf(dayId)).every((row, index) => row.position === index);
  const deskDay = async (id: number) => (await dayPlansGet(`?place=${encodeURIComponent(place)}`, managerCookie)).body.desk?.days.find((row) => row.id === id);
  // The table row of the test day, so a day already in the place, with its own badges, does not count.
  const dayPage = async () => {
    const html = (await officePage(`/office/rates/day-plans?place=${encodeURIComponent(place)}`, managerCookie)).html.replace(/<!-- -->/g, "");
    const row = html.split("<tr").find((part) => part.includes(middleTitle));
    if (!row) throw new Error("The Day plans page does not list the test day.");
    return row.split("</tr>")[0];
  };
  const setComfort = (value: string) => officePost("/api/office/rates", rulesForm({ ...current, comfortHours: value }), managerCookie);
  const addStop = (dayId: number, name: string, hours: string | number, what = `Adding the stop ${name}`) => saves(stopForm("stop_add", { dayId, name, hours }), managerCookie, 200, what);

  try {
    // The way out and the way back, so the middle day is part of a Skardu Valley road package.
    await saves(dayAdd("out_road", `T70 Out ${stamp}`, 4), managerCookie, 200, "The way out day");
    await saves(dayAdd("back_road", `T70 Back ${stamp}`, 5), managerCookie, 200, "The way back day");

    // Drive hours of 0.3, 16.5, -1, a word, a blank, and 1.25 are refused. A good value is stored, and a
    // save that does not send it keeps it.
    for (const bad of ["0.3", "16.5", "-1", "abc", "", "1.25"]) {
      await saves(dayAdd("middle", middleTitle, bad), managerCookie, 400, `A day with drive hours of "${bad}"`, hoursError("the drive hours"));
    }
    await saves(dayAdd("middle", middleTitle, 3), managerCookie, 200, "The Skardu middle day with 3 drive hours");
    const [day] = await db.select().from(dayPlans).where(eq(dayPlans.title, middleTitle));
    if (!day || day.driveHours !== 3 || day.place !== place || day.part !== "middle") throw new Error(`The middle day is stored as ${JSON.stringify(day)}.`);
    await saves(dayForm({ action: "update", id: day.id, title: middleTitle, overnight: "Skardu" }), managerCookie, 200, "A day save with no drive hours");
    if ((await deskDay(day.id))?.driveHours !== 3) throw new Error("A day save with no drive hours changed them.");

    // An Editor is refused, and so is a bad stop, each with its message and no change.
    await saves(stopForm("stop_add", { dayId: day.id, name: "Editor stop", hours: 1 }), editorCookie, 403, "An Editor's stop add");
    for (const bad of ["0.3", "16.5", "-1", "abc", "", "17"]) {
      await saves(stopForm("stop_add", { dayId: day.id, name: "Bad hours", hours: bad }), managerCookie, 400, `A stop of "${bad}" hours`, hoursError("the hours at the stop"));
    }
    await saves(stopForm("stop_add", { dayId: day.id, name: "   ", hours: 1 }), managerCookie, 400, "A stop with a blank name", "Enter the stop name.");
    await saves(stopForm("stop_add", { dayId: day.id, name: "n".repeat(81), hours: 1 }), managerCookie, 400, "A stop name of 81 characters", "Enter the stop name of 80 characters or less.");
    await saves(stopForm("stop_add", { dayId: 999999, name: "Nowhere", hours: 1 }), managerCookie, 400, "A stop on a missing day", "That day was not found.");
    await saves(stopForm("stop_add", { dayId: "abc", name: "Nowhere", hours: 1 }), managerCookie, 400, "A stop on a bad day id", "That day was not found.");
    await saves(stopForm("stop_update", { id: 999999, name: "Nowhere", hours: 1 }), managerCookie, 400, "A change to a missing stop", "That stop was not found.");

    // The three stops: 2, 1.5, and 1 hours. Each save writes one activity row on the day.
    await addStop(day.id, "Shangrila", 2);
    const added = await lastActivity();
    if (added?.area !== "rates" || added.kind !== "day_plan" || added.recordId !== String(day.id) || added.text !== `Added stop Shangrila to ${where}`) throw new Error(`The stop add activity row is ${JSON.stringify(added)}.`);
    await addStop(day.id, "Upper Kachura", "1.5");
    await addStop(day.id, "Sheosar", 1);
    if ((await names(day.id)) !== "Shangrila, Upper Kachura, Sheosar" || !(await inOrder(day.id))) throw new Error("The three stops are not stored in order.");
    const total = async () => {
      const row = await deskDay(day.id);
      if (!row) throw new Error("The day is not on the Day plans route.");
      return { row, hours: dayHours(row), flags: dayFlags(row, rules.comfortHours) };
    };
    let now = await total();
    if (now.row.stops.length !== 3 || now.hours !== 7.5 || now.flags.long || now.flags.rushed) throw new Error(`The day shows ${now.hours} hours, ${JSON.stringify(now.flags)}.`);
    let page = await dayPage();
    if (!page.includes("7.5 hours") || page.includes("Long day") || page.includes("Rushed day")) throw new Error("The Day plans page does not show 7.5 hours with no badge.");

    // BR-133: the comfort limit is a pricing rule in half hours. At 7, the 7.5 hour day is a Long day. A bad value
    // is refused, and an Editor still cannot save the rules.
    for (const bad of ["7.3", "16.5", "-1", "abc", ""]) {
      await saves(rulesForm({ ...current, comfortHours: bad }), managerCookie, 400, `A comfort limit of "${bad}"`, hoursError("the comfort limit"), "/api/office/rates");
    }
    await saves(rulesForm({ ...current, comfortHours: 7 }), editorCookie, 403, "An Editor's comfort limit", undefined, "/api/office/rates");
    if ((await setComfort("7")).status !== 200) throw new Error("A Manager could not set the comfort limit to 7.");
    if ((await dayPlansGet(`?place=${encodeURIComponent(place)}`, managerCookie)).body.desk?.comfortHours !== 7) throw new Error("The Day plans route does not give the comfort limit of 7.");
    page = await dayPage();
    if (!page.includes("Long day") || !page.includes("7.5 hours")) throw new Error("With a comfort limit of 7, the 7.5 hour day is not a Long day.");
    const rulesPage = (await officePage("/office/rates/rules", managerCookie)).html.replace(/<!-- -->/g, "");
    if (!rulesPage.includes('name="comfortHours"') || !rulesPage.includes("Comfort limit, hours in a day") || !rulesPage.includes('value="7"')) throw new Error("The Pricing rules tab does not show the comfort limit of 7.");
    if ((await setComfort("8")).status !== 200) throw new Error("A Manager could not set the comfort limit back to 8.");
    if ((await dayPage()).includes("Long day")) throw new Error("With a comfort limit of 8, the 7.5 hour day is still a Long day.");

    // Move the last stop up, then the order is numbered again from 0. The first cannot go up, nor the last down.
    const [shangrila, , sheosar] = await stopsOf(day.id);
    await saves(stopForm("stop_move", { id: sheosar.id, direction: "up" }), managerCookie, 200, "Moving a stop up");
    if ((await names(day.id)) !== "Shangrila, Sheosar, Upper Kachura" || !(await inOrder(day.id))) throw new Error(`After a move, the stops are ${await names(day.id)}.`);
    const moved = await lastActivity();
    if (moved?.kind !== "day_plan" || moved.text !== `Moved stop Sheosar up to stop 2, ${where}`) throw new Error(`The stop move activity row is ${moved?.text}.`);
    await saves(stopForm("stop_move", { id: shangrila.id, direction: "up" }), managerCookie, 400, "Moving the first stop up", "That stop is already first.");
    const last = (await stopsOf(day.id)).at(-1);
    await saves(stopForm("stop_move", { id: last?.id ?? 0, direction: "down" }), managerCookie, 400, "Moving the last stop down", "That stop is already last.");
    await saves(stopForm("stop_move", { id: shangrila.id, direction: "sideways" }), managerCookie, 400, "A stop move with no direction", "Choose up or down.");

    // Change Sheosar from 1 to 2 hours: 3 + 2 + 2 + 1.5 is 8.5, so the day is a Long day at the limit of 8.
    await saves(stopForm("stop_update", { id: sheosar.id, name: "Sheosar", hours: 2 }), managerCookie, 200, "Changing a stop");
    const changed = await lastActivity();
    if (changed?.text !== `Changed stop Sheosar, ${where}`) throw new Error(`The stop change activity row is ${changed?.text}.`);
    await saves(stopForm("stop_update", { id: sheosar.id, name: "Sheosar", hours: "0.3" }), managerCookie, 400, "A stop changed to 0.3 hours", hoursError("the hours at the stop"));
    now = await total();
    if (now.hours !== 8.5 || !now.flags.long || now.flags.rushed) throw new Error(`After the change, the day shows ${now.hours} hours, ${JSON.stringify(now.flags)}.`);
    page = await dayPage();
    if (!page.includes("Long day") || !page.includes("8.5 hours") || page.includes("Rushed day")) throw new Error("The Day plans page does not show 8.5 hours as a Long day.");
    // An extra stop makes the day Rushed.
    const kachura = (await stopsOf(day.id)).find((row) => row.name === "Upper Kachura");
    await saves(stopForm("stop_update", { id: kachura?.id ?? 0, name: "Upper Kachura", hours: 1.5, extra: "on" }), managerCookie, 200, "Marking a stop extra");
    page = await dayPage();
    if (!page.includes("Rushed day") || !page.includes("Long day")) throw new Error("The Day plans page does not show Long day and Rushed day.");

    // A 0.5 hour stop and a 0 hour stop, for the document. The day is now 9 hours.
    await addStop(day.id, "Quick photo", 0.5);
    await addStop(day.id, "Roadside view", 0);

    // The Package tab and the document, for a saved 3 day Skardu Valley road quote.
    const dayCount = await db.select({ part: dayPlans.part }).from(dayPlans).where(eq(dayPlans.place, place));
    const tripDays = dayCount.filter((row) => ["out_road", "middle", "back_road"].includes(row.part)).length;
    const saved = await officePost("/api/office/rates", formOf({ kind: "quote", place, startCity: "Islamabad", mode: "road", days: String(tripDays), adults: "2", children: "0", lapInfants: "0", seatInfants: "0", grade: "Deluxe", vehicle: "Gli Car", seasonPercent: "20" }), managerCookie);
    if (saved.status !== 200 || !saved.body.href) throw new Error(`The Skardu Valley quote save was refused: ${saved.body.error ?? saved.status}.`);
    const quoteId = Number(saved.body.href.split("/").at(-1));
    made.push(quoteId);
    const quoteGet = async (cookie: string) => {
      const response = await fetch(`${siteBase()}/api/office/quotes/${quoteId}`, { headers: { cookie } });
      return { status: response.status, body: (await response.json().catch(() => ({}))) as StopsReply };
    };
    if ((await quoteGet(editorCookie)).status !== 403) throw new Error("An Editor read the saved quote's package tab data.");
    const notes = async () => (await quoteGet(managerCookie)).body.dayNotes ?? [];
    let note = (await notes()).find((row) => row.title === middleTitle);
    if (!note || note.hours !== 9 || !note.long || !note.rushed) throw new Error(`The Package tab data for the middle day is ${JSON.stringify(note)}.`);
    const outNote = (await notes()).find((row) => row.title === `T70 Out ${stamp}`);
    if (!outNote || outNote.hours !== 4 || outNote.long || outNote.rushed) throw new Error(`The Package tab data for the way out is ${JSON.stringify(outNote)}.`);
    const packagePage = (await officePage(`/office/rates/quotes/${quoteId}?tab=package`, managerCookie)).html.replace(/<!-- -->/g, "");
    if (!packagePage.includes("Day hours") || !packagePage.includes("Long day") || !packagePage.includes("Rushed day") || !packagePage.includes("9 hours")) throw new Error("The Package tab does not show the Long day and Rushed day.");
    // The comfort limit changes which days are Long on this screen too, and the day stays saveable.
    await setComfort("10");
    note = (await notes()).find((row) => row.title === middleTitle);
    if (!note || note.long || !note.rushed) throw new Error(`With a comfort limit of 10, the Package tab data is ${JSON.stringify(note)}.`);
    await setComfort("8");
    const document = await fetch(`${siteBase()}/api/office/quotes/${quoteId}/package`, { headers: { cookie: managerCookie } });
    const html = (await document.text()).replace(/<!-- -->/g, "");
    if (document.status !== 200) throw new Error(`The package document returned ${document.status}.`);
    const stopsLine = "Shangrila, about 2 hours · Sheosar, about 2 hours · Upper Kachura, about 1.5 hours · Quick photo, about half an hour · Roadside view";
    if (!html.includes(stopsLine)) throw new Error("The package document does not list the stops with their hours.");
    // Each day is one table row of the document. Only the test days are read, so a day already in the place does not count.
    const docRow = (title: string) => {
      const row = html.split("<tr").find((part) => part.includes(title));
      if (!row) throw new Error(`The package document has no day ${title}.`);
      return row.split("</tr>")[0];
    };
    const middleRow = docRow(middleTitle);
    if (html.includes("Roadside view, about") || !middleRow.includes("About 9 hours") || (middleRow.match(/>Stops</g) ?? []).length !== 1) throw new Error("A 0 hour stop shows hours, or the day total or the Stops line is missing.");
    if (/rushed|extra stop/i.test(html)) throw new Error("The package document shows the Extra mark.");
    for (const title of [`T70 Out ${stamp}`, `T70 Back ${stamp}`]) {
      const row = docRow(title);
      if (row.includes(">Stops<") || row.includes("About ")) throw new Error(`The day ${title} has no stops but shows a Stops line or a total.`);
    }

    // A stop is deleted, and the rest are numbered again.
    await saves(stopForm("stop_delete", { id: (await stopsOf(day.id)).find((row) => row.name === "Roadside view")?.id ?? 0 }), managerCookie, 200, "Deleting a stop");
    const deleted = await lastActivity();
    if (deleted?.text !== `Deleted stop Roadside view, ${where}` || !(await inOrder(day.id)) || (await names(day.id)) !== "Shangrila, Sheosar, Upper Kachura, Quick photo") throw new Error(`After a delete, the stops are ${await names(day.id)}.`);
    await saves(stopForm("stop_delete", { id: 999999 }), managerCookie, 400, "Deleting a missing stop", "That stop was not found.");

    // Twelve stops fit, and the 13th is refused.
    for (let number = 5; number <= 12; number += 1) await addStop(day.id, `T70 stop ${number}`, 0.5, `Adding stop ${number}`);
    await saves(stopForm("stop_add", { dayId: day.id, name: "The 13th", hours: 1 }), managerCookie, 400, "A 13th stop", "A day can have up to 12 stops.");
    if ((await stopsOf(day.id)).length !== 12) throw new Error("The day does not have 12 stops.");

    // BR-90: renaming a rate place keeps its day plans, with their drive hours and stops.
    await db.insert(hotelRates).values({ place: testPlace, startCity: "Air", grade: "Deluxe", twin: 1000, triple: 1200 });
    await saves(dayForm({ action: "add", place: testPlace, part: "middle", title: `T70 Rename day ${stamp}`, overnight: "Town", driveHours: "2.5" }), managerCookie, 200, "A day for the place to rename");
    const [renameDay] = await db.select().from(dayPlans).where(eq(dayPlans.title, `T70 Rename day ${stamp}`));
    await addStop(renameDay.id, "Rename stop", 1.5);
    const rename = await officePost("/api/office/rates", formOf({ kind: "place_rename", place: testPlace, name: renamedPlace }), managerCookie);
    if (rename.status !== 200) throw new Error(`Renaming the test place returned ${rename.status}: ${rename.body.error ?? ""}`);
    const [afterRename] = await db.select().from(dayPlans).where(eq(dayPlans.id, renameDay.id));
    const keptStops = await stopsOf(renameDay.id);
    if (afterRename?.place !== renamedPlace || afterRename.driveHours !== 2.5 || keptStops.length !== 1 || keptStops[0].name !== "Rename stop" || keptStops[0].hours !== 1.5) {
      throw new Error(`After a rename, the day is ${JSON.stringify(afterRename)} with the stops ${JSON.stringify(keptStops)}.`);
    }

    // A backup with the stops restores into a copy. A backup from before T-70, with no stops, no air fares, no
    // drive hours, no comfort limit, and no styles, restores with the starting values.
    const file = await readBackupFile();
    if ((file.tables.day_plan_stops?.length ?? 0) < 13 || !Array.isArray(file.tables.place_air_fares)) throw new Error("The backup does not hold the stops.");
    await assertBackupRestoresIntoCopy(file);
    const old = JSON.parse(JSON.stringify(file)) as BackupFile;
    delete old.tables.day_plan_stops;
    delete old.tables.place_air_fares;
    for (const row of old.tables.day_plans) delete row.driveHours;
    for (const row of old.tables.pricing_rules) delete row.comfortHours;
    for (const row of old.tables.tours) delete row.style;
    for (const row of old.tables.quote_packages) delete row.style;
    await restoreIntoCopy(old, async (copy) => {
      const copyDays = await copy.select().from(dayPlans);
      if (copyDays.length !== file.tables.day_plans.length || copyDays.some((row) => row.driveHours !== 0)) throw new Error("A backup from before T-70 did not restore its days with 0 drive hours.");
      if ((await copy.select().from(dayPlanStops)).length !== 0) throw new Error("A backup from before T-70 restored stops.");
      const [copyRules] = await copy.select().from(pricingRules);
      if (copyRules?.comfortHours !== 8) throw new Error("A backup from before T-70 did not restore a comfort limit of 8.");
      if ((await copy.select({ style: tours.style }).from(tours)).some((row) => row.style !== null)) throw new Error("A backup from before T-70 restored a tour style.");
    });

    // Deleting the day deletes its stops, with one activity row.
    await saves(dayForm({ action: "delete", id: day.id }), managerCookie, 200, "Deleting the middle day");
    if ((await stopsOf(day.id)).length !== 0) throw new Error("A deleted day kept its stops.");
  } finally {
    if (made.length > 0) await db.delete(quotes).where(inArray(quotes.id, made));
    const added = (await db.select({ id: dayPlans.id }).from(dayPlans)).map((row) => row.id).filter((id) => !before.includes(id));
    if (added.length > 0) await db.delete(dayPlans).where(inArray(dayPlans.id, added));
    await db.delete(hotelRates).where(inArray(hotelRates.place, [testPlace, renamedPlace]));
    await db.update(pricingRules).set({ comfortHours: rules.comfortHours });
  }
}

// T-73 (BR-139, BR-140, BR-144, BR-150, design section 20): the next date after today, in Pakistan time, with
// this month and day. A check that needs a date uses it, so it does not go stale.
function nextDateOf(month: number, day: number, now = new Date()) {
  const today = pakistanToday(now);
  const text = (year: number) => `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const year = Number(today.slice(0, 4));
  return text(text(year) > today ? year : year + 1);
}

// The code, season, and travel date rules, without the database.
async function assertSeasonRules() {
  const winter = STARTING_SEASONS[3];
  const nameOn = (date: string) => seasonFor(date, STARTING_SEASONS)?.name ?? null;
  const expected: [string, string | null][] = [
    ["2026-10-15", "Autumn"], ["2026-10-09", null], ["2026-10-10", "Autumn"], ["2026-11-30", "Autumn"], ["2026-12-01", "Winter"],
    ["2027-01-15", "Winter"], ["2027-03-30", "Winter"], ["2027-03-31", null], ["2027-04-01", "Blossom"], ["2027-04-30", "Blossom"],
    ["2027-05-01", "Summer"], ["2027-09-30", "Summer"], ["2027-10-05", null],
    // 29 February is read as 28 February, so it is in Winter, which runs across the new year.
    ["2028-02-29", "Winter"],
  ];
  for (const [date, name] of expected) if (nameOn(date) !== name) throw new Error(`${date} is in ${nameOn(date)}, not ${name}.`);
  if (seasonFor(null, STARTING_SEASONS) !== null || seasonFor("", STARTING_SEASONS) !== null || seasonFor("2027-02-30", STARTING_SEASONS) !== null) throw new Error("No date, a blank date, or a date that does not exist has a season.");
  if (winter.fromMonth !== 12 || winter.toMonth !== 3) throw new Error("Winter does not run across the new year.");
  for (const [month, day] of [[2, 29], [4, 31], [6, 31], [13, 1], [1, 0], [0, 5]]) if (isSeasonDay(month, day)) throw new Error(`${day}/${month} was accepted as a season day.`);
  for (const [month, day] of [[2, 28], [12, 31], [1, 1], [4, 30], [10, 31]]) if (!isSeasonDay(month, day)) throw new Error(`${day}/${month} was refused as a season day.`);
  const share = (fromMonth: number, fromDay: number, toMonth: number, toDay: number) => overlappingSeason({ fromMonth, fromDay, toMonth, toDay }, STARTING_SEASONS)?.name ?? null;
  if (share(3, 20, 4, 2) === null || share(12, 25, 1, 5) !== "Winter" || share(10, 1, 10, 9) !== null || share(3, 31, 3, 31) !== null || share(9, 1, 10, 10) !== "Summer") {
    throw new Error("The season overlap rule is wrong.");
  }

  // BR-140: a guest date before today in Pakistan time is refused, and so is a date more than 3 years ahead.
  const noon = new Date("2026-12-03T10:00:00Z");
  const readAs = (value: string, audience: "guest" | "office", now = noon) => readTravelDate(value, audience, now);
  if (readAs("", "guest").ok !== true || readAs("  ", "office").ok !== true) throw new Error("A blank travel date was refused.");
  if (readAs("2026-12-02", "guest").ok || !readAs("2026-12-03", "guest").ok || !readAs("2026-12-02", "office").ok || !readAs("2020-01-15", "office").ok) throw new Error("The past-date rule is wrong.");
  if (!readAs("2029-12-03", "guest").ok || readAs("2029-12-04", "guest").ok || readAs("2029-12-04", "office").ok) throw new Error("The 3-year rule is wrong.");
  for (const bad of ["2027-02-30", "2027-02-29", "2027-04-31", "2027-13-01", "2027-2-3", "15 October 2027", "2027-10-15T10:00"]) {
    if (readAs(bad, "guest").ok || readAs(bad, "office").ok) throw new Error(`The travel date ${bad} was accepted.`);
  }
  if (!readAs("2028-02-29", "guest").ok) throw new Error("29 February 2028 is a real date, but it was refused.");
  // 01:30 on 4 December in Pakistan is still 3 December in UTC, and today is the 4th.
  const late = new Date("2026-12-03T20:30:00Z");
  if (pakistanToday(late) !== "2026-12-04" || readAs("2026-12-03", "guest", late).ok || !readAs("2026-12-04", "guest", late).ok) throw new Error("Today is not read in Pakistan time.");
  if (lastTravelDate("2028-02-29") !== "2031-02-28") throw new Error("Three years after 29 February 2028 is not 28 February 2031.");

  // BR-144: the code is TWM- and 6 characters from the alphabet, and a typed code is trimmed and upper-cased.
  if (QUOTE_CODE_ALPHABET !== "ABCDEFGHJKLMNPQRSTUVWXYZ23456789") throw new Error("The code alphabet changed.");
  const seen = new Set<string>();
  for (let draw = 0; draw < 3000; draw += 1) {
    const code = newQuoteCode();
    if (!/^TWM-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/.test(code) || /[01OI]/.test(code.slice(4))) throw new Error(`The code ${code} is not TWM- and 6 allowed characters.`);
    seen.add(code);
  }
  if (seen.size < 2990) throw new Error("The codes are not drawn at random.");
  if (readQuoteCode("  twm-abc234 ") !== "TWM-ABC234" || readQuoteCode("abc234") !== "TWM-ABC234" || readQuoteCode("TWM-ABC10O") !== null || readQuoteCode("TWM-ABC23") !== null || readQuoteCode("") !== null) {
    throw new Error("A typed code is not trimmed and read in upper case.");
  }
  // A code the unique index refuses is drawn again. Any other error stops.
  const taken = { code: "23505", constraint_name: "quotes_code_idx" };
  let tries = 0;
  const kept = await insertWithCode(async (code) => {
    tries += 1;
    if (tries < 3) throw taken;
    return code;
  });
  if (tries !== 3 || !/^TWM-/.test(kept)) throw new Error(`A refused code was drawn again ${tries} times.`);
  let other = 0;
  await insertWithCode(async () => {
    other += 1;
    throw { code: "23505", constraint_name: "some_other_idx" };
  }).then(
    () => {
      throw new Error("A unique violation of another index was swallowed.");
    },
    (error: unknown) => {
      if (other !== 1 || (error as { constraint_name?: string }).constraint_name !== "some_other_idx") throw new Error("An error of another index was drawn again.");
    },
  );

  // BR-140: the margin order in buildQuote. A sent margin first, then the season's margin, then BR-22.
  const catalog = await loadCatalog();
  const plans = STARTING_SEASONS.map((season, index) => ({ id: index + 1, ...season, margin: season.name === "Autumn" ? 25 : null }));
  const trip: QuoteInput = { ...SKARDU_QUOTE, mode: "road" };
  const priced = (extra: Partial<QuoteInput>, withPlans = true) => {
    const quote = buildQuote({ ...trip, ...extra }, { ...catalog, seasonPlans: withPlans ? plans : [] });
    if (!quote.ok) throw new Error(quote.error);
    return quote;
  };
  const none = priced({});
  const autumn = priced({ travelDate: "2026-10-15" });
  if (autumn.seasonName !== "Autumn" || autumn.seasonPercent !== 25 || autumn.profit !== Math.round((autumn.subtotal * 25) / 100)) throw new Error("A date in Autumn is not priced at the season's margin.");
  if (autumn.subtotal !== none.subtotal) throw new Error("A season changed the subtotal.");
  const winterQuote = priced({ travelDate: "2027-01-15" });
  if (winterQuote.seasonName !== "Winter" || winterQuote.seasonPercent !== catalog.seasonPercent || winterQuote.total !== none.total) throw new Error("A season with no margin did not use the BR-22 margin.");
  const outside = priced({ travelDate: "2026-10-05" });
  if (outside.seasonName !== null || outside.seasonPercent !== catalog.seasonPercent || outside.total !== none.total) throw new Error("A date in no season did not use the BR-22 margin.");
  const sent = priced({ travelDate: "2026-10-15", seasonPercent: 30 });
  if (sent.seasonPercent !== 30 || sent.seasonName !== "Autumn") throw new Error("A sent margin did not come before the season's margin.");
  const sentZero = priced({ travelDate: "2026-10-15", seasonPercent: 0 });
  if (sentZero.seasonPercent !== 0 || sentZero.profit !== 0) throw new Error("A sent margin of 0 did not come before the season's margin.");
  if (priced({ travelDate: "2026-10-15" }, false).total !== none.total || none.seasonName !== null) throw new Error("With no season plans, a travel date changed the total.");
}

// T-73: the migration, run on a copy database that holds quotes with no code. Each gets a different code, the four
// starting seasons have no margin, and running it again changes nothing.
async function assertPhase3Migration() {
  const copyUrl = new URL(process.env.DATABASE_URL ?? "");
  copyUrl.pathname = `/${RESTORE_COPY}`;
  await sql.unsafe(`drop database if exists ${RESTORE_COPY} with (force)`);
  await sql.unsafe(`create database ${RESTORE_COPY}`);
  const copySql = postgres(copyUrl.toString(), { max: 1, onnotice: () => {} });
  try {
    const pushed = await runWithDatabase("npx", ["drizzle-kit", "push", "--force"], copyUrl.toString());
    if (pushed.code !== 0) throw new Error(`The copy database did not get its tables: ${pushed.output.slice(-300)}`);
    // The copy has the T-73 tables from schema.ts. Put the quotes table back as it was before T-73.
    await copySql.unsafe(`alter table quotes alter column code drop not null; drop index quotes_code_idx; delete from season_plans; delete from vehicle_fuel;`);
    await copySql.unsafe(`insert into quotes (place, start_city, mode, days, adults, children, lap_infants, seat_infants, grade, vehicle, guide, meals, season_percent, subtotal, profit, total)
      select 'T73 Old quote ' || g, 'Islamabad', 'road', 5, 2, 0, 0, 0, 'Deluxe', 'Gli Car', false, false, 20, 117000, 23400, 140400 from generate_series(1, 60) g`);
    const migration = readFileSync(path.join(process.cwd(), "drizzle", "0012_phase3.sql"), "utf8");
    await copySql.unsafe(migration);
    const codesOf = async () => (await copySql`select code from quotes order by id`).map((row) => String(row.code));
    const codes = await codesOf();
    if (codes.length !== 60 || new Set(codes).size !== 60 || codes.some((code) => !/^TWM-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/.test(code))) throw new Error("After the migration, each existing quote does not have a different code.");
    const totals = await copySql`select count(*)::int as quotes, min(total)::int as low, max(total)::int as high, count(*) filter (where source = 'office' and travel_date is null and season_name is null and flights = '')::int as plain from quotes`;
    if (totals[0].quotes !== 60 || totals[0].low !== 140400 || totals[0].high !== 140400 || totals[0].plain !== 60) throw new Error("The migration changed an existing quote.");
    const [notNull] = await copySql`select is_nullable from information_schema.columns where table_name = 'quotes' and column_name = 'code'`;
    const [index] = await copySql`select indexdef from pg_indexes where indexname = 'quotes_code_idx'`;
    if (notNull?.is_nullable !== "NO" || !String(index?.indexdef).includes("UNIQUE")) throw new Error("The code column is not set to not null with a unique index.");
    const starting = await copySql`select name, from_month, from_day, to_month, to_day, margin from season_plans order by sort_order`;
    const want = STARTING_SEASONS.map((season) => `${season.name} ${season.fromMonth}/${season.fromDay} ${season.toMonth}/${season.toDay} none`).join(", ");
    const got = starting.map((row) => `${row.name} ${row.from_month}/${row.from_day} ${row.to_month}/${row.to_day} ${row.margin === null ? "none" : row.margin}`).join(", ");
    if (got !== want) throw new Error(`The migration's seasons are ${got}, not ${want}.`);
    const fuel = await copySql`select vehicle, fuel, km_per_liter::float as km from vehicle_fuel order by vehicle`;
    if (JSON.stringify(fuel.map((row) => [row.vehicle, row.fuel, row.km])) !== JSON.stringify([["gli car", "petrol", 14], ["prado", "diesel", 5]])) throw new Error("The migration's vehicle_fuel rows are wrong.");
    // Running it again changes nothing.
    await copySql.unsafe(migration);
    if (JSON.stringify(await codesOf()) !== JSON.stringify(codes) || (await copySql`select 1 from season_plans`).length !== 4 || (await copySql`select 1 from vehicle_fuel`).length !== 2) throw new Error("Running the migration again changed the codes, the seasons, or the fuel rows.");
    // A code is never used twice.
    const clash = await copySql.unsafe(`update quotes set code = (select code from quotes order by id limit 1) where id = (select max(id) from quotes)`).then(() => false, () => true);
    if (!clash) throw new Error("Two quotes can have the same code.");
  } finally {
    await copySql.end({ timeout: 5 });
    await sql.unsafe(`drop database if exists ${RESTORE_COPY} with (force)`);
  }
}

type SeasonReply = { ok?: boolean; error?: string; total?: number; subtotal?: number; profit?: number; seasonPercent?: number; seasonName?: string | null; lines?: unknown };

async function seasonQuote(extra: Record<string, unknown>, cookie: string) {
  const response = await fetch(`${siteBase()}/api/quote`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify({ ...SKARDU_QUOTE, ...extra }),
  });
  return { status: response.status, body: (await response.json()) as SeasonReply };
}

function seasonForm(kind: string, values: Record<string, string | number>) {
  return formOf({ kind, ...values });
}

// T-73: the Seasons tab, the travel date through the routes, the saved quote, and a backup from before T-73.
async function assertSeasonPlans(editorCookie: string, managerCookie: string) {
  await assertSeasonRules();
  await assertPhase3Migration();

  const [activityBefore] = await db.select({ id: max(activity.id) }).from(activity);
  const startRows = await db.select().from(seasonPlans).orderBy(seasonPlans.id);
  const made: number[] = [];
  const lastActivity = async () => (await db.select().from(activity).orderBy(desc(activity.id)).limit(1))[0];
  const activityRows = async () => (await db.select({ value: count() }).from(activity))[0].value;
  const plansNow = async () => JSON.stringify(await db.select().from(seasonPlans).orderBy(seasonPlans.id));
  try {
    // The four starting seasons, with no margin, and the starting vehicle_fuel rows. Every table of design section 20 is there.
    const starting = STARTING_SEASONS.map((season) => `${season.name} ${season.fromMonth}/${season.fromDay} ${season.toMonth}/${season.toDay}`).join(", ");
    const have = startRows.map((row) => `${row.name} ${row.fromMonth}/${row.fromDay} ${row.toMonth}/${row.toDay}`).join(", ");
    if (have !== starting || startRows.some((row) => row.margin !== null)) throw new Error(`The seasons are ${have}, with margins ${startRows.map((row) => row.margin).join(", ")}. They should be ${starting}, with no margin.`);
    const autumnRow = startRows.find((row) => row.name === "Autumn");
    if (!autumnRow) throw new Error("There is no Autumn season.");
    const tablesThere = await sql`select table_name from information_schema.tables where table_name in ('season_plans', 'vehicle_fuel', 'route_km', 'guide_rates', 'guest_quote_saves')`;
    if (tablesThere.length !== 5) throw new Error("The Phase 3 tables are not all there.");
    const fuelRows = await db.select().from(vehicleFuel);
    if (!["gli car petrol 14", "prado diesel 5"].every((line) => fuelRows.some((row) => `${row.vehicle} ${row.fuel} ${row.kmPerLiter}` === line))) throw new Error("The starting vehicle_fuel rows are missing.");
    const [rules] = await db.select().from(pricingRules).limit(1);
    if (rules && (rules.petrolPerLiter !== null || rules.dieselPerLiter !== null)) throw new Error("A fuel price has a value before the office typed one.");

    // With every margin null, a quote on any date is the Skardu quote as before: 117,000 and 20 percent.
    const baseline = await seasonQuote({}, managerCookie);
    if (baseline.body.subtotal !== 117000 || baseline.body.profit !== 23400 || baseline.body.total !== 140400 || baseline.body.seasonName !== null) {
      throw new Error(`The Skardu test quote with no date was ${baseline.body.total}.`);
    }
    const october15 = nextDateOf(10, 15);
    const october5 = nextDateOf(10, 5);
    const january15 = nextDateOf(1, 15);
    for (const date of [october15, october5, january15, nextDateOf(5, 20), nextDateOf(4, 15)]) {
      const dated = await seasonQuote({ travelDate: date }, managerCookie);
      if (dated.status !== 200 || dated.body.total !== 140400 || dated.body.seasonPercent !== 20) throw new Error(`With every season margin empty, the Skardu quote dated ${date} was ${dated.body.total}.`);
    }
    if ((await seasonQuote({ travelDate: october15 }, managerCookie)).body.seasonName !== "Autumn") throw new Error("A quote dated the next 15 October does not show Autumn.");

    // An Editor is refused with 403 on every Seasons save, and nothing changes. Not signed in is 401.
    const plansBefore = await plansNow();
    const activityCount = await activityRows();
    const autumnValues = { id: autumnRow.id, name: "Autumn", fromMonth: 10, fromDay: 10, toMonth: 11, toDay: 30 };
    for (const [kind, values] of [["season_plan_save", { ...autumnValues, margin: 25 }], ["season_plan_add", { name: "T73 Editor", fromMonth: 10, fromDay: 1, toMonth: 10, toDay: 2, margin: "" }], ["season_plan_delete", { id: autumnRow.id }]] as const) {
      const refused = await officePost("/api/office/rates", seasonForm(kind, values), editorCookie);
      if (refused.status !== 403 || refused.body.ok) throw new Error(`An Editor's ${kind} returned ${refused.status}.`);
      const signedOut = await officePost("/api/office/rates", seasonForm(kind, values), "");
      if (signedOut.status !== 401) throw new Error(`A ${kind} with no session returned ${signedOut.status}.`);
    }
    if ((await plansNow()) !== plansBefore || (await activityRows()) !== activityCount) throw new Error("A refused Seasons save changed a season or wrote an activity row.");
    const editorTab = await officePage("/office/rates/seasons", editorCookie);
    if (editorTab.status === 200) throw new Error("An Editor opened the Seasons tab.");
    const managerTab = await officePage("/office/rates/seasons", managerCookie);
    if (managerTab.status !== 200 || !["Blossom", "Summer", "Autumn", "Winter", "Add a season"].every((word) => managerTab.html.includes(word))) throw new Error(`The Seasons tab did not open for a Manager (${managerTab.status}).`);

    // Saves that are refused: a margin that is not 0 to 100, overlap, 31 April, 29 February, a 41-character name, a
    // name that is taken, a day that is not a number, and a season that is not there.
    const refusals: [string, string, Record<string, string | number>, string][] = [
      ["season_plan_save", "a margin of 101", { ...autumnValues, margin: 101 }, "100 or less"],
      ["season_plan_save", "a margin of 12.5", { ...autumnValues, margin: "12.5" }, "whole number"],
      ["season_plan_save", "an overlap with Winter", { ...autumnValues, toMonth: 12, toDay: 1, margin: "" }, "overlaps Winter"],
      ["season_plan_save", "an overlap across the year end", { id: startRows[0].id, name: "Blossom", fromMonth: 3, fromDay: 20, toMonth: 4, toDay: 30, margin: "" }, "overlaps Winter"],
      ["season_plan_add", "a new season inside Summer", { name: "T73 Inside", fromMonth: 6, fromDay: 1, toMonth: 6, toDay: 2, margin: "" }, "overlaps Summer"],
      ["season_plan_add", "31 April", { name: "T73 April", fromMonth: 10, fromDay: 1, toMonth: 4, toDay: 31, margin: "" }, "does not exist"],
      ["season_plan_add", "29 February", { name: "T73 Leap", fromMonth: 2, fromDay: 29, toMonth: 3, toDay: 1, margin: "" }, "does not exist"],
      ["season_plan_add", "a month of 13", { name: "T73 Month", fromMonth: 13, fromDay: 1, toMonth: 13, toDay: 2, margin: "" }, "does not exist"],
      ["season_plan_add", "a 41-character name", { name: "N".repeat(41), fromMonth: 10, fromDay: 1, toMonth: 10, toDay: 2, margin: "" }, "40 characters"],
      ["season_plan_add", "a blank name", { name: "  ", fromMonth: 10, fromDay: 1, toMonth: 10, toDay: 2, margin: "" }, "season's name"],
      ["season_plan_add", "a name that is taken", { name: "WINTER", fromMonth: 10, fromDay: 1, toMonth: 10, toDay: 2, margin: "" }, "already a season"],
      ["season_plan_add", "a day that is not a number", { name: "T73 Letters", fromMonth: 10, fromDay: "x", toMonth: 10, toDay: 2, margin: "" }, "whole number"],
      ["season_plan_save", "a season that is not there", { ...autumnValues, id: 999999 }, "not found"],
      ["season_plan_save", "an id that is not a number", { ...autumnValues, id: "abc" }, "not found"],
      ["season_plan_delete", "a season that is not there", { id: 999999 }, "not found"],
    ];
    for (const [kind, label, values, words] of refusals) {
      const refused = await officePost("/api/office/rates", seasonForm(kind, values), managerCookie);
      if (refused.status !== 400 || refused.body.ok || !String(refused.body.error).includes(words)) throw new Error(`A Manager's save with ${label} returned ${refused.status}: ${refused.body.error ?? ""}`);
    }
    if ((await plansNow()) !== plansBefore || (await activityRows()) !== activityCount) throw new Error("A refused season changed a season or wrote an activity row.");
    // Exactly 40 characters fit, and the dates of 31 January and 28 February exist.
    const fortyName = "F".repeat(40);

    // A Manager sets Autumn to 25 percent: one activity row.
    const saveAutumn = await officePost("/api/office/rates", seasonForm("season_plan_save", { ...autumnValues, margin: 25 }), managerCookie);
    if (saveAutumn.status !== 200 || !saveAutumn.body.ok) throw new Error(`A Manager could not set Autumn to 25: ${saveAutumn.body.error ?? saveAutumn.status}.`);
    const autumnActivity = await lastActivity();
    if ((await activityRows()) !== activityCount + 1 || autumnActivity?.kind !== "season_plan" || autumnActivity.area !== "rates" || autumnActivity.recordId !== String(autumnRow.id) || !autumnActivity.text.includes("Autumn") || !autumnActivity.text.includes("25 percent")) {
      throw new Error(`A season save wrote ${(await activityRows()) - activityCount} activity rows, the last "${autumnActivity?.text}".`);
    }
    const [storedAutumn] = await db.select().from(seasonPlans).where(eq(seasonPlans.id, autumnRow.id));
    if (storedAutumn.margin !== 25) throw new Error("Autumn was not saved at 25 percent.");

    // Dated the next 15 October: 25 percent and Autumn. The next 5 October is in no season: the BR-22 margin.
    // The next 15 January is Winter, which has no margin: the BR-22 margin.
    const oct15 = await seasonQuote({ travelDate: october15 }, managerCookie);
    if (oct15.body.seasonPercent !== 25 || oct15.body.seasonName !== "Autumn" || oct15.body.subtotal !== 117000 || oct15.body.profit !== 29250 || oct15.body.total !== 146250) {
      throw new Error(`The Skardu quote dated ${october15} was ${oct15.body.total} at ${oct15.body.seasonPercent} percent, season ${oct15.body.seasonName}.`);
    }
    const oct5 = await seasonQuote({ travelDate: october5 }, managerCookie);
    if (oct5.body.seasonPercent !== 20 || oct5.body.seasonName !== null || oct5.body.total !== 140400) throw new Error(`The quote dated ${october5} was ${oct5.body.total} at ${oct5.body.seasonPercent} percent.`);
    const jan15 = await seasonQuote({ travelDate: january15 }, managerCookie);
    if (jan15.body.seasonPercent !== 20 || jan15.body.seasonName !== "Winter" || jan15.body.total !== 140400) throw new Error(`The quote dated ${january15} was ${jan15.body.total} at ${jan15.body.seasonPercent} percent, season ${jan15.body.seasonName}.`);
    // A margin an Owner or a Manager sends comes first. An Editor's margin is ignored.
    const sent = await seasonQuote({ travelDate: october15, seasonPercent: 30 }, managerCookie);
    if (sent.body.seasonPercent !== 30 || sent.body.total !== 117000 + 35100 || sent.body.seasonName !== "Autumn") throw new Error("A margin a Manager sent did not come before the season's margin.");
    const editorQuote = await seasonQuote({ travelDate: october15, seasonPercent: 30 }, editorCookie);
    if (editorQuote.body.seasonPercent !== 25 || editorQuote.body.total !== 146250) throw new Error("An Editor's margin was used.");
    // A guest sees one total, priced with the season's margin, and no season, lines, or profit.
    const guest = await seasonQuote({ travelDate: october15 }, "");
    if (guest.status !== 200 || guest.body.total !== 146250 || guest.body.profit !== undefined || guest.body.lines !== undefined || guest.body.seasonName !== undefined || guest.body.seasonPercent !== undefined) throw new Error("A guest did not get one total at the season's margin.");
    if ((await seasonQuote({ travelDate: october5 }, "")).body.total !== 140400 || (await seasonQuote({}, "")).body.total !== 140400) throw new Error("A guest quote with no season changed.");

    // BR-140: the guest dates. Before today in Pakistan time, 2027-02-30, and more than 3 years ahead return 400.
    const today = pakistanToday();
    const yesterday = pakistanToday(new Date(Date.now() - 24 * 60 * 60 * 1000));
    const lastDay = lastTravelDate(today);
    const dayAfter = new Date(`${lastDay}T00:00:00Z`);
    dayAfter.setUTCDate(dayAfter.getUTCDate() + 1);
    const tooFar = dayAfter.toISOString().slice(0, 10);
    for (const [label, date] of [["before today", yesterday], ["2027-02-30", "2027-02-30"], ["more than 3 years ahead", tooFar], ["not a date", "soon"]] as const) {
      const refused = await seasonQuote({ travelDate: date }, "");
      if (refused.status !== 400 || refused.body.ok) throw new Error(`A guest date ${label} (${date}) returned ${refused.status}.`);
    }
    for (const date of [today, lastDay]) {
      const fine = await seasonQuote({ travelDate: date }, "");
      if (fine.status !== 200) throw new Error(`A guest date of ${date} returned ${fine.status}.`);
    }
    // The office may use a past date, and still not a date that does not exist or is more than 3 years ahead.
    const pastOffice = await seasonQuote({ travelDate: "2020-01-15" }, managerCookie);
    if (pastOffice.status !== 200 || pastOffice.body.seasonName !== "Winter") throw new Error(`The office quote with a past date returned ${pastOffice.status}.`);
    if ((await seasonQuote({ travelDate: "2027-02-30" }, managerCookie)).status !== 400 || (await seasonQuote({ travelDate: tooFar }, managerCookie)).status !== 400) throw new Error("The office accepted a date that does not exist or one more than 3 years ahead.");

    // Each office save stores a code, the source, the date, and the season. A saved quote keeps its date and season.
    const officeForm = (extra: Record<string, string>) => {
      const form = new FormData();
      for (const [key, value] of Object.entries({ kind: "quote", ...SKARDU_QUOTE, seasonPercent: "", ...extra })) {
        if (typeof value === "boolean") {
          if (value) form.set(key, "on");
        } else {
          form.set(key, String(value));
        }
      }
      return form;
    };
    const saveOffice = async (extra: Record<string, string>, who = managerCookie) => {
      const [top] = await db.select({ value: max(quotes.id) }).from(quotes);
      const saved = await officePost("/api/office/rates", officeForm(extra), who);
      const [after] = await db.select({ value: max(quotes.id) }).from(quotes);
      if (saved.status !== 200 || !saved.body.ok || !after.value || after.value === top?.value) throw new Error(`An office quote save returned ${saved.status}: ${saved.body.error ?? ""}`);
      made.push(after.value);
      return after.value;
    };
    const datedId = await saveOffice({ travelDate: october15 });
    const plainId = await saveOffice({});
    const pastId = await saveOffice({ travelDate: "2020-01-15", seasonPercent: "12" });
    const rows = await db.select().from(quotes).where(inArray(quotes.id, [datedId, plainId, pastId]));
    const [dated] = rows.filter((row) => row.id === datedId);
    const [plain] = rows.filter((row) => row.id === plainId);
    const [past] = rows.filter((row) => row.id === pastId);
    const codeShape = /^TWM-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/;
    if (!codeShape.test(dated.code) || !codeShape.test(plain.code) || !codeShape.test(past.code) || new Set([dated.code, plain.code, past.code]).size !== 3) throw new Error("An office save did not store a different code each time.");
    if (dated.source !== "office" || dated.travelDate !== october15 || dated.seasonName !== "Autumn" || dated.seasonPercent !== 25 || dated.total !== 146250) throw new Error(`The dated office quote saved ${dated.travelDate}, ${dated.seasonName}, ${dated.seasonPercent}, ${dated.total}.`);
    if (plain.travelDate !== null || plain.seasonName !== null || plain.seasonPercent !== 20 || plain.total !== 140400 || plain.flights !== "") throw new Error("An office quote with no date saved a date or a season.");
    if (past.travelDate !== "2020-01-15" || past.seasonName !== "Winter" || past.seasonPercent !== 12) throw new Error("An office quote with a past date and a typed margin was not saved as typed.");
    const refusedDate = await officePost("/api/office/rates", officeForm({ travelDate: "2027-02-30" }), managerCookie);
    if (refusedDate.status !== 400) throw new Error("An office save with 2027-02-30 was not refused.");
    // The saved quote's page and the package of a saved quote keep their margin.
    const savedPage = await officePage(`/office/rates/quotes/${datedId}`, managerCookie);
    if (savedPage.status !== 200) throw new Error(`The saved quote page returned ${savedPage.status}.`);

    // The Quote screen has the date field, and the new help text.
    const screen = await officePage("/office/rates/quote", managerCookie);
    const screenHtml = screen.html.replace(/<!-- -->/g, "");
    if (screen.status !== 200 || !screenHtml.includes('id="quote-travelDate"') || !screenHtml.includes('type="date"') || !screenHtml.includes("Guests get the season&#x27;s margin for their travel date, or the saved margin.") || screenHtml.includes("Guests always get the saved margin")) {
      throw new Error("The Quote screen does not show the travel date and the new margin help text.");
    }
    const marginTab = await officePage("/office/rates/margin", managerCookie);
    if (marginTab.status !== 200 || marginTab.html.includes("Guests get this saved margin")) throw new Error("The Profit margin tab still says guests get the saved margin.");

    // Add, save, and delete a season, each with one activity row. A blank margin saves as null. A 40-character name fits.
    const addBase = { name: fortyName, fromMonth: 10, fromDay: 1, toMonth: 10, toDay: 9, margin: "" };
    let counted = await activityRows();
    const added = await officePost("/api/office/rates", seasonForm("season_plan_add", addBase), managerCookie);
    if (added.status !== 200 || !added.body.ok) throw new Error(`A season was not added: ${added.body.error ?? added.status}.`);
    const [newSeason] = await db.select().from(seasonPlans).where(eq(seasonPlans.name, fortyName));
    if (!newSeason || newSeason.margin !== null || (await activityRows()) !== counted + 1 || (await lastActivity())?.text.startsWith("Added season") !== true) throw new Error("An added season has a margin, or its save did not write one activity row.");
    const withMargin = await officePost("/api/office/rates", seasonForm("season_plan_save", { ...addBase, id: newSeason.id, margin: 5 }), managerCookie);
    if (withMargin.status !== 200 || (await db.select().from(seasonPlans).where(eq(seasonPlans.id, newSeason.id)))[0].margin !== 5 || (await activityRows()) !== counted + 2) throw new Error("A season was not saved with a margin and one activity row.");
    if ((await seasonQuote({ travelDate: nextDateOf(10, 5) }, managerCookie)).body.seasonPercent !== 5) throw new Error("A new season did not apply to a date in it.");
    const blank = await officePost("/api/office/rates", seasonForm("season_plan_save", { ...addBase, id: newSeason.id, margin: " " }), managerCookie);
    if (blank.status !== 200 || (await db.select().from(seasonPlans).where(eq(seasonPlans.id, newSeason.id)))[0].margin !== null) throw new Error("A blank margin was not saved as no margin.");
    // A season may be saved with its own days again, and a Manager can rename it.
    const renamed = await officePost("/api/office/rates", seasonForm("season_plan_save", { ...addBase, id: newSeason.id, name: "T73 renamed", margin: "" }), managerCookie);
    if (renamed.status !== 200) throw new Error("A season could not be renamed.");
    counted = await activityRows();
    const deleted = await officePost("/api/office/rates", seasonForm("season_plan_delete", { id: newSeason.id }), managerCookie);
    if (deleted.status !== 200 || (await db.select().from(seasonPlans).where(eq(seasonPlans.id, newSeason.id))).length !== 0 || (await activityRows()) !== counted + 1 || (await lastActivity())?.text !== "Deleted season T73 renamed") {
      throw new Error("A season was not deleted with one activity row.");
    }

    // Two saves at the same moment that would overlap: one is saved and the other refused.
    const twoAtOnce = await Promise.all(
      ["T73 Race one", "T73 Race two"].map((name) => officePost("/api/office/rates", seasonForm("season_plan_add", { name, fromMonth: 10, fromDay: 1, toMonth: 10, toDay: 5, margin: "" }), managerCookie)),
    );
    if (twoAtOnce.map((reply) => reply.status).sort().join() !== "200,400") throw new Error(`Two overlapping saves at the same moment returned ${twoAtOnce.map((reply) => reply.status).join(", ")}.`);

    // Autumn is put back to no margin. A saved quote keeps its date, its season, and its margin.
    const reset = await officePost("/api/office/rates", seasonForm("season_plan_save", { ...autumnValues, margin: "" }), managerCookie);
    if (reset.status !== 200 || (await db.select().from(seasonPlans).where(eq(seasonPlans.id, autumnRow.id)))[0].margin !== null) throw new Error("Autumn was not put back to no margin.");
    const [keptRow] = await db.select().from(quotes).where(eq(quotes.id, datedId));
    if (keptRow.travelDate !== october15 || keptRow.seasonName !== "Autumn" || keptRow.seasonPercent !== 25 || keptRow.total !== 146250) throw new Error("A saved quote did not keep its date and season.");
    if ((await seasonQuote({ travelDate: october15 }, managerCookie)).body.total !== 140400) throw new Error("With Autumn back at no margin, the Skardu quote dated the next 15 October is not 140,400.");

    // A backup holds the season plans and the Phase 3 tables, and not guest_quote_saves. It restores into a copy.
    const names: string[] = BACKUP_TABLES.map(([name]) => name);
    for (const name of ["season_plans", "vehicle_fuel", "route_km", "guide_rates"]) {
      if (names.indexOf(name) < 0 || names.indexOf(name) > names.indexOf("activity")) throw new Error(`${name} is not in BACKUP_TABLES before activity.`);
    }
    if (names.includes("guest_quote_saves")) throw new Error("guest_quote_saves is backed up.");
    const file = await readBackupFile();
    if (file.tables.quotes.length < 3 || file.tables.season_plans.length < startRows.length) throw new Error("The backup does not hold the saved quotes and the season plans.");
    await assertBackupRestoresIntoCopy(file);
    // A backup from before T-73: no season plans, no fuel or route tables, and quotes with no code, date, season, source, or flights.
    const old = JSON.parse(JSON.stringify(file)) as BackupFile;
    for (const table of ["season_plans", "vehicle_fuel", "route_km", "guide_rates"]) delete old.tables[table];
    for (const row of old.tables.quotes) for (const key of ["code", "travelDate", "seasonName", "source", "flights"]) delete row[key];
    for (const row of old.tables.pricing_rules) for (const key of ["petrolPerLiter", "dieselPerLiter"]) delete row[key];
    for (const row of old.tables.day_plan_stops ?? []) delete row.ticket;
    await restoreIntoCopy(old, async (copy) => {
      const restoredQuotes = await copy.select().from(quotes);
      const codes = restoredQuotes.map((row) => row.code);
      if (restoredQuotes.length !== file.tables.quotes.length || new Set(codes).size !== codes.length || codes.some((code) => !codeShape.test(code))) throw new Error("A backup from before T-73 did not restore each quote with its own code.");
      const totalsBefore = file.tables.quotes.map((row) => `${row.id}:${row.total}`).sort().join();
      if (restoredQuotes.map((row) => `${row.id}:${row.total}`).sort().join() !== totalsBefore || restoredQuotes.some((row) => row.source !== "office" || row.travelDate !== null || row.seasonName !== null || row.flights !== "")) {
        throw new Error("A backup from before T-73 changed a quote's total or gave it a date.");
      }
      const restoredSeasons = await copy.select().from(seasonPlans).orderBy(seasonPlans.id);
      const wantSeasons = STARTING_SEASONS.map((season) => `${season.name} ${season.fromMonth}/${season.fromDay} ${season.toMonth}/${season.toDay} none`).join(", ");
      if (restoredSeasons.map((row) => `${row.name} ${row.fromMonth}/${row.fromDay} ${row.toMonth}/${row.toDay} ${row.margin ?? "none"}`).join(", ") !== wantSeasons) throw new Error("A backup from before T-73 did not restore the four starting seasons with no margin.");
      const restoredFuel = (await copy.select().from(vehicleFuel)).map((row) => `${row.vehicle} ${row.fuel} ${row.kmPerLiter}`).sort().join(", ");
      if (restoredFuel !== "gli car petrol 14, prado diesel 5") throw new Error(`A backup from before T-73 restored the fuel rows as ${restoredFuel}.`);
    });
  } finally {
    if (made.length > 0) await db.delete(quotes).where(inArray(quotes.id, made));
    // The seasons go back as they were, with Autumn at no margin.
    const keep = startRows.map((row) => row.id);
    const stored = await db.select({ id: seasonPlans.id }).from(seasonPlans);
    const extra = stored.map((row) => row.id).filter((id) => !keep.includes(id));
    if (extra.length > 0) await db.delete(seasonPlans).where(inArray(seasonPlans.id, extra));
    for (const row of startRows) {
      const { id, ...values } = row;
      const [there] = await db.select({ id: seasonPlans.id }).from(seasonPlans).where(eq(seasonPlans.id, id));
      if (there) await db.update(seasonPlans).set(values).where(eq(seasonPlans.id, id));
      else await db.insert(seasonPlans).values(row);
    }
    await db.delete(activity).where(gt(activity.id, activityBefore?.id ?? 0));
  }
}

type FuelDay = { day: number; vehicle: string; rent: number; fuel: number; toll: number; cleared: boolean };
type FuelQuote = { status: number; body: { ok?: boolean; error?: string; total?: number; subtotal?: number; days?: FuelDay[]; lines?: { label: string; amount: number; working: string }[] } };

// T-74 (BR-141, BR-150, BR-90, BR-91): fuel by kilometers. The fuel prices, the Fuel tab, the rule in buildQuote,
// the renames, and the saved quote. It proves "no fuel price, no change" before it adds any row of its own, and it
// puts the fuel prices back to null and vehicle_fuel back to its starting rows in finally.
async function assertFuelByKm(editorCookie: string, managerCookie: string) {
  const [activityBefore] = await db.select({ id: max(activity.id) }).from(activity);
  const fuelStart = await db.select().from(vehicleFuel).orderBy(vehicleFuel.vehicle);
  const routesStart = await db.select().from(routeKm);
  const [rulesStart] = await db.select().from(pricingRules).orderBy(pricingRules.id).limit(1);
  if (!rulesStart) throw new Error("There are no pricing rules.");
  const made: number[] = [];
  const tempPlace = "T74 Place";
  const tempRenamed = "T74 Renamed Place";
  const tempOrphan = "T74 Route Only Place";
  const tempCity = "T74 City";
  const tempCityRenamed = "T74 Renamed City";
  const activityRows = async () => (await db.select({ value: count() }).from(activity))[0].value;
  const lastActivity = async () => (await db.select().from(activity).orderBy(desc(activity.id)).limit(1))[0];
  const routesNow = async () => JSON.stringify(await db.select().from(routeKm).orderBy(routeKm.place, routeKm.startCity, routeKm.mode));
  const fuelNow = async () => JSON.stringify(await db.select().from(vehicleFuel).orderBy(vehicleFuel.vehicle));
  const post = (values: Record<string, string | number>, cookie = managerCookie) => officePost("/api/office/rates", formOf(values), cookie);
  const ruleBase = { guidePerDay: rulesStart.guidePerDay, breakfastPerPerson: rulesStart.breakfastPerPerson, childFarePercent: rulesStart.childFarePercent, lapInfantFare: rulesStart.lapInfantFare, seatInfantFare: rulesStart.seatInfantFare, peoplePerRoom: rulesStart.peoplePerRoom, comfortHours: rulesStart.comfortHours, petrolPerLiter: "", dieselPerLiter: "" };
  const setPrices = (petrol: string, diesel: string) =>
    post({
      kind: "pricing_rule",
      guidePerDay: rulesStart.guidePerDay,
      breakfastPerPerson: rulesStart.breakfastPerPerson,
      childFarePercent: rulesStart.childFarePercent,
      lapInfantFare: rulesStart.lapInfantFare,
      seatInfantFare: rulesStart.seatInfantFare,
      peoplePerRoom: rulesStart.peoplePerRoom,
      comfortHours: rulesStart.comfortHours,
      petrolPerLiter: petrol,
      dieselPerLiter: diesel,
    });
  const fuelQuote = async (extra: Record<string, unknown> = {}, cookie = managerCookie): Promise<FuelQuote> => {
    const response = await fetch(`${siteBase()}/api/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ ...SKARDU_QUOTE, ...extra }),
    });
    return { status: response.status, body: (await response.json()) as FuelQuote["body"] };
  };
  const dayFuel = (reply: FuelQuote) => (reply.body.days ?? []).map((row) => row.fuel).join(", ");
  const vehicleLine = (reply: FuelQuote) => reply.body.lines?.find((row) => row.label === "Vehicle");
  const expectDays = (reply: FuelQuote, want: number[], label: string) => {
    const sum = want.reduce((total, value) => total + value, 0);
    if (reply.status !== 200 || dayFuel(reply) !== want.join(", ")) throw new Error(`${label}: the day fuel was ${dayFuel(reply)} (${reply.status} ${reply.body.error ?? ""}), not ${want.join(", ")}.`);
    // The vehicle line is the vehicle count times the days' rent and fuel, plus the toll: 1 Gli Car, 8,000 rent a day, 5,000 toll.
    if (vehicleLine(reply)?.amount !== 8000 * want.length + sum + 5000) throw new Error(`${label}: the vehicle line was ${vehicleLine(reply)?.amount}, not ${8000 * want.length + sum + 5000}.`);
  };
  const SKARDU_ROAD = { place: "Skardu Valley", startCity: "Islamabad", mode: "road" };
  try {
    // 1. With no fuel price set and no route, the Skardu test quote is unchanged, and its working has no kilometers.
    if (rulesStart.petrolPerLiter !== null || rulesStart.dieselPerLiter !== null || routesStart.length > 0) throw new Error("A fuel price or a route has a value before the office typed one.");
    const baseline = await fuelQuote();
    if (baseline.body.total !== 140400 || baseline.body.subtotal !== 117000 || dayFuel(baseline) !== "7000, 7000, 7000, 7000, 7000" || vehicleLine(baseline)?.amount !== 80000 || vehicleLine(baseline)?.working.includes(" km")) {
      throw new Error(`The Skardu test quote with no fuel price was ${baseline.body.total}, days ${dayFuel(baseline)}.`);
    }

    // 2. Refused saves return 400 and change nothing. An Editor gets 403, and no session 401.
    const routesBefore = await routesNow();
    const fuelBefore = await fuelNow();
    const rowsBefore = await activityRows();
    const routeValues = { kind: "route_km_save", ...SKARDU_ROAD, outAndBack: 1300, perMiddleDay: 60 };
    const vehicleValues = { kind: "vehicle_fuel_save", vehicle: "Gli Car", fuel: "petrol", kmPerLiter: 14 };
    for (const values of <Record<string, string | number>[]>[routeValues, vehicleValues, { kind: "route_km_delete", ...SKARDU_ROAD }, { kind: "vehicle_fuel_delete", vehicle: "Gli Car" }, { kind: "pricing_rule", ...ruleBase, petrolPerLiter: 280 }]) {
      const refused = await post(values, editorCookie);
      if (refused.status !== 403 || refused.body.ok) throw new Error(`An Editor's ${values.kind} returned ${refused.status}.`);
      const signedOut = await post(values, "");
      if (signedOut.status !== 401) throw new Error(`A ${values.kind} with no session returned ${signedOut.status}.`);
    }
    const refusals: [Record<string, string | number>, string][] = [
      [{ ...vehicleValues, kmPerLiter: 0 }, "0 km per liter"],
      [{ ...vehicleValues, kmPerLiter: "0.0" }, "0.0 km per liter"],
      [{ ...vehicleValues, kmPerLiter: 100 }, "100 km per liter"],
      [{ ...vehicleValues, kmPerLiter: "99.95" }, "99.95 km per liter"],
      [{ ...vehicleValues, kmPerLiter: "-5" }, "-5 km per liter"],
      [{ ...vehicleValues, kmPerLiter: "fast" }, "text for km per liter"],
      [{ ...vehicleValues, kmPerLiter: "" }, "no km per liter"],
      [{ ...vehicleValues, fuel: "gas" }, "a fuel that is not petrol or diesel"],
      [{ ...vehicleValues, vehicle: " " }, "no vehicle"],
      [{ ...routeValues, outAndBack: 100000 }, "100,000 km out and back"],
      [{ ...routeValues, perMiddleDay: 100000 }, "100,000 km a middle day"],
      [{ ...routeValues, outAndBack: -1 }, "-1 km"],
      [{ ...routeValues, outAndBack: "12.5" }, "12.5 km"],
      [{ ...routeValues, outAndBack: "" }, "no km"],
      [{ ...routeValues, place: "T74 Never Added" }, "a place with no rates"],
      [{ ...routeValues, mode: "boat" }, "a mode that is not road or air"],
      [{ ...routeValues, startCity: "Karachi" }, "a start city with no road trips"],
      [{ ...routeValues, startCity: "Nowhere" }, "a start city that is not there"],
      [{ kind: "route_km_delete", ...SKARDU_ROAD }, "a route that is not there"],
      [{ kind: "vehicle_fuel_delete", vehicle: "T74 Never Added" }, "a vehicle that is not there"],
      [{ kind: "pricing_rule", ...ruleBase, petrolPerLiter: 0 }, "a petrol price of 0"],
      [{ kind: "pricing_rule", ...ruleBase, petrolPerLiter: "-3" }, "a petrol price of -3"],
      [{ kind: "pricing_rule", ...ruleBase, dieselPerLiter: "2.5" }, "a diesel price of 2.5"],
      [{ kind: "pricing_rule", ...ruleBase, dieselPerLiter: "20000000" }, "a diesel price over 10,000,000"],
    ];
    for (const [values, label] of refusals) {
      const refused = await post(values);
      if (refused.status !== 400 || refused.body.ok) throw new Error(`A Manager's save with ${label} returned ${refused.status}.`);
    }
    if ((await routesNow()) !== routesBefore || (await fuelNow()) !== fuelBefore || (await activityRows()) !== rowsBefore) throw new Error("A refused fuel save changed a route, a vehicle, or the activity feed.");
    const [rulesAfterRefusals] = await db.select().from(pricingRules).orderBy(pricingRules.id).limit(1);
    if (rulesAfterRefusals.petrolPerLiter !== null || rulesAfterRefusals.dieselPerLiter !== null) throw new Error("A refused pricing rules save stored a fuel price.");
    // The two tabs: an Editor does not open the Fuel tab, and a Manager does.
    if ((await officePage("/office/rates/fuel", editorCookie)).status === 200) throw new Error("An Editor opened the Fuel tab.");
    const fuelTab = await officePage("/office/rates/fuel", managerCookie);
    if (fuelTab.status !== 200 || !["Vehicle fuel", "Route kilometers", "gli car", "prado", "Add route"].every((word) => fuelTab.html.includes(word))) throw new Error(`The Fuel tab did not open for a Manager (${fuelTab.status}).`);
    const rulesTab = (await officePage("/office/rates/rules", managerCookie)).html;
    if (!rulesTab.includes("Petrol, per liter") || !rulesTab.includes("Diesel, per liter")) throw new Error("The Pricing rules tab has no fuel prices.");

    // 3. A route with no fuel price changes nothing. One activity row for each save.
    let counted = await activityRows();
    const addRoute = await post(routeValues);
    if (addRoute.status !== 200 || !addRoute.body.ok) throw new Error(`A Manager could not add the Skardu route: ${addRoute.body.error ?? addRoute.status}.`);
    const routeActivity = await lastActivity();
    if ((await activityRows()) !== counted + 1 || routeActivity?.kind !== "route_km" || routeActivity.area !== "rates" || !routeActivity.text.startsWith("Added route kilometers Skardu Valley from Islamabad, road")) {
      throw new Error(`A route save wrote ${(await activityRows()) - counted} activity rows, the last "${routeActivity?.text}".`);
    }
    const [storedRoute] = await db.select().from(routeKm).where(eq(routeKm.place, "Skardu Valley"));
    if (storedRoute.startCity !== "Islamabad" || storedRoute.mode !== "road" || storedRoute.outAndBack !== 1300 || storedRoute.perMiddleDay !== 60) throw new Error("The route was not stored as typed.");
    const noPrice = await fuelQuote();
    if (noPrice.body.total !== 140400 || dayFuel(noPrice) !== dayFuel(baseline)) throw new Error(`With a route and no fuel price, the Skardu quote was ${noPrice.body.total}.`);

    // 4. Petrol 280, Gli Car 14 km per liter, 1,300 km out and back and 60 a middle day: 13,000, 1,200, 1,200, 1,200, 13,000.
    counted = await activityRows();
    const petrol280 = await setPrices("280", "");
    const [rulesNow] = await db.select().from(pricingRules).orderBy(pricingRules.id).limit(1);
    if (petrol280.status !== 200 || rulesNow.petrolPerLiter !== 280 || rulesNow.dieselPerLiter !== null || (await activityRows()) !== counted + 1 || (await lastActivity())?.kind !== "pricing_rule") {
      throw new Error("Saving the petrol price did not store 280 and a blank diesel price with one activity row.");
    }
    // A pricing rules save that does not send the fuel prices keeps them.
    const keeps = await post({ kind: "pricing_rule", guidePerDay: rulesStart.guidePerDay, breakfastPerPerson: rulesStart.breakfastPerPerson, childFarePercent: rulesStart.childFarePercent, lapInfantFare: rulesStart.lapInfantFare, seatInfantFare: rulesStart.seatInfantFare, peoplePerRoom: rulesStart.peoplePerRoom });
    if (keeps.status !== 200 || (await db.select().from(pricingRules).orderBy(pricingRules.id).limit(1))[0].petrolPerLiter !== 280) throw new Error("A pricing rules save with no fuel field changed the petrol price.");
    const at280 = await fuelQuote();
    expectDays(at280, [13000, 1200, 1200, 1200, 13000], "Petrol 280");
    if (at280.body.subtotal !== 117000 - 80000 + 74600) throw new Error(`At petrol 280 the subtotal was ${at280.body.subtotal}.`);
    const working280 = vehicleLine(at280)?.working ?? "";
    if (!working280.includes("650 km × 280 ÷ 14 km per liter") || !working280.includes("60 km × 280 ÷ 14 km per liter") || working280.includes("7,000 fuel") || !working280.startsWith("1 × ((8,000 rent + 13,000 fuel (650 km")) throw new Error(`The vehicle working was "${working280}".`);
    // A guest's quote is priced the same way and shows one total.
    const guest = await fetch(`${siteBase()}/api/quote`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(SKARDU_QUOTE) });
    const guestBody = (await guest.json()) as { total?: number; lines?: unknown };
    if (guest.status !== 200 || guestBody.total !== at280.body.total || guestBody.lines !== undefined) throw new Error("A guest quote did not use fuel by kilometers with one total.");

    // 5. Petrol 285: each day is rounded up, 13,233, 1,222, 1,222, 1,222, 13,233, which is 30,132.
    if ((await setPrices("285", "")).status !== 200) throw new Error("Petrol 285 was not saved.");
    const at285 = await fuelQuote();
    expectDays(at285, [13233, 1222, 1222, 1222, 13233], "Petrol 285");
    if (at285.body.days?.reduce((sum, row) => sum + row.fuel, 0) !== 30132) throw new Error("The day fuel at petrol 285 is not 30,132.");

    // 6. A cleared middle day has no fuel, and a jeep day keeps its typed fuel. A day with a vehicle that has no fuel row keeps its daily fuel.
    const cleared = await fuelQuote({ dayEdits: [{ day: 3, cleared: true }] });
    if (cleared.status !== 200 || dayFuel(cleared) !== "13233, 1222, 0, 1222, 13233" || cleared.body.days?.[2].rent !== 0) throw new Error(`A cleared middle day gave fuel ${dayFuel(cleared)}.`);
    const jeep = await fuelQuote({ dayEdits: [{ day: 3, jeep: true, rent: 9000, fuel: 3000 }] });
    if (jeep.status !== 200 || dayFuel(jeep) !== "13233, 1222, 3000, 1222, 13233" || jeep.body.days?.[2].vehicle !== "Jeep") throw new Error(`A jeep day gave fuel ${dayFuel(jeep)}.`);
    const clearedFirst = await fuelQuote({ dayEdits: [{ day: 1, cleared: true }] });
    if (dayFuel(clearedFirst) !== "0, 1222, 1222, 1222, 13233") throw new Error(`A cleared first day gave fuel ${dayFuel(clearedFirst)}.`);
    const brv = await fuelQuote({ dayEdits: [{ day: 2, vehicle: "Honda BRV" }] });
    if (brv.status !== 200 || dayFuel(brv) !== "13233, 10000, 1222, 1222, 13233") throw new Error(`A higher vehicle with no fuel row gave fuel ${dayFuel(brv)}.`);
    // An Other vehicle keeps its typed fuel on every day.
    const other = await fuelQuote({ vehicle: "Other", otherRent: 9000, otherFuel: 2500, otherToll: 1000, otherSeats: 4 });
    if (other.status !== 200 || dayFuel(other) !== "2500, 2500, 2500, 2500, 2500") throw new Error(`An Other vehicle gave fuel ${dayFuel(other)}.`);

    // 7. A higher vehicle uses its own km per liter once it has a fuel row, and diesel needs the diesel price. A vehicle is stored
    // as vehicleKey makes it. One activity row for each save.
    counted = await activityRows();
    const addBrv = await post({ kind: "vehicle_fuel_save", vehicle: "Honda  BRV", fuel: "diesel", kmPerLiter: "10" });
    if (addBrv.status !== 200 || !(await db.select().from(vehicleFuel).where(eq(vehicleFuel.vehicle, "honda brv"))).length || (await activityRows()) !== counted + 1 || (await lastActivity())?.kind !== "vehicle_fuel") {
      throw new Error("A vehicle's fuel was not added as honda brv with one activity row.");
    }
    const dieselUnset = await fuelQuote({ dayEdits: [{ day: 2, vehicle: "Honda BRV" }] });
    if (dayFuel(dieselUnset) !== "13233, 10000, 1222, 1222, 13233") throw new Error(`A diesel vehicle with no diesel price gave fuel ${dayFuel(dieselUnset)}.`);
    if ((await setPrices("285", "250")).status !== 200) throw new Error("The diesel price was not saved.");
    const dieselSet = await fuelQuote({ dayEdits: [{ day: 2, vehicle: "Honda BRV" }] });
    // 60 km x 250 / 10 km per liter = 1,500. The working names that day's own numbers.
    if (dayFuel(dieselSet) !== "13233, 1500, 1222, 1222, 13233" || !(vehicleLine(dieselSet)?.working ?? "").includes("60 km × 250 ÷ 10 km per liter")) throw new Error(`A diesel day gave fuel ${dayFuel(dieselSet)}, working "${vehicleLine(dieselSet)?.working}".`);
    const changeBrv = await post({ kind: "vehicle_fuel_save", vehicle: "honda brv", fuel: "petrol", kmPerLiter: "7.5" });
    if (changeBrv.status !== 200 || (await db.select().from(vehicleFuel).where(eq(vehicleFuel.vehicle, "honda brv")))[0].kmPerLiter !== 7.5 || (await db.select().from(vehicleFuel).where(like(vehicleFuel.vehicle, "%brv%"))).length !== 1) {
      throw new Error("A vehicle's fuel was not changed in place.");
    }
    const petrolBrv = await fuelQuote({ dayEdits: [{ day: 2, vehicle: "Honda BRV" }] });
    // 60 km x 285 / 7.5 = 2,280
    if (dayFuel(petrolBrv) !== "13233, 2280, 1222, 1222, 13233") throw new Error(`A petrol day at 7.5 km per liter gave fuel ${dayFuel(petrolBrv)}.`);
    counted = await activityRows();
    const deleteBrv = await post({ kind: "vehicle_fuel_delete", vehicle: "Honda BRV" });
    if (deleteBrv.status !== 200 || (await db.select().from(vehicleFuel).where(eq(vehicleFuel.vehicle, "honda brv"))).length !== 0 || (await activityRows()) !== counted + 1 || (await lastActivity())?.text !== "Deleted fuel for honda brv") throw new Error("A vehicle's fuel was not deleted with one activity row.");
    if ((await setPrices("285", "")).status !== 200) throw new Error("The diesel price was not cleared.");

    // 8. Day counts: a one-day trip has all the kilometers, a 2-day trip has half on each day, and half a kilometer shows.
    const oneDay = await fuelQuote({ days: 1 });
    if (oneDay.status !== 200 || dayFuel(oneDay) !== "26465") throw new Error(`A one-day trip gave fuel ${dayFuel(oneDay)}.`);
    const twoDays = await fuelQuote({ days: 2 });
    if (twoDays.status !== 200 || dayFuel(twoDays) !== "13233, 13233") throw new Error(`A 2-day trip gave fuel ${dayFuel(twoDays)}.`);
    const odd = await post({ ...routeValues, outAndBack: 1301 });
    if (odd.status !== 200 || (await lastActivity())?.text.startsWith("Saved route kilometers") !== true) throw new Error("A route was not changed in place with one activity row.");
    if ((await db.select().from(routeKm).where(eq(routeKm.place, "Skardu Valley"))).length !== 1) throw new Error("Changing a route added a second row.");
    // 650.5 km x 285 / 14 = 13,242.1, rounded up.
    const half = await fuelQuote();
    if (dayFuel(half) !== "13243, 1222, 1222, 1222, 13243" || !(vehicleLine(half)?.working ?? "").includes("650.5 km × 285 ÷ 14 km per liter")) throw new Error(`Half a kilometer gave fuel ${dayFuel(half)}.`);
    if ((await post({ ...routeValues, outAndBack: 1300 })).status !== 200) throw new Error("The route was not put back to 1,300.");

    // 9. A saved quote's days add up to its vehicle line, and a price change does not move its total.
    const officeForm = new FormData();
    for (const [key, value] of Object.entries({ kind: "quote", ...SKARDU_QUOTE, seasonPercent: "" })) {
      if (typeof value === "boolean") {
        if (value) officeForm.set(key, "on");
      } else {
        officeForm.set(key, String(value));
      }
    }
    const [topBefore] = await db.select({ value: max(quotes.id) }).from(quotes);
    const savedReply = await officePost("/api/office/rates", officeForm, managerCookie);
    const [topAfter] = await db.select({ value: max(quotes.id) }).from(quotes);
    if (savedReply.status !== 200 || !topAfter.value || topAfter.value === topBefore.value) throw new Error(`The fuel quote was not saved (${savedReply.status}).`);
    made.push(topAfter.value);
    const savedDays = await db.select().from(quoteDays).where(eq(quoteDays.quoteId, topAfter.value)).orderBy(quoteDays.day);
    const [savedQuote] = await db.select().from(quotes).where(eq(quotes.id, topAfter.value));
    if (savedDays.map((row) => row.fuel).join(", ") !== "13233, 1222, 1222, 1222, 13233") throw new Error(`The saved days have fuel ${savedDays.map((row) => row.fuel).join(", ")}.`);
    const saveVehicleLine = at285.body.lines?.find((row) => row.label === "Vehicle")?.amount ?? 0;
    const daysSum = savedDays.reduce((sum, row) => sum + row.rent + row.fuel, 0) + savedDays[0].toll;
    if (daysSum !== saveVehicleLine || savedQuote.total !== at285.body.total) throw new Error(`The saved days add up to ${daysSum}, the vehicle line is ${saveVehicleLine}, and the saved total is ${savedQuote.total}.`);
    if ((await setPrices("300", "")).status !== 200) throw new Error("Petrol 300 was not saved.");
    const [stillSaved] = await db.select().from(quotes).where(eq(quotes.id, topAfter.value));
    if (stillSaved.total !== at285.body.total || (await fuelQuote()).body.total === at285.body.total) throw new Error("A price change moved a saved quote, or did not reach the next quote.");
    if ((await officePage(`/office/rates/quotes/${topAfter.value}`, managerCookie)).status !== 200) throw new Error("The saved fuel quote did not open.");
    if ((await setPrices("280", "")).status !== 200) throw new Error("Petrol 280 was not saved again.");

    // 10. An air route is found under start city Air: the form sends any start city, the row is stored under Air, and an air quote
    // from Lahore uses it. A road route does not apply to an air quote.
    const airBefore = await fuelQuote({ mode: "air", startCity: "Lahore" });
    if (airBefore.status !== 200 || vehicleLine(airBefore)?.working.includes(" km")) throw new Error(`The air quote with no air route was ${airBefore.status}.`);
    const addAir = await post({ kind: "route_km_save", place: "skardu valley", startCity: "Lahore", mode: "air", outAndBack: 800, perMiddleDay: 50 });
    if (addAir.status !== 200) throw new Error(`The air route was refused: ${addAir.body.error ?? addAir.status}.`);
    const [airRoute] = await db.select().from(routeKm).where(and(eq(routeKm.place, "Skardu Valley"), eq(routeKm.mode, "air")));
    if (!airRoute || airRoute.startCity !== "Air") throw new Error("An air route was not stored under start city Air.");
    // Gli Car by air: 6,000 rent, 1,000 toll. 400 km x 280 / 14 = 8,000 on day 1 and day 5, 50 km = 1,000 on each other day.
    const air = await fuelQuote({ mode: "air", startCity: "Lahore" });
    if (air.status !== 200 || dayFuel(air) !== "8000, 1000, 1000, 1000, 8000" || vehicleLine(air)?.amount !== 6000 * 5 + 19000 + 1000) throw new Error(`The air quote gave fuel ${dayFuel(air)}, vehicle ${vehicleLine(air)?.amount}.`);
    if (dayFuel(await fuelQuote()) !== "13000, 1200, 1200, 1200, 13000") throw new Error("The air route changed the road quote.");
    // The air route is also found from Islamabad: its start city is Air, whatever the trip starts from.
    if (dayFuel(await fuelQuote({ mode: "air", startCity: "Islamabad" })) !== "8000, 1000, 1000, 1000, 8000") throw new Error("The air route was not found from Islamabad.");

    // 11. Renaming the place or the start city keeps its route. A temporary place and start city carry it, so Skardu Valley's rows stay put.
    await db.insert(hotelRates).values({ place: tempPlace, startCity: "Islamabad", grade: "Deluxe", twin: 7000, triple: 6000, hotelName: "", offered: true });
    await db.insert(startCities).values({ name: tempCity, road: true, air: false, airExtra: 0, longRouteAfterDays: null, longRoutePerVehicleDay: 0, sortOrder: 9000 });
    for (const city of ["Islamabad", tempCity]) {
      const added = await post({ kind: "route_km_save", place: tempPlace, startCity: city, mode: "road", outAndBack: 400, perMiddleDay: 30 });
      if (added.status !== 200) throw new Error(`The route of ${tempPlace} from ${city} was refused: ${added.body.error ?? added.status}.`);
    }
    const rename = await post({ kind: "place_rename", place: tempPlace, name: tempRenamed });
    if (rename.status !== 200) throw new Error(`The place rename was refused: ${rename.body.error ?? rename.status}.`);
    const routesOf = async (place: string) => (await db.select().from(routeKm).where(eq(routeKm.place, place))).map((row) => `${row.startCity} ${row.mode} ${row.outAndBack} ${row.perMiddleDay}`).sort().join("; ");
    const wantRoutes = [`Islamabad road 400 30`, `${tempCity} road 400 30`].sort().join("; ");
    if ((await routesOf(tempPlace)) !== "" || (await routesOf(tempRenamed)) !== wantRoutes) throw new Error(`The place rename left the routes as: ${await routesOf(tempRenamed)}.`);
    if ((await routesOf("Skardu Valley")).split("; ").length !== 2) throw new Error("The place rename touched the Skardu Valley routes.");
    const cityRow = (await db.select().from(startCities).where(eq(startCities.name, tempCity)))[0];
    // The start city rename carries its routes in the same save.
    const cityForm = (name: string) => post({ kind: "start_city", id: cityRow.id, name, road: "on", airExtra: 0, longRoutePerVehicleDay: 0 });
    const cityRename = await cityForm(tempCityRenamed);
    if (cityRename.status !== 200) throw new Error(`The start city rename was refused: ${cityRename.body.error ?? cityRename.status}.`);
    if ((await db.select().from(routeKm).where(eq(routeKm.startCity, tempCity))).length !== 0 || (await routesOf(tempRenamed)) !== [`Islamabad road 400 30`, `${tempCityRenamed} road 400 30`].sort().join("; ")) {
      throw new Error(`The start city rename left the routes as: ${await routesOf(tempRenamed)}.`);
    }
    // A route that is renamed onto cannot be taken by another rename.
    if ((await post({ kind: "place_rename", place: tempRenamed, name: "Skardu Valley" })).status !== 400) throw new Error("A place was renamed onto Skardu Valley.");
    // A rename refused because routes already use the new name changes nothing: the hotel rows keep the old name.
    await db.insert(routeKm).values({ place: tempOrphan, startCity: "Islamabad", mode: "road", outAndBack: 100, perMiddleDay: 0 });
    if ((await post({ kind: "place_rename", place: tempRenamed, name: tempOrphan })).status !== 400) throw new Error("A place was renamed onto a name its routes do not own.");
    if ((await db.select().from(hotelRates).where(eq(hotelRates.place, tempOrphan))).length !== 0 || (await db.select().from(hotelRates).where(eq(hotelRates.place, tempRenamed))).length !== 1) throw new Error("A refused place rename still renamed the hotel rows.");
    // A quote for the renamed place uses its route: Gli Car, if the place has a vehicle rate. Give it one, and price a 3-day trip.
    await db.insert(vehicleRates).values({ place: tempRenamed, startCity: "Islamabad", mode: "road", vehicle: "Gli Car", rent: 10000, fuel: 3000, toll: 1000, seats: 4, live: true });
    const renamedQuote = await fuelQuote({ place: tempRenamed, days: 3 });
    // 400 km out and back: 200 km on day 1 and day 3, 30 km on day 2, at 280 / 14 = 20 a km.
    if (renamedQuote.status !== 200 || dayFuel(renamedQuote) !== "4000, 600, 4000") throw new Error(`The renamed place's quote gave fuel ${dayFuel(renamedQuote)} (${renamedQuote.body.error ?? ""}).`);
    // Deleting a route puts the daily fuel back. One activity row.
    counted = await activityRows();
    const deleteRoute = await post({ kind: "route_km_delete", place: tempRenamed, startCity: "Islamabad", mode: "road" });
    if (deleteRoute.status !== 200 || (await activityRows()) !== counted + 1 || (await lastActivity())?.text !== `Deleted route kilometers ${tempRenamed} from Islamabad, road`) throw new Error("A route was not deleted with one activity row.");
    if (dayFuel(await fuelQuote({ place: tempRenamed, days: 3 })) !== "3000, 3000, 3000") throw new Error("A place with no route did not keep its daily fuel.");
  } finally {
    if (made.length > 0) {
      await db.delete(quoteDays).where(inArray(quoteDays.quoteId, made));
      await db.delete(quotes).where(inArray(quotes.id, made));
    }
    for (const place of [tempPlace, tempRenamed, tempOrphan]) {
      await db.delete(routeKm).where(eq(routeKm.place, place));
      await db.delete(vehicleRates).where(eq(vehicleRates.place, place));
      await db.delete(hotelRates).where(eq(hotelRates.place, place));
    }
    await db.delete(startCities).where(inArray(startCities.name, [tempCity, tempCityRenamed]));
    // The routes, the vehicles' fuel, and the fuel prices go back as they were: no route, the two starting vehicles, and no price.
    await db.delete(routeKm);
    if (routesStart.length > 0) await db.insert(routeKm).values(routesStart);
    await db.delete(vehicleFuel);
    await db.insert(vehicleFuel).values(fuelStart);
    await db.update(pricingRules).set({ petrolPerLiter: rulesStart.petrolPerLiter, dieselPerLiter: rulesStart.dieselPerLiter }).where(eq(pricingRules.id, rulesStart.id));
    await db.delete(activity).where(gt(activity.id, activityBefore?.id ?? 0));
  }
}

// T-71 (BR-135): the trip style rules, without the database.
function assertStyleRules() {
  if (TRIP_STYLES.join(",") !== "Comfort,Luxury,Adventure,Exploration") throw new Error("The four trip styles are not Comfort, Luxury, Adventure, and Exploration.");
  for (const bad of ["", "comfort", "Fancy", "Comfort ", null, undefined, 3]) if (isTripStyle(bad)) throw new Error(`${JSON.stringify(bad)} was taken for a trip style.`);
  if (styleLabel("Adventure") !== "Style: Adventure") throw new Error("The style label is not 'Style: Adventure'.");
  const days = [{ day: 2, hours: 7.5, long: false }, { day: 3, hours: 10, long: true }, { day: 5, hours: 8.5, long: true }];
  const warnings = comfortWarnings("Comfort", days, 8);
  if (warnings.join(" | ") !== "Day 3 is about 10 hours, over the 8 hour comfort limit. | Day 5 is about 8.5 hours, over the 8 hour comfort limit.") throw new Error(`The Comfort warnings are ${JSON.stringify(warnings)}.`);
  for (const other of [null, "Luxury", "Adventure", "Exploration"] as const) if (comfortWarnings(other, days, 8).length !== 0) throw new Error(`${other} has a Comfort warning.`);
  if (comfortWarnings("Comfort", [{ day: 1, hours: 8, long: false }], 8).length !== 0) throw new Error("A day at the limit has a warning.");
}

type GuideQuote = { status: number; body: { ok?: boolean; error?: string; total?: number; subtotal?: number; lines?: { label: string; amount: number; working: string }[] } };

// T-75 (BR-142, BR-150, BR-90): guide by area. The Guide prices tab, the rule in buildQuote, and the place rename.
// It proves "no guide_rates rows, no change" before it adds any row of its own, and it puts guide_rates back to
// its starting rows, and removes its temporary place and its activity rows, in finally.
async function assertGuideByArea(editorCookie: string, managerCookie: string) {
  const [activityBefore] = await db.select({ id: max(activity.id) }).from(activity);
  const guidesStart = await db.select().from(guideRates);
  const tempPlace = "T75 Place";
  const tempRenamed = "T75 Renamed Place";
  const activityRows = async () => (await db.select({ value: count() }).from(activity))[0].value;
  const lastActivity = async () => (await db.select().from(activity).orderBy(desc(activity.id)).limit(1))[0];
  const guidesNow = async () => JSON.stringify(await db.select().from(guideRates).orderBy(guideRates.place));
  const post = (values: Record<string, string | number>, cookie = managerCookie) => officePost("/api/office/rates", formOf(values), cookie);
  const quote = async (extra: Record<string, unknown> = {}, cookie = managerCookie): Promise<GuideQuote> => {
    const response = await fetch(`${siteBase()}/api/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ ...SKARDU_QUOTE, guide: true, ...extra }),
    });
    return { status: response.status, body: (await response.json()) as GuideQuote["body"] };
  };
  const guideLine = (reply: GuideQuote) => reply.body.lines?.find((row) => row.label === "Guide");
  // An Islamabad trip of 3 days by road from Islamabad, with a guide.
  const ISLAMABAD = { place: "Islamabad", startCity: "Islamabad", mode: "road", days: 3 };
  const expectGuide = (reply: GuideQuote, amount: number | null, working: string, label: string) => {
    const line = guideLine(reply);
    if (reply.status !== 200 || (amount === null ? line !== undefined : line?.amount !== amount || line.working !== working)) {
      throw new Error(`${label}: the guide line was ${line ? `${line.amount} "${line.working}"` : "missing"} (${reply.status} ${reply.body.error ?? ""}), not ${amount === null ? "missing" : `${amount} "${working}"`}.`);
    }
  };
  try {
    // 1. With no guide_rates rows, every quote is priced as before: the guide uses the pricing rule per day.
    if (guidesStart.length > 0) throw new Error("A guide price has a value before the office typed one.");
    const [rules] = await db.select().from(pricingRules).orderBy(pricingRules.id).limit(1);
    if (rules.guidePerDay !== 5000) throw new Error(`The guide per day in the pricing rules is ${rules.guidePerDay}, not 5,000.`);
    const noGuideSkardu = await quote({ guide: false });
    if (noGuideSkardu.body.total !== 140400 || noGuideSkardu.body.subtotal !== 117000) throw new Error(`The Skardu test quote was ${noGuideSkardu.body.total}.`);
    const skardu0 = await quote();
    expectGuide(skardu0, 25000, "5,000 × 5 days", "Skardu, no guide price");
    if (skardu0.body.subtotal !== 117000 + 25000) throw new Error(`The Skardu quote with a guide had subtotal ${skardu0.body.subtotal}.`);
    const isb0 = await quote(ISLAMABAD);
    expectGuide(isb0, 15000, "5,000 × 3 days", "Islamabad, no guide price");
    const isb0None = await quote({ ...ISLAMABAD, guide: false });
    if (isb0None.status !== 200 || guideLine(isb0None) || isb0.body.subtotal !== (isb0None.body.subtotal ?? 0) + 15000) throw new Error("An Islamabad quote with a guide did not add 15,000 over the same quote with no guide.");

    // 2. Refused saves return 400 and change nothing. An Editor gets 403, and no session 401.
    const guidesBefore = await guidesNow();
    const rowsBefore = await activityRows();
    const saveValues = { kind: "guide_rate_save", place: "Islamabad", perDay: 3000 };
    const editor = await post(saveValues, editorCookie);
    if (editor.status !== 403 || editor.body.ok) throw new Error(`An Editor's guide price save returned ${editor.status}.`);
    const signedOut = await post(saveValues, "");
    if (signedOut.status !== 401) throw new Error(`A guide price save with no session returned ${signedOut.status}.`);
    const refusals: [Record<string, string | number>, string][] = [
      [{ ...saveValues, place: "T75 Never Added" }, "a place with no rates"],
      [{ ...saveValues, place: "" }, "no place"],
      [{ ...saveValues, perDay: -1 }, "-1 a day"],
      [{ ...saveValues, perDay: "3000.5" }, "3000.5 a day"],
      [{ ...saveValues, perDay: "free" }, "text for the price"],
      [{ ...saveValues, perDay: 10000001 }, "a price over 10,000,000"],
      [{ ...saveValues, place: "Never Added", perDay: "" }, "a clear of a place with no rates"],
    ];
    for (const [values, label] of refusals) {
      const refused = await post(values);
      if (refused.status !== 400 || refused.body.ok) throw new Error(`A Manager's guide price save with ${label} returned ${refused.status}.`);
    }
    if ((await guidesNow()) !== guidesBefore || (await activityRows()) !== rowsBefore) throw new Error("A refused guide price save changed guide_rates or the activity feed.");
    if ((await officePage("/office/rates/guide", editorCookie)).status === 200) throw new Error("An Editor opened the Guide prices tab.");
    const tab = await officePage("/office/rates/guide", managerCookie);
    if (tab.status !== 200 || !["Guide prices", "Islamabad", "Skardu Valley", "Pricing rule"].every((word) => tab.html.includes(word))) throw new Error(`The Guide prices tab did not open for a Manager (${tab.status}).`);

    // 3. Islamabad at 3,000 a day: an Islamabad quote adds 3,000 a day, and Skardu still uses the pricing rule. The place is
    // found without regard to case and stored as the rate rows spell it. One activity row.
    let counted = await activityRows();
    const set = await post({ ...saveValues, place: "islamabad" });
    if (set.status !== 200 || !set.body.ok) throw new Error(`A Manager could not set the Islamabad guide price: ${set.body.error ?? set.status}.`);
    const setActivity = await lastActivity();
    if ((await activityRows()) !== counted + 1 || setActivity?.kind !== "guide_rate" || setActivity.area !== "rates" || setActivity.recordId !== "Islamabad" || setActivity.text !== "Set the guide price of Islamabad, 3000 a day") {
      throw new Error(`A guide price save wrote ${(await activityRows()) - counted} activity rows, the last "${setActivity?.text}".`);
    }
    const [stored] = await db.select().from(guideRates);
    if (stored.place !== "Islamabad" || stored.perDay !== 3000) throw new Error("The guide price was not stored as typed.");
    const isb3000 = await quote(ISLAMABAD);
    expectGuide(isb3000, 9000, "3,000 a day (Islamabad guide price) × 3 days", "Islamabad at 3,000");
    if (isb3000.body.subtotal !== (isb0.body.subtotal ?? 0) - 6000) throw new Error(`The Islamabad subtotal was ${isb3000.body.subtotal}, not ${(isb0.body.subtotal ?? 0) - 6000}.`);
    expectGuide(await quote(), 25000, "5,000 × 5 days", "Skardu with Islamabad at 3,000");
    if ((await quote({ guide: false })).body.total !== 140400) throw new Error("A guide price changed a quote with no guide.");
    // A guest's quote is priced the same way and shows one total.
    const guest = await fetch(`${siteBase()}/api/quote`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...SKARDU_QUOTE, ...ISLAMABAD, guide: true }) });
    const guestBody = (await guest.json()) as { total?: number; lines?: unknown };
    if (guest.status !== 200 || guestBody.total !== isb3000.body.total || guestBody.lines !== undefined) throw new Error("A guest quote did not use the guide price with one total.");
    const tabAfter = (await officePage("/office/rates/guide", managerCookie)).html;
    if (!tabAfter.includes("own price")) throw new Error("The Guide prices tab does not show the place's own price.");

    // 4. A save with a new price changes it, with one activity row. A price of 0 is a guide that costs nothing: no Guide line.
    counted = await activityRows();
    if ((await post({ ...saveValues, perDay: 4000 })).status !== 200) throw new Error("The Islamabad guide price was not changed to 4,000.");
    if ((await activityRows()) !== counted + 1 || (await lastActivity())?.text !== "Saved the guide price of Islamabad, 4000 a day") throw new Error("A guide price change did not write one activity row.");
    expectGuide(await quote(ISLAMABAD), 12000, "4,000 a day (Islamabad guide price) × 3 days", "Islamabad at 4,000");
    if ((await post({ ...saveValues, perDay: 0 })).status !== 200) throw new Error("The Islamabad guide price was not set to 0.");
    expectGuide(await quote(ISLAMABAD), null, "", "Islamabad at 0");
    if ((await post({ ...saveValues, perDay: 3000 })).status !== 200) throw new Error("The Islamabad guide price was not set to 3,000 again.");

    // 5. Clearing the price returns Islamabad to the pricing rule. The row is deleted, with one activity row. Clearing again
    // changes nothing and writes no row.
    counted = await activityRows();
    const clear = await post({ ...saveValues, perDay: "" });
    if (clear.status !== 200 || !clear.body.ok || (await db.select().from(guideRates)).length !== 0) throw new Error("Clearing the Islamabad guide price did not delete its row.");
    if ((await activityRows()) !== counted + 1 || (await lastActivity())?.text !== "Cleared the guide price of Islamabad, it uses the pricing rule") throw new Error("A clear did not write one activity row.");
    const isbCleared = await quote(ISLAMABAD);
    expectGuide(isbCleared, 15000, "5,000 × 3 days", "Islamabad cleared");
    if (isbCleared.body.total !== isb0.body.total) throw new Error("A cleared guide price did not return the Islamabad total.");
    counted = await activityRows();
    if ((await post({ ...saveValues, perDay: "  " })).status !== 200 || (await activityRows()) !== counted) throw new Error("Clearing a price that is not set wrote an activity row.");

    // 6. Renaming the place keeps its guide price. A temporary place carries it, so Islamabad's rows stay put.
    await db.insert(hotelRates).values({ place: tempPlace, startCity: "Islamabad", grade: "Deluxe", twin: 7000, triple: 6000, hotelName: "", offered: true });
    await db.insert(vehicleRates).values({ place: tempPlace, startCity: "Islamabad", mode: "road", vehicle: "Gli Car", rent: 10000, fuel: 3000, toll: 1000, seats: 4, live: true });
    if ((await post({ kind: "guide_rate_save", place: tempPlace, perDay: 2500 })).status !== 200) throw new Error("The temporary place's guide price was not saved.");
    expectGuide(await quote({ place: tempPlace, days: 3 }), 7500, `2,500 a day (${tempPlace} guide price) × 3 days`, "The temporary place");
    const rename = await post({ kind: "place_rename", place: tempPlace, name: tempRenamed });
    if (rename.status !== 200) throw new Error(`The place rename was refused: ${rename.body.error ?? rename.status}.`);
    const guidesOf = async (place: string) => (await db.select().from(guideRates).where(eq(guideRates.place, place))).map((row) => row.perDay).join(",");
    if ((await guidesOf(tempPlace)) !== "" || (await guidesOf(tempRenamed)) !== "2500") throw new Error(`The place rename left the guide price as "${await guidesOf(tempRenamed)}".`);
    expectGuide(await quote({ place: tempRenamed, days: 3 }), 7500, `2,500 a day (${tempRenamed} guide price) × 3 days`, "The renamed place");
    if (!(await officePage("/office/rates/guide", managerCookie)).html.includes(tempRenamed)) throw new Error("The Guide prices tab does not list the renamed place.");
    // The renamed place can be cleared under its new name, and Islamabad kept the pricing rule through all of it.
    if ((await post({ kind: "guide_rate_save", place: tempRenamed, perDay: "" })).status !== 200 || (await db.select().from(guideRates)).length !== 0) throw new Error("The renamed place's guide price was not cleared.");
    expectGuide(await quote({ place: tempRenamed, days: 3 }), 15000, "5,000 × 3 days", "The renamed place, cleared");
  } finally {
    for (const place of [tempPlace, tempRenamed]) {
      await db.delete(vehicleRates).where(eq(vehicleRates.place, place));
      await db.delete(hotelRates).where(eq(hotelRates.place, place));
    }
    // guide_rates goes back as it was: no row.
    await db.delete(guideRates);
    if (guidesStart.length > 0) await db.insert(guideRates).values(guidesStart);
    await db.delete(activity).where(gt(activity.id, activityBefore?.id ?? 0));
  }
}

// T-76 (BR-143, BR-115, BR-150, BR-39, BR-70): entry tickets by stop. The Ticket field on a stop, the Entry tickets line in
// buildQuote for air and road, the package document with its options, and "Services included". It proves "no tickets,
// no change" before it adds a ticket, and in finally it removes its day plans and stops, option, quotes, and activity rows.
async function assertEntryTickets(editorCookie: string, managerCookie: string) {
  const place = "Skardu Valley";
  const stamp = Date.now();
  const [activityBefore] = await db.select({ id: max(activity.id) }).from(activity);
  const planIdsBefore = (await db.select({ id: dayPlans.id }).from(dayPlans)).map((row) => row.id);
  const optionIdsBefore = (await db.select({ id: packageOptions.id }).from(packageOptions)).map((row) => row.id);
  const quoteIdsBefore = (await db.select({ id: quotes.id }).from(quotes)).map((row) => row.id);
  const lastActivity = async () => (await db.select().from(activity).orderBy(desc(activity.id)).limit(1))[0];
  const stored = async () => JSON.stringify([await db.select().from(dayPlans).orderBy(dayPlans.id), await db.select().from(dayPlanStops).orderBy(dayPlanStops.id)]);
  // A good save writes one activity row. A refused save changes no day or stop and writes none.
  const saves = async (form: FormData, cookie: string, status: number, what: string, error?: string) => {
    const rowsBefore = await activityCount();
    const snapshot = await stored();
    const result = await officePost("/api/office/day-plans", form, cookie);
    if (result.status !== status) throw new Error(`${what} returned ${result.status}, not ${status}: ${result.body.error ?? ""}`);
    if (error && result.body.error !== error) throw new Error(`${what} said "${result.body.error ?? ""}", not "${error}".`);
    const written = (await activityCount()) - rowsBefore;
    if (written !== (status === 200 ? 1 : 0)) throw new Error(`${what} wrote ${written} activity rows.`);
    if (status !== 200 && (await stored()) !== snapshot) throw new Error(`${what} changed a stored day or stop.`);
  };
  const dayAdd = (part: string, title: string) => dayForm({ action: "add", place, part, title, overnight: "Skardu", driveHours: 2 }, [["Morning", `${title}.`]]);
  type TicketQuote = { status: number; body: { ok?: boolean; error?: string; total?: number; subtotal?: number; lines?: { label: string; amount: number; working: string }[] } };
  const quote = async (values: Record<string, unknown>, cookie = managerCookie): Promise<TicketQuote> => {
    const response = await fetch(`${siteBase()}/api/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify({ ...SKARDU_QUOTE, adults: 2, children: 1, lapInfants: 1, seasonPercent: "20", ...values }),
    });
    const body = (await response.json()) as TicketQuote["body"];
    if (response.status !== 200) throw new Error(`A quote returned ${response.status}: ${body.error ?? ""}`);
    return { status: response.status, body };
  };
  const line = (reply: TicketQuote, label: string) => reply.body.lines?.find((row) => row.label === label);
  const AIR = { mode: "air", days: 4 };
  const ROAD = { mode: "road", days: 4 };
  const made: number[] = [];

  try {
    // 1. The test days: way out and back by air and by road, and two middle days, the second with the Deosai stop.
    await saves(dayAdd("out_air", `T76 Out air ${stamp}`), managerCookie, 200, "The way out by air");
    await saves(dayAdd("back_air", `T76 Back air ${stamp}`), managerCookie, 200, "The way back by air");
    await saves(dayAdd("out_road", `T76 Out road ${stamp}`), managerCookie, 200, "The way out by road");
    await saves(dayAdd("back_road", `T76 Back road ${stamp}`), managerCookie, 200, "The way back by road");
    const plainTitle = `T76 Plain middle ${stamp}`;
    const deosaiTitle = `T76 Deosai middle ${stamp}`;
    const swapTitle = `T76 Swapped middle ${stamp}`;
    await saves(dayAdd("middle", plainTitle), managerCookie, 200, "The plain middle day");
    await saves(dayAdd("middle", deosaiTitle), managerCookie, 200, "The Deosai middle day");
    await saves(dayAdd("middle", swapTitle), managerCookie, 200, "The swap middle day");
    const planOf = async (title: string) => {
      const [row] = await db.select().from(dayPlans).where(eq(dayPlans.title, title));
      if (!row) throw new Error(`The test day ${title} was not stored.`);
      return row;
    };
    const deosaiDay = await planOf(deosaiTitle);
    const swapDay = await planOf(swapTitle);
    const [swapOption] = await db.insert(packageOptions).values({ name: `T76 Swap ${stamp}`, places: [place], swapFrom: deosaiTitle, swapTo: swapDay.id, sortOrder: 960 }).returning({ id: packageOptions.id });

    // 2. With no ticket on any stop, an air quote adds the BR-39 entry (4,000 each for 3 people), and a road quote adds none.
    // A stop with a blank ticket stores 0. Every total is kept, to prove it comes back when the ticket is cleared.
    await saves(formOf({ action: "stop_add", dayId: deosaiDay.id, name: "Deosai", hours: 1, ticket: "" }), managerCookie, 200, "A Deosai stop with a blank ticket");
    const deosai = (await db.select().from(dayPlanStops).where(eq(dayPlanStops.dayPlanId, deosaiDay.id)))[0];
    if (!deosai || deosai.ticket !== 0) throw new Error("A blank ticket was not stored as 0.");
    const cases = { air: AIR, road: ROAD, air2: { mode: "air", days: 2 }, air3: { mode: "air", days: 3 }, road3: { mode: "road", days: 3 }, only: { hotelChoice: "only", nights: 3 }, skardu: { adults: 2, children: 0, lapInfants: 0 } };
    const baseline: Record<string, TicketQuote> = {};
    for (const [name, values] of Object.entries(cases)) baseline[name] = await quote(values);
    const air0 = baseline.air;
    if (line(air0, "Entry")?.amount !== 12000 || line(air0, "Entry tickets") || line(air0, "Infant extra")?.amount !== 800) throw new Error("With no tickets, the air quote did not add the BR-39 entry of 12,000 and the 800 infant extra.");
    if (line(baseline.road, "Entry") || line(baseline.road, "Entry tickets")) throw new Error("With no tickets, the road quote added an entry line.");
    if (baseline.skardu.body.total !== 140400) throw new Error(`The Skardu test quote was ${baseline.skardu.body.total}, not 140,400.`);

    // 3. A ticket is read within BR-70: -1, text, and over 10,000,000 are refused, and an Editor gets 403. Nothing changes.
    const stopSave = (ticket: string | number) => formOf({ action: "stop_update", id: deosai.id, name: "Deosai", hours: 1, ticket });
    await saves(stopSave(-1), managerCookie, 400, "A ticket of -1", "Enter an amount that is not negative.");
    await saves(stopSave("free"), managerCookie, 400, "A ticket of text", "Enter a number.");
    await saves(stopSave("1500.5"), managerCookie, 400, "A ticket of 1500.5", "Enter a number.");
    await saves(stopSave(10000001), managerCookie, 400, "A ticket over 10,000,000", "Enter an amount of 10,000,000 rupees or less.");
    await saves(formOf({ action: "stop_add", dayId: deosaiDay.id, name: "Bad ticket", hours: 1, ticket: "-5" }), managerCookie, 400, "A new stop with a ticket of -5", "Enter an amount that is not negative.");
    await saves(stopSave(1500), editorCookie, 403, "An Editor's ticket save");

    // 4. A 1,500 ticket on the Deosai stop. One activity row. The Day plans route and page carry it.
    await saves(stopSave(1500), managerCookie, 200, "Setting the Deosai ticket to 1,500");
    const changed = await lastActivity();
    if (changed?.kind !== "day_plan" || changed.recordId !== String(deosaiDay.id) || !changed.text.startsWith("Changed stop Deosai")) throw new Error(`The ticket save activity row is ${JSON.stringify(changed)}.`);
    const desk = (await fetch(`${siteBase()}/api/office/day-plans?place=${encodeURIComponent(place)}`, { headers: { cookie: managerCookie } }).then((response) => response.json())) as { desk?: { days: { id: number; stops: { name: string; ticket: number }[] }[] } };
    if (desk.desk?.days.find((day) => day.id === deosaiDay.id)?.stops[0]?.ticket !== 1500) throw new Error("The Day plans route does not carry the stop's ticket.");

    // 5. The air quote for 2 adults, 1 child, 1 lap infant, whose 4 days include the Deosai day: Entry tickets of 4,500, no
    // BR-39 entry, and the 800 infant extra stays. The subtotal moves by -12,000 + 4,500.
    const air = await quote(AIR);
    const airTickets = line(air, "Entry tickets");
    if (airTickets?.amount !== 4500 || airTickets.working !== "Deosai 1,500 × 3 people") throw new Error(`The air Entry tickets line is ${JSON.stringify(airTickets)}.`);
    if (line(air, "Entry") || line(air, "Infant extra")?.amount !== 800) throw new Error("The air quote with a ticket still has the BR-39 entry, or lost the infant extra.");
    if (air.body.subtotal !== (air0.body.subtotal ?? 0) - 12000 + 4500) throw new Error(`The air subtotal is ${air.body.subtotal}, not ${(air0.body.subtotal ?? 0) - 12000 + 4500}.`);
    // The same trip by road adds the 4,500 too.
    const road = await quote(ROAD);
    if (line(road, "Entry tickets")?.amount !== 4500 || road.body.subtotal !== (baseline.road.body.subtotal ?? 0) + 4500) throw new Error("The road quote did not add the Deosai tickets of 4,500.");
    // A quote too short to include the day adds no ticket: 2 days has no middle day, 3 days has only the plain one.
    for (const name of ["air2", "air3", "road3"] as const) {
      const short = await quote(cases[name]);
      if (line(short, "Entry tickets") || short.body.total !== baseline[name].body.total) throw new Error(`The short quote ${name} added a ticket or changed its total.`);
    }
    // Hotel only adds none.
    const only = await quote(cases.only);
    if (line(only, "Entry tickets") || only.body.total !== baseline.only.body.total) throw new Error("A Hotel only quote added an entry ticket.");
    // A guest sees the same total, and an infant is free: the same quote with no infant has the same ticket line.
    const guest = await quote(AIR, "");
    if (guest.body.total !== air.body.total) throw new Error("A guest air quote does not have the Entry tickets in its total.");
    if (line(await quote({ ...AIR, lapInfants: 0 }), "Entry tickets")?.amount !== 4500) throw new Error("An infant changed the entry tickets.");
    // Two stops add up: Deosai 1,500 + Khunjerab 800 = 2,300 for each of 3 people.
    await saves(formOf({ action: "stop_add", dayId: deosaiDay.id, name: "Khunjerab", hours: 1, ticket: 800 }), managerCookie, 200, "A second ticketed stop");
    const two = line(await quote(AIR), "Entry tickets");
    if (two?.amount !== 6900 || two.working !== "Deosai 1,500 + Khunjerab 800 = 2,300 × 3 people") throw new Error(`The two stop Entry tickets line is ${JSON.stringify(two)}.`);
    await db.delete(dayPlanStops).where(eq(dayPlanStops.name, "Khunjerab"));
    // The bigger days of the 5 day Skardu test quote include the day, and a saved quote keeps the total it was priced at.
    if ((await quote(cases.skardu)).body.total === 140400) throw new Error("The 5 day Skardu quote ignored the ticket.");
    const saved = await officePost("/api/office/rates", formOf({ kind: "quote", place, startCity: "Islamabad", mode: "air", days: "4", adults: "2", children: "1", lapInfants: "1", seatInfants: "0", grade: "Deluxe", vehicle: "Gli Car", seasonPercent: "20" }), managerCookie);
    if (saved.status !== 200 || !saved.body.href) throw new Error(`The air quote save was refused: ${saved.body.error ?? saved.status}.`);
    const quoteId = Number(saved.body.href.split("/").at(-1));
    made.push(quoteId);
    const savedTotal = async () => (await db.select().from(quotes).where(eq(quotes.id, quoteId)))[0].total;
    if ((await savedTotal()) !== air.body.total) throw new Error(`The saved quote total ${await savedTotal()} is not the quote's ${air.body.total}.`);
    const totalAtSave = await savedTotal();

    // 6. The package document, with the package's options. Without an option it includes the day, shows the stop in
    // Services included, and prices with the ticket. With the option that swaps the day out it shows the prices without the
    // ticket, and the saved quote's total does not change.
    const documentOf = async () => (await (await fetch(`${siteBase()}/api/office/quotes/${quoteId}/package`, { headers: { cookie: managerCookie } })).text()).replace(/<!-- -->/g, "");
    const deluxeTotal = (html: string) => {
      const match = />Deluxe<\/td>[\s\S]*?font-size:16px;">([\d,]+)<\/div>/.exec(html);
      if (!match) throw new Error("The package document has no Deluxe price.");
      return Number(match[1].replace(/,/g, ""));
    };
    const savePackage = async (optionIds: number[]) => {
      const form = formOf({ title: `T76 package ${stamp}`, flightNote: "on" });
      for (const id of optionIds) form.append("optionId", String(id));
      const result = await officePost(`/api/office/quotes/${quoteId}/package`, form, managerCookie);
      if (result.status !== 200) throw new Error(`The package save returned ${result.status}: ${result.body.error ?? ""}`);
    };
    await savePackage([]);
    let html = await documentOf();
    if (!html.includes("Entry tickets — Deosai")) throw new Error("Services included does not have the Deosai entry tickets line.");
    if (deluxeTotal(html) !== packagePrice(air.body.total ?? 0, 3).total) throw new Error(`The document's Deluxe price is ${deluxeTotal(html)}, not that of the quote with the ticket.`);
    await savePackage([swapOption.id]);
    html = await documentOf();
    if (html.includes("Entry tickets — Deosai") || html.includes(deosaiTitle)) throw new Error("The package with the swap still shows the swapped out day's ticket or title.");
    if (!html.includes("Entry tickets")) throw new Error("An air package with no ticket lost the BR-39 entry tickets line.");
    if (deluxeTotal(html) !== packagePrice(air0.body.total ?? 0, 3).total) throw new Error(`The document with the swap prices ${deluxeTotal(html)}, not that of the quote with no ticket.`);
    // A large ticket makes the difference show through the rounding.
    await saves(stopSave(20000), managerCookie, 200, "Raising the Deosai ticket to 20,000");
    const swapped = deluxeTotal(await documentOf());
    if (swapped !== packagePrice(air0.body.total ?? 0, 3).total) throw new Error("The swapped document's price changed with a ticket on the day it swaps out.");
    await savePackage([]);
    if (deluxeTotal(await documentOf()) <= packagePrice(air.body.total ?? 0, 3).total) throw new Error("The package with no option did not rise with the larger ticket.");
    if ((await savedTotal()) !== totalAtSave) throw new Error("The saved quote's total changed when its package or a ticket changed.");

    // 7. A ticket of 0 returns every quote to its starting total.
    await saves(stopSave(""), managerCookie, 200, "Clearing the Deosai ticket");
    for (const [name, values] of Object.entries(cases)) {
      const again = await quote(values);
      if (again.body.total !== baseline[name].body.total || JSON.stringify(again.body.lines) !== JSON.stringify(baseline[name].body.lines)) throw new Error(`The ${name} quote did not return to its starting lines after the ticket was cleared.`);
    }
  } finally {
    if (made.length > 0) await db.delete(quotes).where(inArray(quotes.id, made));
    const newQuotes = (await db.select({ id: quotes.id }).from(quotes)).map((row) => row.id).filter((id) => !quoteIdsBefore.includes(id) && !made.includes(id));
    if (newQuotes.length > 0) await db.delete(quotes).where(inArray(quotes.id, newQuotes));
    const addedOptions = (await db.select({ id: packageOptions.id }).from(packageOptions)).map((row) => row.id).filter((id) => !optionIdsBefore.includes(id));
    if (addedOptions.length > 0) await db.delete(packageOptions).where(inArray(packageOptions.id, addedOptions));
    // The stops go with their days.
    const addedPlans = (await db.select({ id: dayPlans.id }).from(dayPlans)).map((row) => row.id).filter((id) => !planIdsBefore.includes(id));
    if (addedPlans.length > 0) await db.delete(dayPlans).where(inArray(dayPlans.id, addedPlans));
    await db.delete(activity).where(gt(activity.id, activityBefore?.id ?? 0));
  }
}


// T-79 (BR-149, BR-150, design section 20): the Excel download of the live prices. It proves the file's sheets
// against the tables, the headers, the roles, the one activity row, and the section 12 cases for this route.
async function assertExcelExport(editorCookie: string, managerCookie: string, ownerCookie: string) {
  const [activityBefore] = await db.select({ id: max(activity.id) }).from(activity);
  const download = async (cookie: string) => {
    const response = await fetch(`${siteBase()}/api/office/rates/export`, { headers: cookie ? { cookie } : {} });
    return { status: response.status, response, bytes: Buffer.from(await response.arrayBuffer()) };
  };
  const exportRows = async () => db.select().from(activity).where(and(eq(activity.kind, "rates_export"), gt(activity.id, activityBefore?.id ?? 0))).orderBy(activity.id);
  try {
    // 1. Section 12: no session returns 401, a forged cookie returns 401, the Editor returns 403, and none writes a row or sends a file.
    for (const [who, cookie, status] of [["No session", "", 401], ["A forged cookie", "twm_office=forged.value", 401], ["The Editor", editorCookie, 403]] as const) {
      const refused = await download(cookie);
      const type = refused.response.headers.get("content-type") ?? "";
      if (refused.status !== status) throw new Error(`${who} downloading the prices returned ${refused.status}, not ${status}.`);
      if (type.includes("spreadsheet") || refused.response.headers.get("content-disposition")) throw new Error(`${who} was sent a file with the ${status}.`);
      const text = refused.bytes.toString("utf8");
      for (const secret of [process.env.SESSION_SECRET, process.env.OWNER_PASSWORD, EDITOR_PASSWORD, MANAGER_PASSWORD]) {
        if (secret && secret.length >= 6 && text.includes(secret)) throw new Error(`The ${status} reply for ${who} holds a password or a secret.`);
      }
    }
    if ((await exportRows()).length !== 0) throw new Error("A refused download wrote an activity row.");

    // 2. The Manager downloads: 200, an Excel type, an attachment named with today's date in Pakistan time, no store.
    const first = await download(managerCookie);
    if (first.status !== 200) throw new Error(`The Manager's download returned ${first.status}.`);
    const headers = first.response.headers;
    if (headers.get("content-type") !== "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") throw new Error(`The download type was ${headers.get("content-type")}.`);
    const fileName = `twm-live-prices-${pakistanToday()}.xlsx`;
    const stampedName = `twm-live-prices-${pakistanToday(new Date(Date.now() - 1000))}.xlsx`;
    const disposition = headers.get("content-disposition") ?? "";
    if (disposition !== `attachment; filename="${fileName}"` && disposition !== `attachment; filename="${stampedName}"`) throw new Error(`The download was named ${disposition}.`);
    if (headers.get("cache-control") !== "no-store") throw new Error("The download was not sent with Cache-Control: no-store.");
    if (first.bytes.length < 1000 || first.bytes.readUInt32LE(0) !== 0x04034b50) throw new Error("The download is not a zip file.");

    // 3. Read it back with the zip reader of lib/excel-rates.ts: every BR-149 sheet, each with its table's row count.
    const sheets = readWorkbookSheets(first.bytes);
    const counts = async (table: PgTable) => (await db.select({ total: count() }).from(table))[0]?.total ?? 0;
    const expected: [string, PgTable][] = [
      ["Hotel rates", hotelRates],
      ["Vehicle rates", vehicleRates],
      ["Jeep lines", jeepLines],
      ["Air items", airExtrasTable],
      ["Start cities", startCities],
      ["Pricing rules", pricingRules],
      ["Meal rates", mealRates],
      ["Profit margin", seasons],
      ["Season plans", seasonPlans],
      ["Vehicle fuel", vehicleFuel],
      ["Routes", routeKm],
      ["Guide prices", guideRates],
      ["Air fares by place", placeAirFares],
    ];
    if (sheets.map((sheet) => sheet.name).join("|") !== expected.map(([name]) => name).join("|")) throw new Error(`The sheets are ${sheets.map((sheet) => sheet.name).join(", ")}.`);
    for (const [name, table] of expected) {
      const sheet = sheets.find((row) => row.name === name);
      if (!sheet || name.length > 31 || /[[\]:*?/\\]/.test(name)) throw new Error(`The sheet ${name} is missing or has a name Excel refuses.`);
      const total = await counts(table);
      if (sheet.rowCount - 1 !== total) throw new Error(`The sheet ${name} has ${sheet.rowCount - 1} rows, and its table has ${total}.`);
      const header = [...sheet.cells.entries()].filter(([key]) => key.startsWith("1:")).length;
      if (header < 1) throw new Error(`The sheet ${name} has no header row.`);
    }
    // Ticket prices are not in the file.
    if (sheets.some((sheet) => /ticket|entry/i.test(sheet.name) && sheet.name !== "Air items")) throw new Error("The file has a ticket sheet.");
    const [airRow] = await db.select().from(airExtrasTable).limit(1);
    const airSheet = sheets.find((sheet) => sheet.name === "Air items");
    if (!airRow || airSheet?.cells.get("2:1") !== String(airRow.islamabadTicket)) throw new Error("The Air items sheet does not show the Islamabad ticket.");
    const [hotelRow] = await db.select().from(hotelRates).orderBy(hotelRates.id).limit(1);
    const hotelSheet = sheets.find((sheet) => sheet.name === "Hotel rates");
    if (hotelRow && (hotelSheet?.cells.get("2:1") !== hotelRow.place || hotelSheet.cells.get("2:4") !== String(hotelRow.twin))) throw new Error("The Hotel rates sheet does not start with the first hotel rate.");

    // 4. No bank detail, quote, guest request, or login is in the file: nothing of a fixed section's text.
    const everything = sheets.flatMap((sheet) => [...sheet.cells.values()]).join("\n");
    const leaves = (value: unknown): string[] => (typeof value === "string" ? [value] : Array.isArray(value) ? value.flatMap(leaves) : value && typeof value === "object" ? Object.values(value).flatMap(leaves) : []);
    for (const section of await db.select().from(packageSections)) {
      for (const text of leaves(section.body)) {
        if (text.trim().length >= 12 && everything.includes(text.trim())) throw new Error(`The file holds text of the fixed section ${section.id}.`);
      }
    }
    const rawText = first.bytes.toString("latin1");
    for (const secret of [process.env.SESSION_SECRET, process.env.OWNER_PASSWORD, MANAGER_PASSWORD, process.env.BACKUP_SECRET]) {
      if (secret && secret.length >= 6 && (everything.includes(secret) || rawText.includes(secret))) throw new Error("The file holds a password or a secret.");
    }

    // 5. One activity row for the download, in area rates, and one more for a second download, and the Owner may download too.
    const [row] = await exportRows();
    if ((await exportRows()).length !== 1 || row?.area !== "rates" || row.userEmail !== MANAGER_EMAIL) throw new Error("The Manager's download did not write one rates activity row.");
    const second = await download(ownerCookie);
    if (second.status !== 200) throw new Error(`The Owner's download returned ${second.status}.`);
    if ((await exportRows()).length !== 2) throw new Error("A second download did not write exactly one more activity row.");
    if (readWorkbookSheets(second.bytes).length !== expected.length) throw new Error("The Owner's file has a different number of sheets.");
    const secretsInRows = (await exportRows()).some((entry) => [process.env.SESSION_SECRET, MANAGER_PASSWORD].some((secret) => secret && entry.text.includes(secret)));
    if (secretsInRows) throw new Error("An export activity row holds a secret.");

    // 6. The route is in requirements section 13 and the file's name in design section 20.
    const requirements = readFileSync(path.join(process.cwd(), "docs/specs/requirements.md"), "utf8");
    if (!requirements.includes("GET /api/office/rates/export")) throw new Error("Requirements section 13 does not list the export route.");
    console.log(`Excel export: ${sheets.length} sheets with their tables' row counts, Editor 403, no session 401, one activity row for each download.`);
  } finally {
    await db.delete(activity).where(and(eq(activity.kind, "rates_export"), gt(activity.id, activityBefore?.id ?? 0)));
  }
}

type StyleReply = { ok?: boolean; error?: string; href?: string };

// T-71: trip styles on tours and packages, through the routes and the public pages, and the drive hours check.
async function assertTripStyles(editorCookie: string, managerCookie: string, ownerCookie: string) {
  assertStyleRules();
  const stamp = Date.now();
  const rows = await db.select().from(tours);
  const [sample] = rows;
  const shipped = rows.flatMap((tour) => [tour.image, ...tour.galleryImages]).find((item) => item.startsWith("/images/") && existsSync(shippedFile(item)));
  if (!sample || !shipped) throw new Error("The style check needs a tour and a shipped picture.");
  const styledId = `t71-styled-${stamp}`;
  const plainId = `t71-plain-${stamp}`;
  const styledName = `T71 Styled Tour ${stamp}`;
  const plainName = `T71 Plain Tour ${stamp}`;
  const insertTour = (id: string, name: string) =>
    db.insert(tours).values({ id, name, location: sample.location, region: sample.region, duration: 1, description: "T71 style check.", image: shipped, pdf: "", code: id, galleryImages: [shipped], categories: sample.categories, packageTypes: sample.packageTypes, transport: sample.transport, basePrice: 0, packages: [], included: [], notIncluded: [], featured: false, priceSource: "website" });
  await insertTour(styledId, styledName);
  await insertTour(plainId, plainName);
  const tourOf = async (id: string) => (await db.select().from(tours).where(eq(tours.id, id)))[0];
  const place = "Skardu Valley";
  const dayBefore = (await db.select({ id: dayPlans.id }).from(dayPlans)).map((row) => row.id);
  const [rules] = await db.select().from(pricingRules).limit(1);
  const comfortBefore = rules?.comfortHours ?? 8;
  const made: number[] = [];
  const created: string[] = [];
  const lastActivity = async () => (await db.select().from(activity).orderBy(desc(activity.id)).limit(1))[0];
  // A good save writes one activity row. A refused save changes nothing and writes none.
  const tourSave = async (cookie: string, style: string | null, status: number, what: string, error?: string, id = styledId) => {
    const form = tourForm((await tourOf(id))!);
    if (style !== null) form.set("style", style);
    const before = JSON.stringify(await tourOf(id));
    const rowsBefore = await activityCount();
    const result = await officePost("/api/office/tours", form, cookie);
    if (result.status !== status) throw new Error(`${what} returned ${result.status}, not ${status}: ${result.body.error ?? ""}`);
    if (error && result.body.error !== error) throw new Error(`${what} said "${result.body.error ?? ""}", not "${error}".`);
    const written = (await activityCount()) - rowsBefore;
    if (written !== (status === 200 ? 1 : 0)) throw new Error(`${what} wrote ${written} activity rows.`);
    if (status !== 200 && JSON.stringify(await tourOf(id)) !== before) throw new Error(`${what} changed the tour.`);
  };
  const html = async (path: string) => (await (await fetch(`${siteBase()}${path}`)).text()).replace(/<!-- -->/g, "");

  try {
    // BR-135: the Owner and the Editor set the style in the tour editor. A Manager is refused on the server.
    const styleError = "Choose a trip style: Comfort, Luxury, Adventure, Exploration, or none.";
    await tourSave(editorCookie, "Adventure", 200, "An Editor setting Adventure");
    if ((await tourOf(styledId))?.style !== "Adventure") throw new Error("Adventure was not stored.");
    const saved = await lastActivity();
    if (saved?.kind !== "tour" || saved.recordId !== styledId || saved.text !== `Saved tour ${styledName}`) throw new Error(`The tour save activity row is ${JSON.stringify(saved)}.`);
    await tourSave(managerCookie, "Comfort", 403, "A Manager setting Comfort");
    for (const bad of ["Fancy", "adventure", "Adventure ", "Style: Comfort"]) await tourSave(editorCookie, bad, 400, `A tour style of "${bad}"`, styleError);
    await tourSave(editorCookie, null, 200, "A tour save that sends no style");
    if ((await tourOf(styledId))?.style !== "Adventure") throw new Error("A save with no style field changed the style.");
    await tourSave(ownerCookie, "Comfort", 200, "An Owner setting Comfort");
    if ((await tourOf(styledId))?.style !== "Comfort") throw new Error("An Owner could not set Comfort.");
    await tourSave(editorCookie, "Adventure", 200, "Setting Adventure again");
    await tourSave(editorCookie, "", 200, "Clearing the style");
    if ((await tourOf(styledId))?.style !== null) throw new Error("A blank style did not clear it.");
    await tourSave(editorCookie, "Adventure", 200, "Setting Adventure for the public pages");
    // A new tour can have a style too, and a bad one is refused.
    const newForm = (style: string) => {
      const form = newTourForm("T71 Valley", {});
      form.set("name", `T71 New Tour ${stamp}`);
      form.set("image", shipped);
      form.set("style", style);
      return form;
    };
    const refusedNew = await officePost("/api/office/tours/create", newForm("Fancy"), editorCookie);
    if (refusedNew.status !== 400 || refusedNew.body.error !== styleError) throw new Error(`A new tour with a bad style returned ${refusedNew.status}.`);
    const managerNew = await officePost("/api/office/tours/create", newForm("Exploration"), managerCookie);
    if (managerNew.status !== 403) throw new Error(`A Manager's new tour returned ${managerNew.status}.`);
    const okNew = await officePost("/api/office/tours/create", newForm("Exploration"), editorCookie);
    if (okNew.status !== 200) throw new Error(`A new tour with a style returned ${okNew.status}: ${okNew.body.error ?? ""}`);
    const [newTour] = await db.select().from(tours).where(eq(tours.name, `T71 New Tour ${stamp}`));
    if (!newTour || newTour.style !== "Exploration") throw new Error("A new tour did not keep its style.");
    created.push(newTour.id);
    // The editor shows the saved style.
    const editor = (await officePage(`/office/tours/${styledId}`, editorCookie)).html.replace(/<!-- -->/g, "");
    const selectedOption = (page: string, value: string) => new RegExp(`<option[^>]*value="${value}"[^>]*selected|<option[^>]*selected[^>]*value="${value}"`).test(page);
    if (!editor.includes('id="tour-style"') || !selectedOption(editor, "Adventure")) throw new Error("The tour editor does not show the saved style in a Trip style select.");

    // Public pages: the tour page and the tours list show it as "Style: Adventure". A tour with no style shows nothing.
    const content = (await (await fetch(`${siteBase()}/api/content/tours`)).json()) as { tours: { id: string; style?: string | null }[] };
    if (content.tours.find((tour) => tour.id === styledId)?.style !== "Adventure" || content.tours.find((tour) => tour.id === plainId)?.style !== null) throw new Error("The tours content does not carry the style.");
    const styledPage = await html(`/tours/${styledId}`);
    const plainPage = await html(`/tours/${plainId}`);
    if (!styledPage.includes("Style: Adventure") || plainPage.includes("Style:")) throw new Error("The tour page does not show Style: Adventure for the styled tour only.");
    // The page also carries every tour in its data, so the cards are read by their titles.
    const cardTitles = (page: string) => [...page.matchAll(/<h3 class="line-clamp-2[^"]*">([^<]*)<\/h3>/g)].map((match) => match[1]);
    const adventure = await html("/tours?style=Adventure");
    const adventureTitles = cardTitles(adventure);
    if (!adventureTitles.includes(styledName) || adventureTitles.includes(plainName) || !adventure.includes("Style: Adventure")) throw new Error(`/tours?style=Adventure lists ${JSON.stringify(adventureTitles)}, not only the tour with that style.`);
    const comfortTitles = cardTitles(await html("/tours?style=Comfort"));
    if (comfortTitles.includes(styledName) || comfortTitles.includes(plainName)) throw new Error("/tours?style=Comfort lists a tour that is not Comfort.");
    if ((await fetch(`${siteBase()}/tours?style=Fancy`)).status !== 200) throw new Error("An unknown style in the address broke the tours page.");

    // Packages: the style saves with the package choices, and the document shows it. A day plan set for Skardu Valley by road.
    const saves = async (form: FormData, cookie: string, status: number, what: string) => {
      const result = await officePost("/api/office/day-plans", form, cookie);
      if (result.status !== status) throw new Error(`${what} returned ${result.status}, not ${status}: ${result.body.error ?? ""}`);
    };
    const dayAdd = (part: string, title: string, driveHours: number) => dayForm({ action: "add", place, part, title, overnight: "Skardu", driveHours }, [["Morning", `${title}.`]]);
    const middleTitle = `T71 Long middle ${stamp}`;
    await saves(dayAdd("out_road", `T71 Out ${stamp}`, 4), managerCookie, 200, "The way out day");
    await saves(dayAdd("back_road", `T71 Back ${stamp}`, 5), managerCookie, 200, "The way back day");
    await saves(dayAdd("middle", middleTitle, 3), managerCookie, 200, "The middle day");
    const [middle] = await db.select().from(dayPlans).where(eq(dayPlans.title, middleTitle));
    await saves(formOf({ action: "stop_add", dayId: middle.id, name: "Long drive stop", hours: 7 }), managerCookie, 200, "The 7 hour stop");
    const tripDays = (await db.select({ part: dayPlans.part }).from(dayPlans).where(eq(dayPlans.place, place))).filter((row) => ["out_road", "middle", "back_road"].includes(row.part)).length;
    const savedQuote = await officePost("/api/office/rates", formOf({ kind: "quote", place, startCity: "Islamabad", mode: "road", days: String(tripDays), adults: "2", children: "0", lapInfants: "0", seatInfants: "0", grade: "Deluxe", vehicle: "Gli Car", seasonPercent: "20" }), managerCookie);
    if (savedQuote.status !== 200 || !(savedQuote.body as StyleReply).href) throw new Error(`The style quote save was refused: ${savedQuote.body.error ?? savedQuote.status}.`);
    const quoteId = Number(((savedQuote.body as StyleReply).href ?? "").split("/").at(-1));
    made.push(quoteId);
    const packageSave = async (cookie: string, values: Record<string, string>, status: number, what: string, error?: string) => {
      const before = JSON.stringify(await db.select().from(quotePackages).where(eq(quotePackages.quoteId, quoteId)));
      const rowsBefore = await activityCount();
      const result = await officePost(`/api/office/quotes/${quoteId}/package`, formOf({ title: "T71 package", ...values }), cookie);
      if (result.status !== status) throw new Error(`${what} returned ${result.status}, not ${status}: ${result.body.error ?? ""}`);
      if (error && result.body.error !== error) throw new Error(`${what} said "${result.body.error ?? ""}", not "${error}".`);
      const written = (await activityCount()) - rowsBefore;
      if (written !== (status === 200 ? 1 : 0)) throw new Error(`${what} wrote ${written} activity rows.`);
      if (status !== 200 && JSON.stringify(await db.select().from(quotePackages).where(eq(quotePackages.quoteId, quoteId))) !== before) throw new Error(`${what} changed the package.`);
    };
    const packageStyle = async () => (await db.select().from(quotePackages).where(eq(quotePackages.quoteId, quoteId)))[0]?.style;
    const documentOf = async () => (await (await fetch(`${siteBase()}/api/office/quotes/${quoteId}/package`, { headers: { cookie: managerCookie } })).text()).replace(/<!-- -->/g, "");
    const tabOf = async () => (await officePage(`/office/rates/quotes/${quoteId}?tab=package`, managerCookie)).html.replace(/<!-- -->/g, "");
    await packageSave(managerCookie, {}, 200, "A first package save with no style");
    if ((await packageStyle()) !== null) throw new Error("A package with no style has one.");
    const plainDocument = await documentOf();
    if (plainDocument.includes("Style:")) throw new Error("A package with no style shows one.");
    await packageSave(editorCookie, { style: "Comfort" }, 403, "An Editor's package style");
    await packageSave(managerCookie, { style: "Fancy" }, 400, "A package style of Fancy", styleError);
    await packageSave(managerCookie, { style: "comfort" }, 400, "A package style of comfort", styleError);
    await packageSave(managerCookie, { style: "Comfort" }, 200, "Setting the package style to Comfort");
    if ((await packageStyle()) !== "Comfort") throw new Error("The package style Comfort was not stored.");
    await packageSave(managerCookie, {}, 200, "A package save that sends no style");
    if ((await packageStyle()) !== "Comfort") throw new Error("A package save with no style field changed the style.");

    // The document shows the style the same way, and nothing else about it changes: the style never changes a price.
    const comfortDocument = await documentOf();
    const styleLine = '<div style="color:#fde7c8;margin-top:2px;">Style: Comfort</div>';
    if (!comfortDocument.includes(styleLine)) throw new Error("The package document does not show Style: Comfort.");
    if (comfortDocument.replace(styleLine, "") !== plainDocument) throw new Error("The style changed more of the package document than its own line.");
    const document = await documentOf();
    if (!document.includes("Style: Comfort")) throw new Error("The document lost the style.");

    // With Comfort, each day over the comfort limit is named, from dayHours and the comfort limit. Day by day: the middle day is 10 hours.
    const notes = (await (await fetch(`${siteBase()}/api/office/quotes/${quoteId}`, { headers: { cookie: managerCookie } })).json()) as { dayNotes?: { day: number; title: string; hours: number; long: boolean }[] };
    const note = notes.dayNotes?.find((row) => row.title === middleTitle);
    if (!note || note.hours !== 10 || !note.long) throw new Error(`The middle day shows as ${JSON.stringify(note)}.`);
    const warning = `Day ${note.day} is about 10 hours, over the 8 hour comfort limit.`;
    let tab = await tabOf();
    if (!tab.includes(warning) || !tab.includes('id="package-style"') || !selectedOption(tab, "Comfort")) throw new Error("The Package tab does not show Comfort and name the long day.");
    await packageSave(managerCookie, { style: "Luxury" }, 200, "Setting the package style to Luxury");
    tab = await tabOf();
    if (tab.includes("over the 8 hour comfort limit")) throw new Error("A Luxury package has a Comfort warning.");
    await packageSave(managerCookie, { style: "Comfort" }, 200, "Setting the package style to Comfort again");
    const setComfort = (value: string) => officePost("/api/office/rates", rulesForm({ guidePerDay: rules!.guidePerDay, breakfastPerPerson: rules!.breakfastPerPerson, childFarePercent: rules!.childFarePercent, lapInfantFare: rules!.lapInfantFare, seatInfantFare: rules!.seatInfantFare, peoplePerRoom: rules!.peoplePerRoom, comfortHours: value }), managerCookie);
    if ((await setComfort("10")).status !== 200) throw new Error("The comfort limit could not be set to 10.");
    if ((await tabOf()).includes(warning)) throw new Error("At a comfort limit of 10, a 10 hour day still has a warning.");
    if ((await setComfort("7")).status !== 200) throw new Error("The comfort limit could not be set to 7.");
    if (!(await tabOf()).includes(`Day ${note.day} is about 10 hours, over the 7 hour comfort limit.`)) throw new Error("At a comfort limit of 7, the warning does not use 7.");
    await setComfort(String(comfortBefore));
    await packageSave(managerCookie, { style: "" }, 200, "Clearing the package style");
    if ((await packageStyle()) !== null) throw new Error("A blank package style did not clear it.");
    await packageSave(managerCookie, { style: "Exploration" }, 200, "Setting the package style for the backup");

    // A backup with the styles restores into a copy, with every style as it was.
    const file = await readBackupFile();
    if (!file.tables.tours.some((row) => row.style === "Adventure") || !file.tables.quote_packages.some((row) => row.style === "Exploration")) throw new Error("The backup does not hold the styles.");
    await assertBackupRestoresIntoCopy(file);

    // The database check on the drive hours, the same as the stop hours: 0 to 16, in half hours.
    const refusedDrive = async (value: number) => {
      try {
        await db.insert(dayPlans).values({ place, part: "middle", position: 99, title: `T71 drive ${value} ${stamp}`, overnight: "Skardu", driveHours: value });
      } catch (error) {
        const text = String((error as { cause?: { message?: string } }).cause?.message ?? (error as Error).message);
        if (!text.includes("day_plans_drive_hours_check")) throw new Error(`Drive hours of ${value} were refused for another reason: ${text}`);
        return;
      }
      throw new Error(`The database stored drive hours of ${value}.`);
    };
    for (const bad of [0.3, -1, 16.5, 17, 4.7]) await refusedDrive(bad);
    for (const good of [0, 0.5, 16]) await db.insert(dayPlans).values({ place, part: "middle", position: 98, title: `T71 drive ok ${good} ${stamp}`, overnight: "Skardu", driveHours: good });
    try {
      await db.update(dayPlans).set({ driveHours: 7.7 }).where(eq(dayPlans.id, middle.id));
      throw new Error("The database stored drive hours of 7.7 on an existing day.");
    } catch (error) {
      if (!String((error as { cause?: { message?: string } }).cause?.message ?? (error as Error).message).includes("day_plans_drive_hours_check")) throw error;
    }
  } finally {
    if (made.length > 0) await db.delete(quotes).where(inArray(quotes.id, made));
    const added = (await db.select({ id: dayPlans.id }).from(dayPlans)).map((row) => row.id).filter((id) => !dayBefore.includes(id));
    if (added.length > 0) await db.delete(dayPlans).where(inArray(dayPlans.id, added));
    await db.delete(tours).where(inArray(tours.id, [styledId, plainId, ...created]));
    await db.update(pricingRules).set({ comfortHours: comfortBefore });
  }
}

type GuestSaveReply = { ok?: boolean; error?: string; code?: string; total?: number; lines?: unknown; profit?: unknown; subtotal?: unknown };
type QuoteListReply = {
  ok?: boolean;
  error?: string;
  quotes?: { id: number; code: string; createdAt: string; source: string; place: string; party: string; total: number }[];
  page?: number;
  pages?: number;
  total?: number;
  source?: string;
  search?: string;
  opened?: number | null;
};

// T-77 (BR-144 to BR-146, BR-150): the code on an office save, the guest save and its limits, the booking with the code,
// and the Quotes list.
async function assertGuestSaves(editorCookie: string, managerCookie: string) {
  const started = new Date(Date.now() - 1000);
  const stamp = Date.now();
  const baseQuoteIds = (await db.select({ id: quotes.id }).from(quotes)).map((row) => row.id);
  const baseRequestIds = (await db.select({ id: guestRequests.id }).from(guestRequests)).map((row) => row.id);
  const basePlanIds = (await db.select({ id: dayPlans.id }).from(dayPlans)).map((row) => row.id);
  const octet = (n: number) => `198.51.100.${(stamp + n) % 200 + 20}`;
  const addresses: string[] = [];
  const addressFor = (n: number) => {
    const address = octet(n * 7);
    addresses.push(address);
    return address;
  };
  const guestSave = async (body: unknown, address: string | null, cookie = "", raw?: string) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (address) headers["x-forwarded-for"] = address;
    if (cookie) headers.cookie = cookie;
    const response = await fetch(`${siteBase()}/api/quote/save`, { method: "POST", headers, body: raw ?? JSON.stringify(body) });
    const text = await response.text();
    let parsed: GuestSaveReply = {};
    try {
      parsed = JSON.parse(text) as GuestSaveReply;
    } catch {
      parsed = {};
    }
    return { status: response.status, body: parsed, text };
  };
  const quoteCount = async () => (await db.select({ n: count() }).from(quotes))[0].n;
  const savesCount = async () => (await db.select({ n: count() }).from(guestQuoteSaves).where(gt(guestQuoteSaves.savedAt, started)))[0].n;
  const quoteByCode = async (code: string) => (await db.select().from(quotes).where(eq(quotes.code, code)))[0];
  const CODE = /^TWM-[A-HJ-NP-Z2-9]{6}$/;
  const listGet = async (query: string, cookie: string) => {
    const response = await fetch(`${siteBase()}/api/office/quotes${query}`, { headers: cookie ? { cookie } : {} });
    return { status: response.status, body: (await response.json().catch(() => ({}))) as QuoteListReply };
  };
  const makeQuote = (code: string, source: "office" | "guest", ageDays: number, flights = "") =>
    db.insert(quotes).values({ place: "Skardu Valley", startCity: "Islamabad", mode: "road", days: 5, adults: 2, children: 0, lapInfants: 0, seatInfants: 0, grade: "Deluxe", vehicle: "Gli Car", guide: false, meals: false, seasonPercent: 20, subtotal: 100, profit: 20, total: 120, code, source, flights, createdAt: new Date(Date.now() - ageDays * 86_400_000) }).returning({ id: quotes.id });

  try {
    // BR-144: an office save has a code, and the screen says so.
    const office = await officePost("/api/office/rates", formOf({ kind: "quote", place: "Skardu Valley", startCity: "Islamabad", mode: "road", days: "5", adults: "2", children: "0", lapInfants: "0", seatInfants: "0", grade: "Deluxe", vehicle: "Gli Car", seasonPercent: "20" }), managerCookie);
    const officeCode = /Quote saved as (TWM-[A-Z2-9]{6})\./.exec(office.text)?.[1];
    if (office.status !== 200 || !officeCode) throw new Error(`An office save did not show its code: ${office.status} ${office.body.error ?? office.text}.`);
    const officeRow = await quoteByCode(officeCode);
    if (!officeRow || officeRow.source !== "office" || !CODE.test(officeCode) || office.body.href !== `/office/rates/quotes/${officeRow.id}`) throw new Error("The office save's code is not the stored one.");
    const officePageHtml = (await officePage(`/office/rates/quotes/${officeRow.id}`, managerCookie)).html.replace(/<!-- -->/g, "");
    if (!officePageHtml.includes(officeCode)) throw new Error("The saved quote page does not show its code.");

    // BR-145: a guest save is priced again on the server, and its response is a code and one total.
    const priced = await skarduQuote("");
    if (!priced.total) throw new Error("The guest price is missing.");
    const rowsBefore = await activityCount();
    const addressOne = addressFor(1);
    const guestBody = { ...SKARDU_QUOTE, total: 1, subtotal: 1, profit: 1, seasonPercent: 99, lunch: true, tickets: false, vehicleCount: 9, nightEdits: [{ night: 1, rate: 1 }], dayEdits: [{ day: 1, cleared: true }], paidExtras: [{ name: "Gift", amount: 5 }] };
    const guest = await guestSave(guestBody, addressOne);
    if (guest.status !== 200 || !guest.body.code || !CODE.test(guest.body.code)) throw new Error(`A guest save returned ${guest.status}: ${guest.text}`);
    if (Object.keys(guest.body).sort().join() !== "code,ok,total" || guest.body.total !== priced.total) throw new Error(`A guest save returned ${guest.text}, not a code and the server's total ${priced.total}.`);
    if (/lines|profit|subtotal/.test(guest.text)) throw new Error("A guest save shows lines, the subtotal, or the profit.");
    const guestRow = await quoteByCode(guest.body.code);
    const catalog = await loadCatalog();
    if (!guestRow || guestRow.source !== "guest" || guestRow.total !== priced.total || guestRow.seasonPercent !== catalog.seasonPercent || guestRow.lunch || !guestRow.tickets || guestRow.vehicleCount !== null) {
      throw new Error(`The guest quote is stored as ${JSON.stringify(guestRow)}.`);
    }
    if ((await db.select().from(quoteExtras).where(eq(quoteExtras.quoteId, guestRow.id))).length !== 0 || (await db.select().from(quoteNights).where(and(eq(quoteNights.quoteId, guestRow.id), eq(quoteNights.typed, true)))).length !== 0) throw new Error("A guest save kept a paid extra or a typed night.");
    if ((await activityCount()) !== rowsBefore) throw new Error("A guest save wrote an activity row.");
    // The count table holds a keyed hash, never the address.
    const saveRows = await db.select().from(guestQuoteSaves).where(gt(guestQuoteSaves.savedAt, started));
    if (saveRows.length !== 1 || saveRows[0].addressHash !== hashAddress(addressOne) || !/^[0-9a-f]{64}$/.test(saveRows[0].addressHash) || JSON.stringify(saveRows).includes(addressOne)) throw new Error("The guest quote saves table does not hold only a hash.");
    // A signed-in person who posts here still gets a guest save.
    const asManager = await guestSave({ ...SKARDU_QUOTE, seasonPercent: 99 }, addressFor(2), managerCookie);
    const managerGuest = asManager.body.code ? await quoteByCode(asManager.body.code) : undefined;
    if (asManager.status !== 200 || !managerGuest || managerGuest.source !== "guest" || managerGuest.seasonPercent !== catalog.seasonPercent) throw new Error("A signed-in post to the guest save was not a plain guest save.");
    // T-76 (BR-143): the guest save passes the entry tickets of the trip's stops, so its total is the one POST /api/quote gives.
    const [outDay] = await db.insert(dayPlans).values({ place: "Skardu Valley", part: "out_road", position: 90, title: `T77 Out ${stamp}`, overnight: "Chilas", sections: [] }).returning({ id: dayPlans.id });
    const [midDay] = await db.insert(dayPlans).values({ place: "Skardu Valley", part: "middle", position: 90, title: `T77 Mid ${stamp}`, overnight: "Skardu", sections: [] }).returning({ id: dayPlans.id });
    await db.insert(dayPlans).values({ place: "Skardu Valley", part: "back_road", position: 90, title: `T77 Back ${stamp}`, overnight: "End of services", sections: [] });
    await db.insert(dayPlanStops).values({ dayPlanId: midDay.id, position: 0, name: "T77 Fort", hours: 1, ticket: 1500 });
    if (!outDay) throw new Error("The test day plans were not made.");
    const withTickets = await skarduQuote("");
    const ticketSave = await guestSave(SKARDU_QUOTE, addressFor(10));
    if (!withTickets.total || withTickets.total <= priced.total) throw new Error(`A stop with a 1,500 ticket did not raise the guest price: ${priced.total} then ${withTickets.total}.`);
    if (ticketSave.status !== 200 || ticketSave.body.total !== withTickets.total) throw new Error(`The guest save priced ${ticketSave.body.total}, not the ${withTickets.total} that POST /api/quote gives with the stop's ticket.`);
    await db.delete(dayPlans).where(inArray(dayPlans.id, (await db.select({ id: dayPlans.id }).from(dayPlans)).map((row) => row.id).filter((id) => !basePlanIds.includes(id))));

    // No hotel, and Hotel only, save too.
    const only = await guestSave({ hotelChoice: "only", nights: 3, place: "Skardu Valley", grade: "Deluxe", adults: 2 }, addressFor(3));
    const onlyRow = only.body.code ? await quoteByCode(only.body.code) : undefined;
    if (only.status !== 200 || onlyRow?.hotelChoice !== "only" || onlyRow.days !== 4) throw new Error(`A Hotel only guest save returned ${only.status}: ${only.text}.`);

    // Refused saves: nothing is stored and nothing is counted.
    const yesterday = new Date(Date.now() - 86_400_000 * 2).toISOString().slice(0, 10);
    const before = [await quoteCount(), await savesCount()];
    for (const [what, response] of [
      ["an unreadable body", await guestSave(null, addressFor(4), "", "{nope")],
      ["a list", await guestSave(null, addressFor(4), "", "[1]")],
      ["a place with no rates", await guestSave({ ...SKARDU_QUOTE, place: "Nowhere" }, addressFor(4))],
      ["no adults", await guestSave({ ...SKARDU_QUOTE, adults: 0 }, addressFor(4))],
      ["a travel date before today", await guestSave({ ...SKARDU_QUOTE, travelDate: yesterday }, addressFor(4))],
      ["2027-02-30", await guestSave({ ...SKARDU_QUOTE, travelDate: "2027-02-30" }, addressFor(4))],
      ["a date 4 years ahead", await guestSave({ ...SKARDU_QUOTE, travelDate: `${new Date().getUTCFullYear() + 4}-06-15` }, addressFor(4))],
    ] as const) {
      if (response.status !== 400 || response.body.ok !== false) throw new Error(`A guest save with ${what} returned ${response.status}, not 400.`);
    }
    if ((await quoteCount()) !== before[0] || (await savesCount()) !== before[1]) throw new Error("A refused guest save stored a quote or counted a save.");

    // BR-145: the booking from the builder starts with the code, and the office inbox shows it.
    const message = `Quote ${guest.body.code}\n\nHi, I'm interested in booking a tour. T77 ${stamp}`;
    const booking = await fetch(`${siteBase()}/api/requests`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "booking", name: "", phone: "", email: "", message }) });
    if (booking.status !== 200) throw new Error(`The booking returned ${booking.status}.`);
    const inbox = (await officePage("/office/requests", editorCookie)).html.replace(/<!-- -->/g, "");
    if (!inbox.includes(`Quote ${guest.body.code}`)) throw new Error("The office inbox does not show the booking with its code.");
    const plainBooking = await fetch(`${siteBase()}/api/requests`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "booking", name: "", phone: "", email: "", message: `Hi, no code. T77 ${stamp}` }) });
    if (plainBooking.status !== 200) throw new Error("A booking with no code line was refused.");

    // BR-145: old rows go. Count rows older than a day, and guest quotes older than 180 days with no package and no
    // flight details. An office quote, a guest quote with flight details or a package, and a recent one stay.
    const old = await makeQuote(`TWM-OLD${String(stamp).slice(-3)}A`, "guest", 181);
    const oldFlights = await makeQuote(`TWM-OLD${String(stamp).slice(-3)}B`, "guest", 181, "Flight PK 301");
    const oldPackage = await makeQuote(`TWM-OLD${String(stamp).slice(-3)}C`, "guest", 181);
    await db.insert(quotePackages).values({ quoteId: oldPackage[0].id, title: "T77 package" });
    const oldOffice = await makeQuote(`TWM-OLD${String(stamp).slice(-3)}D`, "office", 181);
    const recent = await makeQuote(`TWM-OLD${String(stamp).slice(-3)}E`, "guest", 10);
    const oldHash = hashAddress(`198.51.100.${stamp % 50}`);
    await db.insert(guestQuoteSaves).values([{ addressHash: oldHash, savedAt: new Date(Date.now() - 2 * 86_400_000) }, { addressHash: oldHash, savedAt: new Date(Date.now() - 3_600_000) }]);
    await guestSave(SKARDU_QUOTE, addressFor(5));
    const stillThere = async (id: number) => (await db.select({ id: quotes.id }).from(quotes).where(eq(quotes.id, id))).length === 1;
    if (await stillThere(old[0].id)) throw new Error("A guest quote older than 180 days was not removed.");
    for (const [what, row] of [["with flight details", oldFlights], ["with a package", oldPackage], ["from the office", oldOffice], ["10 days old", recent]] as const) {
      if (!(await stillThere(row[0].id))) throw new Error(`A quote ${what} was removed.`);
    }
    const oldCounts = await db.select().from(guestQuoteSaves).where(eq(guestQuoteSaves.addressHash, oldHash));
    if (oldCounts.length !== 1 || Date.now() - oldCounts[0].savedAt.getTime() > 86_400_000) throw new Error(`The count rows older than a day were not removed: ${oldCounts.length} left.`);
    await db.delete(guestQuoteSaves).where(eq(guestQuoteSaves.addressHash, oldHash));

    // BR-145: the 21st save from one address in an hour is refused with 429, and a booking still goes without a code.
    const busy = addressFor(6);
    for (let n = 1; n <= GUEST_SAVE_HOUR_LIMIT; n += 1) {
      const saved = await guestSave(SKARDU_QUOTE, busy);
      if (saved.status !== 200) throw new Error(`Guest save ${n} from one address returned ${saved.status}: ${saved.text}`);
    }
    const quotesBeforeLimit = await quoteCount();
    const limited = await guestSave(SKARDU_QUOTE, busy);
    if (limited.status !== 429 || limited.body.error !== GUEST_SAVE_LIMIT_MESSAGE || limited.body.code || (await quoteCount()) !== quotesBeforeLimit) throw new Error(`The 21st guest save returned ${limited.status}: ${limited.text}.`);
    if ((await db.select({ n: count() }).from(guestQuoteSaves).where(eq(guestQuoteSaves.addressHash, hashAddress(busy))))[0].n !== GUEST_SAVE_HOUR_LIMIT) throw new Error("The count for one address is not 20.");
    if ((await guestSave(SKARDU_QUOTE, addressFor(7))).status !== 200) throw new Error("Another address was refused because of the first one.");
    const afterLimit = await fetch(`${siteBase()}/api/requests`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "booking", name: "", phone: "", email: "", message: `Hi, over the limit. T77 ${stamp}` }) });
    if (afterLimit.status !== 200) throw new Error("A booking was refused after a 429.");

    // BR-145: the site saves at most 500 guest quotes a day.
    const guestToday = (await db.select({ n: count() }).from(quotes).where(and(eq(quotes.source, "guest"), gt(quotes.createdAt, new Date(Date.now() - 86_400_000)))))[0].n;
    const fill = GUEST_SAVE_DAY_LIMIT - 1 - guestToday;
    if (fill < 0) throw new Error(`There are already ${guestToday} guest quotes today.`);
    await db.execute(dsql`insert into quotes (place, start_city, mode, days, adults, children, lap_infants, seat_infants, grade, vehicle, guide, meals, season_percent, subtotal, profit, total, code, source)
      select place, start_city, mode, days, adults, children, lap_infants, seat_infants, grade, vehicle, guide, meals, season_percent, subtotal, profit, total, 'TWM-F' || lpad(i::text, 5, '0'), 'guest' from quotes q, generate_series(1, ${fill}) as i where q.id = ${officeRow.id}`);
    const lastOne = await guestSave(SKARDU_QUOTE, addressFor(8));
    if (lastOne.status !== 200) throw new Error(`The 500th guest quote of the day returned ${lastOne.status}: ${lastOne.text}.`);
    const over = await guestSave(SKARDU_QUOTE, addressFor(9));
    if (over.status !== 429 || over.body.error !== GUEST_SAVE_LIMIT_MESSAGE) throw new Error(`The 501st guest quote of the day returned ${over.status}.`);

    // BR-146, BR-150: the Quotes list, newest first, 50 to a page, with the filter and the code search.
    const everything = await listGet("", managerCookie);
    const total = await quoteCount();
    if (everything.status !== 200 || everything.body.total !== total || everything.body.quotes?.length !== 50 || (everything.body.pages ?? 0) < 2) throw new Error(`The Quotes list returned ${everything.status} with ${everything.body.quotes?.length} rows and ${everything.body.pages} pages.`);
    const times = (everything.body.quotes ?? []).map((row) => Date.parse(row.createdAt));
    if (times.some((time, index) => index > 0 && time > times[index - 1])) throw new Error("The Quotes list is not newest first.");
    const second = await listGet("?page=2", managerCookie);
    const firstIds = new Set((everything.body.quotes ?? []).map((row) => row.id));
    if (second.body.page !== 2 || (second.body.quotes ?? []).length === 0 || (second.body.quotes ?? []).some((row) => firstIds.has(row.id))) throw new Error("Page 2 of the Quotes list repeats page 1.");
    if ((await listGet("?page=abc", managerCookie)).body.page !== 1 || (await listGet("?page=99999", managerCookie)).body.page !== everything.body.pages) throw new Error("A bad page number was not read as page 1 or the last page.");
    const guests = await listGet("?source=guest", managerCookie);
    const offices = await listGet("?source=office", managerCookie);
    const guestTotal = (await db.select({ n: count() }).from(quotes).where(eq(quotes.source, "guest")))[0].n;
    if (guests.body.total !== guestTotal || (guests.body.quotes ?? []).some((row) => row.source !== "guest") || offices.body.total !== total - guestTotal || (offices.body.quotes ?? []).some((row) => row.source !== "office")) throw new Error("The filter does not show only guest or only office quotes.");
    const shown = (everything.body.quotes ?? [])[0];
    if (!shown || !shown.party || !shown.place || typeof shown.total !== "number") throw new Error("A row of the Quotes list is missing its place, party, or total.");
    // A code opens its quote, in lower case, and without "TWM-".
    const lower = await listGet(`?q=${encodeURIComponent(officeCode.toLowerCase())}`, managerCookie);
    const bare = await listGet(`?q=${encodeURIComponent(officeCode.slice(4).toLowerCase())}`, managerCookie);
    const missing = await listGet("?q=TWM-ZZZZZZ", managerCookie);
    const junk = await listGet("?q=hello", managerCookie);
    if (lower.body.opened !== officeRow.id || bare.body.opened !== officeRow.id || missing.body.opened !== null || junk.body.opened !== null) throw new Error("Searching a code does not find its quote, or finds one that is not there.");
    const searchPage = await fetch(`${siteBase()}/office/rates/quotes?q=${encodeURIComponent(officeCode.toLowerCase())}`, { headers: { cookie: managerCookie }, redirect: "manual" });
    if (searchPage.status < 300 || searchPage.status >= 400 || !(searchPage.headers.get("location") ?? "").endsWith(`/office/rates/quotes/${officeRow.id}`)) throw new Error(`Searching a code in lower case on the Quotes page returned ${searchPage.status}.`);
    const listPage = (await officePage("/office/rates/quotes?source=guest", managerCookie)).html.replace(/<!-- -->/g, "");
    if (!listPage.includes('href="/office/rates/quotes"') || !listPage.includes("Search") || !listPage.includes(shown.code.slice(0, 4)) ) throw new Error("The Quotes page is missing its tab or its search.");
    const missingPage = (await officePage("/office/rates/quotes?q=TWM-ZZZZZZ", managerCookie)).html.replace(/<!-- -->/g, "");
    if (!missingPage.includes("No quote has that code")) throw new Error("A search for a code that is not there does not say so.");
    // An Editor is refused with 403, and a signed-out request with 401.
    if ((await listGet("", editorCookie)).status !== 403 || (await listGet("", "")).status !== 401) throw new Error("The Quotes list was not refused to an Editor and a signed-out request.");
    const editorPage = await fetch(`${siteBase()}/office/rates/quotes`, { headers: { cookie: editorCookie }, redirect: "manual" });
    if (editorPage.status < 300 || editorPage.status >= 400) throw new Error(`The Quotes page gave an Editor ${editorPage.status}, not a redirect.`);
  } finally {
    const guestHashes = [...new Set(addresses.map(hashAddress))];
    if (guestHashes.length > 0) await db.delete(guestQuoteSaves).where(inArray(guestQuoteSaves.addressHash, guestHashes));
    await db.delete(guestQuoteSaves).where(gt(guestQuoteSaves.savedAt, started));
    const made = (await db.select({ id: quotes.id }).from(quotes)).map((row) => row.id).filter((id) => !baseQuoteIds.includes(id));
    if (made.length > 0) await db.delete(quotes).where(inArray(quotes.id, made));
    const requests = (await db.select({ id: guestRequests.id }).from(guestRequests)).map((row) => row.id).filter((id) => !baseRequestIds.includes(id));
    if (requests.length > 0) await db.delete(guestRequests).where(inArray(guestRequests.id, requests));
    const plans = (await db.select({ id: dayPlans.id }).from(dayPlans)).map((row) => row.id).filter((id) => !basePlanIds.includes(id));
    if (plans.length > 0) await db.delete(dayPlans).where(inArray(dayPlans.id, plans));
  }
}

// T-78 (BR-145, BR-147, BR-148, BR-66, BR-150): the guest PDF, the driver copy, and the flight details of a saved quote.
async function assertQuoteFiles(editorCookie: string, managerCookie: string) {
  const stamp = Date.now();
  const place = "Skardu Valley";
  const baseQuoteIds = (await db.select({ id: quotes.id }).from(quotes)).map((row) => row.id);
  const basePlanIds = (await db.select({ id: dayPlans.id }).from(dayPlans)).map((row) => row.id);
  const baseRequestIds = (await db.select({ id: guestRequests.id }).from(guestRequests)).map((row) => row.id);
  const baseJeepIds = (await db.select({ id: jeepLines.id }).from(jeepLines)).map((row) => row.id);
  const [oldLine] = await db.select().from(placeHotelNames).where(and(eq(placeHotelNames.place, place), eq(placeHotelNames.grade, "Deluxe")));
  const address = `198.51.100.${(stamp % 200) + 20}`;
  const hotelLine = `T78 Hotel Line ${stamp}`;
  const jeepLabel = `T78 jeep ${stamp}`;
  // A number the way a page prints it, with a comma, or plain. Only amounts of 1,000 or more are searched, so a small
  // number cannot match a digit of a code or a date.
  const holdsAmount = (html: string, value: number) => value >= 1000 && new RegExp(`(?<![\\d,])(${value.toLocaleString("en-US").replace(/,/g, ",?")})(?![\\d,])`).test(html);
  const plain = (html: string) => html.replace(/<!-- -->/g, "");
  const fetchPage = async (path: string, cookie = "") => {
    const response = await fetch(`${siteBase()}${path}`, { headers: cookie ? { cookie } : {} });
    return { status: response.status, type: response.headers.get("content-type") ?? "", cache: response.headers.get("cache-control") ?? "", robots: response.headers.get("x-robots-tag") ?? "", html: plain(await response.text()) };
  };
  const filesSave = async (id: number, flights: string, cookie: string) => {
    const form = formOf({ flights });
    const response = await fetch(`${siteBase()}/api/office/quotes/${id}/files`, { method: "POST", body: form, headers: cookie ? { cookie } : {} });
    return { status: response.status, body: (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string; message?: string } };
  };

  try {
    // The trip: Skardu Valley by road, with a day plan whose stop has an entry ticket, a hotel line, and a live jeep line.
    for (const [part, title] of [["out_road", "Out"], ["middle", "Mid"], ["back_road", "Back"]] as const) {
      await db.insert(dayPlans).values({ place, part, position: 90, title: `T78 ${title} ${stamp}`, overnight: part === "back_road" ? "End of services" : "Skardu", driveHours: part === "middle" ? 3 : 4, sections: [] });
    }
    const [mid] = await db.select().from(dayPlans).where(eq(dayPlans.title, `T78 Mid ${stamp}`));
    await db.insert(dayPlanStops).values({ dayPlanId: mid.id, position: 0, name: `T78 Fort ${stamp}`, hours: 1, ticket: 1500 });
    await db.delete(placeHotelNames).where(and(eq(placeHotelNames.place, place), eq(placeHotelNames.grade, "Deluxe")));
    await db.insert(placeHotelNames).values({ place, grade: "Deluxe", names: hotelLine });
    await db.insert(jeepLines).values({ place, mode: "road", label: jeepLabel, people: 6, amount: 12_345, live: true });
    const tripDays = (await db.select({ part: dayPlans.part }).from(dayPlans).where(eq(dayPlans.place, place))).filter((row) => ["out_road", "middle", "back_road"].includes(row.part)).length;
    const travelDate = `${new Date().getUTCFullYear() + 1}-10-15`;
    const request = { ...SKARDU_QUOTE, days: tripDays, children: 1, guide: true, travelDate };
    const staff = await quoteReply(request, managerCookie);
    if (!staff.ok || !staff.lines?.length) throw new Error(`The staff quote for the files check failed: ${staff.error ?? "no lines"}.`);

    // A guest saves it. The guest PDF is a public page of that quote.
    const saved = await fetch(`${siteBase()}/api/quote/save`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": address }, body: JSON.stringify(request) });
    const savedBody = (await saved.json()) as { ok?: boolean; code?: string; total?: number };
    if (saved.status !== 200 || !savedBody.code || savedBody.total !== staff.total) throw new Error(`The guest save for the files check returned ${saved.status}: ${JSON.stringify(savedBody)}.`);
    const code = savedBody.code;
    const [guestRow] = await db.select().from(quotes).where(eq(quotes.code, code));
    // Every amount of the quote, to search for: each line, the subtotal, the profit, and the rates behind them.
    const rate = (await db.select().from(hotelRates).where(and(eq(hotelRates.place, place), eq(hotelRates.grade, "Deluxe"))))[0];
    const vehicle = (await db.select().from(vehicleRates).where(and(eq(vehicleRates.place, place), eq(vehicleRates.vehicle, "Gli Car"))))[0];
    const amounts = [...new Set([...(staff.lines ?? []).map((line) => line.amount), staff.subtotal ?? 0, staff.profit ?? 0, rate?.twin ?? 0, rate?.triple ?? 0, vehicle?.rent ?? 0, vehicle?.fuel ?? 0, vehicle?.toll ?? 0, 12_345, 1_500])].filter((value) => value >= 1000 && value !== staff.total);

    // BR-145, BR-147: GET /quote/[code]. No session, no-store, not indexed, and one total.
    const guestPdf = await fetchPage(`/quote/${code.toLowerCase()}`);
    if (guestPdf.status !== 200 || !guestPdf.type.startsWith("text/html") || guestPdf.cache !== "no-store" || !/noindex/i.test(guestPdf.robots) || !guestPdf.html.includes('<meta name="robots" content="noindex">')) throw new Error(`The guest PDF page returned ${guestPdf.status}, ${guestPdf.type}, cache "${guestPdf.cache}", robots "${guestPdf.robots}".`);
    const printable = guestPdf.html.replace(/<style>[\s\S]*?<\/style>/g, "");
    for (const needle of [code, place, `Rs ${(staff.total ?? 0).toLocaleString("en-US")}`, "2 adults, 1 child", "Deluxe", "By road from Islamabad", "15 October", "With hotel"]) if (!printable.includes(needle)) throw new Error(`The guest PDF does not show "${needle}".`);
    if (!printable.includes("/images/logo/logo.png")) throw new Error("The guest PDF has no logo.");
    for (const value of amounts) if (holdsAmount(printable, value)) throw new Error(`The guest PDF shows ${value}, a line amount, the subtotal, the profit, or a rate (BR-66).`);
    // A booking's name and phone are never on it.
    const booking = await fetch(`${siteBase()}/api/requests`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "booking", name: `T78 Booker ${stamp}`, phone: `0300 T78${stamp}`, email: `t78-${stamp}@example.test`, message: `Quote ${code}\n\nT78 message ${stamp}` }) });
    if (booking.status !== 200) throw new Error(`The booking for the files check returned ${booking.status}.`);
    const afterBooking = (await fetchPage(`/quote/${code}`)).html;
    for (const secret of [`T78 Booker ${stamp}`, `T78${stamp}`, `t78-${stamp}@example.test`, `T78 message ${stamp}`]) if (afterBooking.includes(secret)) throw new Error(`The guest PDF shows "${secret}" from the booking.`);
    // An office quote's code, an unknown code, and a text that is not a code give the same 404.
    const officeQuote = await officePost("/api/office/rates", formOf({ kind: "quote", place, startCity: "Islamabad", mode: "road", days: String(tripDays), adults: "2", children: "0", lapInfants: "0", seatInfants: "0", grade: "Deluxe", vehicle: "Gli Car", seasonPercent: "20" }), managerCookie);
    const officeCode = /Quote saved as (TWM-[A-Z2-9]{6})\./.exec(officeQuote.text)?.[1];
    if (!officeCode) throw new Error("The office quote for the files check was not saved.");
    const missing = await fetchPage("/quote/TWM-ZZZZZZ");
    // A code holding "../" reaches no other address: the page is a rewrite, not a fetch.
    for (const target of [officeCode, officeCode.toLowerCase(), "TWM-ZZZZZZ", "hello", "TWM-", "..%2F..%2F..%2Ftours", "..%2F..%2Fapi%2Fhealth", "%2e%2e%2f%2e%2e%2f%2e%2e%2ftours", "..%252F..%252F..%252Ftours"]) {
      const answer = await fetchPage(`/quote/${target}`);
      if (answer.status !== 404 || answer.html !== missing.html || answer.cache !== "no-store") throw new Error(`/quote/${target} returned ${answer.status}, not the same 404.`);
    }
    const [officeRow] = await db.select().from(quotes).where(eq(quotes.code, officeCode));

    // BR-147, BR-150: the office downloads the guest PDF of any saved quote. Owner or Manager only.
    for (const row of [guestRow, officeRow]) {
      const page = await fetchPage(`/api/office/quotes/${row.id}/guest`, managerCookie);
      if (page.status !== 200 || page.cache !== "no-store" || !page.html.includes(row.code) || !page.html.includes(`Rs ${row.total.toLocaleString("en-US")}`)) throw new Error(`The office guest PDF of ${row.code} returned ${page.status}.`);
      for (const value of [row.subtotal, row.profit]) if (value !== row.total && holdsAmount(page.html.replace(/<style>[\s\S]*?<\/style>/g, ""), value)) throw new Error(`The office guest PDF of ${row.code} shows the subtotal or the profit.`);
    }
    if ((await fetchPage(`/api/office/quotes/${guestRow.id}/guest`, editorCookie)).status !== 403 || (await fetchPage(`/api/office/quotes/${guestRow.id}/driver`, editorCookie)).status !== 403) throw new Error("An Editor was not refused the files with 403.");
    if ((await fetchPage(`/api/office/quotes/${guestRow.id}/guest`)).status !== 401 || (await fetchPage(`/api/office/quotes/${guestRow.id}/driver`)).status !== 401) throw new Error("A signed-out request was not refused the files with 401.");
    if ((await fetchPage("/api/office/quotes/999999/guest", managerCookie)).status !== 404 || (await fetchPage("/api/office/quotes/abc/driver", managerCookie)).status !== 404) throw new Error("A quote that is not there did not return 404.");

    // BR-148: the flight details. Refused saves return 400 and change nothing and write no activity row.
    const flightsOf = async () => (await db.select({ flights: quotes.flights }).from(quotes).where(eq(quotes.id, guestRow.id)))[0].flights;
    const rowsBefore = await activityCount();
    const refusals: [string, string][] = [["2,001 characters", "f".repeat(2001)], ["a NUL character", "Flight\u0000 PK 301"]];
    for (const [what, text] of refusals) {
      const refused = await filesSave(guestRow.id, text, managerCookie);
      if (refused.status !== 400 || refused.body.ok !== false) throw new Error(`Flight details of ${what} returned ${refused.status}, not 400.`);
    }
    if ((await filesSave(guestRow.id, "x".repeat(2001), managerCookie)).body.error !== "Enter flight details of 2,000 characters or less.") throw new Error("The flight details limit message is wrong.");
    if ((await filesSave(guestRow.id, "Flight PK 301", editorCookie)).status !== 403) throw new Error("An Editor saved flight details.");
    if ((await filesSave(999999, "Flight PK 301", managerCookie)).status !== 400) throw new Error("Flight details of a missing quote did not return 400.");
    if ((await flightsOf()) !== "" || (await activityCount()) !== rowsBefore) throw new Error("A refused flight details save changed the quote or wrote an activity row.");
    const longest = "a".repeat(1999) + "b";
    const longSave = await filesSave(guestRow.id, longest, managerCookie);
    if (longSave.status !== 200 || (await flightsOf()) !== longest || (await activityCount()) !== rowsBefore + 1) throw new Error(`Flight details of 2,000 characters returned ${longSave.status}.`);
    const markup = `<script>alert("t78")</script> & <b>PK 301</b>\nISB to SKZ 08:00\r\nPK 302 SKZ to ISB 17:30`;
    const okSave = await filesSave(guestRow.id, markup, managerCookie);
    const savedFlights = await flightsOf();
    if (okSave.status !== 200 || savedFlights !== markup.replace(/\r\n/g, "\n")) throw new Error(`Flight details with markup were stored as ${JSON.stringify(savedFlights)}.`);
    const filesRow = (await db.select().from(activity).orderBy(desc(activity.id)).limit(1))[0];
    if (filesRow?.kind !== "quote_files" || filesRow.area !== "rates" || filesRow.recordId !== String(guestRow.id) || filesRow.text !== `Saved the flight details of quote ${code}`) throw new Error(`The flight details activity row is ${JSON.stringify(filesRow)}.`);

    // BR-148, BR-66: the driver copy has the flight details, the vehicles, the hotels, the days with their stops, and no amount.
    const driver = await fetchPage(`/api/office/quotes/${guestRow.id}/driver`, managerCookie);
    if (driver.status !== 200 || driver.cache !== "no-store" || !driver.type.startsWith("text/html")) throw new Error(`The driver copy returned ${driver.status} with cache "${driver.cache}".`);
    const driverText = driver.html.replace(/<style>[\s\S]*?<\/style>/g, "");
    for (const needle of [code, "15 October", "Adults", ">2<", "Gli Car", "Tour guide", `T78 Mid ${stamp}`, `T78 Fort ${stamp}, about 1 hour`, "Drive about 3 hours", jeepLabel, "1 jeep", "&lt;script&gt;alert(&quot;t78&quot;)&lt;/script&gt; &amp; &lt;b&gt;PK 301&lt;/b&gt;", "ISB to SKZ 08:00<br>PK 302 SKZ to ISB 17:30"]) {
      if (!driverText.includes(needle)) throw new Error(`The driver copy does not show "${needle}".`);
    }
    if (/<script>alert|<b>PK 301/.test(driverText)) throw new Error("Markup in the flight details printed as markup, not as text.");
    // BR-148: a night shows its own hotel name, and the hotel line of the place and grade only when it has none.
    const escapeText = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    const nightRows = await db.select().from(quoteNights).where(eq(quoteNights.quoteId, guestRow.id));
    const ownName = nightRows.map((night) => night.hotelName.trim()).find(Boolean);
    if (ownName && (!driverText.includes(escapeText(ownName)) || driverText.includes(hotelLine))) throw new Error("A night with its own hotel name does not show it, or shows the hotel line as well.");
    await db.update(quoteNights).set({ hotelName: "" }).where(eq(quoteNights.quoteId, guestRow.id));
    const lineCopy = (await fetchPage(`/api/office/quotes/${guestRow.id}/driver`, managerCookie)).html;
    if (!lineCopy.includes(hotelLine)) throw new Error("A night with no hotel name of its own does not show the hotel line of its place and grade.");
    await db.update(quoteNights).set({ hotelName: "" }).where(eq(quoteNights.quoteId, guestRow.id));
    if (/\bRs\b|PKR/i.test(driverText)) throw new Error('The driver copy has "Rs" or "PKR".');
    for (const value of [...amounts, staff.total ?? 0, 1_800, 5_000]) if (holdsAmount(driverText, value)) throw new Error(`The driver copy shows ${value}, an amount of the quote (BR-66).`);
    // Hotel only has nights and no trip, and No hotel has no nights. Both still print.
    for (const choice of ["only", "none"] as const) {
      const form = formOf({ kind: "quote", hotelChoice: choice, place, startCity: "Islamabad", mode: "road", days: choice === "only" ? "3" : String(tripDays), nights: "3", adults: "2", children: "0", lapInfants: "0", seatInfants: "0", grade: "Deluxe", vehicle: "Gli Car", seasonPercent: "20" });
      const saved = await officePost("/api/office/rates", form, managerCookie);
      const savedCode = /Quote saved as (TWM-[A-Z2-9]{6})\./.exec(saved.text)?.[1];
      const [row] = savedCode ? await db.select().from(quotes).where(eq(quotes.code, savedCode)) : [];
      if (!row) throw new Error(`A ${choice} quote for the files check was not saved: ${saved.text.slice(0, 120)}`);
      const pdf = await fetchPage(`/api/office/quotes/${row.id}/guest`, managerCookie);
      const copy = await fetchPage(`/api/office/quotes/${row.id}/driver`, managerCookie);
      if (pdf.status !== 200 || copy.status !== 200 || /\bRs\b|PKR/i.test(copy.html.replace(/<style>[\s\S]*?<\/style>/g, ""))) throw new Error(`The ${choice} quote's files returned ${pdf.status} and ${copy.status}.`);
    }
    // Clearing the flight details writes its own row.
    const cleared = await filesSave(guestRow.id, "   ", managerCookie);
    if (cleared.status !== 200 || (await flightsOf()) !== "" || (await db.select().from(activity).orderBy(desc(activity.id)).limit(1))[0]?.text !== `Cleared the flight details of quote ${code}`) throw new Error("Clearing the flight details did not clear them, or wrote no row.");
    const noFlights = (await fetchPage(`/api/office/quotes/${guestRow.id}/driver`, managerCookie)).html;
    if (noFlights.includes("Flight Details")) throw new Error("The driver copy has a Flight Details part with no flight details.");

    // The Files tab of the saved quote.
    const tab = (await fetchPage(`/office/rates/quotes/${guestRow.id}?tab=files`, managerCookie)).html;
    if (!tab.includes("Download guest PDF") || !tab.includes("Download driver copy") || !tab.includes('name="flights"') || !tab.includes("Flight details") || !tab.includes(`/api/office/quotes/${guestRow.id}/guest?print=1`) || !tab.includes(`/api/office/quotes/${guestRow.id}/driver?print=1`)) throw new Error("The Files tab is missing its downloads or the flight details box.");
    const editorTab = await fetch(`${siteBase()}/office/rates/quotes/${guestRow.id}?tab=files`, { headers: { cookie: editorCookie }, redirect: "manual" });
    if (editorTab.status < 300 || editorTab.status >= 400) throw new Error(`The Files tab gave an Editor ${editorTab.status}, not a redirect.`);
  } finally {
    const quoteIds = (await db.select({ id: quotes.id }).from(quotes)).map((row) => row.id).filter((id) => !baseQuoteIds.includes(id));
    if (quoteIds.length > 0) await db.delete(quotes).where(inArray(quotes.id, quoteIds));
    const planIds = (await db.select({ id: dayPlans.id }).from(dayPlans)).map((row) => row.id).filter((id) => !basePlanIds.includes(id));
    if (planIds.length > 0) await db.delete(dayPlans).where(inArray(dayPlans.id, planIds));
    const requestIds = (await db.select({ id: guestRequests.id }).from(guestRequests)).map((row) => row.id).filter((id) => !baseRequestIds.includes(id));
    if (requestIds.length > 0) await db.delete(guestRequests).where(inArray(guestRequests.id, requestIds));
    const jeepIds = (await db.select({ id: jeepLines.id }).from(jeepLines)).map((row) => row.id).filter((id) => !baseJeepIds.includes(id));
    if (jeepIds.length > 0) await db.delete(jeepLines).where(inArray(jeepLines.id, jeepIds));
    await db.delete(placeHotelNames).where(and(eq(placeHotelNames.place, place), eq(placeHotelNames.grade, "Deluxe")));
    if (oldLine) await db.insert(placeHotelNames).values(oldLine);
    await db.delete(guestQuoteSaves).where(eq(guestQuoteSaves.addressHash, hashAddress(address)));
  }
}

// T-59 (BR-107, design section 15, the lead's answers of 25 November 2026): the option rules in
// packageDays, without the database.
function assertPackageOptionRules() {
  const place = "T59 Rules Place";
  let nextId = 1;
  const day = (part: DayPlanRow["part"], position: number, title: string, overnight = "Skardu", pricePlace: string | null = null): DayPlanRow => ({
    id: nextId++,
    place,
    part,
    position,
    title,
    overnight,
    pricePlace,
    sections: [{ label: "Morning", text: `${title}.` }],
    driveHours: 0,
    stops: [],
  });
  const middleTitles = ["Shigar", "Deosai National Park", "Khaplu", "Upper Kachura", "Satpara", "Manthoka"];
  const plans: DayPlanRow[] = [day("out_air", 0, "Fly {ORIGIN} to Skardu"), ...middleTitles.map((title, index) => day("middle", index, title, title === "Khaplu" ? "Khaplu" : "Skardu", title === "Khaplu" ? "T59 Khaplu" : null))];
  const basho = day("middle", 2, "Basho Valley");
  plans.push(basho, day("back_air", 0, "Fly home to {ORIGIN}", "Home"));
  const option = (id: number, values: Partial<PackageOption>): PackageOption => ({
    id,
    name: `T59 option ${id}`,
    places: [],
    dayOne: null,
    swapFrom: null,
    swapTo: null,
    restDays: false,
    badge: null,
    intro: null,
    notIncluded: [],
    sortOrder: id,
    ...values,
  });
  const autumn = option(1, { name: "Autumn season", dayOne: { label: "Autumn", text: "Golden poplars on the way from {ORIGIN}." }, badge: "Autumn", notIncluded: ["Warm jackets"] });
  const swap = option(2, { name: "Basho instead of Deosai", places: [place], swapFrom: "Deosai National Park", swapTo: basho.id });
  const relaxed = option(3, { name: "Relaxed pace", restDays: true, badge: "Relaxed", intro: "A slower trip.", notIncluded: ["warm jackets", "Porters"] });
  const hunzaOnly = option(4, { name: "Hunza only", places: ["Hunza Valley"], badge: "Hunza", dayOne: { label: "Hunza", text: "Not here." } });
  const options = [autumn, swap, relaxed, hunzaOnly];
  const trip = (days: number) => ({ place, mode: "air" as const, days, startCity: "Lahore" });
  const titles = (result: ReturnType<typeof packageDays>) => (result.ok ? result.days.map((row) => row.title).join(" | ") : result.error);

  // A day an option swaps to is left out when no option is ticked, so not every package gets Basho.
  const plain = packageDays(trip(8), plans, options);
  if (titles(plain) !== "Fly Lahore to Skardu | Shigar | Deosai National Park | Khaplu | Upper Kachura | Satpara | Manthoka | Fly home to Lahore") throw new Error(`With no option ticked the days are: ${titles(plain)}`);
  // Without the options passed, the swap day is a normal middle day, as in T-58.
  if (!titles(packageDays(trip(8), plans)).includes("Basho Valley")) throw new Error("With no stored options, a middle day was left out.");

  // Autumn adds its paragraph after day 1's own, with {ORIGIN} replaced, and sets the badge.
  const autumnDays = packageDays(trip(5), plans, options, [autumn.id]);
  if (!autumnDays.ok) throw new Error(autumnDays.error);
  const dayOne = autumnDays.days[0].sections;
  if (dayOne.length !== 2 || dayOne[0].label !== "Morning" || dayOne[1].label !== "Autumn" || dayOne[1].text !== "Golden poplars on the way from Lahore.") throw new Error(`Day 1 with Autumn is ${JSON.stringify(dayOne)}.`);
  if (autumnDays.days.slice(1).some((row) => row.sections.some((section) => section.label === "Autumn"))) throw new Error("The Autumn paragraph was added to a day other than day 1.");
  const autumnExtras = packageExtras(place, options, [autumn.id]);
  if (autumnExtras.badge !== "Autumn" || autumnExtras.intro !== null || autumnExtras.notIncluded.join("|") !== "Warm jackets") throw new Error(`Autumn extras are ${JSON.stringify(autumnExtras)}.`);
  if (packageExtras(place, options, []).badge !== null) throw new Error("A package with no options has a badge.");

  // Basho shows in Deosai's place, once. The swap happens before the trip is cut.
  const swapped = packageDays(trip(5), plans, options, [swap.id]);
  if (titles(swapped) !== "Fly Lahore to Skardu | Shigar | Basho Valley | Khaplu | Fly home to Lahore") throw new Error(`With the swap the days are: ${titles(swapped)}`);
  const swappedLong = packageDays(trip(8), plans, options, [swap.id]);
  if (!swappedLong.ok || swappedLong.days.filter((row) => row.title === "Basho Valley").length !== 1 || swappedLong.days.some((row) => row.title === "Deosai National Park")) throw new Error(`A long swapped trip is: ${titles(swappedLong)}`);
  // The swap applies only at the swap day's place. At another place the option's other parts apply.
  // Every day but Basho moves to another place, so Basho stays a day of the first place.
  const elsewhere = plans.map((row) => (row.id === basho.id ? row : { ...row, place: "T59 Other" }));
  const everyPlaceSwap = option(5, { name: "Swap and paragraph", swapFrom: "Deosai National Park", swapTo: basho.id, dayOne: { label: "Note", text: "Still added." } });
  const other = packageDays({ ...trip(5), place: "T59 Other" }, elsewhere, [everyPlaceSwap], [everyPlaceSwap.id]);
  if (!other.ok || !titles(other).includes("Deosai National Park") || other.days[0].sections.at(-1)?.label !== "Note") throw new Error(`At another place the swap option gave: ${titles(other)}`);
  // With no middle day of the swap_from title, nothing is swapped and Basho stays out.
  const noDeosai = packageDays(trip(5), plans.filter((row) => row.title !== "Deosai National Park"), options, [swap.id]);
  if (titles(noDeosai) !== "Fly Lahore to Skardu | Shigar | Khaplu | Upper Kachura | Fly home to Lahore") throw new Error(`With no Deosai day the swap gave: ${titles(noDeosai)}`);

  // Relaxed pace: 6 middle days give 4 sightseeing days and 2 rest days, S S S R S R. A rest day is at
  // the day before's overnight and priced-as place.
  const six = packageDays(trip(8), plans, options, [relaxed.id]);
  if (!six.ok) throw new Error(six.error);
  const sixMiddle = six.days.slice(1, -1);
  if (sixMiddle.map((row) => (row.free ? "R" : "S")).join(" ") !== "S S S R S R") throw new Error(`6 middle days with Relaxed pace are ${sixMiddle.map((row) => row.title).join(" | ")}.`);
  if (sixMiddle.filter((row) => !row.free).map((row) => row.title).join(" | ") !== "Shigar | Deosai National Park | Khaplu | Upper Kachura") throw new Error("The sightseeing days that do not fit did not drop off the end.");
  if (sixMiddle[3].title !== freeDayTitle("Khaplu") || sixMiddle[3].pricePlace !== "T59 Khaplu" || sixMiddle[5].overnight !== "Skardu" || sixMiddle[5].pricePlace !== place) {
    throw new Error(`A rest day is not at the day before's places: ${JSON.stringify([sixMiddle[3], sixMiddle[5]])}`);
  }
  if (sixMiddle[3].sections[0]?.text !== FREE_DAY_TEXT) throw new Error("A rest day does not have the free-day text.");
  const two = packageDays(trip(4), plans, options, [relaxed.id]);
  if (!two.ok || two.days.slice(1, -1).map((row) => (row.free ? "R" : "S")).join(" ") !== "S R") throw new Error(`2 middle days with Relaxed pace are ${titles(two)}.`);
  const one = packageDays(trip(3), plans, options, [relaxed.id]);
  if (!one.ok || one.days.slice(1, -1).map((row) => (row.free ? "R" : "S")).join(" ") !== "S") throw new Error(`1 middle day with Relaxed pace is ${titles(one)}.`);
  const counts = [0, 1, 2, 3, 4, 5, 6, 9, 12].map((n) => restDayCount(n)).join(",");
  if (counts !== "0,0,1,1,1,1,2,3,4") throw new Error(`The rest-day counts for 0 to 12 middle days are ${counts}.`);
  // With more middle days than stored, the free days of BR-106 fill in, and the rest days still fit.
  const nine = packageDays(trip(11), plans, options, [relaxed.id]);
  if (!nine.ok || nine.days.length !== 11 || nine.days.slice(1, -1).filter((row) => row.free).length !== 3) throw new Error(`9 middle days with Relaxed pace are ${titles(nine)}.`);
  // Rest days and the swap together.
  const both = packageDays(trip(8), plans, options, [swap.id, relaxed.id]);
  if (!both.ok || both.days.slice(1, -1).filter((row) => !row.free).map((row) => row.title).join(" | ") !== "Shigar | Basho Valley | Khaplu | Upper Kachura") throw new Error(`The swap with rest days gave ${titles(both)}.`);

  // An option limited to another place is not offered, and ticking it changes nothing.
  if (optionsFor("Hunza Valley", options).some((row) => row.id === swap.id) || !optionsFor("Hunza Valley", options).some((row) => row.id === hunzaOnly.id)) throw new Error("The options offered for Hunza Valley are wrong.");
  if (optionsFor(place, options).map((row) => row.name).join(" | ") !== "Autumn season | Basho instead of Deosai | Relaxed pace") throw new Error("The options offered at a place are wrong.");
  const notHere = packageDays(trip(5), plans, options, [hunzaOnly.id]);
  if (!notHere.ok || notHere.days[0].sections.length !== 1 || packageExtras(place, options, [hunzaOnly.id]).badge !== null) throw new Error("An option for another place changed the package.");
  // Two options: the first badge and opening paragraph in option order win, and lines are not repeated.
  const mixed = packageExtras(place, options, [relaxed.id, autumn.id]);
  if (mixed.badge !== "Autumn" || mixed.intro !== "A slower trip." || mixed.notIncluded.join("|") !== "Warm jackets|Porters") throw new Error(`Two options gave ${JSON.stringify(mixed)}.`);
  const reordered = packageExtras(place, options.map((row) => (row.id === relaxed.id ? { ...row, sortOrder: 0 } : row)), [relaxed.id, autumn.id]);
  if (reordered.badge !== "Relaxed") throw new Error("Moving an option up did not make its badge win.");
}

async function assertPackageOptions(editorCookie: string, managerCookie: string) {
  assertPackageOptionRules();
  const place = "Skardu Valley";
  const stamp = Date.now();
  const testPlace = `T59 Place ${stamp}`;
  const renamedPlace = `T59 Renamed ${stamp}`;
  const daysBefore = (await db.select({ id: dayPlans.id }).from(dayPlans)).map((row) => row.id);
  const optionsBefore = (await db.select({ id: packageOptions.id }).from(packageOptions)).map((row) => row.id);
  const snapshot = async () => JSON.stringify(await db.select().from(packageOptions).orderBy(packageOptions.id));
  const saves = async (form: FormData, cookie: string, status: number, what: string, error?: string) => {
    const rowsBefore = await activityCount();
    const before = await snapshot();
    const result = await officePost("/api/office/package-options", form, cookie);
    if (result.status !== status) throw new Error(`${what} returned ${result.status}, not ${status}: ${result.body.error ?? ""}`);
    if (error && result.body.error !== error) throw new Error(`${what} said "${result.body.error ?? ""}", not "${error}".`);
    const written = (await activityCount()) - rowsBefore;
    if (written !== (status === 200 ? 1 : 0)) throw new Error(`${what} wrote ${written} activity rows.`);
    if (status !== 200 && (await snapshot()) !== before) throw new Error(`${what} changed a stored option.`);
    return result;
  };
  const daySave = async (values: Record<string, string | number>, what: string, status = 200) => {
    const result = await officePost("/api/office/day-plans", formOf(values), managerCookie);
    if (result.status !== status) throw new Error(`${what} returned ${result.status}: ${result.body.error ?? ""}`);
    return result;
  };
  const optionForm = (values: Record<string, string | number>, placesList: string[] = []) => {
    const form = formOf(values);
    for (const name of placesList) form.append("places", name);
    return form;
  };
  const stored = async (name: string) => (await db.select().from(packageOptions).where(eq(packageOptions.name, name)))[0];
  const lastActivity = async () => (await db.select().from(activity).orderBy(desc(activity.id)).limit(1))[0];

  try {
    const editorRead = await fetch(`${siteBase()}/api/office/package-options`, { headers: { cookie: editorCookie } });
    if (editorRead.status !== 403) throw new Error(`An Editor read the package options with ${editorRead.status}.`);
    await saves(optionForm({ action: "add", name: `T59 Editor ${stamp}` }), editorCookie, 403, "An Editor's option add");
    const editorPage = await officePage("/office/rates/package-options", editorCookie);
    if (editorPage.status < 300 || editorPage.status >= 400) throw new Error(`The Package options page gave an Editor ${editorPage.status}.`);

    // Skardu Valley days for the swap: the way out and back by air, and middle days with Deosai and Basho.
    const mark = `${stamp}`;
    await daySave({ action: "add", place, part: "out_air", title: `T59 Fly in ${mark}`, overnight: "Skardu" }, "The way out");
    for (const title of [`T59 Shigar ${mark}`, `T59 Deosai National Park ${mark}`, `T59 Khaplu ${mark}`, `T59 Basho Valley ${mark}`]) await daySave({ action: "add", place, part: "middle", title, overnight: "Skardu" }, title);
    await daySave({ action: "add", place, part: "back_air", title: `T59 Fly home ${mark}`, overnight: "Home" }, "The way back");
    const rows = await db.select().from(dayPlans).where(like(dayPlans.title, `T59 % ${mark}`));
    const byTitle = (prefix: string) => rows.find((row) => row.title === `T59 ${prefix} ${mark}`);
    const deosai = byTitle("Deosai National Park");
    const bashoDay = byTitle("Basho Valley");
    const flyIn = byTitle("Fly in");
    if (!deosai || !bashoDay || !flyIn) throw new Error("The T-59 days were not stored.");

    // Refused saves.
    const name = `T59 Autumn ${stamp}`;
    const good = { action: "add", name };
    await saves(optionForm({ ...good, name: " " }), managerCookie, 400, "An option with no name", "Enter the option name.");
    await saves(optionForm({ ...good, name: "n".repeat(61) }), managerCookie, 400, "A name of 61 characters", "Enter the option name of 60 characters or less.");
    await saves(optionForm(good, ["T59 Nowhere"]), managerCookie, 400, "An option for a place with no rates", "Choose rate places only, or none for every place.");
    await saves(optionForm({ ...good, dayOneLabel: "Autumn" }), managerCookie, 400, "A day 1 label with no text", "Enter the text of the day 1 paragraph.");
    await saves(optionForm({ ...good, dayOneText: "Text" }), managerCookie, 400, "A day 1 text with no label");
    await saves(optionForm({ ...good, dayOneLabel: "l".repeat(31), dayOneText: "Text" }), managerCookie, 400, "A day 1 label of 31 characters");
    await saves(optionForm({ ...good, swapTo: flyIn.id, swapFrom: deosai.title }), managerCookie, 400, "A swap to a way-out day", "Choose a middle day to swap to.");
    await saves(optionForm({ ...good, swapTo: bashoDay.id }), managerCookie, 400, "A swap with no day to replace", "Choose the middle day it replaces.");
    await saves(optionForm({ ...good, swapTo: bashoDay.id, swapFrom: "Nowhere" }), managerCookie, 400, "A swap of a day the place does not have", `Choose a middle day of ${place} for it to replace.`);
    await saves(optionForm({ ...good, swapTo: bashoDay.id, swapFrom: bashoDay.title }), managerCookie, 400, "A swap of a day for itself");
    await saves(optionForm({ ...good, swapFrom: deosai.title }), managerCookie, 400, "A day to replace with no day to swap in", "Choose the day to swap to.");
    await saves(optionForm({ ...good, swapTo: bashoDay.id, swapFrom: deosai.title }, ["Hunza Valley"]), managerCookie, 400, "A swap at a place the option is not offered at", `Offer the option at ${place}, the place of its swap, or at every place.`);
    await saves(optionForm({ ...good, badge: "b".repeat(41) }), managerCookie, 400, "A badge of 41 characters");
    await saves(optionForm({ ...good, intro: "i".repeat(1001) }), managerCookie, 400, "An opening paragraph of 1,001 characters");
    await saves(optionForm({ ...good, notIncluded: Array.from({ length: 11 }, (unused, index) => `Line ${index + 1}`).join("\n") }), managerCookie, 400, "11 not included lines", "Enter up to 10 not included lines.");
    await saves(optionForm({ ...good, notIncluded: "l".repeat(121) }), managerCookie, 400, "A not included line of 121 characters");
    await saves(optionForm({ ...good, action: "rename" }), managerCookie, 400, "An unknown action", "Choose what to save.");
    await saves(optionForm({ action: "update", id: "abc", name }), managerCookie, 400, "A change with a bad id", "That option was not found.");
    await saves(optionForm({ action: "delete", id: 999999 }), managerCookie, 400, "A delete of a missing option", "That option was not found.");

    // A Manager adds Autumn, changes it, and the stored values are trimmed.
    await saves(optionForm({ ...good, name: `  ${name}  `, dayOneLabel: "Autumn", dayOneText: "Golden poplars.\r\nCool nights.", badge: "Autumn", notIncluded: " Warm jackets \n\n Porters " }), managerCookie, 200, "Adding Autumn");
    let autumnRow = await stored(name);
    if (!autumnRow || autumnRow.dayOne?.text !== "Golden poplars.\nCool nights." || autumnRow.badge !== "Autumn" || autumnRow.notIncluded.join("|") !== "Warm jackets|Porters" || autumnRow.places.length !== 0 || autumnRow.swapTo !== null) {
      throw new Error(`Autumn was stored as ${JSON.stringify(autumnRow)}.`);
    }
    const addRow = await lastActivity();
    if (addRow?.kind !== "package_option" || addRow.area !== "rates" || addRow.recordId !== String(autumnRow.id) || addRow.text !== `Added package option ${name}`) throw new Error(`The option add activity row is ${JSON.stringify(addRow)}.`);
    await saves(optionForm({ ...good, name: name.toUpperCase() }), managerCookie, 400, "A name another option has, in other case", "Another option already has that name.");
    await saves(optionForm({ action: "update", id: autumnRow.id, name, dayOneLabel: "Autumn", dayOneText: "Golden poplars.", badge: "Autumn season", restDays: "on" }, [place]), managerCookie, 200, "Changing Autumn");
    autumnRow = await stored(name);
    if (!autumnRow || autumnRow.badge !== "Autumn season" || !autumnRow.restDays || autumnRow.places.join() !== place || autumnRow.notIncluded.length !== 0) throw new Error(`The changed Autumn is ${JSON.stringify(autumnRow)}.`);
    if ((await lastActivity())?.text !== `Changed package option ${name}`) throw new Error("Changing an option did not write its activity row.");

    // Basho instead of Deosai, limited to Skardu Valley.
    const swapName = `T59 Basho instead of Deosai ${stamp}`;
    await saves(optionForm({ action: "add", name: swapName, swapTo: bashoDay.id, swapFrom: deosai.title }, [place]), managerCookie, 200, "Adding the Basho swap");
    const swapRow = await stored(swapName);
    if (!swapRow || swapRow.swapTo !== bashoDay.id || swapRow.swapFrom !== deosai.title) throw new Error(`The swap was stored as ${JSON.stringify(swapRow)}.`);
    // It is last, and moves up above Autumn.
    await saves(optionForm({ action: "move", id: swapRow.id, direction: "up" }), managerCookie, 200, "Moving the swap up");
    const order = await db.select().from(packageOptions).orderBy(packageOptions.sortOrder, packageOptions.id);
    if (order.findIndex((row) => row.id === swapRow.id) !== order.findIndex((row) => row.id === autumnRow.id) - 1 || order.some((row, index) => row.sortOrder !== index)) throw new Error("Moving an option up did not put it above the one before.");
    await saves(optionForm({ action: "move", id: order[0].id, direction: "up" }), managerCookie, 400, "Moving the first option up", "That option is already first.");

    // With the stored days and options, the package shows Basho only with the swap ticked.
    const storedPlans = (await db.select().from(dayPlans).where(eq(dayPlans.place, place))).map((row) => ({ ...row, sections: row.sections, stops: [] }));
    const storedOptions = (await db.select().from(packageOptions)).map((row) => ({ ...row, dayOne: row.dayOne ?? null }));
    const real = (ticked: number[]) => packageDays({ place, mode: "air", days: 5, startCity: "Lahore" }, storedPlans, storedOptions, ticked);
    const plainTitles = real([]);
    if (!plainTitles.ok || plainTitles.days.some((row) => row.title === bashoDay.title)) throw new Error("A stored Skardu Valley package with no option has Basho.");
    const swapTitles = real([swapRow.id]);
    if (!swapTitles.ok) throw new Error(swapTitles.error);
    const deosaiIndex = plainTitles.days.findIndex((row) => row.title === deosai.title);
    if (deosaiIndex < 0 || swapTitles.days[deosaiIndex]?.title !== bashoDay.title || swapTitles.days.some((row) => row.title === deosai.title)) throw new Error("The stored swap did not put Basho in Deosai's place.");
    // An option limited to Skardu Valley is not offered for Hunza Valley.
    if (optionsFor("Hunza Valley", storedOptions).some((row) => row.id === swapRow.id || row.id === autumnRow.id)) throw new Error("An option limited to Skardu Valley is offered for Hunza Valley.");

    // The Day plans screen marks Basho, and Basho cannot be deleted while the option swaps to it.
    const desk = (await (await fetch(`${siteBase()}/api/office/day-plans?place=${encodeURIComponent(place)}`, { headers: { cookie: managerCookie } })).json()) as { desk?: { swapOptions?: Record<string, string[]> } };
    if (desk.desk?.swapOptions?.[String(bashoDay.id)]?.join() !== swapName) throw new Error(`The day plans read does not mark Basho: ${JSON.stringify(desk.desk?.swapOptions)}`);
    const dayPage = await officePage(`/office/rates/day-plans?place=${encodeURIComponent(place)}`, managerCookie);
    // React puts an empty comment between the text and the name, so it is taken out first.
    if (!decodeHtml(dayPage.html.replaceAll("<!-- -->", "")).includes(`Only in packages with ${swapName}`)) throw new Error("The Day plans screen does not say Basho is only in packages with the swap.");
    const rowsBeforeDelete = await activityCount();
    const refusedDelete = await officePost("/api/office/day-plans", formOf({ action: "delete", id: bashoDay.id }), managerCookie);
    if (refusedDelete.status !== 400 || refusedDelete.body.error !== `The option ${swapName} swaps to this day. Change that option first.` || (await activityCount()) !== rowsBeforeDelete) {
      throw new Error(`Deleting the swap day returned ${refusedDelete.status}: ${refusedDelete.body.error ?? ""}`);
    }
    if ((await db.select().from(dayPlans).where(eq(dayPlans.id, bashoDay.id))).length !== 1) throw new Error("The swap day was deleted.");
    // A new title for Deosai follows into the swap, so it keeps working.
    const newDeosai = `T59 Deosai Plains ${mark}`;
    await daySave({ action: "update", id: deosai.id, title: newDeosai, overnight: "Skardu" }, "Renaming Deosai");
    if ((await stored(swapName))?.swapFrom !== newDeosai) throw new Error("A new title for the swapped day did not follow into the option.");

    // The screen lists the options, and the tab is on the rates pages.
    const page = await officePage("/office/rates/package-options", managerCookie);
    const pageHtml = decodeHtml(page.html);
    if (page.status !== 200 || !pageHtml.includes(name) || !pageHtml.includes(swapName)) throw new Error(`The Package options page for a Manager returned ${page.status} without the options.`);
    if (!(await officePage("/office/rates", managerCookie)).html.includes('href="/office/rates/package-options"')) throw new Error("The rates pages have no Package options tab.");

    // BR-90: renaming a rate place renames it in an option's places.
    await db.insert(hotelRates).values({ place: testPlace, startCity: "Air", grade: "Deluxe", twin: 1000, triple: 1200 });
    const renameOption = `T59 Rename option ${stamp}`;
    await saves(optionForm({ action: "add", name: renameOption, badge: "x" }, [testPlace, place]), managerCookie, 200, "An option for the place to rename");
    const renamed = await officePost("/api/office/rates", formOf({ kind: "place_rename", place: testPlace, name: renamedPlace }), managerCookie);
    if (renamed.status !== 200) throw new Error(`Renaming the T-59 place returned ${renamed.status}.`);
    if ((await stored(renameOption))?.places.join("|") !== `${renamedPlace}|${place}`) throw new Error(`After a rename the option places are ${(await stored(renameOption))?.places.join("|")}.`);

    // Deleting options, one row each. Then the swap day can go.
    for (const optionName of [renameOption, swapName, name]) {
      const row = await stored(optionName);
      if (!row) throw new Error(`${optionName} is missing.`);
      await saves(optionForm({ action: "delete", id: row.id }), managerCookie, 200, `Deleting ${optionName}`);
      if (await stored(optionName)) throw new Error(`${optionName} was not deleted.`);
    }
    if ((await lastActivity())?.text !== `Deleted package option ${name}`) throw new Error("Deleting an option did not write its activity row.");
    await daySave({ action: "delete", id: bashoDay.id }, "Deleting Basho after its option");

    // Up to 50 options.
    const fillers = Array.from({ length: Math.max(0, 50 - optionsBefore.length) }, (unused, index) => ({ name: `T59 Filler ${stamp} ${index}`, sortOrder: 100 + index }));
    if (fillers.length) await db.insert(packageOptions).values(fillers);
    await saves(optionForm({ action: "add", name: `T59 Fifty-first ${stamp}` }), managerCookie, 400, "A 51st option", "The office can keep up to 50 package options.");
  } finally {
    const addedOptions = (await db.select({ id: packageOptions.id }).from(packageOptions)).map((row) => row.id).filter((id) => !optionsBefore.includes(id));
    if (addedOptions.length) await db.delete(packageOptions).where(inArray(packageOptions.id, addedOptions));
    const addedDays = (await db.select({ id: dayPlans.id }).from(dayPlans)).map((row) => row.id).filter((id) => !daysBefore.includes(id));
    if (addedDays.length) await db.delete(dayPlans).where(inArray(dayPlans.id, addedDays));
    await db.delete(hotelRates).where(inArray(hotelRates.place, [testPlace, renamedPlace]));
  }
}

// T-60 (BR-108, BR-116, design section 15): the fixed sections of the package document.
async function assertPackageSections(editorCookie: string, managerCookie: string) {
  const stamp = Date.now();
  const before = (await db.select({ id: packageSections.id }).from(packageSections)).map((row) => row.id);
  const snapshot = async () => JSON.stringify(await db.select().from(packageSections).orderBy(packageSections.id));
  const saves = async (form: FormData, cookie: string, status: number, what: string, error?: string) => {
    const rowsBefore = await activityCount();
    const stored = await snapshot();
    const result = await officePost("/api/office/package-sections", form, cookie);
    if (result.status !== status) throw new Error(`${what} returned ${result.status}, not ${status}: ${result.body.error ?? ""}`);
    if (error && result.body.error !== error) throw new Error(`${what} said "${result.body.error ?? ""}", not "${error}".`);
    const written = (await activityCount()) - rowsBefore;
    if (written !== (status === 200 ? 1 : 0)) throw new Error(`${what} wrote ${written} activity rows.`);
    if (status !== 200 && (await snapshot()) !== stored) throw new Error(`${what} changed a stored section.`);
    return result;
  };
  // Repeated fields, such as rowLabel and rowValue, are sent once for each entry.
  const sectionForm = (values: Record<string, string | number>, repeated: Record<string, string[]> = {}) => {
    const form = formOf(values);
    for (const [key, list] of Object.entries(repeated)) for (const value of list) form.append(key, value);
    return form;
  };
  const byTitle = async (title: string) => (await db.select().from(packageSections).where(eq(packageSections.title, title)))[0];
  const lastActivity = async () => (await db.select().from(activity).orderBy(desc(activity.id)).limit(1))[0];
  const textTitle = `T60 Cancellation policy ${stamp}`;
  const rowsTitle = `T60 Check-in and check-out ${stamp}`;
  const stepsTitle = `T60 Payment procedure ${stamp}`;

  try {
    const editorRead = await fetch(`${siteBase()}/api/office/package-sections`, { headers: { cookie: editorCookie } });
    if (editorRead.status !== 403) throw new Error(`An Editor read the fixed sections with ${editorRead.status}.`);
    await saves(sectionForm({ action: "add", title: `T60 Editor ${stamp}`, kind: "text", text: "x" }), editorCookie, 403, "An Editor's section add");
    const editorPage = await officePage("/office/rates/package-sections", editorCookie);
    if (editorPage.status < 300 || editorPage.status >= 400) throw new Error(`The Fixed sections page gave an Editor ${editorPage.status}.`);

    // Refused saves.
    const text = { action: "add", title: textTitle, kind: "text" };
    const rows = { action: "add", title: rowsTitle, kind: "rows" };
    const steps = { action: "add", title: stepsTitle, kind: "steps" };
    await saves(sectionForm({ ...text, title: " ", text: "x" }), managerCookie, 400, "A section with no title", "Enter the section title.");
    await saves(sectionForm({ ...text, title: "t".repeat(81), text: "x" }), managerCookie, 400, "A title of 81 characters", "Enter the section title of 80 characters or less.");
    await saves(sectionForm({ ...text, kind: "table", text: "x" }), managerCookie, 400, "An unknown kind", "Choose text, rows, or numbered items.");
    await saves(sectionForm({ ...text, text: "  \n " }), managerCookie, 400, "Text with nothing in it", "Enter the section text.");
    await saves(sectionForm({ ...text, text: "x".repeat(4001) }), managerCookie, 400, "Text of 4,001 characters", "Enter text of 4,000 characters or less.");
    await saves(sectionForm(rows, { rowLabel: [" "], rowValue: [""] }), managerCookie, 400, "Rows with nothing in them", "Enter at least one row.");
    await saves(sectionForm(rows, { rowLabel: ["Check-in"], rowValue: [""] }), managerCookie, 400, "A row label with no value", "Enter the value for Check-in.");
    await saves(sectionForm(rows, { rowLabel: [""], rowValue: ["2:00 pm"] }), managerCookie, 400, "A row value with no label", "Enter a label for row 1, such as Check-in.");
    await saves(sectionForm(rows, { rowLabel: ["l".repeat(81)], rowValue: ["x"] }), managerCookie, 400, "A row label of 81 characters");
    await saves(sectionForm(rows, { rowLabel: ["Check-in"], rowValue: ["v".repeat(501)] }), managerCookie, 400, "A row value of 501 characters");
    const many = [...Array(31).keys()].map((index) => `Row ${index + 1}`);
    await saves(sectionForm(rows, { rowLabel: many, rowValue: many }), managerCookie, 400, "31 rows", "A section can have up to 30 rows.");
    await saves(sectionForm(rows, { rowLabel: ["Check-in", "Check-out"], rowValue: ["2:00 pm"] }), managerCookie, 400, "Labels and values that do not pair up", "Send the form again.");
    await saves(sectionForm(steps, { step: ["", " "] }), managerCookie, 400, "Numbered items with nothing in them", "Enter at least one item.");
    await saves(sectionForm(steps, { step: many }), managerCookie, 400, "31 numbered items", "A section can have up to 30 items.");
    await saves(sectionForm(steps, { step: ["s".repeat(501)] }), managerCookie, 400, "An item of 501 characters", "Enter items of 500 characters or less.");
    await saves(sectionForm({ ...text, action: "rename", text: "x" }), managerCookie, 400, "An unknown action", "Choose what to save.");
    await saves(sectionForm({ action: "update", id: "abc", title: textTitle, kind: "text", text: "x" }), managerCookie, 400, "A change with a bad id", "That section was not found.");
    await saves(sectionForm({ action: "delete", id: 999999 }), managerCookie, 400, "A delete of a missing section", "That section was not found.");

    // A Manager adds a text section. A blank line starts a paragraph, and a single line break stays.
    await saves(sectionForm({ ...text, title: `  ${textTitle}  `, text: "Cancel 7 days before\r\nfor a full refund.\r\n\r\n\r\nNo refund after that.  " }), managerCookie, 200, "Adding a text section");
    const textRow = await byTitle(textTitle);
    if (!textRow || textRow.kind !== "text" || JSON.stringify(textRow.body) !== JSON.stringify(["Cancel 7 days before\nfor a full refund.", "No refund after that."])) throw new Error(`The text section was stored as ${JSON.stringify(textRow)}.`);
    const added = await lastActivity();
    if (added?.kind !== "package_section" || added.area !== "rates" || added.recordId !== String(textRow.id) || added.text !== `Added fixed section ${textTitle}`) throw new Error(`The section add activity row is ${JSON.stringify(added)}.`);

    // Rows: a blank pair is dropped and each cell trimmed.
    await saves(sectionForm(rows, { rowLabel: [" Check-in ", "", "Check-out"], rowValue: [" 2:00 pm ", "", "12:00 noon"] }), managerCookie, 200, "Adding a rows section");
    let rowsRow = await byTitle(rowsTitle);
    if (!rowsRow || JSON.stringify(rowsRow.body) !== JSON.stringify([{ label: "Check-in", value: "2:00 pm" }, { label: "Check-out", value: "12:00 noon" }])) throw new Error(`The rows section was stored as ${JSON.stringify(rowsRow?.body)}.`);
    // Its rows change: one changed, one added, in a new order.
    await saves(sectionForm({ action: "update", id: rowsRow.id, title: rowsTitle, kind: "rows" }, { rowLabel: ["Check-out", "Check-in", "Early check-in"], rowValue: ["11:00 am", "2:00 pm", "On request"] }), managerCookie, 200, "Changing the rows");
    rowsRow = await byTitle(rowsTitle);
    if (JSON.stringify(rowsRow?.body) !== JSON.stringify([{ label: "Check-out", value: "11:00 am" }, { label: "Check-in", value: "2:00 pm" }, { label: "Early check-in", value: "On request" }])) throw new Error(`The changed rows are ${JSON.stringify(rowsRow?.body)}.`);
    if ((await lastActivity())?.text !== `Changed fixed section ${rowsTitle}`) throw new Error("Changing a section did not write its activity row.");

    // Numbered items, in order.
    await saves(sectionForm(steps, { step: ["Pay 50 percent to book.", " ", "Pay the rest on arrival."] }), managerCookie, 200, "Adding a numbered section");
    const stepsRow = await byTitle(stepsTitle);
    if (JSON.stringify(stepsRow?.body) !== JSON.stringify(["Pay 50 percent to book.", "Pay the rest on arrival."])) throw new Error(`The numbered section was stored as ${JSON.stringify(stepsRow?.body)}.`);

    // The kind can change when editing: only the chosen kind's fields are read.
    await saves(sectionForm({ action: "update", id: textRow.id, title: textTitle, kind: "steps", text: "ignored" }, { step: ["Cancel 7 days before."], rowLabel: ["ignored"], rowValue: ["ignored"] }), managerCookie, 200, "Changing a text section to numbered items");
    const changedKind = await byTitle(textTitle);
    if (changedKind?.kind !== "steps" || JSON.stringify(changedKind.body) !== JSON.stringify(["Cancel 7 days before."])) throw new Error(`The section changed to items is ${JSON.stringify(changedKind)}.`);

    // The numbered section moves up, above the rows, and the order is numbered again from 0.
    await saves(sectionForm({ action: "move", id: stepsRow!.id, direction: "up" }), managerCookie, 200, "Moving a section up");
    const order = await db.select().from(packageSections).orderBy(packageSections.sortOrder, packageSections.id);
    if (order.findIndex((row) => row.id === stepsRow!.id) !== order.findIndex((row) => row.id === rowsRow!.id) - 1 || order.some((row, index) => row.sortOrder !== index)) throw new Error("Moving a section up did not put it above the one before.");
    if (!(await lastActivity())?.text.startsWith(`Moved fixed section ${stepsTitle} up to place `)) throw new Error("Moving a section did not write its activity row.");
    await saves(sectionForm({ action: "move", id: order[0].id, direction: "up" }), managerCookie, 400, "Moving the first section up", "That section is already first.");
    await saves(sectionForm({ action: "move", id: order.at(-1)!.id, direction: "down" }), managerCookie, 400, "Moving the last section down", "That section is already last.");

    // The screen lists them in order, and the tab is on the rates pages.
    const page = await officePage("/office/rates/package-sections", managerCookie);
    const html = decodeHtml(page.html.replaceAll("<!-- -->", ""));
    if (page.status !== 200 || !html.includes(stepsTitle) || !html.includes("Rows · 3 rows") || html.indexOf(stepsTitle) > html.indexOf(rowsTitle)) throw new Error(`The Fixed sections page for a Manager returned ${page.status} without the sections in order.`);
    if (!(await officePage("/office/rates", managerCookie)).html.includes('href="/office/rates/package-sections"')) throw new Error("The rates pages have no Fixed sections tab.");

    // Each is deleted, with one activity row.
    for (const title of [textTitle, rowsTitle, stepsTitle]) {
      const row = await byTitle(title);
      await saves(sectionForm({ action: "delete", id: row!.id }), managerCookie, 200, `Deleting ${title}`);
      if (await byTitle(title)) throw new Error(`${title} was not deleted.`);
    }
    if ((await lastActivity())?.text !== `Deleted fixed section ${stepsTitle}`) throw new Error("Deleting a section did not write its activity row.");

    // Up to 20 sections.
    const fillers = [...Array(Math.max(0, 20 - before.length)).keys()].map((index) => ({ title: `T60 Filler ${stamp} ${index}`, kind: "steps" as const, body: ["x"], sortOrder: 100 + index }));
    if (fillers.length) await db.insert(packageSections).values(fillers);
    await saves(sectionForm({ ...steps, title: `T60 Twenty-first ${stamp}` }, { step: ["x"] }), managerCookie, 400, "A 21st section", "The office can keep up to 20 fixed sections.");
  } finally {
    const added = (await db.select({ id: packageSections.id }).from(packageSections)).map((row) => row.id).filter((id) => !before.includes(id));
    if (added.length) await db.delete(packageSections).where(inArray(packageSections.id, added));
  }
}

// T-58: the restore check copies a row of each package table, so the jsonb and array columns are
// restored too, not only empty tables. The rows are removed after.
async function withPackageRows(run: () => Promise<void>) {
  const [quote] = await db.select({ id: quotes.id }).from(quotes).limit(1);
  const marker = `T58 restore ${Date.now()}`;
  const [day] = await db
    .insert(dayPlans)
    .values({ place: marker, part: "middle", position: 0, title: marker, overnight: "Skardu", pricePlace: "Skardu Valley", sections: [{ label: "Morning", text: "Leave {ORIGIN}." }] })
    .returning({ id: dayPlans.id });
  await db.insert(placeHotelNames).values({ place: marker, grade: "Deluxe", names: "Hotel Himalaya – Kesar Place Skardu" });
  const [option] = await db
    .insert(packageOptions)
    .values({ name: marker, places: ["Skardu Valley", "Hunza Valley"], dayOne: { label: "Autumn", text: "Golden trees." }, swapFrom: "Deosai", swapTo: day.id, restDays: true, badge: "Autumn", intro: "Intro", notIncluded: ["Travel insurance"], sortOrder: 1 })
    .returning({ id: packageOptions.id });
  const [section] = await db.insert(packageSections).values({ title: marker, kind: "rows", body: [["Check-in", "2 pm"]], sortOrder: 1 }).returning({ id: packageSections.id });
  const hadPackage = quote ? (await db.select().from(quotePackages).where(eq(quotePackages.quoteId, quote.id))).length > 0 : true;
  if (quote && !hadPackage) await db.insert(quotePackages).values({ quoteId: quote.id, title: marker, allGrades: true, flightNote: false, optionIds: [option.id], pictures: ["/images/a.jpg", "/images/b.jpg"] });
  try {
    await run();
  } finally {
    if (quote && !hadPackage) await db.delete(quotePackages).where(eq(quotePackages.quoteId, quote.id));
    await db.delete(packageSections).where(eq(packageSections.id, section.id));
    await db.delete(packageOptions).where(eq(packageOptions.id, option.id));
    await db.delete(placeHotelNames).where(eq(placeHotelNames.place, marker));
    await db.delete(dayPlans).where(eq(dayPlans.id, day.id));
  }
}

// T-41: an office save with no body is a 400, not a 500. With no session it is still a 401.
async function assertEmptyOfficeSave(editorCookie: string) {
  const empty = await fetch(`${siteBase()}/api/office/tours`, { method: "POST", headers: { cookie: editorCookie } });
  const emptyBody = (await empty.json().catch(() => ({}))) as { ok?: boolean; error?: string };
  if (empty.status !== 400 || emptyBody.error !== "Send the form again.") throw new Error(`A signed-in save with no body returned ${empty.status}.`);
  const notForm = await fetch(`${siteBase()}/api/office/rates`, {
    method: "POST",
    headers: { cookie: editorCookie, "content-type": "application/json" },
    body: JSON.stringify({ kind: "season", percent: "20" }),
  });
  if (notForm.status !== 400) throw new Error(`A signed-in save that is not a form returned ${notForm.status}.`);
  const signedOut = await fetch(`${siteBase()}/api/office/tours`, { method: "POST" });
  if (signedOut.status !== 401) throw new Error(`A save with no body and no session returned ${signedOut.status}.`);
}

// T-37b: the session reply carries the sidebar count of new requests, and only with a session.
async function assertSessionRequestCount(ownerCookie: string) {
  const [row] = await db.select({ total: count() }).from(guestRequests).where(eq(guestRequests.status, "new"));
  const expected = row?.total ?? 0;
  const signedIn = await fetch(`${siteBase()}/api/office/session`, { headers: { cookie: ownerCookie } });
  const body = (await signedIn.json()) as { ok?: boolean; newRequestCount?: unknown };
  if (signedIn.status !== 200 || !body.ok || body.newRequestCount !== expected) {
    throw new Error(`The session reply has newRequestCount ${String(body.newRequestCount)}, not ${expected}.`);
  }
  const signedOut = await fetch(`${siteBase()}/api/office/session`);
  const outText = await signedOut.text();
  if (signedOut.status !== 401 || outText.includes("newRequestCount")) {
    throw new Error(`Without a session the session reply returned ${signedOut.status} or a request count.`);
  }
}

// T-37a: the Meadow shell shows each role only the links it may use.
async function assertOfficeShellLinks(editorCookie: string, managerCookie: string, ownerCookie: string) {
  const cookies = { owner: ownerCookie, manager: managerCookie, editor: editorCookie };
  for (const role of ["owner", "manager", "editor"] as const) {
    const page = await officeGet("/office", cookies[role]);
    if (page.status !== 200) throw new Error(`The ${role} office page returned ${page.status}.`);
    const shown = sidebarLinks(page.text).join(" ");
    const expected = OFFICE_LINKS_BY_ROLE[role].join(" ");
    if (shown !== expected) throw new Error(`The ${role} sidebar shows ${shown || "no links"}, not ${expected}.`);
    if (page.text.includes("Trip plans") || page.text.includes("View as")) {
      throw new Error(`The ${role} office shows a prototype-only control.`);
    }
  }
}

// T-37i (T-69, BR-81): after sign-off row S-1, GET /meadow is gone: 404 with and without a session, no
// page links to it, and no source file in app/, components/, or lib/ points at it. The prototype file
// itself stays in docs/office-design/.
async function assertMeadowRemoved(editorCookie: string, managerCookie: string, ownerCookie: string) {
  for (const [who, cookie] of [["a guest", ""], ["an Editor", editorCookie], ["a Manager", managerCookie], ["an Owner", ownerCookie]] as const) {
    for (const route of ["/meadow", "/meadow/", "/meadow.html"]) {
      const response = await fetch(`${siteBase()}${route}`, { headers: cookie ? { cookie } : {} });
      if (response.status !== 404) throw new Error(`GET ${route} for ${who} returned ${response.status}, not 404.`);
    }
  }
  const pages: [string, string][] = [["/", ""], ["/calculator", ""], ["/tours", ""], ["/office/login", ""], ["/office", ownerCookie], ["/office/help", ownerCookie], ["/office/rates/quote", managerCookie], ["/office/requests", editorCookie]];
  for (const [route, cookie] of pages) {
    const page = await officeGet(route, cookie);
    if (page.status !== 200) throw new Error(`${route} returned ${page.status} while checking for /meadow links.`);
    if (/href="[^"]*\/meadow(["/?#.])/i.test(page.text)) throw new Error(`${route} links to /meadow.`);
  }
  const found = await new Promise<string>((resolve) => {
    const child = spawn("grep", ["-rIl", "--exclude=meadow.css", "-E", "[\"'`(]/meadow([\"'`/?#)]|\\.html)", "app", "components", "lib", "data", "next.config.ts"], { cwd: process.cwd() });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.on("close", () => resolve(output.trim()));
  });
  if (found) throw new Error(`A source file still points at /meadow: ${found}.`);
  if (!existsSync(path.join(process.cwd(), "docs", "office-design", "meadow.html"))) throw new Error("The Meadow prototype file was removed from docs/office-design/. It must stay.");
}

function assertBookNowOpensOnClick() {
  const source = readFileSync(new URL("../components/tours/TourDetail.tsx", import.meta.url), "utf8");
  if (!source.includes(WHATSAPP) || source.includes("preventDefault") || source.includes("window.open")) {
    throw new Error("Book Now must open the WhatsApp link on the click.");
  }
}

// T-56 (design section 14a): the check runs only against the local media stand-in, never a Vercel
// store. It stops before its first request otherwise, and prints the store id, never the token.
function assertLocalStandIn() {
  const apiUrl = process.env.VERCEL_BLOB_API_URL?.trim() ?? "";
  let local = false;
  try {
    const host = new URL(apiUrl).hostname;
    local = host === "localhost" || host === "127.0.0.1";
  } catch {
    local = false;
  }
  const storeId = (process.env.MEDIA_READ_WRITE_TOKEN ?? "").split("_")[3] ?? "";
  const backupToken = Boolean(process.env.BLOB_READ_WRITE_TOKEN?.trim());
  if (!local || storeId !== "localtest" || backupToken) {
    console.error(`Media store id: ${storeId || "(none)"}. VERCEL_BLOB_API_URL: ${apiUrl || "(not set)"}.${backupToken ? " BLOB_READ_WRITE_TOKEN is set." : ""}`);
    throw new Error("check-step3 runs only against the local media stand-in. See design section 14a.");
  }
}

// Every file in the stand-in that was not there when the check started is one the check uploaded,
// through the site or directly. They are all removed at the end, and on Ctrl+C.
async function storedNames() {
  const names = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await list({ token: process.env.MEDIA_READ_WRITE_TOKEN, cursor });
    for (const blob of page.blobs) names.add(blob.pathname);
    cursor = page.cursor;
  } while (cursor);
  return names;
}

async function removeUploadsSince(before: Set<string>) {
  const added = [...(await storedNames())].filter((name) => !before.has(name));
  if (added.length) await del(added, { token: process.env.MEDIA_READ_WRITE_TOKEN });
}

async function main() {
  assertLocalStandIn();
  let storedAtStart: Set<string>;
  try {
    storedAtStart = await storedNames();
  } catch {
    throw new Error("The local media stand-in did not answer. Start it with npm run blob:local.");
  }
  process.once("SIGINT", () => {
    removeUploadsSince(storedAtStart)
      .catch(() => console.error("Some uploaded files could not be removed from .local-blob/."))
      .finally(() => process.exit(130));
  });
  try {
    await checkSteps();
  } finally {
    await removeUploadsSince(storedAtStart);
  }
}

async function checkSteps() {
  // The checks' own office saves write activity rows. They are removed at the end, with the other
  // test data, so a run leaves the activity record as it found it.
  const [activityStart] = await db.select({ id: max(activity.id) }).from(activity);
  await runStep2();
  const marker = `step3-part1-${Date.now()}`;
  const phone = "03009990001";
  const savedIds: number[] = [];
  try {
    const contactMessage = `Subject: A question\n\n<b>${marker} contact</b>`;
    const contact = await postRequest({
      kind: "contact",
      name: "Step Three Guest",
      email: "step3-guest@travelwithmoeen.test",
      phone,
      message: contactMessage,
    });
    if (contact.status !== 200 || !contact.body.ok || !contact.body.id) {
      throw new Error("A contact was not saved.");
    }
    if (contact.text.includes(phone) || contact.body.phone || contact.body.message || contact.body.email) {
      throw new Error("The save response included the guest details.");
    }
    savedIds.push(contact.body.id);
    const [row] = await db.select().from(guestRequests).where(eq(guestRequests.id, contact.body.id));
    if (
      !row ||
      row.kind !== "contact" ||
      row.status !== "new" ||
      row.name !== "Step Three Guest" ||
      row.phone !== phone ||
      row.email !== "step3-guest@travelwithmoeen.test" ||
      row.message !== contactMessage
    ) {
      throw new Error("The saved contact could not be read back.");
    }

    const tooLong = await postRequest({
      kind: "contact",
      name: "Step Three Guest",
      email: "step3-guest@travelwithmoeen.test",
      message: "m".repeat(GUEST_MESSAGE_LIMIT + 1),
    });
    if (tooLong.status !== 400 || tooLong.body.ok) {
      throw new Error("A message over 4,000 characters was accepted.");
    }
    const longName = await postRequest({
      kind: "contact",
      name: "n".repeat(GUEST_NAME_LIMIT + 1),
      email: "step3-guest@travelwithmoeen.test",
      message: marker,
    });
    if (longName.status !== 400) throw new Error("A name over 200 characters was accepted.");
    const longPhone = await postRequest({
      kind: "booking",
      phone: "1".repeat(GUEST_PHONE_LIMIT + 1),
      message: marker,
    });
    if (longPhone.status !== 400) throw new Error("A phone number over 40 characters was accepted.");
    const longEmail = await postRequest({
      kind: "custom",
      name: "Step Three Guest",
      email: `${"e".repeat(GUEST_EMAIL_LIMIT)}@x.test`,
      message: marker,
    });
    if (longEmail.status !== 400) throw new Error("An email over 200 characters was accepted.");

    const custom = await postRequest({
      kind: "custom",
      name: "Step Three Guest",
      phone: "+92 3001112233",
      email: "",
      message: `${marker} custom trip`,
    });
    if (custom.status !== 200 || !custom.body.id) throw new Error("A custom trip was not saved.");
    savedIds.push(custom.body.id);
    const [customRow] = await db.select().from(guestRequests).where(eq(guestRequests.id, custom.body.id));
    if (!customRow || customRow.kind !== "custom" || customRow.status !== "new" || customRow.message !== `${marker} custom trip`) {
      throw new Error("The saved custom trip could not be read back.");
    }

    const booking = await postRequest({
      kind: "booking",
      message: `${marker} booking`,
    });
    if (booking.status !== 200 || !booking.body.id) throw new Error("A booking was not saved.");
    savedIds.push(booking.body.id);
    const [bookingRow] = await db.select().from(guestRequests).where(eq(guestRequests.id, booking.body.id));
    if (!bookingRow || bookingRow.kind !== "booking" || bookingRow.status !== "new" || bookingRow.message !== `${marker} booking`) {
      throw new Error("The saved booking could not be read back.");
    }
    await assertBookingOnOfficeList(booking.body.id, `${marker} booking`);

    assertBookNowOpensOnClick();
    const tourRows = await db.select({ id: tours.id, name: tours.name }).from(tours);
    let bookNow = "";
    let tourName = "";
    for (const tour of tourRows) {
      const page = await fetch(`${siteBase()}/tours/${encodeURIComponent(tour.id)}`);
      const html = await page.text();
      if (!page.ok) continue;
      if (html.includes(PLACEHOLDER_PHONE)) {
        throw new Error("A tour page still uses the placeholder phone link.");
      }
      const href = bookNowHref(html);
      if (!href) continue;
      bookNow = href;
      tourName = tour.name;
      break;
    }
    if (!bookNow.startsWith(WHATSAPP)) {
      throw new Error("Book Now does not open the WhatsApp link.");
    }
    const bookingText = new URL(bookNow).searchParams.get("text") ?? "";
    if (!bookingText.includes(tourName) || !bookingText.toLowerCase().includes("booking")) {
      throw new Error("Book Now does not carry the tour booking.");
    }
    const buttonBooking = await postRequest({ kind: "booking", message: bookingText });
    if (buttonBooking.status !== 200 || !buttonBooking.body.id) {
      throw new Error("The Book Now booking was not saved.");
    }
    savedIds.push(buttonBooking.body.id);
    const [buttonRow] = await db.select().from(guestRequests).where(eq(guestRequests.id, buttonBooking.body.id));
    if (!buttonRow || buttonRow.kind !== "booking" || buttonRow.message !== bookingText) {
      throw new Error("The Book Now booking could not be read back.");
    }

    const home = await fetch(`${siteBase()}/`);
    const homeText = await home.text();
    if (!home.ok) throw new Error("The public home page did not load.");
    if (homeText.includes(PLACEHOLDER_PHONE)) {
      throw new Error("The public home page still uses the placeholder phone link.");
    }
    if (homeText.includes(phone)) {
      throw new Error("The public home page includes the test guest phone.");
    }
    await assertOfficeRequests(savedIds);
    await withPackageRows(assertBackupRestoresIntoCopy);
    console.log("Step 3 checks passed.");
  } finally {
    for (const id of savedIds) {
      await db.delete(guestRequests).where(eq(guestRequests.id, id));
    }
    await db.delete(activity).where(gt(activity.id, activityStart?.id ?? 0));
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await sql.end({ timeout: 5 });
  });
