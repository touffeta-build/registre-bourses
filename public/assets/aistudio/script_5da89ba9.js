/*
  CONFIGURATION : remplace les deux valeurs ci-dessous par celles de ton projet Supabase.
  Ne mets JAMAIS la clé "service_role" dans ce fichier. Utilise uniquement la clé anon/publishable.
*/
const SUPABASE_URL = "COLLE_ICI_URL_SUPABASE";
const SUPABASE_ANON_KEY = "COLLE_ICI_CLE_ANON_SUPABASE";

const configured = !SUPABASE_URL.startsWith("COLLE_ICI") && !SUPABASE_ANON_KEY.startsWith("COLLE_ICI");
const db = configured ? window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY) : null;
const DEVICE_KEY = "registre_bourses_device_id_v1";
const SUBMITTED_KEY = "registre_bourses_submitted_v1";

const $ = (id) => document.getElementById(id);
const form = $("register-form");
const submitBtn = $("submit-btn");
const formMessage = $("form-message");

function message(el, text, isError = true) {
  el.textContent = text;
  el.style.color = isError ? "#8b3e31" : "#365b3c";
}
function getDeviceId() {
  let id = localStorage.getItem(DEVICE_KEY);
  if (!id) {
    id = (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);
    localStorage.setItem(DEVICE_KEY, id);
  }
  return id;
}
function ready() {
  if (!configured) {
    message(formMessage, "Le site doit encore être relié à sa base de données. Consulte le guide INSTALLATION.");
    submitBtn.disabled = true;
    return false;
  }
  return true;
}
function showSubmitted() {
  $("public-view").classList.add("hidden");
  $("success-view").classList.remove("hidden");
}
if (localStorage.getItem(SUBMITTED_KEY) === "yes") showSubmitted();

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!ready()) return;
  if (localStorage.getItem(SUBMITTED_KEY) === "yes") {
    message(formMessage, "Une inscription a déjà été faite depuis cet appareil.");
    return;
  }
  const lastName = $("last-name").value.trim().replace(/\s+/g, " ");
  const firstNames = $("first-names").value.trim().replace(/\s+/g, " ");
  if (lastName.length < 2 || firstNames.length < 2) {
    message(formMessage, "Vérifie le nom et le ou les prénoms saisis.");
    return;
  }
  submitBtn.disabled = true;
  submitBtn.textContent = "Enregistrement…";
  try {
    const { error } = await db.from("scholarship_registrations").insert({
      last_name: lastName,
      first_names: firstNames,
      device_id: getDeviceId()
    });
    if (error) {
      if (error.code === "23505") throw new Error("Une inscription existe déjà depuis cet appareil.");
      throw error;
    }
    localStorage.setItem(SUBMITTED_KEY, "yes");
    showSubmitted();
  } catch (err) {
    message(formMessage, err.message || "Impossible d’enregistrer. Réessaie plus tard.");
    submitBtn.disabled = false;
    submitBtn.innerHTML = 'Inscrire mon nom <span>↗</span>';
  }
});

$("admin-link").addEventListener("click", (e) => {
  e.preventDefault();
  $("admin").classList.remove("hidden");
  $("admin-message").textContent = "";
});
$("close-admin").addEventListener("click", () => $("admin").classList.add("hidden"));

$("login-btn").addEventListener("click", async () => {
  const adminMessage = $("admin-message");
  if (!ready()) return;
  const email = $("admin-email").value.trim();
  const password = $("admin-password").value;
  if (!email || !password) return message(adminMessage, "Entre ton adresse e-mail et ton mot de passe.");
  $("login-btn").disabled = true;
  try {
    const { error } = await db.auth.signInWithPassword({ email, password });
    if (error) throw error;
    $("login-area").classList.add("hidden");
    $("dashboard").classList.remove("hidden");
    await loadRegistrations();
  } catch (err) {
    message(adminMessage, "Connexion refusée. Vérifie tes identifiants.");
  } finally {
    $("login-btn").disabled = false;
  }
});

async function loadRegistrations() {
  const { data, error } = await db.from("scholarship_registrations")
    .select("last_name, first_names, created_at")
    .order("created_at", { ascending: true });
  if (error) {
    message($("admin-message"), "Impossible de charger le registre. Vérifie les droits SQL.");
    return;
  }
  window.currentRegistrations = data || [];
  $("total-count").textContent = `${data.length} personne${data.length > 1 ? "s" : ""} recensée${data.length > 1 ? "s" : ""}`;
  const tbody = $("people-list");
  tbody.replaceChildren();
  data.forEach((person, index) => {
    const tr = document.createElement("tr");
    [String(index + 1), person.last_name, person.first_names,
      new Date(person.created_at).toLocaleDateString("fr-FR")].forEach(value => {
      const td = document.createElement("td");
      td.textContent = value;
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  });
}
$("refresh-btn").addEventListener("click", loadRegistrations);
$("logout-btn").addEventListener("click", async () => {
  await db.auth.signOut();
  $("dashboard").classList.add("hidden");
  $("login-area").classList.remove("hidden");
  $("admin-password").value = "";
});

$("export-btn").addEventListener("click", () => {
  const people = window.currentRegistrations || [];
  if (!window.jspdf || !people.length) {
    message($("admin-message"), people.length ? "Le module PDF n’est pas disponible." : "La liste est vide.");
    return;
  }
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF();
  doc.setFont("helvetica", "bold");
  doc.setFontSize(16);
  doc.text("RECENSEMENT DES BOURSES D’ETUDES", 14, 18);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(10);
  doc.text(`Liste administrative — ${people.length} personne(s)`, 14, 26);
  let y = 38;
  doc.setFont("helvetica", "bold");
  doc.text("N°", 14, y); doc.text("NOM", 27, y); doc.text("PRENOM(S)", 90, y); doc.text("DATE", 165, y);
  y += 7;
  doc.setFont("helvetica", "normal");
  people.forEach((p, i) => {
    if (y > 280) { doc.addPage(); y = 20; }
    doc.text(String(i + 1), 14, y);
    doc.text(doc.splitTextToSize(p.last_name, 55), 27, y);
    doc.text(doc.splitTextToSize(p.first_names, 68), 90, y);
    doc.text(new Date(p.created_at).toLocaleDateString("fr-FR"), 165, y);
    y += 8;
  });
  doc.save("recensement_bourses.pdf");
});
