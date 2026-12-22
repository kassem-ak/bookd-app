import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// In-app account deletion. Both the App Store (5.1.1(v)) and Google Play
// require this wherever an app lets people create an account.
//
// It anonymises rather than hard-deletes, on purpose. public.users is the
// parent of many NO ACTION foreign keys -- events, reports, safety flags,
// accounting history -- so a DELETE would fail for anyone who has used the app,
// and would destroy the other side of shared records: a coach's booking history
// is their business record, not only the client's.
//
// The database part is one function, public.delete_account_data, so it happens
// whole or not at all (db/migrations/2026-12-20_delete_account_data.sql). It
// refuses while something is still owed, and that refusal is shown as it is.
// Then the stored files go, which SQL cannot remove, and last the auth user, so
// the credentials can never sign in again.
//
// Every step can run again. After a failure part-way the person is still signed
// in and can retry: the files are found by auth id, not through public.users.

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

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Use POST." }, 405);

  const authHeader = req.headers.get("Authorization") ?? "";
  if (!authHeader.startsWith("Bearer ")) {
    return json({ error: "Sign in first." }, 401);
  }

  const url = Deno.env.get("SUPABASE_URL")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

  // Identify the caller from their own JWT. Never trust an id in the body --
  // that would let anyone delete anyone.
  const asCaller = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: authHeader } },
  });
  const { data: auth, error: authErr } = await asCaller.auth.getUser();
  if (authErr || !auth?.user) return json({ error: "Sign in first." }, 401);
  const authId = auth.user.id;

  const admin = createClient(url, serviceKey, { auth: { persistSession: false } });

  const { data: result, error: dataErr } = await admin.rpc("delete_account_data", { p_auth: authId });
  if (dataErr) {
    // P0001 is a refusal written for the person: a session still booked, a
    // payment not settled.
    return json({ error: dataErr.message }, dataErr.code === "P0001" ? 409 : 500);
  }

  const files = ((result as { files?: { bucket: string; path: string }[] })?.files ?? []);
  for (const bucket of ["avatars", "certificates", "chat-media"]) {
    const paths = files.filter((file) => file.bucket === bucket).map((file) => file.path);
    if (paths.length === 0) continue;
    const { error } = await admin.storage.from(bucket).remove(paths);
    if (error) return json({ error: "Your photos could not all be removed. Try again." }, 500);
  }

  // Remove the credentials. After this the account cannot sign in again.
  const { error: delErr } = await admin.auth.admin.deleteUser(authId);
  if (delErr) return json({ error: delErr.message }, 500);

  return json({ deleted: true });
});
