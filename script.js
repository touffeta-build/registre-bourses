/*
  =============================================================================
  CONFIGURATION PUBLIQUE — REGISTRE DES BOURSES
  Remplace uniquement les valeurs ci-dessous par celles de ton projet Supabase
  et de Cloudflare Turnstile.

  SÉCURITÉ :
  - Utilise UNIQUEMENT la clé publique "anon" / "publishable" de Supabase.
  - Ne mets JAMAIS la clé "service_role" ni la clé secrète Turnstile ici.
  =============================================================================
*/
const SUPABASE_URL = "https://bsprhbjbjtbwizhkcmox.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_vqhInzMRdb4KvsBzCeya8g_71Wgp1zs";

// Clé de SITE (publique) Cloudflare Turnstile.
// La clé SECRÈTE reste exclusivement dans les secrets Supabase Edge Functions.
const TURNSTILE_SITE_KEY = "COLLE_ICI_CLE_SITE_TURNSTILE";

// Connexion directe à la table "scholarship_registrations" tant que l'Edge Function
// "register-student" et Cloudflare Turnstile ne sont pas encore déployés.
// Dès qu'ils sont actifs côté Supabase, passer USE_EDGE_FUNCTION à true.
const USE_EDGE_FUNCTION = false;
const EDGE_FUNCTION_NAME = "register-student";

// =============================================================================
// INITIALISATION ET CONSTANTES
// =============================================================================
const DEVICE_KEY = "registre_bourses_device_id_v1";
const SUBMITTED_KEY = "registre_bourses_submitted_v1";
const SUBMITTED_COOKIE = "registre_bourses_done";
const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NAME_CHARS_REGEX = /^[A-Za-zÀ-ÖØ-öø-ÿ0-9'’ .-]+$/;
const LETTER_REGEX = /[A-Za-zÀ-ÖØ-öø-ÿ]/g;

const hasPlaceholder = (value) =>
  !value || typeof value !== "string" || value.startsWith("COLLE_ICI");

const configured =
  !hasPlaceholder(SUPABASE_URL) &&
  !hasPlaceholder(SUPABASE_ANON_KEY) &&
  /^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/i.test(SUPABASE_URL.trim());

const turnstileConfigured = !hasPlaceholder(TURNSTILE_SITE_KEY);
const normalizedSupabaseUrl = SUPABASE_URL.trim().replace(/\/+$/, "");

const SUPABASE_SCRIPT_SOURCES = [
  "./vendor/supabase.min.js",
  "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.49.4/dist/umd/supabase.min.js",
  "https://unpkg.com/@supabase/supabase-js@2.49.4/dist/umd/supabase.js",
];

let db = null;
let supabaseLoadPromise = null;

function createSupabaseClientIfAvailable() {
  if (db) return db;
  if (
    configured &&
    window.supabase &&
    typeof window.supabase.createClient === "function"
  ) {
    db = window.supabase.createClient(
      normalizedSupabaseUrl,
      SUPABASE_ANON_KEY.trim(),
      {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: false,
        },
      }
    );
  }
  return db;
}

// Tente une initialisation immédiate si le script synchrone est déjà chargé
createSupabaseClientIfAvailable();

const memoryStorage = new Map();
let currentRegistrations = [];
let turnstileWidgetId = null;
let turnstileToken = "";
let turnstileLoadingPromise = null;

// =============================================================================
// UTILITAIRES SÉCURISÉS
// =============================================================================
const $ = (id) => document.getElementById(id);

function setMessage(el, text, isError = true) {
  if (!el) return;
  el.textContent = text;
  el.style.color = isError ? "#8b3e31" : "#365b3c";
}

function safeStorageGet(key) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return memoryStorage.get(key) ?? null;
  }
}

function safeStorageSet(key, value) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    memoryStorage.set(key, value);
  }
}

function readCookie(name) {
  try {
    const prefix = `${encodeURIComponent(name)}=`;
    const parts = document.cookie ? document.cookie.split(";") : [];
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed.startsWith(prefix)) {
        return decodeURIComponent(trimmed.slice(prefix.length));
      }
    }
  } catch {
    return null;
  }
  return null;
}

function setSubmittedCookie() {
  try {
    const secureFlag = window.location.protocol === "https:" ? "; Secure" : "";
    document.cookie = `${SUBMITTED_COOKIE}=1; max-age=31536000; path=/; SameSite=Lax${secureFlag}`;
  } catch {
    // Ignorer si les cookies sont désactivés
  }
}

function isAlreadySubmitted() {
  return (
    safeStorageGet(SUBMITTED_KEY) === "yes" ||
    readCookie(SUBMITTED_COOKIE) === "1"
  );
}

function markSubmitted() {
  safeStorageSet(SUBMITTED_KEY, "yes");
  setSubmittedCookie();
}

function generateUuidV4() {
  if (window.crypto && typeof window.crypto.randomUUID === "function") {
    return window.crypto.randomUUID().toLowerCase();
  }
  if (window.crypto && typeof window.crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  throw new Error("Ce navigateur ne fournit pas de générateur sécurisé d’identifiant.");
}

function getDeviceId() {
  let id = safeStorageGet(DEVICE_KEY);
  if (!id || !UUID_V4_REGEX.test(id)) {
    id = generateUuidV4();
    safeStorageSet(DEVICE_KEY, id);
  }
  return id.toLowerCase();
}

function normalizeName(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim();
}

function validateNameField(value, label, minLen, maxLen) {
  if (value.length < minLen || value.length > maxLen) {
    return `Le champ « ${label} » doit contenir entre ${minLen} et ${maxLen} caractères.`;
  }
  if (/[\x00-\x1F\x7F<>]/.test(value) || !NAME_CHARS_REGEX.test(value)) {
    return `Le champ « ${label} » contient des caractères non autorisés.`;
  }
  const letters = value.match(LETTER_REGEX) || [];
  if (letters.length < 2) {
    return `Le champ « ${label} » doit contenir au moins deux lettres.`;
  }
  return null;
}

function sanitizePdfText(value) {
  // jsPDF + Helvetica (WinAnsi) : normalise les guillemets/espaces typographiques
  return String(value || "")
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/\u00a0/g, " ")
    .replace(/[\x00-\x1F\x7F]/g, " ")
    .trim();
}

function formatRegistrationDate(isoString) {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleDateString("fr-FR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
}

function formatRegistrationDateTime(isoString) {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("fr-FR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function setButtonLabelWithArrow(button, label, arrow) {
  button.replaceChildren();
  button.appendChild(document.createTextNode(`${label} `));
  const span = document.createElement("span");
  span.textContent = arrow;
  button.appendChild(span);
}

function loadScriptWithTimeout(src, timeoutMs = 9000) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      script.remove();
      reject(new Error(`Délai dépassé lors du chargement de ${src}`));
    }, timeoutMs);

    script.src = src;
    script.async = true;
    script.referrerPolicy = "no-referrer";
    script.onload = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    script.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      script.remove();
      reject(new Error(`Échec du chargement de ${src}`));
    };

    document.head.appendChild(script);
  });
}

async function ensureSupabaseLibraryLoaded() {
  if (createSupabaseClientIfAvailable()) return true;
  if (supabaseLoadPromise) return supabaseLoadPromise;

  supabaseLoadPromise = (async () => {
    for (const src of SUPABASE_SCRIPT_SOURCES) {
      try {
        await loadScriptWithTimeout(src);
        if (createSupabaseClientIfAvailable()) {
          return true;
        }
      } catch (err) {
        console.warn("Source Supabase indisponible, essai suivant :", src, err);
      }
    }
    return false;
  })();

  const loaded = await supabaseLoadPromise;
  if (!loaded) {
    // Autoriser une nouvelle tentative si l'utilisateur réessaie ensuite
    supabaseLoadPromise = null;
  }
  return loaded;
}

async function ensureConfigured(messageEl) {
  if (!configured) {
    setMessage(
      messageEl,
      "Le site n’est pas encore relié à Supabase. Complète la configuration dans script.js (voir README.md ou INSTALLATION.txt)."
    );
    return false;
  }
  if (createSupabaseClientIfAvailable()) {
    return true;
  }

  setMessage(messageEl, "Chargement du service d’inscription…", false);
  const loaded = await ensureSupabaseLibraryLoaded();
  if (!loaded || !db) {
    setMessage(
      messageEl,
      "Impossible de charger le service d’inscription pour le moment. Vérifie ta connexion Internet (ou désactive un éventuel bloqueur de contenu), puis réessaie."
    );
    return false;
  }
  setMessage(messageEl, "");
  return true;
}

// =============================================================================
// CLOUDFLARE TURNSTILE (ANTI-ROBOT VÉRIFIÉ CÔTÉ SERVEUR)
// =============================================================================
function loadTurnstileScript() {
  if (window.turnstile && typeof window.turnstile.render === "function") {
    return Promise.resolve();
  }
  if (turnstileLoadingPromise) return turnstileLoadingPromise;

  turnstileLoadingPromise = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.defer = true;
    script.crossOrigin = "anonymous";
    script.referrerPolicy = "no-referrer";
    script.onload = () => resolve();
    script.onerror = () => {
      turnstileLoadingPromise = null;
      reject(new Error("Impossible de charger la vérification anti-robot."));
    };
    document.head.appendChild(script);
  });

  return turnstileLoadingPromise;
}

async function initTurnstileWidget() {
  const container = $("turnstile-container");
  if (!container || !turnstileConfigured || !USE_EDGE_FUNCTION) return;
  if (isAlreadySubmitted()) return;

  container.classList.remove("hidden");
  try {
    await loadTurnstileScript();
    if (turnstileWidgetId !== null) return;
    turnstileWidgetId = window.turnstile.render(container, {
      sitekey: TURNSTILE_SITE_KEY.trim(),
      theme: "light",
      language: "fr",
      callback: (token) => {
        turnstileToken = token || "";
      },
      "expired-callback": () => {
        turnstileToken = "";
      },
      "error-callback": () => {
        turnstileToken = "";
      },
    });
  } catch {
    setMessage(
      $("form-message"),
      "La vérification anti-robot n’a pas pu se charger. Désactive un éventuel bloqueur et recharge la page."
    );
  }
}

function resetTurnstileWidget() {
  turnstileToken = "";
  if (window.turnstile && turnstileWidgetId !== null) {
    try {
      window.turnstile.reset(turnstileWidgetId);
    } catch {
      // Ignorer si le widget a été détruit
    }
  }
}

// =============================================================================
// FORMULAIRE PUBLIC D'INSCRIPTION
// =============================================================================
const form = $("register-form");
const submitBtn = $("submit-btn");
const formMessage = $("form-message");

function showSubmitted() {
  const publicView = $("public-view");
  const successView = $("success-view");
  if (publicView) publicView.classList.add("hidden");
  if (successView) successView.classList.remove("hidden");
}

function setSubmitIdle() {
  if (!submitBtn) return;
  submitBtn.disabled = false;
  setButtonLabelWithArrow(submitBtn, "Inscrire mon nom", "↗");
}

async function submitViaEdgeFunction(payload) {
  const endpoint = `${normalizedSupabaseUrl}/functions/v1/${EDGE_FUNCTION_NAME}`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: SUPABASE_ANON_KEY.trim(),
    },
    body: JSON.stringify(payload),
  });

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok) {
    const error = new Error(
      (data && typeof data.error === "string" && data.error) ||
        "Impossible d’enregistrer ton inscription. Réessaie plus tard."
    );
    error.status = response.status;
    throw error;
  }

  return data;
}

async function submitDirectlyToTable({ lastName, firstNames, deviceId }) {
  const { error } = await db
    .from("scholarship_registrations")
    .insert({
      nom: lastName,
      prenoms: firstNames,
      confirmation: true,
      device_id: deviceId
    });

  if (error) {
    console.error("Erreur Supabase :", error);

    if (error.code === "23505") {
      const dup = new Error(
        "Une inscription existe déjà depuis cet appareil."
      );
      dup.status = 409;
      throw dup;
    }

    throw new Error(
      `Erreur d'inscription (${error.code || "inconnue"}). Consulte la console.`
    );
  }
}

async function bootstrapPublicForm() {
  if (isAlreadySubmitted()) {
    showSubmitted();
    return;
  }
  if (!configured) {
    return;
  }
  if (!createSupabaseClientIfAvailable()) {
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = "Chargement…";
    }
    const ok = await ensureConfigured(formMessage);
    if (ok) {
      setSubmitIdle();
    } else if (submitBtn) {
      submitBtn.disabled = false;
      setButtonLabelWithArrow(submitBtn, "Réessayer", "↻");
    }
  }
  if (db && USE_EDGE_FUNCTION && turnstileConfigured) {
    initTurnstileWidget();
  }
}

bootstrapPublicForm();

if (form) {
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    setMessage(formMessage, "");

    if (!(await ensureConfigured(formMessage))) {
      setSubmitIdle();
      return;
    }

    if (isAlreadySubmitted()) {
      showSubmitted();
      return;
    }

    const honeypotEl = $("website");
    if (honeypotEl && honeypotEl.value.trim() !== "") {
      // Blocage silencieux des soumissions automatisées
      setMessage(formMessage, "Impossible de valider cette inscription.");
      return;
    }

    const lastName = normalizeName($("last-name").value);
    const firstNames = normalizeName($("first-names").value);
    const confirmed = Boolean($("confirm") && $("confirm").checked);

    const lastNameError = validateNameField(lastName, "Nom de famille", 2, 80);
    if (lastNameError) {
      setMessage(formMessage, lastNameError);
      $("last-name").focus();
      return;
    }

    const firstNamesError = validateNameField(firstNames, "Prénom(s)", 2, 120);
    if (firstNamesError) {
      setMessage(formMessage, firstNamesError);
      $("first-names").focus();
      return;
    }

    if (!confirmed) {
      setMessage(
        formMessage,
        "Merci de cocher la case de confirmation avant de valider."
      );
      $("confirm").focus();
      return;
    }

    if (USE_EDGE_FUNCTION) {
      if (!turnstileConfigured) {
        setMessage(
          formMessage,
          "La protection anti-robot Cloudflare Turnstile n’est pas encore configurée."
        );
        return;
      }
      if (!turnstileToken) {
        setMessage(
          formMessage,
          "Merci de valider la vérification anti-robot avant d’envoyer."
        );
        return;
      }
    }

    let deviceId;
    try {
      deviceId = getDeviceId();
    } catch (err) {
      setMessage(formMessage, err.message);
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = "Enregistrement…";

    try {
      if (USE_EDGE_FUNCTION) {
        await submitViaEdgeFunction({
          lastName,
          firstNames,
          deviceId,
          confirmed: true,
          website: honeypotEl ? honeypotEl.value : "",
          turnstileToken,
        });
      } else {
        await submitDirectlyToTable({ lastName, firstNames, deviceId });
      }

      markSubmitted();
      form.reset();
      showSubmitted();
    } catch (err) {
      if (err && err.status === 409) {
        markSubmitted();
        setMessage(formMessage, err.message);
        showSubmitted();
        return;
      }
      setMessage(
        formMessage,
        (err && err.message) || "Impossible d’enregistrer. Réessaie plus tard."
      );
      resetTurnstileWidget();
      setSubmitIdle();
    }
  });
}

// =============================================================================
// PANNEAU ADMINISTRATEUR (AUTHENTIFICATION SUPABASE + VÉRIFICATION REGISTRE_ADMINS)
// =============================================================================
const adminPanel = $("admin");
const adminMessage = $("admin-message");
const loginArea = $("login-area");
const loginForm = $("login-form");
const loginBtn = $("login-btn");
const dashboard = $("dashboard");
const refreshBtn = $("refresh-btn");
const exportBtn = $("export-btn");
const logoutBtn = $("logout-btn");

function setLoginIdle() {
  if (!loginBtn) return;
  loginBtn.disabled = false;
  setButtonLabelWithArrow(loginBtn, "Ouvrir le registre", "↗");
}

function clearAdminViewData() {
  currentRegistrations = [];
  const totalEl = $("total-count");
  if (totalEl) totalEl.textContent = "0 personne recensée";
  const tbody = $("people-list");
  if (tbody) tbody.replaceChildren();
}

function showLoginView() {
  clearAdminViewData();
  if (dashboard) dashboard.classList.add("hidden");
  if (loginArea) loginArea.classList.remove("hidden");
}

function showDashboardView() {
  if (loginArea) loginArea.classList.add("hidden");
  if (dashboard) dashboard.classList.remove("hidden");
}

async function verifyAdminMembership(userId) {
  if (!db || !userId) return false;
  const { data, error } = await db
    .from("registre_admins")
    .select("user_id")
    .eq("user_id", userId)
    .maybeSingle();

  if (error || !data || data.user_id !== userId) {
    return false;
  }
  return true;
}

async function openAdminPanel() {
  if (!adminPanel) return;
  adminPanel.classList.remove("hidden");
  setMessage(adminMessage, "");

  if (!(await ensureConfigured(adminMessage))) return;

  try {
    const { data, error } = await db.auth.getSession();
    const user = data && data.session ? data.session.user : null;
    if (!error && user) {
      const isAdmin = await verifyAdminMembership(user.id);
      if (isAdmin) {
        showDashboardView();
        await loadRegistrations();
        return;
      }
      await db.auth.signOut();
      showLoginView();
      setMessage(
        adminMessage,
        "Accès refusé : ce compte n’est pas autorisé comme administrateur."
      );
      return;
    }
  } catch {
    showLoginView();
  }
  showLoginView();
  const emailInput = $("admin-email");
  if (emailInput) emailInput.focus();
}

function closeAdminPanel() {
  if (!adminPanel) return;
  adminPanel.classList.add("hidden");
  if (window.location.hash === "#admin" && window.history && window.history.replaceState) {
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  }
}

async function loadRegistrations() {
  if (!(await ensureConfigured(adminMessage))) return;
  if (refreshBtn) refreshBtn.disabled = true;
  setMessage(adminMessage, "");

  try {
    const { data, error } = await db
      .from("scholarship_registrations")
      .select("nom, prenoms, created_at")
      .order("created_at", { ascending: true });

    if (error) {
      setMessage(
        adminMessage,
        "Impossible de charger le registre. Vérifie que ce compte est autorisé."
      );
      return;
    }

    const rows = Array.isArray(data) ? data : [];
    currentRegistrations = rows;

    const count = rows.length;
    $("total-count").textContent = `${count} personne${count > 1 ? "s" : ""} recensée${count > 1 ? "s" : ""}`;

    const tbody = $("people-list");
    tbody.replaceChildren();

    if (count === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 4;
      td.className = "empty-row";
      td.textContent = "Aucune inscription enregistrée pour le moment.";
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    rows.forEach((person, index) => {
      const tr = document.createElement("tr");
      const values = [
        String(index + 1),
        String(person.nom || ""),
        String(person.prenoms || ""),
        formatRegistrationDateTime(person.created_at),
      ];
      values.forEach((value) => {
        const td = document.createElement("td");
        td.textContent = value;
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
  } catch {
    setMessage(adminMessage, "Erreur réseau lors du chargement du registre.");
  } finally {
    if (refreshBtn) refreshBtn.disabled = false;
  }
}

const adminLink = $("admin-link");
if (adminLink) {
  adminLink.addEventListener("click", (e) => {
    e.preventDefault();
    if (window.history && window.history.replaceState) {
      window.history.replaceState(null, "", "#admin");
    }
    openAdminPanel();
  });
}

const closeBtn = $("close-admin");
if (closeBtn) closeBtn.addEventListener("click", closeAdminPanel);

if (adminPanel) {
  adminPanel.addEventListener("click", (e) => {
    if (e.target === adminPanel) closeAdminPanel();
  });
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && adminPanel && !adminPanel.classList.contains("hidden")) {
    closeAdminPanel();
  }
});

window.addEventListener("hashchange", () => {
  if (window.location.hash === "#admin") openAdminPanel();
});

if (window.location.hash === "#admin") {
  openAdminPanel();
}

if (loginForm) {
  loginForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    setMessage(adminMessage, "");
    if (!(await ensureConfigured(adminMessage))) return;

    const email = $("admin-email").value.trim();
    const password = $("admin-password").value;

    if (!email || !password) {
      setMessage(adminMessage, "Entre ton adresse e-mail et ton mot de passe.");
      return;
    }

    loginBtn.disabled = true;
    loginBtn.textContent = "Vérification…";

    try {
      const { data, error } = await db.auth.signInWithPassword({ email, password });
      if (error || !data || !data.user) {
        setMessage(adminMessage, "Connexion refusée. Vérifie tes identifiants.");
        return;
      }

      const isAdmin = await verifyAdminMembership(data.user.id);
      if (!isAdmin) {
        await db.auth.signOut();
        showLoginView();
        setMessage(
          adminMessage,
          "Accès refusé : ce compte n’est pas autorisé comme administrateur."
        );
        return;
      }

      $("admin-password").value = "";
      showDashboardView();
      await loadRegistrations();
    } catch {
      setMessage(adminMessage, "Connexion impossible. Vérifie ta connexion et réessaie.");
    } finally {
      setLoginIdle();
    }
  });
}

if (refreshBtn) {
  refreshBtn.addEventListener("click", loadRegistrations);
}

if (logoutBtn) {
  logoutBtn.addEventListener("click", async () => {
    try {
      if (db) await db.auth.signOut();
    } catch {
      // On nettoie toujours la vue locale même en cas d'erreur réseau
    }
    showLoginView();
    const pwd = $("admin-password");
    if (pwd) pwd.value = "";
    setMessage(adminMessage, "Déconnecté.", false);
  });
}

// =============================================================================
// EXPORT PDF (MISE EN PAGE DYNAMIQUE, EN-TÊTE RÉPÉTÉ, PAGINATION)
// =============================================================================
function exportRegistrationsPdf() {
  const people = currentRegistrations;
  if (!people.length) {
    setMessage(adminMessage, "La liste est vide : rien à exporter.");
    return;
  }
  if (!window.jspdf || typeof window.jspdf.jsPDF !== "function") {
    setMessage(
      adminMessage,
      "Le module PDF n’a pas pu être chargé. Vérifie ta connexion Internet."
    );
    return;
  }

  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
  const pageHeight = doc.internal.pageSize.getHeight();
  const pageWidth = doc.internal.pageSize.getWidth();
  const marginX = 14;
  const maxY = pageHeight - 18;
  const exportDate = new Date().toLocaleString("fr-FR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

  function drawHeader(isFirstPage) {
    let y = 18;
    doc.setTextColor(41, 37, 31);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(isFirstPage ? 15 : 11);
    doc.text("RECENSEMENT DES BOURSES D'ETUDES", marginX, y);
    y += isFirstPage ? 7 : 5;

    doc.setFont("helvetica", "normal");
    doc.setFontSize(9.5);
    doc.setTextColor(113, 104, 88);
    if (isFirstPage) {
      doc.text(
        sanitizePdfText(
          `Liste administrative - ${people.length} personne(s) recensee(s) - Export du ${exportDate}`
        ),
        marginX,
        y
      );
      y += 9;
    } else {
      y += 3;
    }

    doc.setTextColor(41, 37, 31);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(9.5);
    doc.text("N°", marginX, y);
    doc.text("NOM", 27, y);
    doc.text("PRENOM(S)", 90, y);
    doc.text("DATE", 164, y);
    y += 2.5;
    doc.setDrawColor(120, 106, 85);
    doc.line(marginX, y, pageWidth - marginX, y);
    return y + 5.5;
  }

  let y = drawHeader(true);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(9.5);

  people.forEach((person, index) => {
    const lastLines = doc.splitTextToSize(sanitizePdfText(person.nom), 58);
    const firstLines = doc.splitTextToSize(sanitizePdfText(person.prenoms), 68);
    const lineCount = Math.max(lastLines.length, firstLines.length, 1);
    const rowHeight = lineCount * 4.8 + 3.2;

    if (y + rowHeight > maxY) {
      doc.addPage();
      y = drawHeader(false);
      doc.setFont("helvetica", "normal");
      doc.setFontSize(9.5);
    }

    doc.setTextColor(41, 37, 31);
    doc.text(String(index + 1), marginX, y);
    doc.text(lastLines, 27, y);
    doc.text(firstLines, 90, y);
    doc.text(formatRegistrationDate(person.created_at), 164, y);

    doc.setDrawColor(215, 206, 190);
    doc.line(marginX, y + rowHeight - 2.6, pageWidth - marginX, y + rowHeight - 2.6);
    y += rowHeight;
  });

  const totalPages = doc.getNumberOfPages();
  for (let p = 1; p <= totalPages; p += 1) {
    doc.setPage(p);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    doc.setTextColor(120, 110, 96);
    doc.text(
      `Page ${p} / ${totalPages}`,
      pageWidth - marginX,
      pageHeight - 9,
      { align: "right" }
    );
  }

  doc.save("recensement_bourses.pdf");
  setMessage(adminMessage, "Export PDF généré.", false);
}

if (exportBtn) {
  exportBtn.addEventListener("click", exportRegistrationsPdf);
}
