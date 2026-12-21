# CareBridge Family Health Hub

A private, multi-family medicine, refill, vitals, and health records organizer built for adult children living away from their parents made by Sairam, and an installable **Progressive Web App (PWA)**.

**Live App:** [https://itsairamkumar.github.io/carebridge-family-health-hub/](https://itsairamkumar.github.io/carebridge-family-health-hub/)

---

## Key Features

- **Dual Mode UX:** Full **Caregiver Hub** (9 views) + simplified, high-contrast **Senior Parent Mode** (`I'm Okay Today` check-in, large visual pill cards, 1-tap call buttons).
- **Multi-Family Isolation (Database-Per-Family):** Creating a new family via **Sign Up** (with 6-digit email OTP) automatically provisions a dedicated Google Sheet and private Drive vault, shares editor access with the family admin's Gmail, and generates a unique **Family Join Code** (`CB-XXXX`).
- **Role-Based Access Control (RBAC):** Server- and client-enforced roles: `ADMIN`, `CO_CAREGIVER`, `PARENT`, and `ATTENDANT` (attendants have zero access to private lab reports or doctor notes).
- **Visual Pill Identification:** Color swatch, shape (`round`, `oval`, `capsule`, `strip`, `syrup`, `dropper`), meal timing, and offline-safe inline SVG fallback artwork.
- **Daily Routine & Wellness:** 8-glass water tracker, walk/yoga minutes with streak counter, simple meal check-ins, sleep/mood logs, and auto-detected live weather via **Open-Meteo** (GPS + IP fallback, zero API key).
- **Refills, Charts & Printouts:** Atomic stock auto-deduction, 1-click WhatsApp pharmacy refill order, Travel Pill-Box Packer, pure-SVG BP/sugar trend charts against user-entered targets, Dual Timezone Smart Clock, and A4 Emergency Health Card / 30-Day Doctor Summary printouts.
- **Performance & PWA:** Local-first SWR caching, cold-start warm-up ping, 5-minute Apps Script `CacheService` hot cache with `syncVersion` invalidation, optimistic UI with offline retry queue, and standalone mobile/desktop install support.

---

## Demo Accounts

| Role | Username | PIN | Access Summary |
|---|---|---|---|
| **Family Admin** | `admin` | `1234` | Full access (all 9 views, settings, backups, users) |
| **Parent Mode** | `parent` | `4444` | Simplified Senior Parent Mode |
| **Co-Caregiver** | `sibling` | `2222` | Schedule, restock, vitals, upload reports, visits |
| **Attendant** | `nurse` | `3333` | Today's schedule & vitals only (no private reports) |

---

## Quick Knowledge Base

### How a New Family Gets Started
1. Open the [live app](https://itsairamkumar.github.io/carebridge-family-health-hub/) and switch to the **Sign Up** tab.
2. Select **Create New Private Family (I am Admin)**, enter your Family Name, details, and email.
3. Verify the **6-digit OTP** sent to your email. Your dedicated Google Sheet, private Drive vault, and **Family Join Code** (`CB-XXXX`) are created automatically.
4. Share the Join Code with parents, siblings, or a home attendant so they can select **Join Existing Family** during Sign Up.
5. Joining as **Parent** automatically creates a matching Parent Profile visible in **Settings -> Parent Profiles**.

### Security Notes
- PINs are stored as **salted SHA-256 hashes** (`salt:hash`) — never plaintext.
- Repeated failed logins lock the username for **15 minutes** after **5 attempts**.
- Changing a user's role, status, scope, or PIN immediately revokes their existing active sessions.
- Drive lab reports stay owner private and are fetched via authenticated server responses (never public links).

## Disclaimer

CareBridge is strictly a personal organizer, logbook, and reminder tool. It does not provide medical diagnoses, prescribe treatments, or replace professional medical advice.

---

Made by [Sairam](https://itsairamkumar.com)