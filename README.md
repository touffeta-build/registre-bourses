# Registre des bourses — Recensement

Application web statique (style document administratif sur papier ancien et écriture manuscrite) permettant aux étudiants n'ayant pas reçu leur bourse d'études de se recenser, avec :

- **Frontend statique** hébergeable directement sur **GitHub Pages** (`main` / `/ (root)`).
- **Base de données & authentification** assurées par **Supabase** (PostgreSQL + Auth + Row Level Security).
- **Protection anti-robot côté serveur** via une **Supabase Edge Function** (`register-student`) vérifiant **Cloudflare Turnstile** et appliquant une limitation de débit (rate limiting) par empreinte IP hachée.
- **Espace administrateur** réservé aux comptes explicitement inscrits dans `public.registre_admins`, en lecture seule, avec compteur total et **export PDF** (pagination et en-tête répété).

## Structure du projet

```text
.
├── index.html                                    # Page principale + modale administrateur
├── style.css                                     # Thème papier ancien, responsive mobile/bureau
├── script.js                                     # Logique client, Auth admin, Turnstile, export PDF
├── schema.sql                                    # Schéma PostgreSQL durci, RLS, triggers, REVOKE/GRANT
├── supabase/
│   └── functions/
│       └── register-student/
│           ├── index.ts                          # Edge Function anti-robot + rate limiting + insertion
│           └── .env.example                      # Modèle des secrets serveur (sans valeurs réelles)
├── INSTALLATION.txt                              # Guide pas à pas en texte brut
├── .gitignore                                    # Exclusion des secrets et artefacts temporaires
└── README.md                                     # Ce document
```

## Sécurité mise en place

- **Aucune clé secrète côté frontend** : `script.js` n'utilise que l'URL Supabase, la clé publique `anon / publishable` et la clé de site publique Cloudflare Turnstile. La clé `service_role` et `TURNSTILE_SECRET_KEY` restent exclusivement dans les secrets serveur Supabase.
- **Moindre privilège SQL (`schema.sql`)** :
  - `REVOKE ALL` puis droits minimaux explicites.
  - Aucune lecture publique des inscriptions.
  - Aucun droit `INSERT`, `UPDATE`, `DELETE` ni `TRUNCATE` accordé aux rôles `anon` et `authenticated`.
  - Fonction `public.is_registre_admin()` en `SECURITY DEFINER` avec `search_path = ''`.
  - Contraintes strictes sur `last_name`, `first_names` et `device_id` (UUID v4 unique) + trigger de normalisation forçant `id` et `created_at` côté base.
- **Vérification administrateur double** : les politiques RLS restreignent la lecture aux seuls `registre_admins`, et le frontend vérifie explicitement l'appartenance du compte à `registre_admins` après connexion (déconnexion automatique si non autorisé).
- **Anti-robot côté serveur** : la Edge Function `register-student` vérifie le champ piège (*honeypot*), la validité des champs, le jeton Cloudflare Turnstile via l'API officielle `siteverify`, le nom d'hôte attendu (si configuré) et la fréquence des tentatives par empreinte SHA-256 de l'adresse IP.
- **Aucune injection HTML** : le rendu de la liste administrative utilise exclusivement `textContent` et `createElement`.
- **Content Security Policy (CSP)** restrictive et versions CDN épinglées dans `index.html`.
- **Aucune fonction de modification ou de suppression** dans l'interface administrateur.

## Déploiement pas à pas

1. **Base de données Supabase** : créer un projet, ouvrir *SQL Editor*, exécuter tout le contenu de `schema.sql`.
2. **Compte administrateur** : créer un utilisateur dans *Authentication > Users* (désactiver les inscriptions publiques *Allow new users to sign up*), copier son `User UID`, puis exécuter :
   ```sql
   insert into public.registre_admins (user_id)
   values ('COLLE_ICI_LE_USER_UID')
   on conflict (user_id) do nothing;
   ```
3. **Cloudflare Turnstile** : créer un widget pour votre domaine `*.github.io` et récupérer la clé de site (publique) et la clé secrète (privée).
4. **Edge Function `register-student`** :
   ```bash
   supabase login
   supabase link --project-ref <ID_PROJET_SUPABASE>
   supabase secrets set TURNSTILE_SECRET_KEY="<CLE_SECRETE>"
   supabase secrets set ALLOWED_ORIGIN="https://<compte>.github.io"
   supabase secrets set ALLOWED_TURNSTILE_HOSTNAMES="<compte>.github.io"
   supabase secrets set IP_HASH_SALT="<longue_chaine_aleatoire>"
   supabase functions deploy register-student --no-verify-jwt
   ```
5. **Configuration frontend** : renseigner `SUPABASE_URL`, `SUPABASE_ANON_KEY` et `TURNSTILE_SITE_KEY` en haut de `script.js`.
6. **GitHub Pages** :
   - Pousser le dépôt sur GitHub (ex. `registre-bourses`).
   - Ouvrir **Settings → Pages → Build and deployment**.
   - Sélectionner **Source : Deploy from a branch**, branche **`main`**, dossier **`/ (root)`**, puis enregistrer.
   - Le site est publié à `https://<compte>.github.io/registre-bourses/`.

## Vérification d'intégrité CDN (recommandé)

Les scripts CDN dans `index.html` utilisent des versions exactes (`@supabase/supabase-js@2.49.4` et `jspdf@2.5.2`). Avant une diffusion critique, vous pouvez ajouter les attributs `integrity="sha384-..."` après avoir calculé les empreintes sur une machine connectée :

```bash
curl -sL https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.49.4/dist/umd/supabase.min.js | openssl dgst -sha384 -binary | openssl base64 -A
curl -sL https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.2/jspdf.umd.min.js | openssl dgst -sha384 -binary | openssl base64 -A
```

## Limites connues

- Le blocage par appareil repose sur un identifiant UUID v4 stocké dans `localStorage` et doublé d'un cookie navigateur, avec contrainte `UNIQUE` en base. Cela bloque les doubles inscriptions ordinaires mais ne remplace pas une vérification d'identité officielle (un utilisateur peut changer d'appareil ou effacer son navigateur).
- En navigation privée stricte ou si `localStorage` est bloqué, un repli en mémoire évite le plantage de la page mais ne persiste plus après fermeture de l'onglet.
- Penser à informer les étudiants de l'organisme responsable du recensement, de la finalité et de la durée de conservation des données.
