/**
 * CareBridge Family Health Hub — Cloud Firestore Data Layer (js/db.js)
 * Complete multi-family isolated real-time data layer powering all views:
 * Members, Medicines, DoseLogs, Vitals, LabReports, Appointments,
 * DailyRoutines (Water/Walk/Meals/Sleep/Mood), and Family Settings.
 *
 * NOTE: Strictly a personal organizer & reminder tracker. Does not provide
 * medical diagnoses, treatment recommendations, or automated clinical claims.
 */

import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  increment,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch
} from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js';
import { db } from './firebase.js';

/* ==========================================================================
   SECURITY / SANITIZATION HELPERS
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
  if (/^https?:\/\//i.test(s)) return s;
  return '';
}

function famCol(familyId, subcollection) {
  if (!familyId) throw new Error('Missing active familyId.');
  return collection(db, 'families', familyId, subcollection);
}

function mapSnapshot(snapshot) {
  return snapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
}

function cleanNum(val) {
  if (val === '' || val === null || val === undefined) return '';
  const n = Number(val);
  return Number.isFinite(n) ? n : '';
}

/* ==========================================================================
   REAL-TIME onSnapshot LISTENERS
   Each returns an unsubscribe function to clean up on logout.
   ========================================================================== */
export function subscribeMembers(familyId, onData, onError) {
  const q = query(famCol(familyId, 'members'), orderBy('createdAt', 'asc'));
  return onSnapshot(q, (snap) => onData(mapSnapshot(snap)), onError);
}

export function subscribeMedicines(familyId, onData, onError) {
  const q = query(famCol(familyId, 'medicines'), orderBy('createdAt', 'desc'));
  return onSnapshot(q, (snap) => onData(mapSnapshot(snap)), onError);
}

export function subscribeDoseLogs(familyId, onData, onError) {
  const q = query(famCol(familyId, 'doseLogs'), orderBy('loggedAt', 'desc'));
  return onSnapshot(q, (snap) => onData(mapSnapshot(snap)), onError);
}

export function subscribeVitals(familyId, onData, onError) {
  const q = query(famCol(familyId, 'vitals'), orderBy('recordedAt', 'desc'));
  return onSnapshot(q, (snap) => onData(mapSnapshot(snap)), onError);
}

export function subscribeLabReports(familyId, onData, onError) {
  const q = query(famCol(familyId, 'labReports'), orderBy('createdAt', 'desc'));
  return onSnapshot(q, (snap) => onData(mapSnapshot(snap)), onError);
}

export function subscribeAppointments(familyId, onData, onError) {
  const q = query(famCol(familyId, 'appointments'), orderBy('date', 'asc'));
  return onSnapshot(q, (snap) => onData(mapSnapshot(snap)), onError);
}

export function subscribeDailyRoutines(familyId, onData, onError) {
  return onSnapshot(famCol(familyId, 'dailyRoutines'), (snap) => onData(mapSnapshot(snap)), onError);
}

export function subscribeSettings(familyId, onData, onError) {
  const ref = doc(db, 'families', familyId, 'settings', 'hub');
  return onSnapshot(ref, (snap) => onData(snap.exists() ? snap.data() : {}), onError);
}

/* ==========================================================================
   MEMBERS CRUD & CHECK-IN
   ========================================================================== */
export async function saveMember(familyId, data, memberId = '') {
  const cleanName = String(data.name || '').trim();
  const cleanRelation = String(data.relation || '').trim();
  if (!cleanName || !cleanRelation) {
    throw new Error('Member name and relation are required.');
  }
  const payload = {
    name: cleanName,
    relation: cleanRelation,
    age: Number(data.age) > 0 ? Math.floor(Number(data.age)) : 0,
    gender: String(data.gender || '').trim(),
    bloodGroup: String(data.bloodGroup || '').trim().toUpperCase(),
    allergies: String(data.allergies || '').trim(),
    conditionsNote: String(data.conditionsNote || '').trim(),
    doctorName: String(data.doctorName || '').trim(),
    doctorPhone: String(data.doctorPhone || '').trim(),
    hospitalName: String(data.hospitalName || '').trim(),
    emergencyNote: String(data.emergencyNote || '').trim(),
    bpSysMax: cleanNum(data.bpSysMax),
    bpDiaMax: cleanNum(data.bpDiaMax),
    fastingSugarMax: cleanNum(data.fastingSugarMax),
    postMealSugarMax: cleanNum(data.postMealSugarMax),
    updatedAt: serverTimestamp()
  };

  if (memberId) {
    await updateDoc(doc(db, 'families', familyId, 'members', memberId), payload);
    return memberId;
  }
  const ref = await addDoc(famCol(familyId, 'members'), {
    ...payload,
    lastCheckInAt: '',
    createdAt: serverTimestamp()
  });
  return ref.id;
}

export async function addMember(familyId, data) {
  return saveMember(familyId, data, '');
}

export async function checkInMember(familyId, memberId) {
  if (!memberId) throw new Error('Select a member to check in.');
  await updateDoc(doc(db, 'families', familyId, 'members', memberId), {
    lastCheckInAt: new Date().toISOString(),
    updatedAt: serverTimestamp()
  });
}

export async function deleteMember(familyId, memberId) {
  await deleteDoc(doc(db, 'families', familyId, 'members', memberId));
}

/* ==========================================================================
   MEDICINES CRUD & STOCK UPDATES
   ========================================================================== */
export async function saveMedicine(familyId, data, medicineId = '') {
  const cleanName = String(data.name || '').trim();
  const cleanDosage = String(data.dosage || '').trim();
  const validSlots = ['morning', 'afternoon', 'night'];
  const incomingSlots = Array.isArray(data.slots) && data.slots.length > 0
    ? data.slots.map((s) => String(s).toLowerCase()).filter((s) => validSlots.includes(s))
    : [validSlots.includes(String(data.timing || '').toLowerCase()) ? String(data.timing).toLowerCase() : 'morning'];

  if (!data.memberId) throw new Error('Please select a family member.');
  if (!cleanName) throw new Error('Medicine name is required.');
  if (!cleanDosage) throw new Error('Dosage label is required.');
  if (incomingSlots.length === 0) throw new Error('Select at least one daily time slot.');

  const imageUrlRaw = String(data.imageUrl || '').trim();
  const imageUrlSafe = imageUrlRaw ? safeUrl(imageUrlRaw) : '';

  const payload = {
    memberId: data.memberId,
    name: cleanName,
    genericComposition: String(data.genericComposition || '').trim(),
    dosage: cleanDosage,
    purposeTag: String(data.purposeTag || '').trim(),
    mealTiming: String(data.mealTiming || 'After Food').trim(),
    timing: incomingSlots[0],
    slots: incomingSlots,
    pillShape: String(data.pillShape || 'round').toLowerCase(),
    pillColorHex: /^#[0-9A-Fa-f]{6}$/.test(String(data.pillColorHex || '')) ? data.pillColorHex : '#60A5FA',
    pillColorName: String(data.pillColorName || 'Sky Blue').trim(),
    imageUrl: imageUrlSafe,
    stockCount: Math.max(0, Math.floor(Number(data.stockCount) || 0)),
    stockUnit: String(data.stockUnit || 'Tablets').trim(),
    dosesPerDay: incomingSlots.length,
    refillThreshold: Math.max(1, Math.floor(Number(data.refillThreshold) || 5)),
    prescribedBy: String(data.prescribedBy || '').trim(),
    instructions: String(data.instructions || '').trim(),
    active: data.active !== false,
    updatedAt: serverTimestamp()
  };

  if (medicineId) {
    await updateDoc(doc(db, 'families', familyId, 'medicines', medicineId), payload);
    return medicineId;
  }
  const ref = await addDoc(famCol(familyId, 'medicines'), {
    ...payload,
    createdAt: serverTimestamp()
  });
  return ref.id;
}

export async function addMedicine(familyId, data) {
  return saveMedicine(familyId, data, '');
}

export async function updateMedicineStock(familyId, medicineId, newStockCount) {
  const safeCount = Math.max(0, Math.floor(Number(newStockCount) || 0));
  await updateDoc(doc(db, 'families', familyId, 'medicines', medicineId), {
    stockCount: safeCount,
    updatedAt: serverTimestamp()
  });
}

export async function addMedicineStock(familyId, medicineId, deltaQty) {
  const delta = Math.floor(Number(deltaQty) || 0);
  if (delta <= 0) throw new Error('Enter a quantity greater than 0.');
  await updateDoc(doc(db, 'families', familyId, 'medicines', medicineId), {
    stockCount: increment(delta),
    updatedAt: serverTimestamp()
  });
}

export async function deleteMedicine(familyId, medicineId) {
  await deleteDoc(doc(db, 'families', familyId, 'medicines', medicineId));
}

/* ==========================================================================
   DOSE LOGGING (ATOMIC LOG + STOCK DECREMENT / RESTORE)
   ========================================================================== */
export async function markDoseTaken(familyId, { medicineId, memberId, date, slot = 'morning', status = 'taken', loggedByUid }) {
  if (!medicineId || !memberId) {
    throw new Error('Medicine and member are required to log a dose.');
  }
  const cleanStatus = status === 'missed' ? 'missed' : 'taken';
  const cleanSlot = ['morning', 'afternoon', 'night'].includes(String(slot).toLowerCase())
    ? String(slot).toLowerCase()
    : 'morning';
  const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))
    ? String(date)
    : new Date().toISOString().slice(0, 10);

  const batch = writeBatch(db);
  const logId = `${cleanDate}_${medicineId}_${cleanSlot}`;
  const logRef = doc(db, 'families', familyId, 'doseLogs', logId);
  batch.set(logRef, {
    medicineId,
    memberId,
    date: cleanDate,
    slot: cleanSlot,
    status: cleanStatus,
    loggedByUid: loggedByUid || '',
    loggedAt: serverTimestamp()
  });

  if (cleanStatus === 'taken') {
    const medRef = doc(db, 'families', familyId, 'medicines', medicineId);
    batch.update(medRef, { stockCount: increment(-1), updatedAt: serverTimestamp() });
  }

  await batch.commit();
  return logId;
}

export async function undoDoseLog(familyId, { logId, medicineId, wasTaken }) {
  if (!logId) return;
  const batch = writeBatch(db);
  batch.delete(doc(db, 'families', familyId, 'doseLogs', logId));
  if (wasTaken && medicineId) {
    batch.update(doc(db, 'families', familyId, 'medicines', medicineId), {
      stockCount: increment(1),
      updatedAt: serverTimestamp()
    });
  }
  await batch.commit();
}

/* ==========================================================================
   VITALS CRUD (WITH NEUTRAL TARGET COMPARISON)
   ========================================================================== */
export function evaluateNeutralTargetFlag(member, type, valueStr) {
  if (!member) return 'NO_TARGET';
  if (type === 'BP') {
    const parts = String(valueStr || '').split('/');
    const sys = Number(parts[0]);
    const dia = Number(parts[1]);
    const sysMax = Number(member.bpSysMax);
    const diaMax = Number(member.bpDiaMax);
    if ((!sysMax && !diaMax) || (!sys && !dia)) return 'NO_TARGET';
    if ((sysMax && sys > sysMax) || (diaMax && dia > diaMax)) return 'ABOVE_TARGET';
    return 'WITHIN_TARGET';
  }
  if (type === 'Sugar') {
    const val = Number(String(valueStr || '').replace(/[^\d.]/g, ''));
    const maxF = Number(member.fastingSugarMax);
    const maxP = Number(member.postMealSugarMax);
    const target = maxP || maxF;
    if (!target || !val) return 'NO_TARGET';
    return val > target ? 'ABOVE_TARGET' : 'WITHIN_TARGET';
  }
  return 'NO_TARGET';
}

export async function addVital(familyId, data, memberObj = null) {
  const cleanType = String(data.type || '').trim();
  const cleanValue = String(data.value || '').trim();
  if (!data.memberId) throw new Error('Please select a family member.');
  if (!['BP', 'Sugar', 'SpO2', 'Temp'].includes(cleanType)) {
    throw new Error('Invalid vital type selected.');
  }
  if (!cleanValue) throw new Error('Please enter a reading value.');

  const defaultUnits = { BP: 'mmHg', Sugar: 'mg/dL', SpO2: '%', Temp: '°F' };
  const targetFlag = evaluateNeutralTargetFlag(memberObj, cleanType, cleanValue);

  const ref = await addDoc(famCol(familyId, 'vitals'), {
    memberId: data.memberId,
    type: cleanType,
    value: cleanValue,
    unit: String(data.unit || '').trim() || defaultUnits[cleanType] || '',
    sugarType: cleanType === 'Sugar' ? String(data.sugarType || 'Fasting') : '',
    pulse: cleanNum(data.pulse),
    weight: cleanNum(data.weight),
    notes: String(data.notes || '').trim(),
    customFlag: targetFlag,
    recordedAt: serverTimestamp()
  });
  return ref.id;
}

export async function deleteVital(familyId, vitalId) {
  await deleteDoc(doc(db, 'families', familyId, 'vitals', vitalId));
}

/* ==========================================================================
   LAB REPORTS CRUD
   ========================================================================== */
export async function addLabReport(familyId, data) {
  const cleanTitle = String(data.title || '').trim();
  if (!data.memberId) throw new Error('Please select a family member.');
  if (!cleanTitle) throw new Error('Report title is required.');

  const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(String(data.reportDate || ''))
    ? String(data.reportDate)
    : new Date().toISOString().slice(0, 10);

  const rawUrl = String(data.fileUrl || '').trim();
  const validatedUrl = rawUrl ? safeUrl(rawUrl) : '';
  if (rawUrl && !validatedUrl) {
    throw new Error('Report link must start with https:// or http://');
  }

  const ref = await addDoc(famCol(familyId, 'labReports'), {
    memberId: data.memberId,
    title: cleanTitle,
    category: String(data.category || 'Blood Test').trim(),
    labName: String(data.labName || '').trim(),
    reportDate: cleanDate,
    fileUrl: validatedUrl,
    notes: String(data.notes || '').trim(),
    createdAt: serverTimestamp()
  });
  return ref.id;
}

export async function deleteLabReport(familyId, reportId) {
  await deleteDoc(doc(db, 'families', familyId, 'labReports', reportId));
}

/* ==========================================================================
   DOCTOR APPOINTMENTS CRUD
   ========================================================================== */
export async function saveAppointment(familyId, data, apptId = '') {
  if (!data.memberId) throw new Error('Please select a family member.');
  const cleanDoc = String(data.doctorName || '').trim();
  if (!cleanDoc) throw new Error('Doctor name is required.');
  const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(String(data.date || ''))
    ? String(data.date)
    : new Date().toISOString().slice(0, 10);

  const payload = {
    memberId: data.memberId,
    doctorName: cleanDoc,
    specialty: String(data.specialty || '').trim(),
    clinic: String(data.clinic || '').trim(),
    date: cleanDate,
    time: String(data.time || '10:30').trim(),
    purpose: String(data.purpose || '').trim(),
    questions: String(data.questions || '').trim(),
    notes: String(data.notes || '').trim(),
    status: String(data.status || 'UPCOMING').toUpperCase(),
    updatedAt: serverTimestamp()
  };

  if (apptId) {
    await updateDoc(doc(db, 'families', familyId, 'appointments', apptId), payload);
    return apptId;
  }
  const ref = await addDoc(famCol(familyId, 'appointments'), {
    ...payload,
    createdAt: serverTimestamp()
  });
  return ref.id;
}

export async function deleteAppointment(familyId, apptId) {
  await deleteDoc(doc(db, 'families', familyId, 'appointments', apptId));
}

/* ==========================================================================
   DAILY ROUTINE & WELLNESS (WATER, WALK, MEALS, SLEEP & MOOD)
   ========================================================================== */
export async function saveDailyRoutine(familyId, memberId, dateStr, patch) {
  if (!memberId) throw new Error('Member ID is required.');
  const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))
    ? String(dateStr)
    : new Date().toISOString().slice(0, 10);
  const docId = `${cleanDate}_${memberId}`;
  const ref = doc(db, 'families', familyId, 'dailyRoutines', docId);
  await setDoc(ref, {
    memberId,
    date: cleanDate,
    ...patch,
    updatedAt: serverTimestamp()
  }, { merge: true });
  return docId;
}

/* ==========================================================================
   FAMILY SETTINGS (SINGLE DOC: families/{familyId}/settings/hub)
   ========================================================================== */
export async function saveSettings(familyId, settingsObj) {
  const ref = doc(db, 'families', familyId, 'settings', 'hub');
  await setDoc(ref, {
    ...settingsObj,
    updatedAt: serverTimestamp()
  }, { merge: true });
}
