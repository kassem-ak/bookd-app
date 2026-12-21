import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// Place search for an event's "where", through Google Places API (New).
//
// The key stays here, as the secret GOOGLE_PLACES_API_KEY, so the app never
// holds it and web and phone share one path. Without it the answer is
// { configured: false } and the app keeps the typed text, as it always has.
//
// Two actions:
//   search  { q, session }  -> suggestions: place id, name, address line
//   details { id, session } -> the formatted address; ends the billing session
//
// Coordinates are never asked for. Google lets a place id be stored, but
// latitude and longitude from Places only for 30 days (Maps Service Specific
// Terms A.3 and B.15.3), and the id is all Google Maps needs to open a place.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });

// Lebanon first, without ruling out anywhere else.
const BEIRUT = { latitude: 33.8938, longitude: 35.5018 };

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Use POST." }, 405);

  const key = Deno.env.get("GOOGLE_PLACES_API_KEY");
  if (!key) return json({ configured: false });

  // Signed-in people only, and each one has a daily allowance.
  const caller = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
  });
  const { data: allowed, error: limitErr } = await caller.rpc("take_place_lookup");
  if (limitErr) return json({ error: "Sign in to search for a place." }, 401);
  if (allowed !== true) return json({ configured: true, limited: true, suggestions: [] });

  let body: { action?: string; q?: string; id?: string; session?: string };
  try {
    body = await req.json();
  } catch {
    return json({ error: "Send JSON." }, 400);
  }
  const session = typeof body.session === "string" ? body.session.slice(0, 64) : undefined;

  if (body.action === "search") {
    const q = typeof body.q === "string" ? body.q.trim().slice(0, 120) : "";
    if (q.length < 2) return json({ configured: true, suggestions: [] });
    const res = await fetch("https://places.googleapis.com/v1/places:autocomplete", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": key,
        "X-Goog-FieldMask":
          "suggestions.placePrediction.placeId,suggestions.placePrediction.structuredFormat",
      },
      body: JSON.stringify({
        input: q,
        sessionToken: session,
        locationBias: { circle: { center: BEIRUT, radius: 50000 } },
      }),
    });
    if (!res.ok) return json({ configured: true, error: "Place search is not answering." }, 502);
    const data = await res.json();
    const suggestions = (data.suggestions ?? [])
      .map((s: { placePrediction?: { placeId?: string; structuredFormat?: { mainText?: { text?: string }; secondaryText?: { text?: string } } } }) => s.placePrediction)
      .filter((p: { placeId?: string } | undefined) => p?.placeId)
      .slice(0, 5)
      .map((p: { placeId: string; structuredFormat?: { mainText?: { text?: string }; secondaryText?: { text?: string } } }) => ({
        id: p.placeId,
        name: p.structuredFormat?.mainText?.text ?? "",
        address: p.structuredFormat?.secondaryText?.text ?? "",
      }));
    return json({ configured: true, suggestions });
  }

  if (body.action === "details") {
    const id = typeof body.id === "string" ? body.id : "";
    if (!/^[A-Za-z0-9_-]{10,300}$/.test(id)) return json({ error: "That place id is not valid." }, 400);
    const url = `https://places.googleapis.com/v1/places/${id}` +
      (session ? `?sessionToken=${encodeURIComponent(session)}` : "");
    const res = await fetch(url, {
      headers: { "X-Goog-Api-Key": key, "X-Goog-FieldMask": "id,formattedAddress" },
    });
    if (!res.ok) return json({ configured: true, error: "Place search is not answering." }, 502);
    const data = await res.json();
    return json({ configured: true, id: data.id ?? id, address: data.formattedAddress ?? "" });
  }

  return json({ error: "Unknown action." }, 400);
});
