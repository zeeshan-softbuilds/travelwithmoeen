import { requireUser } from "@/lib/auth/session";
import { documentResponse, messageResponse } from "@/lib/http/document-page";
import { driverCopyAs } from "@/lib/office/quote-files";
import { renderDriverCopyHtml } from "@/lib/quote-files-document";

// T-78 (BR-148, BR-66, BR-150): the driver copy of any saved quote, for the Files tab. Owner and Manager only. It
// holds no rupee amount. The days, stops, and jeep lines are read from today's plans when it is downloaded.
export async function GET(request: Request, context: RouteContext<"/api/office/quotes/[id]/driver">) {
  let actor;
  try {
    actor = await requireUser();
  } catch {
    return messageResponse("Sign in again.", 401);
  }
  const { id } = await context.params;
  const built = await driverCopyAs(actor, id);
  if (!built.ok) return messageResponse(built.error, built.status);
  const url = new URL(request.url);
  return documentResponse(renderDriverCopyHtml(built.copy, { origin: url.origin, print: url.searchParams.get("print") === "1" }));
}
