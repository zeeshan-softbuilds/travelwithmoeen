import { documentResponse, messageResponse } from "@/lib/http/document-page";
import { guestPdfByCode } from "@/lib/office/quote-files";
import { renderGuestPdfHtml } from "@/lib/quote-files-document";

// T-78 (BR-145, BR-147, BR-66): the guest PDF page of a guest quote, served at GET /quote/[code] by a rewrite in
// next.config.ts. Anyone, no session: the code is the key. It shows one total and never a line, the subtotal, the profit, a name, a phone, an email, or a
// message. It is built from the saved quote's own columns, and never from today's rates. An office quote's code, a
// code that does not exist, and a code that is not one all give the same 404.
export async function GET(request: Request, context: RouteContext<"/api/quote/pdf/[code]">) {
  const { code } = await context.params;
  let text = code;
  try {
    text = decodeURIComponent(code);
  } catch {
    return messageResponse("That quote was not found.", 404);
  }
  const pdf = await guestPdfByCode(text);
  if (!pdf) return messageResponse("That quote was not found.", 404);
  const url = new URL(request.url);
  return documentResponse(renderGuestPdfHtml(pdf, { origin: url.origin, print: url.searchParams.get("print") === "1" }));
}
