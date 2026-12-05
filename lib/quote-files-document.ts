import { amount, escapeHtml, glanceCell, heading, pageShell, FONT, INK, LINE, MUTED, NAVY, PALE, SERIF, TAGLINE } from "@/lib/package-document";
import { hoursText } from "@/lib/package";
import { MONTH_NAMES, readDateParts } from "@/lib/seasons";

// T-78 (BR-147, BR-148, BR-66, design section 20): the guest PDF and the driver copy, as pages to print to PDF.
// They use the same page shell, colours, and tables as the package document. Every value is escaped.
//
// The guest PDF holds one total, and never a line, the subtotal, the profit, a name, a phone, an email, or a
// message. The driver copy holds no rupee amount at all.

// "2027-10-15" as "15 October 2027", or null when there is no date.
export function travelDateText(date: string | null) {
  if (!date) return null;
  const parts = readDateParts(date);
  return parts ? `${parts.day} ${MONTH_NAMES[parts.month - 1]} ${parts.year}` : null;
}

export type GuestPdf = {
  code: string;
  // With hotel, No hotel, or Hotel only.
  choice: string;
  place: string;
  duration: string;
  // By road or by air, and the start city. Hotel only has neither.
  travel: string | null;
  startCity: string | null;
  travelDate: string | null;
  party: string;
  // The hotel grade. No hotel has none.
  grade: string | null;
  total: number;
};

export type PageOptions = { origin: string; print?: boolean };

function headerBand(origin: string, kicker: string, title: string, code: string) {
  return `<table role="presentation" style="width:100%;border-collapse:collapse;"><tr>
<td style="background:#a8521a;color:#ffffff;text-align:center;padding:16px 20px 14px;">
<img src="${escapeHtml(origin)}/images/logo/logo.png" alt="Travel with Moeen" height="56" style="display:inline-block;height:56px;width:auto;margin-bottom:6px;">
<div style="color:#fde7c8;font-weight:bold;letter-spacing:2px;text-transform:uppercase;font-size:13px;">${escapeHtml(kicker)}</div>
<h1 style="${SERIF}font-size:28px;margin:4px 0 2px;color:#ffffff;">${escapeHtml(title)}</h1>
<div style="color:#fde7c8;font-size:16px;letter-spacing:1px;">${escapeHtml(code)}</div>
</td></tr></table>`;
}

const PRINT_BUTTON = `<p class="no-print" style="text-align:center;margin:14px 0 0;"><button type="button" onclick="window.print()" style="${FONT}font-size:14px;padding:8px 16px;border:1px solid ${NAVY};background:#ffffff;color:${NAVY};border-radius:4px;cursor:pointer;">Print or save as PDF</button></p>`;

function footer() {
  return `<div style="background:${NAVY};color:#ffffff;text-align:center;padding:14px 20px;margin-top:28px;${SERIF}font-style:italic;font-weight:bold;">${escapeHtml(TAGLINE)}</div>`;
}

export function renderGuestPdfHtml(pdf: GuestPdf, { origin, print = false }: PageOptions) {
  const route = [pdf.travel, pdf.startCity ? `from ${pdf.startCity}` : null].filter(Boolean).join(" ");
  const cells = [
    glanceCell("Package", pdf.choice),
    glanceCell("Place", pdf.place),
    glanceCell("Duration", pdf.duration),
    ...(route ? [glanceCell("Travel", route)] : []),
    ...(pdf.travelDate ? [glanceCell("Travel date", pdf.travelDate)] : []),
    glanceCell("Travellers", pdf.party),
    ...(pdf.grade ? [glanceCell("Hotel category", pdf.grade)] : []),
  ];
  const rows: string[] = [];
  for (let index = 0; index < cells.length; index += 3) {
    const row = cells.slice(index, index + 3);
    while (row.length < 3) row.push(`<td class="stack-cell" style="width:33%;border:1px solid ${LINE};padding:12px 14px;"></td>`);
    rows.push(`<tr>${row.join("")}</tr>`);
  }
  return pageShell(
    `Quote ${pdf.code}`,
    `${headerBand(origin, "Your trip quote", `${pdf.place}, ${pdf.duration}`, pdf.code)}
${heading("Your Trip")}
<table style="width:100%;border-collapse:collapse;margin-top:0;">
${rows.join("\n")}
</table>
${heading("Total")}
<table role="presentation" style="width:100%;border-collapse:collapse;margin-top:0;"><tr>
<td style="background:#fdf8ea;border:1px solid ${LINE};padding:18px 20px;text-align:center;">
<div style="color:${MUTED};">One total for the whole trip, for the choices above</div>
<div style="${SERIF}color:${NAVY};font-size:32px;font-weight:bold;margin-top:4px;">Rs ${amount(pdf.total)}</div>
</td></tr></table>
<p style="color:${MUTED};margin:14px 0 0;">This is a quote for the choices above, from the day it was saved. Please confirm the dates, availability, and the final price with Travel with Moeen before you pay. Quote code: <b style="color:${INK};">${escapeHtml(pdf.code)}</b>. Give this code when you book.</p>
${PRINT_BUTTON}
${footer()}`,
    { print },
  );
}

export type DriverNight = { night: number; place: string; hotel: string | null };
export type DriverDay = { day: number; title: string; overnight: string; driveHours: number; stops: { name: string; hours: number }[] };

export type DriverCopy = {
  code: string;
  travelDate: string | null;
  place: string;
  choice: string;
  // The people, as counts.
  adults: number;
  children: number;
  lapInfants: number;
  seatInfants: number;
  // The vehicles, such as "2 × Gli Car", or null for Hotel only.
  vehicles: string | null;
  // Whether the quote has a tour guide, or null for Hotel only, which has none.
  guide: boolean | null;
  // The flight details staff typed on the Files tab, plain text.
  flights: string;
  nights: DriverNight[];
  days: DriverDay[];
  // Said when the place has no day plan for the trip, so the page is not just empty.
  daysNote: string | null;
  jeeps: { label: string; count: number }[];
};

function pre(text: string) {
  return escapeHtml(text).replace(/\n/g, "<br>");
}

function labelRow(label: string, value: string) {
  return `<tr><td style="width:30%;background:${PALE};border:1px solid ${LINE};padding:8px 14px;font-weight:bold;color:${NAVY};vertical-align:top;">${escapeHtml(label)}</td><td style="border:1px solid ${LINE};padding:8px 14px;vertical-align:top;">${value}</td></tr>`;
}

export function renderDriverCopyHtml(copy: DriverCopy, { origin, print = false }: PageOptions) {
  const trip = [
    labelRow("Place", escapeHtml(copy.place)),
    labelRow("Package", escapeHtml(copy.choice)),
    ...(copy.travelDate ? [labelRow("Travel date", escapeHtml(copy.travelDate))] : []),
    labelRow("Adults", String(copy.adults)),
    labelRow("Children", String(copy.children)),
    labelRow("Infants on a lap", String(copy.lapInfants)),
    labelRow("Infants with a seat", String(copy.seatInfants)),
    ...(copy.vehicles ? [labelRow("Vehicles", escapeHtml(copy.vehicles))] : []),
    ...(copy.guide === null ? [] : [labelRow("Tour guide", copy.guide ? "Yes" : "No")]),
  ].join("\n");
  const flights = copy.flights.trim()
    ? `${heading("Flight Details")}
<div style="border:1px solid ${LINE};padding:12px 14px;margin-top:0;">${pre(copy.flights)}</div>`
    : "";
  const nights =
    copy.nights.length === 0
      ? ""
      : `${heading("Nights and Hotels")}
<table style="width:100%;border-collapse:collapse;margin-top:0;">
<tr><th style="background:${NAVY};color:#fff;text-align:left;padding:10px 14px;">Night</th><th style="background:${NAVY};color:#fff;text-align:left;padding:10px 14px;">Place</th><th style="background:${NAVY};color:#fff;text-align:left;padding:10px 14px;">Hotel</th></tr>
${copy.nights
  .map(
    (night, index) =>
      `<tr style="page-break-inside:avoid;"><td style="width:14%;background:${index % 2 === 0 ? "#ffffff" : "#f5f8fd"};border:1px solid ${LINE};padding:8px 14px;font-weight:bold;">${night.night}</td><td style="width:30%;background:${index % 2 === 0 ? "#ffffff" : "#f5f8fd"};border:1px solid ${LINE};padding:8px 14px;">${escapeHtml(night.place)}</td><td style="background:${index % 2 === 0 ? "#ffffff" : "#f5f8fd"};border:1px solid ${LINE};padding:8px 14px;">${night.hotel ? escapeHtml(night.hotel) : `<span style="color:${MUTED};">To be confirmed</span>`}</td></tr>`,
  )
  .join("\n")}
</table>`;
  const days =
    copy.days.length === 0
      ? copy.daysNote
        ? `${heading("Days")}<p style="color:${MUTED};">${escapeHtml(copy.daysNote)}</p>`
        : ""
      : `${heading("Days and Stops")}
<table style="width:100%;border-collapse:collapse;margin-top:0;">
<tr><th style="background:${NAVY};color:#fff;text-align:left;padding:10px 14px;">Day</th><th style="background:${NAVY};color:#fff;text-align:left;padding:10px 14px;">Overnight</th><th style="background:${NAVY};color:#fff;text-align:left;padding:10px 14px;">Stops</th></tr>
${copy.days
  .map((day, index) => {
    const shade = index % 2 === 0 ? "#ffffff" : "#f5f8fd";
    const drive = day.driveHours > 0 ? `<div style="color:${MUTED};">Drive ${escapeHtml(hoursText(day.driveHours, true))}</div>` : "";
    const stops =
      day.stops.length === 0
        ? `<span style="color:${MUTED};">No stops listed</span>`
        : day.stops.map((stop) => escapeHtml(stop.hours === 0 ? stop.name : `${stop.name}, ${hoursText(stop.hours, true)}`)).join("<br>");
    return `<tr style="page-break-inside:avoid;"><td style="width:30%;background:${PALE};border:1px solid ${LINE};padding:8px 14px;vertical-align:top;"><b style="color:${NAVY};">Day ${day.day}</b><div style="font-weight:bold;">${escapeHtml(day.title)}</div></td><td style="width:22%;background:${shade};border:1px solid ${LINE};padding:8px 14px;vertical-align:top;">${escapeHtml(day.overnight)}</td><td style="background:${shade};border:1px solid ${LINE};padding:8px 14px;vertical-align:top;">${drive}${stops}</td></tr>`;
  })
  .join("\n")}
</table>`;
  const jeeps =
    copy.jeeps.length === 0
      ? ""
      : `${heading("Jeeps")}
<table style="width:100%;border-collapse:collapse;margin-top:0;">
${copy.jeeps.map((jeep) => labelRow(jeep.label, `${jeep.count} ${jeep.count === 1 ? "jeep" : "jeeps"}`)).join("\n")}
</table>`;
  return pageShell(
    `Driver copy ${copy.code}`,
    `${headerBand(origin, "Driver copy", `${copy.place}`, copy.code)}
${heading("Trip")}
<table style="width:100%;border-collapse:collapse;margin-top:0;">
${trip}
</table>
${flights}
${nights}
${days}
${jeeps}
<p style="color:${MUTED};margin:18px 0 0;">For the driver and the field team. The days, stops, and jeeps are from the plans of the day this was downloaded.</p>
${PRINT_BUTTON}
${footer()}`,
    { print },
  );
}
