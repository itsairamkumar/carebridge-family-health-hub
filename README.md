# CareBridge Family Health Hub

A private, real-time, multi-family medicine, refill, vitals, and health records organizer built for adult children living away from their parents, made by [Sairam](https://itsairamkumar.com) as an installable **Progressive Web App (PWA)**.

**Live App:** [https://itsairamkumar.github.io/carebridge-family-health-hub/](https://itsairamkumar.github.io/carebridge-family-health-hub/)

---

## Key Features

- **Dual Mode UX:** Full **Caregiver Hub** (9 views) + modern, responsive **Senior Parent Mode** (`I'm Okay Today` check-in, 2-column wellness bento grid, visual pill cards, quick BP/sugar entry, read-only saved reports, and 1-tap emergency call strip).
- **Multi-Family Isolation (Firebase Auth + Cloud Firestore):** Creating a new family via **Sign Up** automatically generates a unique **Family Join Code** (`CB-XXXX`) and isolates all family records strictly inside `families/{familyId}` using published Firestore Security Rules.
- **Strict 4-Role RBAC:** Real-time enforced roles - `ADMIN`, `CO_CAREGIVER`, `PARENT`, and `ATTENDANT` (Attendants have zero access to private lab reports, doctor visits, or Admin settings; live role/status edits take effect immediately).
- **Visual Pill Identification:** Color swatch, shape (`round`, `oval`, `capsule`, `strip`, `syrup`, `dropper`), meal timing, 4 daily slots (`Morning`, `Afternoon`, `Evening`, `Night`), and offline-safe inline SVG artwork.
- **Private Lab Reports Vault (Free Spark Plan):** Client-side image compression + chunked Firestore storage (`reportChunks`) for PDFs and phone photos (up to ~4.2 MB), plus optional external `https://` links and an in-app Blob preview & download modal.
- **Daily Routine & Wellness:** 8-glass water tracker, walk/yoga minutes with consecutive-day streak counter, meal check-ins, sleep/mood logs, and **instant auto-fetched live weather** via **Open-Meteo** (silent IP geolocation + GPS when granted, zero API key).
- **Refills, Charts & Printouts:** Atomic stock auto-deduction/restoration, 1-click WhatsApp pharmacy refill order, Travel Pill-Box Packer, pure-SVG BP/sugar trend charts with dashed user-target lines, CSV export, Dual-Timezone Smart Clock, BroadcastChannel multi-tab sync, and 3 A4 print templates (Emergency Health Card, 30-Day Doctor Summary, Travel Checklist).
- **SEO & PWA Ready:** Complete Open Graph, Twitter Card, canonical URL, `schema.org/WebApplication` JSON-LD, `robots.txt`, `sitemap.xml`, and installable offline app-shell (`sw.js`).

---

## Live Demo Accounts (`CB-DEMO`)

Click any **1-Click Live Demo** chip on the login screen to explore all 4 roles instantly, or sign in manually after provisioning:

| Role | Email (User ID) | Username | Password | Access Summary |
|---|---|---|---|---|
| **Family Admin** | `demo.admin@carebridge.app` | `admin.ananya` | `Demo@1234` | Full 9 views, RBAC, Audit Logs, Settings & Backups |
| **Parent Mode** | `demo.parent@carebridge.app` | `parents.mehta` | `Demo@1234` | Senior Parent Mode (meds, routine, quick vitals, own reports) |
| **Co-Caregiver** | `demo.sibling@carebridge.app` | `rohan.sibling` | `Demo@1234` | 7 caregiver views (no Users/RBAC or Settings/deletes) |
| **Attendant** | `demo.nurse@carebridge.app` | `nurse.kavita` | `Demo@1234` | Today's schedule & vitals only (private reports/visits blocked) |

> **Note:** `CB-DEMO` is a public showcase sandbox. Never store real personal medical reports or private family phone numbers in the demo hub - use **Sign Up → Create New Private Family** for your own isolated family workspace.

---

## Quick Knowledge Base

### How a New Family Gets Started
1. Open the [live app](https://itsairamkumar.github.io/carebridge-family-health-hub/) and switch to the **Sign Up** tab.
2. Select **Create New Private Family (I am Admin)**, enter your Family Name, Full Name, Email, and Password (min 6 chars).
3. Your isolated family hub and **Family Join Code** (`CB-XXXX`) are created immediately.
4. Share the Join Code (or use **WhatsApp Invite**) with parents, siblings, or a home attendant so they can select **Join Existing Family** during Sign Up.
5. Joining as **Parent** automatically creates and links their tracked Parent Profile.

## Disclaimer

CareBridge is strictly a personal organizer, logbook, and reminder tool. It does not provide medical diagnoses, prescribe treatments, or replace professional medical advice.

---

Made by [Sairam](https://itsairamkumar.com)
