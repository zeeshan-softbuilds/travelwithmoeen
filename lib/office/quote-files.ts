import { and, asc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { dayPlans, jeepLines, placeHotelNames, quotePackages, quotes } from "@/lib/db/schema";
import { can } from "@/lib/auth/permissions";
import type { SessionUser } from "@/lib/auth/session";
import { forbidden, type ActionResult } from "@/lib/http/result";
import { hasNulText, NUL_TEXT_ERROR } from "@/lib/http/nul-text";
import { recordActivity } from "@/lib/office/activity";
import { dayPlanRowsFor } from "@/lib/office/day-plans";
import { storedOptions } from "@/lib/office/package-options";
import { loadSavedQuote, savedQuoteInput, partyText, type SavedQuote } from "@/lib/office/quote-package";
import { readRecordId } from "@/lib/office/record-id";
import { packageDays, type PackageDay } from "@/lib/package";
import { type DriverCopy, type GuestPdf, travelDateText } from "@/lib/quote-files-document";
import { buildQuote, HOTEL_CHOICE_LABELS, storedPlace } from "@/lib/quote";
import { readQuoteCode } from "@/lib/quote-code";
import { FLIGHT_DETAILS_MAX } from "@/lib/quote-files-limits";
import { loadCatalog } from "@/lib/rates";

// T-78 (BR-145, BR-147, BR-148, BR-150): what the guest PDF and the driver copy show, read from a saved quote, and the
// flight details saved on the Files tab. The guest PDF is built from the saved quote's own columns, so it never reads
// today's rates. The driver copy reads today's day plans and jeep lines, with the package's options when the quote
// has a package. Neither holds a name, a phone, an email, or a message of a booking.

function nightsText(days: number) {
  const nights = Math.max(days - 1, 0);
  return nights > 0 ? `${days} ${days === 1 ? "day" : "days"} / ${nights} ${nights === 1 ? "night" : "nights"}` : `${days} ${days === 1 ? "day" : "days"}`;
}

// BR-147: one total, with the quote's own choices. Hotel only has nights and no trip, so no start city or travel mode.
export function guestPdfFor(quote: SavedQuote): GuestPdf {
  const only = quote.hotelChoice === "only";
  return {
    code: quote.code,
    choice: HOTEL_CHOICE_LABELS[quote.hotelChoice],
    place: quote.place,
    duration: only ? `${Math.max(quote.days - 1, 1)} ${Math.max(quote.days - 1, 1) === 1 ? "night" : "nights"}` : nightsText(quote.days),
    travel: only ? null : quote.mode === "air" ? "By air" : "By road",
    startCity: only || !quote.startCity ? null : quote.startCity,
    travelDate: travelDateText(quote.travelDate),
    party: partyText(quote),
    grade: quote.hotelChoice === "none" ? null : quote.grade,
    total: quote.total,
  };
}

// BR-148: the driver copy has no rupee amount. The vehicles come from pricing the saved choices again, only to know how
// many vehicles the party needs. The price itself is not shown.
export async function driverCopyFor(quote: SavedQuote): Promise<DriverCopy> {
  const place = storedPlace(quote.place);
  const transport = quote.hotelChoice !== "only";
  const [planRows, options, hotelNames, jeepRows, packageRow, catalog] = await Promise.all([
    db.select().from(dayPlans).where(eq(dayPlans.place, place)).orderBy(asc(dayPlans.part), asc(dayPlans.position), asc(dayPlans.id)),
    storedOptions(db),
    db.select().from(placeHotelNames),
    db.select().from(jeepLines).where(and(eq(jeepLines.place, place), eq(jeepLines.live, true))).orderBy(asc(jeepLines.id)),
    db.select({ optionIds: quotePackages.optionIds }).from(quotePackages).where(eq(quotePackages.quoteId, quote.id)).limit(1),
    loadCatalog(),
  ]);
  let days: PackageDay[] = [];
  let daysNote: string | null = null;
  if (transport) {
    // The package's options only count when the quote has a package.
    const built = packageDays({ place, mode: quote.mode, days: quote.days, startCity: quote.startCity }, await dayPlanRowsFor(db, planRows), options, packageRow[0]?.optionIds ?? []);
    if (built.ok) days = built.days;
    else daysNote = built.error;
  }
  let vehicles: string | null = null;
  if (transport) {
    const { input, typedNights } = savedQuoteInput(quote);
    const priced = buildQuote({ ...input, nightEdits: typedNights }, catalog);
    const name = priced.ok ? priced.vehicleName : quote.vehicle;
    const count = priced.ok ? priced.vehicleCount : (quote.vehicleCount ?? 1);
    vehicles = count > 1 ? `${count} × ${name}` : name;
  }
  // BR-148: each night's hotel name is the night's own, or else the line for the place it is priced at and the grade.
  const nights = quote.nights.map((night) => {
    const day = days[night.night - 1];
    const priceAt = day?.pricePlace ?? place;
    const line = hotelNames.find((row) => row.place === priceAt && row.grade === quote.grade)?.names.trim();
    return { night: night.night, place: day?.overnight ?? quote.place, hotel: night.hotelName.trim() || line || null };
  });
  const people = quote.adults + quote.children;
  return {
    code: quote.code,
    travelDate: travelDateText(quote.travelDate),
    place: quote.place,
    choice: HOTEL_CHOICE_LABELS[quote.hotelChoice],
    adults: quote.adults,
    children: quote.children,
    lapInfants: quote.lapInfants,
    seatInfants: quote.seatInfants,
    vehicles,
    guide: transport ? quote.guide : null,
    flights: quote.flights,
    nights,
    days: days.map((day) => ({ day: day.day, title: day.title, overnight: day.overnight, driveHours: day.driveHours, stops: day.stops.map((stop) => ({ name: stop.name, hours: stop.hours })) })),
    daysNote,
    jeeps: transport
      ? jeepRows
          .filter((row) => row.mode === "both" || row.mode === quote.mode)
          .map((row) => ({ label: row.label, count: Math.max(1, Math.ceil(people / Math.max(row.people, 1))) }))
      : [],
  };
}

// GET /quote/[code]: the guest PDF of a guest quote. An office quote's code, and a code that is not one, give none.
export async function guestPdfByCode(codeText: string): Promise<GuestPdf | null> {
  const code = readQuoteCode(codeText);
  if (!code) return null;
  const [row] = await db.select({ id: quotes.id }).from(quotes).where(and(eq(quotes.code, code), eq(quotes.source, "guest"))).limit(1);
  const quote = row ? await loadSavedQuote(row.id) : null;
  return quote ? guestPdfFor(quote) : null;
}

type Refused = { ok: false; error: string; status: 403 | 404 };

async function savedQuoteFor(actor: SessionUser, idText: string): Promise<{ ok: true; quote: SavedQuote } | Refused> {
  if (!can(actor, "rates.edit")) return { ok: false, error: "You cannot open a saved quote's files.", status: 403 };
  const id = readRecordId(idText);
  const quote = id === null ? null : await loadSavedQuote(id);
  return quote ? { ok: true, quote } : { ok: false, error: "That quote was not found.", status: 404 };
}

// GET /api/office/quotes/[id]/guest and /driver: Owner or Manager.
export async function guestPdfAs(actor: SessionUser, idText: string): Promise<{ ok: true; pdf: GuestPdf } | Refused> {
  const found = await savedQuoteFor(actor, idText);
  return found.ok ? { ok: true, pdf: guestPdfFor(found.quote) } : found;
}

export async function driverCopyAs(actor: SessionUser, idText: string): Promise<{ ok: true; copy: DriverCopy } | Refused> {
  const found = await savedQuoteFor(actor, idText);
  return found.ok ? { ok: true, copy: await driverCopyFor(found.quote) } : found;
}

// POST /api/office/quotes/[id]/files: the flight details for the driver copy, plain text of up to 2,000 characters. A
// blank clears them. One activity row.
export async function saveQuoteFilesAs(actor: SessionUser, idText: string, formData: FormData): Promise<ActionResult> {
  if (!can(actor, "rates.edit")) return forbidden("You cannot change a saved quote's files.");
  const id = readRecordId(idText);
  const quote = id === null ? null : await loadSavedQuote(id);
  if (!quote) return { ok: false, error: "That quote was not found." };
  const flights = String(formData.get("flights") ?? "").replace(/\r\n?/g, "\n").trim();
  if (hasNulText(flights)) return { ok: false, error: NUL_TEXT_ERROR };
  if (flights.length > FLIGHT_DETAILS_MAX) return { ok: false, error: `Enter flight details of ${FLIGHT_DETAILS_MAX.toLocaleString("en-US")} characters or less.` };
  await db.transaction(async (tx) => {
    await tx.update(quotes).set({ flights }).where(eq(quotes.id, quote.id));
    await recordActivity(tx, actor, { kind: "quote_files", recordId: quote.id, text: `${flights ? "Saved" : "Cleared"} the flight details of quote ${quote.code}` });
  });
  return { ok: true, message: flights ? "Flight details saved." : "Flight details cleared." };
}
