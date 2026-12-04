import { handleOfficeForm } from "@/lib/http/handle-form";
import { saveQuoteFilesAs } from "@/lib/office/quote-files";

// T-78 (BR-148): saves the flight details for the driver copy. Owner and Manager only, one activity row.
export async function POST(request: Request, context: RouteContext<"/api/office/quotes/[id]/files">) {
  const { id } = await context.params;
  return handleOfficeForm(request, (actor, formData) => saveQuoteFilesAs(actor, id, formData));
}
