// T-78 (BR-145, BR-147): GET /quote/[code], the guest PDF page of a guest quote. A page does not read the database,
// so it asks GET /api/quote/pdf/[code], which checks the code and builds the page, and sends on its answer: the page, or
// the same 404 for an office quote's code and for a code that does not exist. It is sent with Cache-Control: no-store
// and not indexed by search engines.
export async function GET(request: Request, context: RouteContext<"/quote/[code]">) {
  const { code } = await context.params;
  const incoming = new URL(request.url);
  const target = new URL(`/api/quote/pdf/${code}`, incoming);
  target.search = incoming.search;
  const answer = await fetch(target, { cache: "no-store" });
  return new Response(answer.body, {
    status: answer.status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" },
  });
}
