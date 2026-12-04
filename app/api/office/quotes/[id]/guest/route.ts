import { requireUser } from "@/lib/auth/session";
import { documentResponse, messageResponse } from "@/lib/http/document-page";
import { guestPdfAs } from "@/lib/office/quote-files";
import { renderGuestPdfHtml } from "@/lib/quote-files-document";

// T-78 (BR-147, BR-150): the guest PDF of any saved quote, for the Files tab. Owner and Manager only. One total.
export async function GET(request: Request, context: RouteContext<"/api/office/quotes/[id]/guest">) {
  let actor;
  try {
    actor = await requireUser();
  } catch {
    return messageResponse("Sign in again.", 401);
  }
  const { id } = await context.params;
  const built = await guestPdfAs(actor, id);
  if (!built.ok) return messageResponse(built.error, built.status);
  const url = new URL(request.url);
  return documentResponse(renderGuestPdfHtml(built.pdf, { origin: url.origin, print: url.searchParams.get("print") === "1" }));
}
