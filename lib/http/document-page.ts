import { escapeHtml } from "@/lib/package-document";

// T-78: the answers of the guest PDF and the driver copy. Both are pages to print to PDF, sent with
// Cache-Control: no-store, and not indexed by search engines.
export function documentResponse(html: string, status = 200) {
  return new Response(html, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" },
  });
}

export function messageResponse(message: string, status: number) {
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>Quote</title></head><body style="margin:0;padding:24px 16px;font-family:Calibri,'Segoe UI',Arial,sans-serif;background:#ffffff;color:#1f2933;"><p>${escapeHtml(message)}</p></body></html>`;
  return documentResponse(body, status);
}
