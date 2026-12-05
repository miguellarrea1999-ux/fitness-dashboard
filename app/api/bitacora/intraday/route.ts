// Ruta privada para la app Bitácora: curvas del día (estrés, Body Battery y pulso en tramos de 15 min)
// para el informe de guardia. ?from=YYYY-MM-DD&to=YYYY-MM-DD, como mucho 3 días.
import { getBitacoraIntraday } from "@/lib/garmin";
import { bitacoraAuthorized } from "@/lib/bitacoraAuth";

export const runtime = "nodejs";
export const maxDuration = 60;

const ISO = /^\d{4}-\d{2}-\d{2}$/;

export async function GET(req: Request) {
  if (!bitacoraAuthorized(req)) return new Response("Unauthorized", { status: 401 });
  const u = new URL(req.url);
  const from = u.searchParams.get("from"), to = u.searchParams.get("to");
  if (!from || !to || !ISO.test(from) || !ISO.test(to) || from > to) return new Response("Bad range", { status: 400 });
  try {
    return Response.json(await getBitacoraIntraday(from, to), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: 500 });
  }
}
