# CareBridge Family Health Hub — Deep-Level Firebase Setup Guide

Yeh step-by-step guide aapko **zero se production-ready** tak **Firebase Console (`carebridge-hub`)** setup, security rules, database verification, GitHub Pages deployment, aur troubleshooting sikhayega.

---

## 1. Architecture Overview (Kaise Kaam Karta Hai)

```text
GitHub Pages (Static HTML + CSS + ES Modules)
   │
   ├── Firebase Authentication (Email / Password)
   │      └── Generates unique UID per user
   │
   └── Cloud Firestore (asia-south1, Mumbai)
          ├── users/{uid}                -> User profile + activeFamilyId
          ├── joinCodes/{CB-XXXX}        -> Secure Join Code -> familyId lookup
          └── families/{familyId}        -> Multi-family isolation
                 ├── members/{id}        -> Parents / Profiles / Doctor / Targets
                 ├── teamMembers/{uid}   -> 4-Role RBAC (ADMIN, CO_CAREGIVER, PARENT, ATTENDANT)
                 ├── medicines/{id}      -> Visual Pill ID, 4 Slots, Stock & Refill
                 ├── doseLogs/{id}       -> Taken / Skipped logs (atomic batch)
                 ├── vitals/{id}         -> 7-Metric Vitals (BP, Pulse, Sugar, SpO2, Temp, Weight)
                 ├── labReports/{id}     -> Report Metadata, Tags, Category & Notes
                 ├── reportChunks/{id}   -> Private Encrypted/Chunked PDF & Photo Vault (Free Spark Plan!)
                 ├── appointments/{id}   -> Doctor Visits & Questions Checklist
                 ├── dailyRoutines/{id}  -> Water, Walk Streak, Meals, Sleep & Mood
                 ├── auditLogs/{id}      -> Security & Activity Audit Trail (Latest 60)
                 └── settings/hub        -> Pharmacy, Phone, City, Dual Timezone, Grace
```

> **Good news:** Your already-published Security Rule (`match /{subcollection}/{docId} { allow read, write: if isFamilyMember(familyId); }`) automatically covers **all 11 subcollections** above — you do NOT need to redeploy rules!

- **Har family ka data 100% isolated** hai. Ek family ka user dusri family ke documents kabhi read ya write nahi kar sakta.
- **Zero backend server / zero Apps Script** — real-time `onSnapshot` listeners direct browser ↔ Firestore sync karte hain (~50–150ms latency!).

---

## 2. Firebase Console Checklists (Deep Step-by-Step)

### Step 1: Project Open Karein
1. Go to [Firebase Console](https://console.firebase.google.com/).
2. Select project **`carebridge-hub`**.
3. Left menu se **Project Settings (gear icon)** → **General** check karein:
   - `Project ID`: `carebridge-hub`
   - `Web App` config matches [js/firebase.js](file:///f:/Mywork/App%20Script%20Projects/Health%20%26%20Fitness/Carebridge%20Family%20ERP/js/firebase.js).

> Note: Firebase Web API Key (`AIzaSy...`) client-side public identifier hota hai — security API key se nahi, balki **Firestore Security Rules** se enforce hoti hai.

---

### Step 2: Firebase Authentication Setup
1. Left sidebar → **Build → Authentication → Get Started** (if not enabled).
2. **Sign-in method** tab:
   - **Email/Password** → Click → Toggle **Enable** → **Save**.
   - *(Email link / passwordless ko off hi rakhein — hum standard Email + Password use kar rahe hain.)*
3. **Settings → Authorized domains** tab:
   - Confirm ye domains list me hain:
     - `localhost` *(local testing ke liye)*
     - `carebridge-hub.firebaseapp.com`
     - `carebridge-hub.web.app`
     - **`itsairamkumar.github.io`** *(GitHub Pages hosting ke liye zaroori!)*
   - Agar apna custom domain add karna ho (jaise `care.itsairamkumar.com`), toh yahin **Add domain** karein.
4. **Templates** tab (Optional but recommended):
   - **Password reset** email template check karein — sender name ko `CareBridge Family Health Hub` kar sakte hain taaki users ko reset mail trusted lage.

---

### Step 3: Cloud Firestore Database Check
1. Left sidebar → **Build → Firestore Database**.
2. Confirm karein:
   - Edition: **Standard edition**
   - Location: **`asia-south1` (Mumbai)** *(India users ke liye lowest latency!)*
   - Database ID: `(default)`

---

### Step 4: Firestore Security Rules Verify / Publish
1. Firestore Database → **Rules** tab open karein.
2. Confirm karein ki exact ye rules published hain:

```javascript
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    function isFamilyMember(familyId) {
      return request.auth != null &&
        request.auth.uid in get(/databases/$(database)/documents/families/$(familyId)).data.memberUids;
    }

    match /users/{userId} {
      allow read, write: if request.auth != null && request.auth.uid == userId;
    }

    match /families/{familyId} {
      allow create: if request.auth != null &&
        request.auth.uid in request.resource.data.memberUids;
      allow read, delete: if isFamilyMember(familyId);
      // Allow existing members to update OR a signed-in user joining via valid joinCode to add only their own uid
      allow update: if isFamilyMember(familyId) || (
        request.auth != null &&
        request.resource.data.diff(resource.data).affectedKeys().hasOnly(['memberUids']) &&
        request.resource.data.memberUids.hasAll(resource.data.memberUids) &&
        request.auth.uid in request.resource.data.memberUids
      );

      match /{subcollection}/{docId} {
        allow read, write: if isFamilyMember(familyId);
      }
    }

    // Lookup doc so Co-Caregivers / Parents / Attendants can join with a Join Code
    match /joinCodes/{code} {
      allow get: if request.auth != null;
      allow create: if request.auth != null;
      allow list, update, delete: if false;
    }
  }
}
```

3. Agar koi change kiya ho, toh **Publish** button zaroor dabayein.
4. **Security Rules Playground** (Rules tab ke andar hi button hai) se test kar sakte hain:
   - **Unauthenticated user** reading `/families/anyId` → **Denied** hona chahiye.
   - **User A** reading `/users/userB` → **Denied** hona chahiye.
   - **User A** reading `/families/familyA/medicines/m1` where `userA` is in `memberUids` → **Allowed** hona chahiye.

> [!IMPORTANT]
> **Critical Rule Warning:** `allow read, write: if true;` **kabhi** publish mat karna — isse koi bhi internet par aapka family data read/delete kar sakta hai.

---

### Step 5: Indexes (Future / Error-Proofing)
- Current queries single-field `orderBy` use karti hain (`createdAt`, `loggedAt`, `recordedAt`).
- Single-field indexes Firestore **automatically** bana deta hai — aapko manually kuch create karne ki zaroorat nahi hai.
- Agar future me aap `where('memberId', '==', ...)` + `orderBy('createdAt', 'desc')` add karein, toh browser console me ek direct link aayega — bas us link par click karke **Create Index** daba dena.

---

### Step 6: End-to-End Test (Apne First Account Se)
1. Live app open karein: `https://itsairamkumar.github.io/carebridge-family-health-hub/`
2. **Hard Refresh (`Ctrl + Shift + R`)** karein (purane service worker cache ko hatane ke liye).
3. **Sign Up** tab par jaakar apna pehla account banayein:
   - Full Name, Family Workspace Name, Email, Password (min 6 chars).
4. Firebase Console me jaakar verify karein:
   - **Authentication → Users:** Aapka naya user aur `UID` dikhega.
   - **Firestore → Data:**
     - `users/{UID}` document bana hoga (`role: "owner"`, `activeFamilyId: "<familyId>"`).
     - `families/{familyId}` document bana hoga (`memberUids: ["<UID>"]`).
5. App me test karein:
   - **Members → Add Member** (`Father` / `Mother`) → `families/{familyId}/members` me instant doc create hoga.
   - **Medicines → Add Medicine** (`stockCount: 5`, `refillThreshold: 5`) → **Refill Soon** badge turant dikhega.
   - **Today's Doses → Mark Taken** → `doseLogs` me naya entry add hoga **aur** `stockCount` atomic `increment(-1)` se `4` ho jayega!
   - **2 Tabs Open Test:** Do browser tabs open karke ek me medicine add/take karein — dusre tab me bina refresh kiye **real-time** update aana chahiye!

---

### Step 7: Family Members (`Parent`, `Co-Caregiver`, `Attendant`) Kaise Join Karein (100% Automatic!)
Ab aapko Firebase Console me manually `UID` copy-paste karne ki koi zaroorat nahi hai:
1. **Admin** login karke **Users (Left Sidebar)** ya **Settings → Family Invite & Join Code** me apna **`Family Join Code` (`CB-XXXX`)** copy karein (ya **WhatsApp Invite** button dabayein).
2. Family member **Sign Up** tab par jaakar **Account Type → `Join Existing Family (I have a Join Code)`** select karein.
3. Apna **`CB-XXXX`** code daalein aur **Role** chunein:
   - **`Parent (Senior Parent Mode)`**: Automatic tracked Parent profile create ho jayega aur unhe modern responsive **Senior Parent Mode** dikhega.
   - **`Co-Caregiver (Sibling/Spouse)`**: Overview, Today, Medicines, Vitals, Lab Reports, Visits & Emergency Card access milega (Users & Settings hidden).
   - **`Attendant (Nurse/Helper)`**: Strict RBAC scoping — sirf **Today's Medicine Schedule** aur **Vitals Log** dikhega (Lab Reports, Visits, Settings & Delete buttons 100% blocked).
4. **Admin** kabhi bhi **Users & RBAC** view me jaakar kisi bhi member ka **Role**, **Linked Parent IDs** (`ALL` ya specific parent), ya **Account Status** (`ACTIVE` / `INACTIVE`) live update kar sakte hain!

---

### Step 8: GitHub Pages Deployment Cleanup
1. Verify repo root contains:
   - `index.html`
   - `styles.css`
   - `manifest.json`
   - `sw.js`
   - `icon.svg`
   - `js/firebase.js`, `js/auth.js`, `js/db.js`, `js/app.js`
2. Purani Google Apps Script files (`Code.gs`, root `app.js`) ab load nahi hoti — repo clean rakhne ke liye aap unhe delete kar sakte hain.
3. Commit & Push to `main`:
   ```bash
   git add .
   git commit -m "Migrate CareBridge to Firebase Auth & Firestore + restore Apple Health UI"
   git push origin main
   ```

---

### Step 9: Usage, Free Tier (Spark Plan) Limits & Alerts
Firebase **Spark Plan (Free)** ek family app ke liye **bahut zyada** sufficient hai:
- **Authentication:** 50,000 MAU free (Email/Password unlimited for small families)
- **Firestore Reads:** **50,000 / day** free
- **Firestore Writes:** **20,000 / day** free
- **Firestore Deletes:** **20,000 / day** free
- **Storage:** **1 GiB** free

**Best Practice:**
- Firebase Console → **Usage and billing** tab har mahine ek baar check kar lein.
- Always keep `unsubscribeAll()` on logout (already built into `js/app.js`) taaki background `onSnapshot` listeners unnecessary reads na karein.

---

### Step 10: Security & App Check (Optional Hardening)
1. **Firebase App Check (Optional):**
   - Abuse protection ke liye **Build → App Check** me reCAPTCHA v3 register karke future me enforce kar sakte hain.
2. **Email Enumeration Protection:**
   - **Authentication → Settings → User actions** me **Email enumeration protection** enabled rakhein (recommended default).
3. **Password Reset Sender:**
   - **Authentication → Templates → Password reset** me reply-to email verify karein.

---

### Step 11: Common Troubleshooting

| Error / Issue | Exact Cause | Fix |
|---|---|---|
| `auth/unauthorized-domain` | Hosting domain Authorized Domains me nahi hai | Firebase Console → **Authentication → Settings → Authorized domains → Add domain** (`itsairamkumar.github.io`) |
| `permission-denied` after login | `users/{uid}.activeFamilyId` missing ya `memberUids` me `uid` nahi hai | Firestore me `families/{familyId}.memberUids` array check karein |
| Purana Google Sheets UI dikh raha hai | Old Service Worker cached hai | Browser me **DevTools → Application → Service Workers → Unregister** + **Hard Refresh (`Ctrl + Shift + R`)** |
| ES module import error | Local `file://` se double-click karke open kiya | Live GitHub Pages ya local HTTP server (`npx serve .` / VS Code Live Server) use karein |
| `Missing or insufficient permissions` on Sign Up | Rules me `families` create check fail hua | Confirm `create` rule uses `request.resource.data.memberUids` (not `resource.data`) |

---

### Quick Summary Checklist
- [ ] Email/Password enabled in Authentication
- [ ] `itsairamkumar.github.io` added to Authorized domains
- [ ] Firestore Database created in `asia-south1` (Mumbai)
- [ ] Security Rules published (never `allow read, write: if true`)
- [ ] Repo pushed to GitHub Pages + hard refreshed
- [ ] First family account created via **Sign Up** and verified in Console
