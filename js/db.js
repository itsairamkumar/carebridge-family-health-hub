/**
 * ============================================================================
 * CareBridge Family Health Hub — Cloud Firestore Data & RBAC Layer (js/db.js)
 * ============================================================================
 * Real-time multi-family isolated listeners, RBAC permission & parent scoping,
 * atomic stock deduction/restoration, neutral user-target vital flags,
 * chunked private report file storage (works on Free Spark Plan without Blaze!),
 * Audit Logs, and 1-click Demo Family Data Seeder.
 *
 * NOTE: Strictly a personal organizer & reminder tracker. Does not provide
 * medical diagnoses, treatment recommendations, or automated clinical claims.
 */

import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  increment,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch
} from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js';
import { db } from './firebase.js';
import { normalizeRole } from './auth.js';

export const SLOT_ORDER = ['Morning', 'Afternoon', 'Evening', 'Night'];
const REPORT_CHUNK_CHARS = 650000; // ~650 KB per chunk doc (< 1 MiB Firestore doc limit)

/* ==========================================================================
   SANITIZATION & RBAC HELPERS
   ========================================================================== */
export function escapeHtml(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function safeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  return /^https?:\/\//i.test(s) ? s : '';
}

export function assertRole(actor, allowedRoles) {
  const role = normalizeRole(actor && actor.role);
  if (!actor || !allowedRoles.includes(role)) {
    throw new Error('Unauthorized or insufficient permissions for your role.');
  }
}

export function canAccessParent(actor, parentId) {
  if (!actor) return false;
  const role = normalizeRole(actor.role);
  if (role === 'ADMIN') return true;
  const linked = String(actor.linkedParentIds || 'ALL').trim();
  if (!linked || linked.toUpperCase() === 'ALL') return true;
  const allowed = linked.split(',').map((s) => s.trim()).filter(Boolean);
  return allowed.includes(String(parentId || '').trim());
}

function famCol(familyId, sub) {
  if (!familyId) throw new Error('Missing active familyId.');
  return collection(db, 'families', familyId, sub);
}

function cleanNum(val) {
  if (val === '' || val === null || val === undefined) return '';
  const n = Number(val);
  return Number.isFinite(n) ? n : '';
}

function normalizeSlotName(s) {
  const low = String(s || '').trim().toLowerCase();
  if (low === 'morning') return 'Morning';
  if (low === 'afternoon') return 'Afternoon';
  if (low === 'evening') return 'Evening';
  if (low === 'night') return 'Night';
  return 'Morning';
}

export async function writeAudit(familyId, actor, action, details) {
  if (!familyId) return;
  try {
    await addDoc(famCol(familyId, 'auditLogs'), {
      Timestamp: new Date().toISOString(),
      Username: (actor && (actor.username || actor.email)) || 'system',
      Role: normalizeRole(actor && actor.role),
      Action: action,
      Details: String(details || '').slice(0, 300),
      createdAt: serverTimestamp()
    });
  } catch { /* non-fatal */ }
}

/* ==========================================================================
   RECORD NORMALIZERS (BACKWARD-COMPATIBLE WITH EXISTING FIRESTORE DOCS)
   ========================================================================== */
export function normalizeParent(id, d = {}) {
  return {
    ParentID: id,
    FullName: d.FullName || d.name || 'Parent',
    RelationLabel: d.RelationLabel || d.relation || 'Parent',
    Age: d.Age !== undefined && d.Age !== '' ? d.Age : (d.age || ''),
    Gender: d.Gender || d.gender || '',
    BloodGroup: d.BloodGroup || d.bloodGroup || '',
    Allergies: d.Allergies || d.allergies || '',
    ConditionsNote: d.ConditionsNote || d.conditionsNote || '',
    PrimaryDoctorName: d.PrimaryDoctorName || d.doctorName || '',
    PrimaryDoctorPhone: d.PrimaryDoctorPhone || d.doctorPhone || '',
    HospitalName: d.HospitalName || d.hospitalName || '',
    EmergencyNote: d.EmergencyNote || d.emergencyNote || '',
    BPTargetSysMax: d.BPTargetSysMax !== undefined ? d.BPTargetSysMax : (d.bpSysMax ?? ''),
    BPTargetDiaMax: d.BPTargetDiaMax !== undefined ? d.BPTargetDiaMax : (d.bpDiaMax ?? ''),
    FastingSugarMax: d.FastingSugarMax !== undefined ? d.FastingSugarMax : (d.fastingSugarMax ?? ''),
    PostMealSugarMax: d.PostMealSugarMax !== undefined ? d.PostMealSugarMax : (d.postMealSugarMax ?? ''),
    LastCheckInAt: d.LastCheckInAt || d.lastCheckInAt || '',
    Status: String(d.Status || 'ACTIVE').toUpperCase(),
    MemberRole: String(d.MemberRole || 'PARENT').toUpperCase()
  };
}

export function normalizeMedicine(id, d = {}) {
  const rawSlots = Array.isArray(d.slots) && d.slots.length
    ? d.slots
    : (d.SlotsJSON ? (() => { try { return JSON.parse(d.SlotsJSON); } catch { return [d.timing || 'Morning']; } })() : [d.timing || 'Morning']);
  const slots = Array.from(new Set(rawSlots.map(normalizeSlotName)));
  const stockQty = Math.max(0, Number(d.StockQty !== undefined ? d.StockQty : (d.stockCount ?? 0)));
  const dosesPerDay = Math.max(1, Number(d.DosesPerDay || d.dosesPerDay || slots.length || 1));
  const alertDays = Math.max(1, Number(d.RefillAlertDays !== undefined ? d.RefillAlertDays : (d.refillThreshold ?? 5)));
  const daysRemaining = dosesPerDay > 0 ? Math.floor(stockQty / dosesPerDay) : 999;
  let refillStatus = 'OK';
  if (stockQty <= 0) refillStatus = 'OUT_OF_STOCK';
  else if (daysRemaining <= alertDays) refillStatus = 'REFILL_SOON';

  return {
    MedicineID: id,
    ParentID: d.ParentID || d.memberId || '',
    MedicineName: d.MedicineName || d.name || 'Medicine',
    GenericComposition: d.GenericComposition || d.genericComposition || '',
    DosageLabel: d.DosageLabel || d.dosage || '1 tablet',
    PurposeTag: d.PurposeTag || d.purposeTag || '',
    MealTiming: d.MealTiming || d.mealTiming || 'After Food',
    slots,
    PillColorName: d.PillColorName || d.pillColorName || 'Sky Blue',
    PillColorHex: /^#[0-9A-Fa-f]{6}$/.test(String(d.PillColorHex || d.pillColorHex || '')) ? (d.PillColorHex || d.pillColorHex) : '#60A5FA',
    PillShape: String(d.PillShape || d.pillShape || 'round').toLowerCase(),
    ImageURL: safeUrl(d.ImageURL || d.imageUrl || ''),
    StockQty: stockQty,
    StockUnit: d.StockUnit || d.stockUnit || 'Tablets',
    DosesPerDay: dosesPerDay,
    RefillAlertDays: alertDays,
    PrescribedBy: d.PrescribedBy || d.prescribedBy || '',
    Instructions: d.Instructions || d.instructions || '',
    Status: String(d.Status || (d.active === false ? 'INACTIVE' : 'ACTIVE')).toUpperCase(),
    daysRemaining,
    refillStatus
  };
}

export function normalizeDoseLog(id, d = {}) {
  const rawStatus = String(d.Status || d.status || 'TAKEN').toUpperCase();
  const status = rawStatus === 'MISSED' || rawStatus === 'SKIPPED' ? 'SKIPPED' : (rawStatus === 'PENDING' ? 'PENDING' : 'TAKEN');
  return {
    LogID: id,
    Date: d.Date || d.date || '',
    ParentID: d.ParentID || d.memberId || '',
    MedicineID: d.MedicineID || d.medicineId || '',
    MedicineName: d.MedicineName || '',
    Slot: normalizeSlotName(d.Slot || d.slot || 'Morning'),
    Status: status,
    ActionTime: d.ActionTime || '',
    MarkedBy: d.MarkedBy || d.loggedByUid || ''
  };
}

export function normalizeVital(id, d = {}) {
  let sys = d.SystolicBP !== undefined ? d.SystolicBP : '';
  let dia = d.DiastolicBP !== undefined ? d.DiastolicBP : '';
  let sugar = d.BloodSugar !== undefined ? d.BloodSugar : '';
  let spo2 = d.SpO2 !== undefined ? d.SpO2 : '';
  let temp = d.TempF !== undefined ? d.TempF : '';

  // Support legacy single-field { type, value } vitals seamlessly
  if (d.type === 'BP' && d.value && !sys) {
    const parts = String(d.value).split('/');
    sys = cleanNum(parts[0]);
    dia = cleanNum(parts[1]);
  } else if (d.type === 'Sugar' && d.value && !sugar) {
    sugar = cleanNum(String(d.value).replace(/[^\d.]/g, ''));
  } else if (d.type === 'SpO2' && d.value && !spo2) {
    spo2 = cleanNum(String(d.value).replace(/[^\d.]/g, ''));
  } else if (d.type === 'Temp' && d.value && !temp) {
    temp = cleanNum(String(d.value).replace(/[^\d.]/g, ''));
  }

  let dateStr = d.Date || '';
  let tsIso = d.Timestamp || '';
  if (!dateStr && d.recordedAt && typeof d.recordedAt.toDate === 'function') {
    const dt = d.recordedAt.toDate();
    dateStr = dt.toISOString().slice(0, 10);
    tsIso = dt.toISOString();
  }
  if (!dateStr) dateStr = new Date().toISOString().slice(0, 10);

  return {
    VitalID: id,
    Date: dateStr,
    Timestamp: tsIso || `${dateStr}T08:00:00.000Z`,
    ParentID: d.ParentID || d.memberId || '',
    SystolicBP: cleanNum(sys),
    DiastolicBP: cleanNum(dia),
    PulseBPM: cleanNum(d.PulseBPM !== undefined ? d.PulseBPM : d.pulse),
    BloodSugar: cleanNum(sugar),
    SugarType: d.SugarType || d.sugarType || (sugar ? 'Fasting' : ''),
    SpO2: cleanNum(spo2),
    TempF: cleanNum(temp),
    WeightKg: cleanNum(d.WeightKg !== undefined ? d.WeightKg : d.weight),
    CustomFlag: d.CustomFlag || d.customFlag || 'NO_TARGET',
    Notes: d.Notes || d.notes || '',
    LoggedBy: d.LoggedBy || ''
  };
}

export function normalizeReport(id, d = {}) {
  const tags = Array.isArray(d.tags)
    ? d.tags
    : (typeof d.Tags === 'string' && d.Tags ? d.Tags.split(',').map((t) => t.trim()).filter(Boolean) : []);
  return {
    ReportID: id,
    Date: d.Date || d.reportDate || '',
    ParentID: d.ParentID || d.memberId || '',
    Title: d.Title || d.title || 'Report',
    Category: d.Category || d.category || 'Blood Test',
    LabOrDoctorName: d.LabOrDoctorName || d.labName || '',
    SummaryNotes: d.SummaryNotes || d.notes || '',
    DriveFileID: d.DriveFileID || (d.ChunkCount > 0 ? 'FIRESTORE_VAULT' : (d.fileUrl || d.ExternalURL ? 'EXTERNAL_URL' : 'DEMO_SAMPLE')),
    ExternalURL: safeUrl(d.ExternalURL || d.fileUrl || ''),
    MimeType: d.MimeType || 'application/pdf',
    FileName: d.FileName || `${(d.Title || 'report').replace(/[^a-z0-9_-]/gi, '_')}.pdf`,
    FileSizeKB: Number(d.FileSizeKB || 0),
    ChunkCount: Number(d.ChunkCount || 0),
    tags,
    UploadedBy: d.UploadedBy || ''
  };
}

export function normalizeAppointment(id, d = {}) {
  return {
    ApptID: id,
    ParentID: d.ParentID || d.memberId || '',
    Date: d.Date || d.date || '',
    Time: d.Time || d.time || '10:30',
    DoctorName: d.DoctorName || d.doctorName || '',
    Specialty: d.Specialty || d.specialty || '',
    ClinicHospital: d.ClinicHospital || d.clinic || '',
    Purpose: d.Purpose || d.purpose || '',
    QuestionsChecklist: d.QuestionsChecklist || d.questions || '',
    PostVisitNotes: d.PostVisitNotes || d.notes || '',
    Status: String(d.Status || d.status || 'UPCOMING').toUpperCase()
  };
}

export function normalizeRoutine(id, d = {}) {
  return {
    RoutineID: id,
    Date: d.Date || d.date || '',
    ParentID: d.ParentID || d.memberId || '',
    WaterGlasses: Number(d.WaterGlasses !== undefined ? d.WaterGlasses : (d.waterGlasses || 0)),
    WalkMinutes: Number(d.WalkMinutes !== undefined ? d.WalkMinutes : (d.walkMinutes || 0)),
    meals: d.meals || { breakfast: false, lunch: false, tea: false, dinner: false },
    SleepQuality: d.SleepQuality || d.sleepQuality || '',
    Mood: d.Mood || d.mood || ''
  };
}

export function evaluateCustomFlag(parent, sys, dia, sugar, sugarType) {
  if (!parent) return 'NO_TARGET';
  let hasAnyTarget = false;
  let exceeded = false;

  const s = Number(sys);
  const d = Number(dia);
  const tSys = Number(parent.BPTargetSysMax);
  const tDia = Number(parent.BPTargetDiaMax);
  if (s > 0 && tSys > 0) { hasAnyTarget = true; if (s > tSys) exceeded = true; }
  if (d > 0 && tDia > 0) { hasAnyTarget = true; if (d > tDia) exceeded = true; }

  const sg = Number(sugar);
  if (sg > 0) {
    const isPost = String(sugarType || '').toLowerCase().includes('post');
    const tSug = isPost ? Number(parent.PostMealSugarMax || parent.FastingSugarMax) : Number(parent.FastingSugarMax || parent.PostMealSugarMax);
    if (tSug > 0) { hasAnyTarget = true; if (sg > tSug) exceeded = true; }
  }

  if (!hasAnyTarget) return 'NO_TARGET';
  return exceeded ? 'ABOVE_TARGET' : 'WITHIN_TARGET';
}

/* ==========================================================================
   REAL-TIME onSnapshot LISTENERS
   ========================================================================== */
export function subscribeParents(familyId, actor, onData, onError) {
  return onSnapshot(famCol(familyId, 'members'), (snap) => {
    const rows = snap.docs
      .map((d) => normalizeParent(d.id, d.data()))
      .filter((p) => p.Status !== 'INACTIVE' && p.MemberRole === 'PARENT' && canAccessParent(actor, p.ParentID));
    onData(rows);
  }, onError);
}

export function subscribeMedicines(familyId, actor, onData, onError) {
  return onSnapshot(famCol(familyId, 'medicines'), (snap) => {
    const rows = snap.docs
      .map((d) => normalizeMedicine(d.id, d.data()))
      .filter((m) => m.Status === 'ACTIVE' && canAccessParent(actor, m.ParentID));
    onData(rows);
  }, onError);
}

export function subscribeDoseLogs(familyId, actor, onData, onError) {
  return onSnapshot(famCol(familyId, 'doseLogs'), (snap) => {
    const rows = snap.docs
      .map((d) => normalizeDoseLog(d.id, d.data()))
      .filter((l) => canAccessParent(actor, l.ParentID));
    onData(rows);
  }, onError);
}

export function subscribeVitals(familyId, actor, onData, onError) {
  return onSnapshot(famCol(familyId, 'vitals'), (snap) => {
    const rows = snap.docs
      .map((d) => normalizeVital(d.id, d.data()))
      .filter((v) => canAccessParent(actor, v.ParentID))
      .sort((a, b) => String(b.Date + b.Timestamp).localeCompare(String(a.Date + a.Timestamp)));
    onData(rows);
  }, onError);
}

export function subscribeReports(familyId, actor, onData, onError) {
  // Strictly block ATTENDANT from receiving private Lab Reports metadata
  if (normalizeRole(actor && actor.role) === 'ATTENDANT') {
    onData([]);
    return () => {};
  }
  return onSnapshot(famCol(familyId, 'labReports'), (snap) => {
    const rows = snap.docs
      .map((d) => normalizeReport(d.id, d.data()))
      .filter((r) => canAccessParent(actor, r.ParentID))
      .sort((a, b) => String(b.Date).localeCompare(String(a.Date)));
    onData(rows);
  }, onError);
}

export function subscribeAppointments(familyId, actor, onData, onError) {
  if (normalizeRole(actor && actor.role) === 'ATTENDANT') {
    onData([]);
    return () => {};
  }
  return onSnapshot(famCol(familyId, 'appointments'), (snap) => {
    const rows = snap.docs
      .map((d) => normalizeAppointment(d.id, d.data()))
      .filter((a) => canAccessParent(actor, a.ParentID))
      .sort((a, b) => String(a.Date).localeCompare(String(b.Date)));
    onData(rows);
  }, onError);
}

export function subscribeDailyRoutines(familyId, actor, onData, onError) {
  return onSnapshot(famCol(familyId, 'dailyRoutines'), (snap) => {
    const rows = snap.docs
      .map((d) => normalizeRoutine(d.id, d.data()))
      .filter((r) => canAccessParent(actor, r.ParentID));
    onData(rows);
  }, onError);
}

export function subscribeSettings(familyId, onData, onError) {
  return onSnapshot(doc(db, 'families', familyId, 'settings', 'hub'), (snap) => {
    const raw = snap.exists() ? snap.data() : {};
    onData({
      family_name: raw.family_name || raw.familyName || 'CareBridge Family Health Hub',
      emergency_primary_name: raw.emergency_primary_name || raw.emergName || 'Primary Caregiver',
      emergency_primary_phone: raw.emergency_primary_phone || raw.emergPhone || '',
      local_pharmacy_name: raw.local_pharmacy_name || raw.pharmacyName || 'Local Pharmacy',
      local_pharmacy_whatsapp: raw.local_pharmacy_whatsapp || raw.pharmacyWa || '',
      default_refill_alert_days: Number(raw.default_refill_alert_days || 5),
      missed_dose_grace_mins: Number(raw.missed_dose_grace_mins || raw.graceMins || 90),
      timezone: raw.timezone || 'Asia/Kolkata',
      caregiver_timezone: raw.caregiver_timezone || raw.caregiverTz || 'Asia/Kolkata',
      parents_city: raw.parents_city || raw.parentsCity || '',
      morning_pulse_hour: Number(raw.morning_pulse_hour || raw.pulseHour || 10)
    });
  }, onError);
}

export function subscribeTeamMembers(familyId, actor, onData, onError) {
  const role = normalizeRole(actor && actor.role);
  if (role !== 'ADMIN' && role !== 'CO_CAREGIVER') {
    onData([]);
    return () => {};
  }
  return onSnapshot(famCol(familyId, 'teamMembers'), (snap) => {
    const rows = snap.docs.map((d) => {
      const u = d.data();
      return {
        UserID: d.id,
        Username: u.Username || 'member',
        FullName: u.FullName || u.Username || 'Member',
        Email: u.Email || '',
        Role: normalizeRole(u.Role),
        LinkedParentIDs: u.LinkedParentIDs || 'ALL',
        Status: String(u.Status || 'ACTIVE').toUpperCase(),
        LastLogin: u.LastLogin || ''
      };
    });
    onData(rows);
  }, onError);
}

export function subscribeAuditLogs(familyId, actor, onData, onError) {
  if (normalizeRole(actor && actor.role) !== 'ADMIN') {
    onData([]);
    return () => {};
  }
  const q = query(famCol(familyId, 'auditLogs'), orderBy('Timestamp', 'desc'), limit(60));
  return onSnapshot(q, (snap) => {
    onData(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
  }, onError);
}

/* ==========================================================================
   CRUD OPERATIONS WITH STRICT RBAC & AUDIT LOGGING
   ========================================================================== */

export async function saveParentProfile(familyId, actor, parentObj) {
  assertRole(actor, ['ADMIN']);
  const fullName = String(parentObj.FullName || '').trim();
  const relation = String(parentObj.RelationLabel || '').trim();
  if (!fullName || !relation) throw new Error('Full Name and Relation Label are required.');

  const payload = {
    FullName: fullName,
    RelationLabel: relation,
    Age: cleanNum(parentObj.Age),
    Gender: String(parentObj.Gender || 'Male').trim(),
    BloodGroup: String(parentObj.BloodGroup || '').trim().toUpperCase(),
    Allergies: String(parentObj.Allergies || '').trim(),
    ConditionsNote: String(parentObj.ConditionsNote || '').trim(),
    PrimaryDoctorName: String(parentObj.PrimaryDoctorName || '').trim(),
    PrimaryDoctorPhone: String(parentObj.PrimaryDoctorPhone || '').trim(),
    HospitalName: String(parentObj.HospitalName || '').trim(),
    EmergencyNote: String(parentObj.EmergencyNote || '').trim(),
    BPTargetSysMax: cleanNum(parentObj.BPTargetSysMax),
    BPTargetDiaMax: cleanNum(parentObj.BPTargetDiaMax),
    FastingSugarMax: cleanNum(parentObj.FastingSugarMax),
    PostMealSugarMax: cleanNum(parentObj.PostMealSugarMax),
    Status: String(parentObj.Status || 'ACTIVE').toUpperCase(),
    MemberRole: 'PARENT',
    updatedAt: serverTimestamp()
  };

  if (parentObj.ParentID) {
    await updateDoc(doc(db, 'families', familyId, 'members', parentObj.ParentID), payload);
    await writeAudit(familyId, actor, 'PARENT_UPDATED', `Updated profile ${fullName} (${relation})`);
    return parentObj.ParentID;
  }
  const ref = await addDoc(famCol(familyId, 'members'), {
    ...payload,
    LastCheckInAt: '',
    createdAt: serverTimestamp()
  });
  await writeAudit(familyId, actor, 'PARENT_CREATED', `Added parent profile ${fullName} (${relation})`);
  return ref.id;
}

export async function recordParentCheckIn(familyId, actor, parentId) {
  assertRole(actor, ['ADMIN', 'PARENT', 'CO_CAREGIVER']);
  if (!canAccessParent(actor, parentId)) throw new Error('Unauthorized parent access.');
  const nowIso = new Date().toISOString();
  await updateDoc(doc(db, 'families', familyId, 'members', parentId), {
    LastCheckInAt: nowIso,
    updatedAt: serverTimestamp()
  });
  await writeAudit(familyId, actor, 'PARENT_CHECKIN', `Confirmed "I'm Okay Today" for ${parentId}`);
  return nowIso;
}

export async function saveMedicineRecord(familyId, actor, med) {
  assertRole(actor, ['ADMIN']);
  const name = String(med.MedicineName || '').trim();
  const dosage = String(med.DosageLabel || '').trim();
  const parentId = String(med.ParentID || '').trim();
  const slots = Array.isArray(med.slots) && med.slots.length
    ? Array.from(new Set(med.slots.map(normalizeSlotName)))
    : ['Morning'];

  if (!parentId || !name || !dosage) {
    throw new Error('Parent, Medicine Name, and Dosage Label are required.');
  }

  const payload = {
    ParentID: parentId,
    MedicineName: name,
    GenericComposition: String(med.GenericComposition || '').trim(),
    DosageLabel: dosage,
    PurposeTag: String(med.PurposeTag || '').trim(),
    MealTiming: String(med.MealTiming || 'After Food').trim(),
    slots,
    DosesPerDay: slots.length,
    PillShape: String(med.PillShape || 'round').toLowerCase(),
    PillColorHex: /^#[0-9A-Fa-f]{6}$/.test(String(med.PillColorHex || '')) ? med.PillColorHex : '#60A5FA',
    PillColorName: String(med.PillColorName || 'Sky Blue').trim(),
    ImageURL: safeUrl(med.ImageURL || ''),
    StockQty: Math.max(0, Math.floor(Number(med.StockQty || 0))),
    StockUnit: String(med.StockUnit || 'Tablets').trim(),
    RefillAlertDays: Math.max(1, Math.floor(Number(med.RefillAlertDays || 5))),
    PrescribedBy: String(med.PrescribedBy || '').trim(),
    Instructions: String(med.Instructions || '').trim(),
    Status: 'ACTIVE',
    updatedAt: serverTimestamp()
  };

  if (med.MedicineID) {
    await updateDoc(doc(db, 'families', familyId, 'medicines', med.MedicineID), payload);
    await writeAudit(familyId, actor, 'MEDICINE_UPDATED', `Updated ${name}`);
    return med.MedicineID;
  }
  const ref = await addDoc(famCol(familyId, 'medicines'), {
    ...payload,
    createdAt: serverTimestamp()
  });
  await writeAudit(familyId, actor, 'MEDICINE_CREATED', `Added ${name} (${slots.join(', ')})`);
  return ref.id;
}

export async function archiveMedicineRecord(familyId, actor, medicineId) {
  assertRole(actor, ['ADMIN']);
  await updateDoc(doc(db, 'families', familyId, 'medicines', medicineId), {
    Status: 'INACTIVE',
    updatedAt: serverTimestamp()
  });
  await writeAudit(familyId, actor, 'MEDICINE_ARCHIVED', `Archived medicine ${medicineId}`);
}

export async function restockMedicineRecord(familyId, actor, medicineId, addQty) {
  assertRole(actor, ['ADMIN', 'CO_CAREGIVER']);
  const qty = Math.floor(Number(addQty || 0));
  if (qty <= 0) throw new Error('Enter a positive restock quantity.');
  await updateDoc(doc(db, 'families', familyId, 'medicines', medicineId), {
    StockQty: increment(qty),
    updatedAt: serverTimestamp()
  });
  await writeAudit(familyId, actor, 'MEDICINE_RESTOCKED', `Added +${qty} stock to ${medicineId}`);
}

export async function markDoseStatus(familyId, actor, { date, parentId, medicineId, medicineName, slot, newStatus, currentStatus, currentStock }) {
  assertRole(actor, ['ADMIN', 'PARENT', 'CO_CAREGIVER', 'ATTENDANT']);
  if (!canAccessParent(actor, parentId)) throw new Error('Unauthorized parent access.');

  const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? date : new Date().toISOString().slice(0, 10);
  const cleanSlot = normalizeSlotName(slot);
  const next = String(newStatus || 'TAKEN').toUpperCase();
  const prev = String(currentStatus || 'PENDING').toUpperCase();
  const logId = `${cleanDate}_${medicineId}_${cleanSlot}`;

  const batch = writeBatch(db);
  const logRef = doc(db, 'families', familyId, 'doseLogs', logId);
  const medRef = doc(db, 'families', familyId, 'medicines', medicineId);

  if (next === 'PENDING') {
    batch.delete(logRef);
  } else {
    batch.set(logRef, {
      Date: cleanDate,
      ParentID: parentId,
      MedicineID: medicineId,
      MedicineName: medicineName || '',
      Slot: cleanSlot,
      Status: next,
      ActionTime: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      MarkedBy: actor.username || actor.email || 'user',
      loggedAt: serverTimestamp()
    });
  }

  // Accurate stock auto-deduction / restoration (floored at 0)
  if (prev !== 'TAKEN' && next === 'TAKEN') {
    if (Number(currentStock || 0) > 0) {
      batch.update(medRef, { StockQty: increment(-1), updatedAt: serverTimestamp() });
    }
  } else if (prev === 'TAKEN' && next !== 'TAKEN') {
    batch.update(medRef, { StockQty: increment(1), updatedAt: serverTimestamp() });
  }

  await batch.commit();
  await writeAudit(familyId, actor, 'DOSE_LOG', `${medicineName || medicineId} [${cleanSlot}] -> ${next}`);
}

export async function saveVitalRecord(familyId, actor, vitalObj, parentObj) {
  assertRole(actor, ['ADMIN', 'PARENT', 'CO_CAREGIVER', 'ATTENDANT']);
  const parentId = String(vitalObj.ParentID || '').trim();
  if (!parentId) throw new Error('Please select a parent profile.');
  if (!canAccessParent(actor, parentId)) throw new Error('Unauthorized parent access.');

  const sys = cleanNum(vitalObj.SystolicBP);
  const dia = cleanNum(vitalObj.DiastolicBP);
  const pulse = cleanNum(vitalObj.PulseBPM);
  const sugar = cleanNum(vitalObj.BloodSugar);
  const spo2 = cleanNum(vitalObj.SpO2);
  const temp = cleanNum(vitalObj.TempF);
  const weight = cleanNum(vitalObj.WeightKg);

  if (sys === '' && dia === '' && pulse === '' && sugar === '' && spo2 === '' && temp === '' && weight === '') {
    throw new Error('Please enter at least one vital reading (e.g. BP or Blood Sugar).');
  }

  const dateStr = /^\d{4}-\d{2}-\d{2}$/.test(String(vitalObj.Date || ''))
    ? vitalObj.Date
    : new Date().toISOString().slice(0, 10);
  const sugarType = sugar !== '' ? String(vitalObj.SugarType || 'Fasting') : '';
  const flag = evaluateCustomFlag(parentObj, sys, dia, sugar, sugarType);

  const ref = await addDoc(famCol(familyId, 'vitals'), {
    Date: dateStr,
    Timestamp: new Date().toISOString(),
    ParentID: parentId,
    SystolicBP: sys,
    DiastolicBP: dia,
    PulseBPM: pulse,
    BloodSugar: sugar,
    SugarType: sugarType,
    SpO2: spo2,
    TempF: temp,
    WeightKg: weight,
    CustomFlag: flag,
    Notes: String(vitalObj.Notes || '').trim(),
    LoggedBy: actor.username || actor.email || 'user',
    recordedAt: serverTimestamp()
  });
  await writeAudit(familyId, actor, 'VITAL_LOGGED', `Logged vitals for ${parentId} (${flag})`);
  return ref.id;
}

export async function deleteVitalRecord(familyId, actor, vitalId) {
  assertRole(actor, ['ADMIN']);
  await deleteDoc(doc(db, 'families', familyId, 'vitals', vitalId));
  await writeAudit(familyId, actor, 'VITAL_DELETED', `Deleted vital ${vitalId}`);
}

/* ==========================================================================
   PRIVATE CHUNKED LAB REPORTS VAULT (SPARK FREE TIER — NO BLAZE REQUIRED!)
   ========================================================================== */
export async function uploadPrivateReport(familyId, actor, { report, base64Data, mimeType, fileName, sizeKB }) {
  assertRole(actor, ['ADMIN', 'CO_CAREGIVER']);
  const parentId = String(report.ParentID || '').trim();
  const title = String(report.Title || '').trim();
  if (!parentId || !title) throw new Error('Parent and Report Title are required.');
  if (!canAccessParent(actor, parentId)) throw new Error('Unauthorized parent access.');

  const extUrl = safeUrl(report.ExternalURL || '');
  const cleanB64 = String(base64Data || '');
  if (!cleanB64 && !extUrl) {
    throw new Error('Please choose a PDF/image file or provide an https:// document link.');
  }
  if (cleanB64 && sizeKB > 4200) {
    throw new Error('File exceeds 4.2 MB after compression. Please upload a smaller scan.');
  }

  const chunks = [];
  if (cleanB64) {
    for (let i = 0; i < cleanB64.length; i += REPORT_CHUNK_CHARS) {
      chunks.push(cleanB64.slice(i, i + REPORT_CHUNK_CHARS));
    }
  }

  const tags = String(report.Tags || '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);

  const repRef = await addDoc(famCol(familyId, 'labReports'), {
    Date: report.Date || new Date().toISOString().slice(0, 10),
    ParentID: parentId,
    Title: title,
    Category: report.Category || 'Blood Test',
    LabOrDoctorName: String(report.LabOrDoctorName || '').trim(),
    SummaryNotes: String(report.SummaryNotes || '').trim(),
    ExternalURL: extUrl,
    DriveFileID: chunks.length > 0 ? 'FIRESTORE_VAULT' : 'EXTERNAL_URL',
    MimeType: mimeType || 'application/pdf',
    FileName: fileName || 'report.pdf',
    FileSizeKB: Number(sizeKB || 0),
    ChunkCount: chunks.length,
    tags,
    UploadedBy: actor.username || actor.email || 'user',
    createdAt: serverTimestamp()
  });

  // Store file chunks inside families/{familyId}/reportChunks/{repId}_{idx}
  for (let idx = 0; idx < chunks.length; idx++) {
    await setDoc(doc(db, 'families', familyId, 'reportChunks', `${repRef.id}_${idx}`), {
      reportId: repRef.id,
      index: idx,
      data: chunks[idx]
    });
  }

  await writeAudit(familyId, actor, 'REPORT_UPLOADED', `Uploaded "${title}" (${sizeKB || 0} KB)`);
  return repRef.id;
}

export async function fetchPrivateReportFile(familyId, actor, reportObj) {
  // Strictly block ATTENDANT from accessing private Lab Report files
  assertRole(actor, ['ADMIN', 'CO_CAREGIVER', 'PARENT']);
  if (!reportObj || !canAccessParent(actor, reportObj.ParentID)) {
    throw new Error('Unauthorized access to this report.');
  }
  if (reportObj.DriveFileID === 'DEMO_SAMPLE') {
    return { isDemoSample: true, report: reportObj };
  }
  if (reportObj.ExternalURL && !reportObj.ChunkCount) {
    return { isExternalUrl: true, externalUrl: reportObj.ExternalURL, report: reportObj };
  }
  const parts = [];
  for (let idx = 0; idx < Number(reportObj.ChunkCount || 0); idx++) {
    const snap = await getDoc(doc(db, 'families', familyId, 'reportChunks', `${reportObj.ReportID}_${idx}`));
    if (!snap.exists()) throw new Error('Report file chunk missing from vault.');
    parts.push(snap.data().data || '');
  }
  return {
    isDemoSample: false,
    mimeType: reportObj.MimeType || 'application/pdf',
    fileName: reportObj.FileName || 'carebridge-report',
    base64Data: parts.join(''),
    report: reportObj
  };
}

export async function deletePrivateReport(familyId, actor, reportObj) {
  assertRole(actor, ['ADMIN']);
  const count = Number((reportObj && reportObj.ChunkCount) || 0);
  for (let idx = 0; idx < count; idx++) {
    try {
      await deleteDoc(doc(db, 'families', familyId, 'reportChunks', `${reportObj.ReportID}_${idx}`));
    } catch { /* ignore */ }
  }
  await deleteDoc(doc(db, 'families', familyId, 'labReports', reportObj.ReportID));
  await writeAudit(familyId, actor, 'REPORT_DELETED', `Deleted report "${reportObj.Title}"`);
}

/* ==========================================================================
   APPOINTMENTS, DAILY ROUTINE, SETTINGS & TEAM RBAC MANAGEMENT
   ========================================================================== */
export async function saveAppointmentRecord(familyId, actor, appt) {
  assertRole(actor, ['ADMIN', 'CO_CAREGIVER']);
  const parentId = String(appt.ParentID || '').trim();
  const doctor = String(appt.DoctorName || '').trim();
  const dateStr = String(appt.Date || '').trim();
  if (!parentId || !doctor || !dateStr) throw new Error('Parent, Date, and Doctor Name are required.');
  if (!canAccessParent(actor, parentId)) throw new Error('Unauthorized parent access.');

  const payload = {
    ParentID: parentId,
    Date: dateStr,
    Time: String(appt.Time || '10:30').trim(),
    DoctorName: doctor,
    Specialty: String(appt.Specialty || '').trim(),
    ClinicHospital: String(appt.ClinicHospital || '').trim(),
    Purpose: String(appt.Purpose || '').trim(),
    QuestionsChecklist: String(appt.QuestionsChecklist || '').trim(),
    PostVisitNotes: String(appt.PostVisitNotes || '').trim(),
    Status: String(appt.Status || 'UPCOMING').toUpperCase(),
    updatedAt: serverTimestamp()
  };

  if (appt.ApptID) {
    await updateDoc(doc(db, 'families', familyId, 'appointments', appt.ApptID), payload);
    await writeAudit(familyId, actor, 'APPT_UPDATED', `Updated visit with ${doctor} (${dateStr})`);
    return appt.ApptID;
  }
  const ref = await addDoc(famCol(familyId, 'appointments'), {
    ...payload,
    createdAt: serverTimestamp()
  });
  await writeAudit(familyId, actor, 'APPT_CREATED', `Scheduled visit with ${doctor} (${dateStr})`);
  return ref.id;
}

export async function deleteAppointmentRecord(familyId, actor, apptId) {
  assertRole(actor, ['ADMIN']);
  await deleteDoc(doc(db, 'families', familyId, 'appointments', apptId));
  await writeAudit(familyId, actor, 'APPT_DELETED', `Deleted appointment ${apptId}`);
}

export async function saveRoutinePatch(familyId, actor, parentId, dateStr, patch) {
  assertRole(actor, ['ADMIN', 'PARENT', 'CO_CAREGIVER', 'ATTENDANT']);
  if (!canAccessParent(actor, parentId)) throw new Error('Unauthorized parent access.');
  const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || '')) ? dateStr : new Date().toISOString().slice(0, 10);
  const docId = `${cleanDate}_${parentId}`;
  await setDoc(doc(db, 'families', familyId, 'dailyRoutines', docId), {
    ParentID: parentId,
    Date: cleanDate,
    ...patch,
    UpdatedBy: actor.username || actor.email || 'user',
    updatedAt: serverTimestamp()
  }, { merge: true });
}

export async function saveTeamMemberRole(familyId, actor, userForm, allMembers) {
  assertRole(actor, ['ADMIN']);
  const targetId = String(userForm.UserID || '').trim();
  if (!targetId) {
    throw new Error('To add a new person, share your Family Join Code so they can sign up with their email & password.');
  }
  const nextRole = normalizeRole(userForm.Role);
  const nextStatus = String(userForm.Status || 'ACTIVE').toUpperCase();
  const existing = (allMembers || []).find((u) => u.UserID === targetId);

  if (existing && existing.Role === 'ADMIN' && existing.Status === 'ACTIVE' && (nextRole !== 'ADMIN' || nextStatus !== 'ACTIVE')) {
    const activeAdmins = (allMembers || []).filter((u) => u.Role === 'ADMIN' && u.Status === 'ACTIVE');
    if (activeAdmins.length <= 1) {
      throw new Error('Cannot deactivate or demote the last active ADMIN account.');
    }
  }

  await updateDoc(doc(db, 'families', familyId, 'teamMembers', targetId), {
    Username: String(userForm.Username || existing?.Username || 'member').trim().toLowerCase(),
    FullName: String(userForm.FullName || existing?.FullName || 'Member').trim(),
    Email: String(userForm.Email || existing?.Email || '').trim().toLowerCase(),
    Role: nextRole,
    Status: nextStatus,
    LinkedParentIDs: String(userForm.LinkedParentIDs || 'ALL').trim() || 'ALL',
    updatedAt: serverTimestamp()
  });
  await writeAudit(familyId, actor, 'USER_RBAC_UPDATED', `Updated ${userForm.Username} -> ${nextRole} (${nextStatus})`);
}

export async function updateHubSettings(familyId, actor, settingsPatch) {
  assertRole(actor, ['ADMIN']);
  await setDoc(doc(db, 'families', familyId, 'settings', 'hub'), {
    ...settingsPatch,
    updatedAt: serverTimestamp()
  }, { merge: true });
  if (settingsPatch.family_name) {
    try {
      await updateDoc(doc(db, 'families', familyId), { familyName: settingsPatch.family_name });
    } catch { /* ignore */ }
  }
  await writeAudit(familyId, actor, 'SETTINGS_UPDATED', 'Updated family hub & pharmacy settings');
}

/* ==========================================================================
   1-CLICK ALL-ROLES DEMO DATABASE SEEDER (ADMIN ONLY — IDEMPOTENT)
   ========================================================================== */
export async function seedDemoFamilyData(familyId, actor) {
  assertRole(actor, ['ADMIN']);

  const existingTeamSnap = await getDocs(famCol(familyId, 'teamMembers'));
  const existingRoles = new Set(
    existingTeamSnap.docs.map((d) => normalizeRole((d.data() || {}).Role))
  );

  const today = new Date();
  const ymd = (offsetDays) => {
    const d = new Date(today);
    d.setDate(d.getDate() + offsetDays);
    return d.toISOString().slice(0, 10);
  };
  const isoAgoMins = (mins) => new Date(Date.now() - mins * 60000).toISOString();
  const todayStr = ymd(0);

  const dadId = 'demo_dad';
  const momId = 'demo_mom';
  const dadRef = doc(db, 'families', familyId, 'members', dadId);
  const momRef = doc(db, 'families', familyId, 'members', momId);
  const batch = writeBatch(db);

  // 1. Seed 2 Complete Parent Profiles (Father & Mother)
  batch.set(dadRef, {
    FullName: 'Rajesh Mehta',
    RelationLabel: 'Father',
    Age: 68,
    Gender: 'Male',
    BloodGroup: 'O+',
    Allergies: 'Sulfa drugs (Sample)',
    ConditionsNote: 'Morning brisk walk & blood pressure log',
    PrimaryDoctorName: 'Dr. Vikram Deshmukh',
    PrimaryDoctorPhone: '+919820011223',
    HospitalName: 'Sahyadri Multispeciality Hospital',
    EmergencyNote: 'Keep morning BP tablet strip in wallet.',
    BPTargetSysMax: 135,
    BPTargetDiaMax: 85,
    FastingSugarMax: 120,
    PostMealSugarMax: 160,
    LastCheckInAt: isoAgoMins(25),
    Status: 'ACTIVE',
    MemberRole: 'PARENT',
    updatedAt: serverTimestamp()
  }, { merge: true });

  batch.set(momRef, {
    FullName: 'Sunita Mehta',
    RelationLabel: 'Mother',
    Age: 64,
    Gender: 'Female',
    BloodGroup: 'B+',
    Allergies: 'Mild penicillin sensitivity (Sample)',
    ConditionsNote: 'Morning thyroid tablet 30m before tea',
    PrimaryDoctorName: 'Dr. Meera Kulkarni',
    PrimaryDoctorPhone: '+919820044556',
    HospitalName: 'Deenanath Care Clinic',
    EmergencyNote: 'Carries lubricating eye drops.',
    BPTargetSysMax: 130,
    BPTargetDiaMax: 85,
    FastingSugarMax: 115,
    PostMealSugarMax: 155,
    LastCheckInAt: isoAgoMins(95),
    Status: 'ACTIVE',
    MemberRole: 'PARENT',
    updatedAt: serverTimestamp()
  }, { merge: true });

  // 2. Seed Showcase Team Member Accounts for ALL Remaining Roles (PARENT, CO_CAREGIVER, ATTENDANT)
  if (!existingRoles.has('PARENT')) {
    batch.set(doc(db, 'families', familyId, 'teamMembers', 'demo_role_parent'), {
      UserID: 'demo_role_parent',
      Username: 'parents.mehta',
      FullName: 'Rajesh & Sunita Mehta (Demo Parent)',
      Email: 'demo.parent@carebridge.app',
      Role: 'PARENT',
      LinkedParentIDs: `${dadId},${momId}`,
      Status: 'ACTIVE',
      LastLogin: isoAgoMins(25),
      updatedAt: serverTimestamp()
    }, { merge: true });
  }

  if (!existingRoles.has('CO_CAREGIVER')) {
    batch.set(doc(db, 'families', familyId, 'teamMembers', 'demo_role_co_caregiver'), {
      UserID: 'demo_role_co_caregiver',
      Username: 'rohan.sibling',
      FullName: 'Rohan Mehta (Co-Caregiver / Sibling)',
      Email: 'demo.sibling@carebridge.app',
      Role: 'CO_CAREGIVER',
      LinkedParentIDs: 'ALL',
      Status: 'ACTIVE',
      LastLogin: isoAgoMins(140),
      updatedAt: serverTimestamp()
    }, { merge: true });
  }

  if (!existingRoles.has('ATTENDANT')) {
    batch.set(doc(db, 'families', familyId, 'teamMembers', 'demo_role_attendant'), {
      UserID: 'demo_role_attendant',
      Username: 'nurse.kavita',
      FullName: 'Sister Kavita Nair (Home Attendant)',
      Email: 'demo.nurse@carebridge.app',
      Role: 'ATTENDANT',
      LinkedParentIDs: `${dadId},${momId}`,
      Status: 'ACTIVE',
      LastLogin: isoAgoMins(45),
      updatedAt: serverTimestamp()
    }, { merge: true });
  }

  // 3. Seed 8 Visual Sample Medicines across all 4 slots (Morning, Afternoon, Evening, Night)
  const demoMeds = [
    { id: 'demo_med_1', ParentID: dadId, MedicineName: 'Morning BP Tablet (Demo)', GenericComposition: 'Sample Amlo 5mg', DosageLabel: '1 tablet', PurposeTag: 'Blood Pressure', MealTiming: 'After Food', slots: ['Morning'], PillColorName: 'Sky Blue', PillColorHex: '#60A5FA', PillShape: 'round', StockQty: 22, StockUnit: 'Tablets', RefillAlertDays: 5, PrescribedBy: 'Dr. Vikram Deshmukh', Instructions: 'Take after breakfast with water.' },
    { id: 'demo_med_2', ParentID: dadId, MedicineName: 'Glycemic Support (Demo)', GenericComposition: 'Sample Met 500mg', DosageLabel: '1 tablet', PurposeTag: 'Blood Sugar', MealTiming: 'With Food', slots: ['Morning', 'Night'], PillColorName: 'Soft White', PillColorHex: '#F3F4F6', PillShape: 'oval', StockQty: 6, StockUnit: 'Tablets', RefillAlertDays: 5, PrescribedBy: 'Dr. Vikram Deshmukh', Instructions: 'Low stock sample — triggers Refill Soon alert.' },
    { id: 'demo_med_3', ParentID: dadId, MedicineName: 'Evening Lipid Tablet (Demo)', GenericComposition: 'Sample Statin 10mg', DosageLabel: '1 tablet', PurposeTag: 'Lipid Care', MealTiming: 'After Food', slots: ['Night'], PillColorName: 'Warm Peach', PillColorHex: '#FDBA74', PillShape: 'round', StockQty: 0, StockUnit: 'Tablets', RefillAlertDays: 5, PrescribedBy: 'Dr. Vikram Deshmukh', Instructions: 'Out-of-stock sample — triggers WhatsApp refill order.' },
    { id: 'demo_med_4', ParentID: dadId, MedicineName: 'Vitamin D3 Capsule (Demo)', GenericComposition: 'Cholecalciferol', DosageLabel: '1 capsule', PurposeTag: 'Supplement', MealTiming: 'After Food', slots: ['Afternoon'], PillColorName: 'Amber Gold', PillColorHex: '#F59E0B', PillShape: 'capsule', StockQty: 18, StockUnit: 'Capsules', RefillAlertDays: 5, PrescribedBy: 'Dr. Vikram Deshmukh', Instructions: 'Take after lunch.' },
    { id: 'demo_med_5', ParentID: momId, MedicineName: 'Thyroid Morning Tablet (Demo)', GenericComposition: 'Sample Thyro 50mcg', DosageLabel: '1 tablet', PurposeTag: 'Thyroid', MealTiming: 'Before Food', slots: ['Morning'], PillColorName: 'Blush Pink', PillColorHex: '#F9A8D4', PillShape: 'round', StockQty: 26, StockUnit: 'Tablets', RefillAlertDays: 5, PrescribedBy: 'Dr. Meera Kulkarni', Instructions: '30 mins before morning tea.' },
    { id: 'demo_med_6', ParentID: momId, MedicineName: 'Calcium & Bone Tablet (Demo)', GenericComposition: 'Calcium Citrate', DosageLabel: '1 tablet', PurposeTag: 'Bone Health', MealTiming: 'After Food', slots: ['Afternoon'], PillColorName: 'Ivory Cream', PillColorHex: '#EFE6D5', PillShape: 'oval', StockQty: 3, StockUnit: 'Tablets', RefillAlertDays: 5, PrescribedBy: 'Dr. Meera Kulkarni', Instructions: 'Low stock sample (~3 days left).' },
    { id: 'demo_med_7', ParentID: momId, MedicineName: 'Joint Comfort Strip (Demo)', GenericComposition: 'Mobility Support', DosageLabel: '1 tablet', PurposeTag: 'Joint Care', MealTiming: 'With Food', slots: ['Evening'], PillColorName: 'Sage Mint', PillColorHex: '#6EE7B7', PillShape: 'strip', StockQty: 15, StockUnit: 'Tablets', RefillAlertDays: 5, PrescribedBy: 'Dr. Meera Kulkarni', Instructions: 'Take with evening snack.' },
    { id: 'demo_med_8', ParentID: momId, MedicineName: 'Eye Lubricant Drops (Demo)', GenericComposition: 'Carboxymethylcellulose', DosageLabel: '2 drops', PurposeTag: 'Eye Care', MealTiming: 'After Food', slots: ['Morning', 'Night'], PillColorName: 'Clinical Teal', PillColorHex: '#0F766E', PillShape: 'dropper', StockQty: 24, StockUnit: 'Drops', RefillAlertDays: 5, PrescribedBy: 'Dr. Meera Kulkarni', Instructions: '2 drops in each eye.' }
  ];

  demoMeds.forEach((m) => {
    const { id, ...rest } = m;
    batch.set(doc(db, 'families', familyId, 'medicines', id), {
      ...rest,
      DosesPerDay: m.slots.length,
      Status: 'ACTIVE',
      updatedAt: serverTimestamp()
    }, { merge: true });
  });

  // 4. Seed Multi-Role DoseLogs for Today (marked by Nurse, Parent & Co-Caregiver)
  batch.set(doc(db, 'families', familyId, 'doseLogs', `${todayStr}_demo_med_1_Morning`), {
    Date: todayStr, ParentID: dadId, MedicineID: 'demo_med_1', MedicineName: demoMeds[0].MedicineName,
    Slot: 'Morning', Status: 'TAKEN', ActionTime: '08:15 AM', MarkedBy: 'nurse.kavita', loggedAt: serverTimestamp()
  });
  batch.set(doc(db, 'families', familyId, 'doseLogs', `${todayStr}_demo_med_5_Morning`), {
    Date: todayStr, ParentID: momId, MedicineID: 'demo_med_5', MedicineName: demoMeds[4].MedicineName,
    Slot: 'Morning', Status: 'TAKEN', ActionTime: '07:05 AM', MarkedBy: 'parents.mehta', loggedAt: serverTimestamp()
  });
  batch.set(doc(db, 'families', familyId, 'doseLogs', `${todayStr}_demo_med_8_Morning`), {
    Date: todayStr, ParentID: momId, MedicineID: 'demo_med_8', MedicineName: demoMeds[7].MedicineName,
    Slot: 'Morning', Status: 'TAKEN', ActionTime: '08:30 AM', MarkedBy: 'rohan.sibling', loggedAt: serverTimestamp()
  });

  // 5. Seed Multi-Day Daily Routines & Walk Streaks (3-day streak for Father, 2-day streak for Mother)
  [-2, -1, 0].forEach((offset) => {
    const dStr = ymd(offset);
    batch.set(doc(db, 'families', familyId, 'dailyRoutines', `${dStr}_${dadId}`), {
      Date: dStr,
      ParentID: dadId,
      WaterGlasses: offset === 0 ? 6 : 8,
      WalkMinutes: offset === 0 ? 35 : 30,
      meals: { breakfast: true, lunch: true, tea: offset !== 0, dinner: offset !== 0 },
      SleepQuality: 'Good',
      Mood: 'Good',
      UpdatedBy: 'parents.mehta',
      updatedAt: serverTimestamp()
    }, { merge: true });
  });
  [-1, 0].forEach((offset) => {
    const dStr = ymd(offset);
    batch.set(doc(db, 'families', familyId, 'dailyRoutines', `${dStr}_${momId}`), {
      Date: dStr,
      ParentID: momId,
      WaterGlasses: offset === 0 ? 5 : 7,
      WalkMinutes: offset === 0 ? 25 : 20,
      meals: { breakfast: true, lunch: true, tea: true, dinner: offset !== 0 },
      SleepQuality: 'Good',
      Mood: offset === 0 ? 'Good' : 'Okay',
      UpdatedBy: 'nurse.kavita',
      updatedAt: serverTimestamp()
    }, { merge: true });
  });

  // 6. Seed 7 Days of Multi-Role Vitals for Father & Mother
  const dadSys = [128, 132, 138, 129, 131, 134, 130];
  const dadDia = [80, 82, 87, 79, 81, 84, 80];
  const dadSug = [110, 148, 116, 165, 112, 142, 114];
  const loggers = ['nurse.kavita', 'parents.mehta', 'rohan.sibling', actor.username || 'admin'];
  for (let i = 6; i >= 0; i--) {
    const idx = 6 - i;
    const dStr = ymd(-i);
    const sType = idx % 2 === 1 ? 'Post-Meal' : 'Fasting';
    batch.set(doc(db, 'families', familyId, 'vitals', `demo_vit_dad_${idx}`), {
      Date: dStr, Timestamp: `${dStr}T08:30:00.000Z`, ParentID: dadId,
      SystolicBP: dadSys[idx], DiastolicBP: dadDia[idx], PulseBPM: 72 + (idx % 4),
      BloodSugar: dadSug[idx], SugarType: sType, SpO2: 98, TempF: 98.2, WeightKg: 72.0,
      CustomFlag: (dadSys[idx] > 135 || (sType === 'Post-Meal' && dadSug[idx] > 160)) ? 'ABOVE_TARGET' : 'WITHIN_TARGET',
      Notes: idx === 6 ? 'Morning check by Home Attendant' : (idx === 2 ? 'After brisk walk' : ''),
      LoggedBy: loggers[idx % loggers.length],
      recordedAt: serverTimestamp()
    });
  }
  const momReadings = [
    { offset: -4, sys: 124, dia: 78, sug: 106, sType: 'Fasting', by: 'parents.mehta', note: 'Logged via Senior Parent Mode' },
    { offset: -2, sys: 128, dia: 81, sug: 146, sType: 'Post-Meal', by: 'nurse.kavita', note: '2h after lunch' },
    { offset: 0, sys: 122, dia: 79, sug: 108, sType: 'Fasting', by: 'rohan.sibling', note: 'Morning fasting reading' }
  ];
  momReadings.forEach((mr, idx) => {
    const dStr = ymd(mr.offset);
    batch.set(doc(db, 'families', familyId, 'vitals', `demo_vit_mom_${idx}`), {
      Date: dStr, Timestamp: `${dStr}T08:15:00.000Z`, ParentID: momId,
      SystolicBP: mr.sys, DiastolicBP: mr.dia, PulseBPM: 74,
      BloodSugar: mr.sug, SugarType: mr.sType, SpO2: 99, TempF: 98.1, WeightKg: 63.5,
      CustomFlag: 'WITHIN_TARGET', Notes: mr.note, LoggedBy: mr.by, recordedAt: serverTimestamp()
    });
  });

  // 7. Seed 3 Sample Lab Reports (accessible to ADMIN, CO_CAREGIVER, PARENT — hidden from ATTENDANT)
  batch.set(doc(db, 'families', familyId, 'labReports', 'demo_rep_1'), {
    Date: ymd(-5), ParentID: dadId, Title: 'Quarterly HbA1c & Lipid Panel (Sample)',
    Category: 'Blood Test', LabOrDoctorName: 'ThyroCare Diagnostics',
    SummaryNotes: 'Uploaded by Co-Caregiver (Rohan). Upload a real PDF/photo to preview binary files from your Firestore vault.',
    DriveFileID: 'DEMO_SAMPLE', MimeType: 'application/pdf', FileSizeKB: 320, ChunkCount: 0,
    tags: ['Quarterly', 'HbA1c', 'Demo'], UploadedBy: 'rohan.sibling', createdAt: serverTimestamp()
  });
  batch.set(doc(db, 'families', familyId, 'labReports', 'demo_rep_2'), {
    Date: ymd(-9), ParentID: dadId, Title: 'Cardiology Follow-Up Prescription (Sample)',
    Category: 'Prescription', LabOrDoctorName: 'Dr. Vikram Deshmukh',
    SummaryNotes: 'Uploaded by Family Admin. Visible to Admin, Co-Caregiver & Father in Senior Mode (blocked for Attendant).',
    DriveFileID: 'DEMO_SAMPLE', MimeType: 'application/pdf', FileSizeKB: 210, ChunkCount: 0,
    tags: ['Prescription', 'BP'], UploadedBy: actor.username || 'admin', createdAt: serverTimestamp()
  });
  batch.set(doc(db, 'families', familyId, 'labReports', 'demo_rep_3'), {
    Date: ymd(-12), ParentID: momId, Title: 'Thyroid & Vitamin D Profile (Sample)',
    Category: 'Blood Test', LabOrDoctorName: 'Deenanath Lab',
    SummaryNotes: 'Sample thyroid & bone health panel for Mother.',
    DriveFileID: 'DEMO_SAMPLE', MimeType: 'application/pdf', FileSizeKB: 280, ChunkCount: 0,
    tags: ['Thyroid', 'Demo'], UploadedBy: actor.username || 'admin', createdAt: serverTimestamp()
  });

  // 8. Seed 3 Doctor Visits (2 Upcoming + 1 Completed with Post-Visit Notes)
  batch.set(doc(db, 'families', familyId, 'appointments', 'demo_appt_1'), {
    ParentID: dadId, Date: ymd(4), Time: '10:30', DoctorName: 'Dr. Vikram Deshmukh',
    Specialty: 'Cardiology / Internal Medicine', ClinicHospital: 'Sahyadri Multispeciality Hospital',
    Purpose: 'Quarterly BP & Sugar Log Review',
    QuestionsChecklist: 'Share 30-day BP & Sugar printout\nConfirm evening lipid tablet refill quantity',
    PostVisitNotes: '', Status: 'UPCOMING', updatedAt: serverTimestamp()
  });
  batch.set(doc(db, 'families', familyId, 'appointments', 'demo_appt_2'), {
    ParentID: momId, Date: ymd(9), Time: '17:00', DoctorName: 'Dr. Meera Kulkarni',
    Specialty: 'General Physician', ClinicHospital: 'Deenanath Care Clinic',
    Purpose: 'Thyroid Follow-Up & Calcium Refill',
    QuestionsChecklist: 'Review latest blood test report\nCheck afternoon calcium timing',
    PostVisitNotes: '', Status: 'UPCOMING', updatedAt: serverTimestamp()
  });
  batch.set(doc(db, 'families', familyId, 'appointments', 'demo_appt_3'), {
    ParentID: dadId, Date: ymd(-18), Time: '11:00', DoctorName: 'Dr. Vikram Deshmukh',
    Specialty: 'Cardiology / Internal Medicine', ClinicHospital: 'Sahyadri Multispeciality Hospital',
    Purpose: 'Routine Blood Pressure Check',
    QuestionsChecklist: 'Reviewed morning walk routine',
    PostVisitNotes: 'Continue 30-min morning walk and daily BP logbook.', Status: 'COMPLETED', updatedAt: serverTimestamp()
  });

  // 9. Seed Multi-Role Audit Logs demonstrating what each of the 4 roles does
  const demoAudits = [
    { id: 'demo_audit_1', minsAgo: 180, Username: actor.username || 'admin.ananya', Role: 'ADMIN', Action: 'HUB_CONFIGURED', Details: 'Admin configured Parent target thresholds, prescriptions & RBAC access.' },
    { id: 'demo_audit_2', minsAgo: 135, Username: 'rohan.sibling', Role: 'CO_CAREGIVER', Action: 'REPORT_UPLOADED', Details: 'Co-Caregiver uploaded "Quarterly HbA1c & Lipid Panel" & scheduled Dr. Deshmukh visit.' },
    { id: 'demo_audit_3', minsAgo: 45, Username: 'nurse.kavita', Role: 'ATTENDANT', Action: 'DOSE_LOG', Details: 'Home Attendant marked Father Morning BP Tablet -> TAKEN & logged BP 130/80.' },
    { id: 'demo_audit_4', minsAgo: 25, Username: 'parents.mehta', Role: 'PARENT', Action: 'PARENT_CHECKIN', Details: 'Father tapped "I\'m Okay Today" & logged 35m walk + 6 glasses water in Senior Mode.' }
  ];
  demoAudits.forEach((a) => {
    batch.set(doc(db, 'families', familyId, 'auditLogs', a.id), {
      Timestamp: isoAgoMins(a.minsAgo),
      Username: a.Username,
      Role: a.Role,
      Action: a.Action,
      Details: a.Details,
      createdAt: serverTimestamp()
    });
  });

  await batch.commit();
  await writeAudit(familyId, actor, 'DEMO_DB_SEEDED', 'Loaded complete 4-role showcase dataset (Admin, Parent, Co-Caregiver, Attendant)');
}
