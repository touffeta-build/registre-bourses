// Supabase Edge Function : register-student
// Rôle : point d'entrée serveur unique pour l'inscription des étudiants.
// Garanties :
//   1. Vérification Cloudflare Turnstile côté serveur (clé secrète jamais exposée).
//   2. Limitation de débit (rate limiting) par empreinte SHA-256 d'adresse IP.
//   3. Validation stricte des champs, du honeypot et du format UUID v4 de device_id.
//   4. Insertion dans public.scholarship_registrations via service_role côté serveur.
//   5. Aucune lecture publique, modification ni suppression possible.
//
// Déploiement :
//   supabase secrets set TURNSTILE_SECRET_KEY=...
//   supabase secrets set ALLOWED_ORIGIN=https://<utilisateur>.github.io
//   supabase secrets set ALLOWED_TURNSTILE_HOSTNAMES=<utilisateur>.github.io
//   supabase functions deploy register-student --no-verify-jwt
//
// Note : SUPABASE_URL et SUPABASE_SERVICE_ROLE_KEY sont injectés automatiquement
//        par Supabase dans l'environnement d'exécution des Edge Functions.

import { createClient } from "npm:@supabase/supabase-js@2.49.4";

const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NAME_CHARS_REGEX = /^[\p{L}'’ .-]+$/u;
const CONTROL_CHARS_REGEX = /[\x00-\x1F\x7F]/;

const MAX_BODY_BYTES = 4096;
const RATE_WINDOW_SHORT_MIN = 15;
const MAX_ATTEMPTS_SHORT = 6;
const RATE_WINDOW_LONG_HOURS = 24;
const MAX_ATTEMPTS_LONG = 20;

const TURNSTILE_VERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";

function parseCsvEnv(name: string): string[] {
  const raw = Deno.env.get(name) ?? "";
  return raw
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

function getCorsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") ?? "";
  const allowedOrigins = parseCsvEnv("ALLOWED_ORIGIN");

  // En production, définir explicitement ALLOWED_ORIGIN (ex: https://moncompte.github.io).
  // Plusieurs origines peuvent être séparées par des virgules.
  const isAllowed =
    origin !== "" &&
    allowedOrigins.length > 0 &&
    allowedOrigins.includes(origin.toLowerCase());

  const headers: Record<string, string> = {
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, apikey, x-client-info",
    "Access-Control-Max-Age": "86400",
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
  };

  if (isAllowed) {
    headers["Access-Control-Allow-Origin"] = origin;
  }

  return headers;
}

function jsonResponse(
  status: number,
  body: Record<string, unknown>,
  corsHeaders: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), { status, headers: corsHeaders });
}

function normalizeName(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim();
}

function isValidName(value: string, minLen: number, maxLen: number): boolean {
  if (value.length < minLen || value.length > maxLen) return false;
  if (CONTROL_CHARS_REGEX.test(value)) return false;
  if (value.includes("<") || value.includes(">")) return false;
  if (!NAME_CHARS_REGEX.test(value)) return false;
  // Exiger au moins deux vraies lettres
  const letterCount = (value.match(/\p{L}/gu) ?? []).length;
  return letterCount >= 2;
}

function getClientIp(req: Request): string {
  const cfIp = req.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    return forwarded.split(",")[0]?.trim() || "unknown";
  }
  return "unknown";
}

async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function verifyTurnstileToken(
  token: string,
  secretKey: string,
  remoteIp: string,
  allowedHostnames: string[],
): Promise<{ ok: boolean; reason?: string }> {
  if (!token || token.length > 2048) {
    return { ok: false, reason: "missing_token" };
  }

  const formData = new URLSearchParams();
  formData.set("secret", secretKey);
  formData.set("response", token);
  if (remoteIp && remoteIp !== "unknown") {
    formData.set("remoteip", remoteIp);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);

  try {
    const response = await fetch(TURNSTILE_VERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formData.toString(),
      signal: controller.signal,
    });

    if (!response.ok) {
      return { ok: false, reason: "verify_http_error" };
    }

    const result = (await response.json()) as {
      success?: boolean;
      hostname?: string;
    };

    if (result.success !== true) {
      return { ok: false, reason: "challenge_failed" };
    }

    if (allowedHostnames.length > 0) {
      const host = (result.hostname ?? "").toLowerCase();
      if (!host || !allowedHostnames.includes(host)) {
        return { ok: false, reason: "hostname_mismatch" };
      }
    }

    return { ok: true };
  } catch {
    return { ok: false, reason: "verify_unreachable" };
  } finally {
    clearTimeout(timeout);
  }
}

Deno.serve(async (req: Request): Promise<Response> => {
  const corsHeaders = getCorsHeaders(req);

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return jsonResponse(
      405,
      { error: "Méthode non autorisée." },
      corsHeaders,
    );
  }

  const origin = req.headers.get("origin") ?? "";
  const allowedOrigins = parseCsvEnv("ALLOWED_ORIGIN");
  if (
    allowedOrigins.length > 0 &&
    origin !== "" &&
    !allowedOrigins.includes(origin.toLowerCase())
  ) {
    return jsonResponse(
      403,
      { error: "Origine non autorisée." },
      corsHeaders,
    );
  }

  const contentType = req.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return jsonResponse(
      415,
      { error: "Format de requête invalide." },
      corsHeaders,
    );
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const turnstileSecretKey = Deno.env.get("TURNSTILE_SECRET_KEY") ?? "";
  const ipHashSalt = Deno.env.get("IP_HASH_SALT") ?? "registre-bourses-v1";
  const allowedHostnames = parseCsvEnv("ALLOWED_TURNSTILE_HOSTNAMES");

  if (!supabaseUrl || !serviceRoleKey || !turnstileSecretKey) {
    return jsonResponse(
      503,
      {
        error:
          "Le service d’inscription n’est pas encore entièrement configuré côté serveur.",
      },
      corsHeaders,
    );
  }

  let rawBody = "";
  try {
    rawBody = await req.text();
  } catch {
    return jsonResponse(400, { error: "Requête illisible." }, corsHeaders);
  }

  if (rawBody.length === 0 || rawBody.length > MAX_BODY_BYTES) {
    return jsonResponse(
      400,
      { error: "Contenu de requête invalide." },
      corsHeaders,
    );
  }

  let payload: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not_object");
    }
    payload = parsed as Record<string, unknown>;
  } catch {
    return jsonResponse(400, { error: "JSON invalide." }, corsHeaders);
  }

  const adminClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const clientIp = getClientIp(req);
  const ipHash = await sha256Hex(`${ipHashSalt}:${clientIp}`);

  // 1) Limitation de débit (rate limiting) par IP hachée
  const shortCutoff = new Date(
    Date.now() - RATE_WINDOW_SHORT_MIN * 60_000,
  ).toISOString();
  const longCutoff = new Date(
    Date.now() - RATE_WINDOW_LONG_HOURS * 3_600_000,
  ).toISOString();

  const [shortCheck, longCheck] = await Promise.all([
    adminClient
      .from("submission_attempts")
      .select("id", { count: "exact", head: true })
      .eq("ip_hash", ipHash)
      .gte("attempted_at", shortCutoff),
    adminClient
      .from("submission_attempts")
      .select("id", { count: "exact", head: true })
      .eq("ip_hash", ipHash)
      .gte("attempted_at", longCutoff),
  ]);

  if (
    (shortCheck.count ?? 0) >= MAX_ATTEMPTS_SHORT ||
    (longCheck.count ?? 0) >= MAX_ATTEMPTS_LONG
  ) {
    return jsonResponse(
      429,
      {
        error:
          "Trop de tentatives récentes depuis ce réseau. Réessaie plus tard.",
      },
      corsHeaders,
    );
  }

  const logAttempt = async (
    outcome: "accepted" | "duplicate" | "blocked" | "invalid",
  ) => {
    await adminClient
      .from("submission_attempts")
      .insert({ ip_hash: ipHash, outcome });
  };

  // 2) Honeypot anti-bot silencieux
  const honeypot = typeof payload.website === "string"
    ? payload.website.trim()
    : "";
  if (honeypot.length > 0) {
    await logAttempt("blocked");
    return jsonResponse(
      400,
      { error: "Requête refusée." },
      corsHeaders,
    );
  }

  // 3) Validation des champs métier
  const lastName = normalizeName(payload.lastName);
  const firstNames = normalizeName(payload.firstNames);
  const deviceId = typeof payload.deviceId === "string"
    ? payload.deviceId.trim().toLowerCase()
    : "";
  const confirmed = payload.confirmed === true;
  const turnstileToken = typeof payload.turnstileToken === "string"
    ? payload.turnstileToken.trim()
    : "";

  if (
    !confirmed ||
    !isValidName(lastName, 2, 80) ||
    !isValidName(firstNames, 2, 120) ||
    !UUID_V4_REGEX.test(deviceId)
  ) {
    await logAttempt("invalid");
    return jsonResponse(
      400,
      {
        error:
          "Vérifie ton nom, ton ou tes prénoms ainsi que la case de confirmation.",
      },
      corsHeaders,
    );
  }

  // 4) Vérification anti-robot Cloudflare Turnstile côté serveur
  const verification = await verifyTurnstileToken(
    turnstileToken,
    turnstileSecretKey,
    clientIp,
    allowedHostnames,
  );
  if (!verification.ok) {
    await logAttempt("blocked");
    return jsonResponse(
      403,
      {
        error:
          "La vérification anti-robot a échoué. Recharge la page et réessaie.",
      },
      corsHeaders,
    );
  }

  // 5) Enregistrement sécurisé en base (service_role uniquement côté serveur)
  const { error: insertError } = await adminClient
    .from("scholarship_registrations")
    .insert({
      nom: lastName,
      prenoms: firstNames,
      device_id: deviceId,
    });

  if (insertError) {
    if (insertError.code === "23505") {
      await logAttempt("duplicate");
      return jsonResponse(
        409,
        { error: "Une inscription existe déjà depuis cet appareil." },
        corsHeaders,
      );
    }
    if (insertError.code === "23514") {
      await logAttempt("invalid");
      return jsonResponse(
        400,
        { error: "Vérifie le format du nom et du ou des prénoms saisis." },
        corsHeaders,
      );
    }
    return jsonResponse(
      500,
      { error: "Impossible d’enregistrer pour le moment. Réessaie plus tard." },
      corsHeaders,
    );
  }

  await logAttempt("accepted");

  // Nettoyage opportuniste léger des traces > 24h (non bloquant)
  adminClient
    .from("submission_attempts")
    .delete()
    .lt("attempted_at", longCutoff)
    .then(() => undefined, () => undefined);

  return jsonResponse(
    201,
    { ok: true, message: "Inscription enregistrée." },
    corsHeaders,
  );
});
