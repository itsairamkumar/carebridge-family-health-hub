/**
 * ============================================================================
 * CareBridge Family Health Hub — Firebase Authentication & RBAC (js/auth.js)
 * ============================================================================
 * Multi-Family Email/Password Auth with Join Codes, 4-Role RBAC
 * (ADMIN, CO_CAREGIVER, PARENT, ATTENDANT), Team Directory Sync & Audit Logs.
 */

import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  sendPasswordResetEmail,
  updateProfile
} from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js';
import {
  addDoc,
  arrayUnion,
  collection,
  deleteDoc,
  doc,
  getDoc,
  serverTimestamp,
  setDoc,
  updateDoc
} from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js';
import { auth, db } from './firebase.js';

let isSigningUp = false;
let suppressAuthWatch = false;
let activeWatchHandler = null;

export const DEMO_JOIN_CODE = 'CB-DEMO';
const DEMO_PASS = 'Demo@1234';

export const DEMO_ROLE_ACCOUNTS = {
  ADMIN: {
    role: 'ADMIN',
    email: 'demo.admin@carebridge.app',
    username: 'admin.ananya',
    fullName: 'Ananya Mehta (Family Admin)',
    linkedParentIds: 'ALL',
    placeholderDocId: null
  },
  PARENT: {
    role: 'PARENT',
    email: 'demo.parent@carebridge.app',
    username: 'parents.mehta',
    fullName: 'Rajesh & Sunita Mehta',
    linkedParentIds: 'demo_dad,demo_mom',
    placeholderDocId: 'demo_role_parent'
  },
  CO_CAREGIVER: {
    role: 'CO_CAREGIVER',
    email: 'demo.sibling@carebridge.app',
    username: 'rohan.sibling',
    fullName: 'Rohan Mehta (Co-Caregiver)',
    linkedParentIds: 'ALL',
    placeholderDocId: 'demo_role_co_caregiver'
  },
  ATTENDANT: {
    role: 'ATTENDANT',
    email: 'demo.nurse@carebridge.app',
    username: 'nurse.kavita',
    fullName: 'Sister Kavita Nair (Attendant)',
    linkedParentIds: 'demo_dad,demo_mom',
    placeholderDocId: 'demo_role_attendant'
  }
};

export const ALLOWED_ROLES = ['ADMIN', 'CO_CAREGIVER', 'PARENT', 'ATTENDANT'];

/**
 * Normalize legacy ("owner", "caregiver") and uppercase role strings to strict RBAC enum.
 */
export function normalizeRole(rawRole) {
  const r = String(rawRole || '').trim().toUpperCase();
  if (r === 'OWNER' || r === 'ADMIN') return 'ADMIN';
  if (r === 'CAREGIVER' || r === 'CO_CAREGIVER' || r === 'CO-CAREGIVER' || r === 'SIBLING') return 'CO_CAREGIVER';
  if (r === 'PARENT') return 'PARENT';
  if (r === 'ATTENDANT' || r === 'NURSE') return 'ATTENDANT';
  return 'ADMIN';
}

export function generateJoinCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = 'CB-';
  for (let i = 0; i < 4; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

function deriveUsername(email, customUsername) {
  const cleanCustom = String(customUsername || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');
  if (cleanCustom.length >= 3) return cleanCustom.slice(0, 24);
  const local = String(email || 'member').split('@')[0].toLowerCase().replace(/[^a-z0-9._-]/g, '');
  return (local || 'member').slice(0, 24);
}

/**
 * Translate Firebase Auth error codes into friendly UI messages.
 */
export function formatAuthError(err) {
  const code = (err && err.code) || '';
  switch (code) {
    case 'auth/email-already-in-use':
      return 'An account with this email already exists. Please sign in instead.';
    case 'auth/invalid-email':
      return 'Please enter a valid email address.';
    case 'auth/weak-password':
      return 'Password / PIN must be at least 6 characters (Firebase Auth requirement).';
    case 'auth/invalid-credential':
    case 'auth/user-not-found':
    case 'auth/wrong-password':
      return 'Incorrect email or password. Please check and try again.';
    case 'auth/too-many-requests':
      return 'Too many failed attempts. Account temporarily throttled — try again shortly.';
    case 'auth/network-request-failed':
      return 'Network error. Please check your internet connection.';
    default:
      return (err && err.message) || 'Authentication failed. Please try again.';
  }
}

async function logAuthAudit(familyId, actor, action, details) {
  if (!familyId) return;
  try {
    await addDoc(collection(db, 'families', familyId, 'auditLogs'), {
      Timestamp: new Date().toISOString(),
      Username: actor.username || actor.email || 'user',
      Role: actor.role || 'ADMIN',
      Action: action,
      Details: details,
      createdAt: serverTimestamp()
    });
  } catch { /* non-fatal */ }
}

export async function getUserProfile(uid) {
  if (!uid) return null;
  const snap = await getDoc(doc(db, 'users', uid));
  return snap.exists() ? { id: snap.id, ...snap.data() } : null;
}

export async function getActiveFamilyId(uid) {
  const profile = await getUserProfile(uid);
  return profile ? (profile.activeFamilyId || null) : null;
}

export async function getFamilyDetails(familyId) {
  if (!familyId) return null;
  const snap = await getDoc(doc(db, 'families', familyId));
  return snap.exists() ? { id: snap.id, ...snap.data() } : null;
}

/**
 * Ensure family has a Join Code + joinCodes/{code} lookup doc, and ensure
 * the authenticated user has an authoritative teamMembers/{uid} RBAC record.
 */
async function reconcileFamilyAndMember(user, baseUserDoc) {
  const uid = user.uid;
  const familyId = baseUserDoc.activeFamilyId;
  if (!familyId) return { family: null, memberDoc: null };

  let family = await getFamilyDetails(familyId);
  if (family && !family.joinCode) {
    const newCode = generateJoinCode();
    try {
      await updateDoc(doc(db, 'families', familyId), { joinCode: newCode });
      await setDoc(doc(db, 'joinCodes', newCode), {
        familyId,
        createdAt: serverTimestamp()
      });
      family = { ...family, joinCode: newCode };
    } catch { /* ignore if rules restrict */ }
  } else if (family && family.joinCode) {
    // Ensure joinCodes lookup doc exists for families created before rule publish
    try {
      const codeRef = doc(db, 'joinCodes', family.joinCode);
      const codeSnap = await getDoc(codeRef);
      if (!codeSnap.exists()) {
        await setDoc(codeRef, { familyId, createdAt: serverTimestamp() });
      }
    } catch { /* non-fatal */ }
  }

  const teamRef = doc(db, 'families', familyId, 'teamMembers', uid);
  const teamSnap = await getDoc(teamRef);
  const nowIso = new Date().toISOString();

  if (teamSnap.exists()) {
    const data = teamSnap.data();
    const normRole = normalizeRole(data.Role || baseUserDoc.role);
    if (String(data.Status || 'ACTIVE').toUpperCase() === 'INACTIVE') {
      return { family, memberDoc: { ...data, UserID: uid, Role: normRole, Status: 'INACTIVE' } };
    }
    if (data.Role !== normRole) {
      try { await updateDoc(teamRef, { Role: normRole }); } catch { /* ignore */ }
    }
    return {
      family,
      memberDoc: {
        UserID: uid,
        Username: data.Username || deriveUsername(user.email, baseUserDoc.username),
        FullName: data.FullName || baseUserDoc.name || user.displayName || 'Family Member',
        Email: data.Email || user.email || '',
        Role: normRole,
        LinkedParentIDs: data.LinkedParentIDs || 'ALL',
        Status: String(data.Status || 'ACTIVE').toUpperCase(),
        LastLogin: data.LastLogin || nowIso
      }
    };
  }

  // Backfill teamMembers/{uid} for accounts created before full RBAC directory
  const seededMember = {
    UserID: uid,
    Username: deriveUsername(user.email, baseUserDoc.username),
    FullName: baseUserDoc.name || user.displayName || 'Primary Caregiver',
    Email: (user.email || baseUserDoc.email || '').toLowerCase(),
    Role: normalizeRole(baseUserDoc.role || (family && family.ownerUid === uid ? 'ADMIN' : 'CO_CAREGIVER')),
    LinkedParentIDs: baseUserDoc.linkedParentIds || 'ALL',
    Status: 'ACTIVE',
    LastLogin: nowIso,
    createdAt: serverTimestamp()
  };
  try {
    await setDoc(teamRef, seededMember);
  } catch { /* non-fatal */ }

  return { family, memberDoc: seededMember };
}

/**
 * Sign Up:
 * - familyMode === 'create': creates isolated family + joinCode + ADMIN account
 * - familyMode === 'join': joins existing family via joinCode with chosen Role
 *   (CO_CAREGIVER | PARENT | ATTENDANT), auto-creating a Parent profile row when Role === 'PARENT'.
 */
export async function signupUser(name, email, password, familyName, options = {}) {
  const cleanName = String(name || '').trim();
  const cleanEmail = String(email || '').trim().toLowerCase();
  const familyMode = String(options.familyMode || 'create').trim().toLowerCase();
  const joinCode = String(options.joinCode || '').trim().toUpperCase();
  const username = deriveUsername(cleanEmail, options.username);
  const cleanFamily = String(familyName || '').trim() || `${cleanName}'s Family Care Hub`;

  const joinRoles = ['CO_CAREGIVER', 'PARENT', 'ATTENDANT'];
  const requestedRole = normalizeRole(options.accountRole || 'CO_CAREGIVER');
  const finalRole = familyMode === 'join'
    ? (joinRoles.includes(requestedRole) ? requestedRole : 'CO_CAREGIVER')
    : 'ADMIN';

  if (!cleanName) throw new Error('Full Name is required.');
  if (!cleanEmail) throw new Error('Email Address is required.');
  if (!password || String(password).length < 6) {
    throw new Error('Password / PIN must be at least 6 characters.');
  }
  if (familyMode === 'join' && !/^CB-[A-Z0-9]{4}$/.test(joinCode)) {
    throw new Error('Please enter a valid Family Join Code (e.g. CB-7K2M).');
  }

  isSigningUp = true;
  try {
    const cred = await createUserWithEmailAndPassword(auth, cleanEmail, password);
    const uid = cred.user.uid;

    try {
      await updateProfile(cred.user, { displayName: cleanName });
    } catch { /* non-fatal */ }

    let targetFamilyId = '';
    let finalJoinCode = '';
    let linkedParentIds = 'ALL';

    if (familyMode === 'join') {
      const codeSnap = await getDoc(doc(db, 'joinCodes', joinCode));
      if (!codeSnap.exists() || !codeSnap.data().familyId) {
        throw new Error('Family Join Code not found. Please check the code with your Family Admin.');
      }
      targetFamilyId = codeSnap.data().familyId;
      finalJoinCode = joinCode;

      // Add new member's UID to families/{familyId}.memberUids
      await updateDoc(doc(db, 'families', targetFamilyId), {
        memberUids: arrayUnion(uid)
      });

      // When a PARENT signs up, automatically create their tracked Parent profile & scope them to it
      if (finalRole === 'PARENT') {
        const firstWord = cleanName.split(/\s+/)[0] || 'Parent';
        const parentRef = await addDoc(collection(db, 'families', targetFamilyId, 'members'), {
          FullName: cleanName,
          RelationLabel: firstWord,
          Age: '',
          Gender: '',
          BloodGroup: '',
          Allergies: '',
          ConditionsNote: `Auto-added on signup (Parent · Join Code ${finalJoinCode})`,
          PrimaryDoctorName: '',
          PrimaryDoctorPhone: '',
          HospitalName: '',
          EmergencyNote: '',
          BPTargetSysMax: '',
          BPTargetDiaMax: '',
          FastingSugarMax: '',
          PostMealSugarMax: '',
          LastCheckInAt: '',
          Status: 'ACTIVE',
          MemberRole: 'PARENT',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp()
        });
        linkedParentIds = parentRef.id;
      }
    } else {
      finalJoinCode = generateJoinCode();
      const familyRef = await addDoc(collection(db, 'families'), {
        familyName: cleanFamily,
        joinCode: finalJoinCode,
        ownerUid: uid,
        memberUids: [uid],
        createdAt: serverTimestamp()
      });
      targetFamilyId = familyRef.id;

      await setDoc(doc(db, 'joinCodes', finalJoinCode), {
        familyId: targetFamilyId,
        createdAt: serverTimestamp()
      });

      // Seed default Hub Settings document
      await setDoc(doc(db, 'families', targetFamilyId, 'settings', 'hub'), {
        family_name: cleanFamily,
        emergency_primary_name: cleanName,
        emergency_primary_phone: '',
        local_pharmacy_name: 'Neighbourhood Pharmacy',
        local_pharmacy_whatsapp: '',
        default_refill_alert_days: 5,
        missed_dose_grace_mins: 90,
        timezone: 'Asia/Kolkata',
        caregiver_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata',
        morning_pulse_hour: 10,
        updatedAt: serverTimestamp()
      });
    }

    const nowIso = new Date().toISOString();
    const userDoc = {
      name: cleanName,
      username,
      email: cleanEmail,
      role: finalRole,
      linkedParentIds,
      activeFamilyId: targetFamilyId,
      createdAt: serverTimestamp()
    };
    await setDoc(doc(db, 'users', uid), userDoc);

    // Register member in family's RBAC directory (visible in Users & RBAC and Family Care Team)
    const teamDoc = {
      UserID: uid,
      Username: username,
      FullName: cleanName,
      Email: cleanEmail,
      Role: finalRole,
      LinkedParentIDs: linkedParentIds,
      Status: 'ACTIVE',
      LastLogin: nowIso,
      createdAt: serverTimestamp()
    };
    await setDoc(doc(db, 'families', targetFamilyId, 'teamMembers', uid), teamDoc);

    await logAuthAudit(
      targetFamilyId,
      { username, role: finalRole },
      familyMode === 'join' ? 'SIGNUP_JOINED' : 'FAMILY_CREATED',
      familyMode === 'join'
        ? `Joined family via code ${finalJoinCode} as ${finalRole}`
        : `Created family "${cleanFamily}" (Join Code: ${finalJoinCode})`
    );

    return {
      user: cred.user,
      familyId: targetFamilyId,
      joinCode: finalJoinCode,
      profile: {
        uid,
        username,
        fullName: cleanName,
        email: cleanEmail,
        role: finalRole,
        linkedParentIds,
        status: 'ACTIVE'
      }
    };
  } finally {
    isSigningUp = false;
  }
}

/**
 * Sign In existing user, enforce ACTIVE status, and record LastLogin + AuditLog.
 */
export async function loginUser(email, password) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail || !password) {
    throw new Error('Email and password are required.');
  }
  const cred = await signInWithEmailAndPassword(auth, cleanEmail, password);
  const baseProfile = await getUserProfile(cred.user.uid);
  if (!baseProfile || !baseProfile.activeFamilyId) {
    return { user: cred.user, familyId: null, profile: null };
  }

  const { memberDoc } = await reconcileFamilyAndMember(cred.user, baseProfile);
  if (memberDoc && memberDoc.Status === 'INACTIVE') {
    await signOut(auth);
    throw new Error('This account has been deactivated by your Family Admin.');
  }

  const nowIso = new Date().toISOString();
  try {
    await updateDoc(doc(db, 'families', baseProfile.activeFamilyId, 'teamMembers', cred.user.uid), {
      LastLogin: nowIso
    });
  } catch { /* non-fatal */ }

  await logAuthAudit(
    baseProfile.activeFamilyId,
    { username: (memberDoc && memberDoc.Username) || cleanEmail, role: (memberDoc && memberDoc.Role) || 'ADMIN' },
    'LOGIN',
    'Signed in via Firebase Auth'
  );

  return {
    user: cred.user,
    familyId: baseProfile.activeFamilyId,
    profile: memberDoc
  };
}

export async function sendPasswordReset(email) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail) throw new Error('Please enter your registered email address.');
  await sendPasswordResetEmail(auth, cleanEmail);
}

export async function logoutUser() {
  await signOut(auth);
}

async function waitForUserProfile(uid, attempts = 10, delayMs = 250) {
  for (let i = 0; i < attempts; i++) {
    const profile = await getUserProfile(uid);
    if (profile && profile.activeFamilyId) return profile;
    if (!isSigningUp && i >= 1) return profile;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return getUserProfile(uid);
}

async function signInOrCreateDemoAuth(acct) {
  try {
    const cred = await signInWithEmailAndPassword(auth, acct.email, DEMO_PASS);
    return cred.user;
  } catch (err) {
    const code = (err && err.code) || '';
    if (code === 'auth/invalid-credential' || code === 'auth/user-not-found' || code === 'auth/invalid-login-credentials') {
      const cred = await createUserWithEmailAndPassword(auth, acct.email, DEMO_PASS);
      try {
        await updateProfile(cred.user, { displayName: acct.fullName });
      } catch { /* non-fatal */ }
      return cred.user;
    }
    throw err;
  }
}

/**
 * 1-Click Live Firebase Demo Login for any of the 4 roles:
 * ADMIN | PARENT | CO_CAREGIVER | ATTENDANT
 * Auto-creates & seeds the shared "Mehta Family Care Hub (Demo)" (CB-DEMO) on first use.
 */
export async function loginDemoRole(roleKey, seedCallback) {
  const normKey = normalizeRole(roleKey);
  const targetAcct = DEMO_ROLE_ACCOUNTS[normKey] || DEMO_ROLE_ACCOUNTS.ADMIN;

  suppressAuthWatch = true;
  try {
    let currentUser = await signInOrCreateDemoAuth(targetAcct);
    let codeSnap = await getDoc(doc(db, 'joinCodes', DEMO_JOIN_CODE));
    let demoFamilyId = codeSnap.exists() ? codeSnap.data().familyId : '';

    // Bootstrap shared demo showcase family if CB-DEMO has never been created yet
    if (!demoFamilyId) {
      const adminAcct = DEMO_ROLE_ACCOUNTS.ADMIN;
      if (normKey !== 'ADMIN') {
        currentUser = await signInOrCreateDemoAuth(adminAcct);
      }
      const adminUid = currentUser.uid;
      const nowIso = new Date().toISOString();

      const famRef = await addDoc(collection(db, 'families'), {
        familyName: 'Mehta Family Care Hub (Demo)',
        joinCode: DEMO_JOIN_CODE,
        ownerUid: adminUid,
        memberUids: [adminUid],
        createdAt: serverTimestamp()
      });
      demoFamilyId = famRef.id;

      await setDoc(doc(db, 'joinCodes', DEMO_JOIN_CODE), {
        familyId: demoFamilyId,
        createdAt: serverTimestamp()
      });

      await setDoc(doc(db, 'families', demoFamilyId, 'settings', 'hub'), {
        family_name: 'Mehta Family Care Hub (Demo)',
        emergency_primary_name: 'Ananya Mehta',
        emergency_primary_phone: '+919876543210',
        local_pharmacy_name: 'Apollo Neighbourhood Pharmacy',
        local_pharmacy_whatsapp: '919876543210',
        default_refill_alert_days: 5,
        missed_dose_grace_mins: 90,
        timezone: 'Asia/Kolkata',
        caregiver_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata',
        morning_pulse_hour: 10,
        updatedAt: serverTimestamp()
      });

      await setDoc(doc(db, 'users', adminUid), {
        name: adminAcct.fullName,
        username: adminAcct.username,
        email: adminAcct.email,
        role: 'ADMIN',
        linkedParentIds: 'ALL',
        activeFamilyId: demoFamilyId,
        createdAt: serverTimestamp()
      });

      await setDoc(doc(db, 'families', demoFamilyId, 'teamMembers', adminUid), {
        UserID: adminUid,
        Username: adminAcct.username,
        FullName: adminAcct.fullName,
        Email: adminAcct.email,
        Role: 'ADMIN',
        LinkedParentIDs: 'ALL',
        Status: 'ACTIVE',
        LastLogin: nowIso,
        createdAt: serverTimestamp()
      });

      if (typeof seedCallback === 'function') {
        await seedCallback(demoFamilyId, {
          uid: adminUid,
          username: adminAcct.username,
          email: adminAcct.email,
          role: 'ADMIN',
          linkedParentIds: 'ALL'
        });
      }

      if (normKey !== 'ADMIN') {
        currentUser = await signInOrCreateDemoAuth(targetAcct);
      }
    }

    // Ensure target demo account is a member of demoFamilyId with clean RBAC profile
    const uid = currentUser.uid;
    const nowIso = new Date().toISOString();
    await updateDoc(doc(db, 'families', demoFamilyId), {
      memberUids: arrayUnion(uid)
    });

    await setDoc(doc(db, 'users', uid), {
      name: targetAcct.fullName,
      username: targetAcct.username,
      email: targetAcct.email,
      role: targetAcct.role,
      linkedParentIds: targetAcct.linkedParentIds,
      activeFamilyId: demoFamilyId,
      updatedAt: serverTimestamp()
    }, { merge: true });

    await setDoc(doc(db, 'families', demoFamilyId, 'teamMembers', uid), {
      UserID: uid,
      Username: targetAcct.username,
      FullName: targetAcct.fullName,
      Email: targetAcct.email,
      Role: targetAcct.role,
      LinkedParentIDs: targetAcct.linkedParentIds,
      Status: 'ACTIVE',
      LastLogin: nowIso,
      updatedAt: serverTimestamp()
    }, { merge: true });

    // Remove static showcase placeholder doc once the real demo role account joins
    if (targetAcct.placeholderDocId) {
      try {
        await deleteDoc(doc(db, 'families', demoFamilyId, 'teamMembers', targetAcct.placeholderDocId));
      } catch { /* ignore */ }
    }

    // If ADMIN opened an existing demo family whose records were cleared, re-seed automatically
    if (normKey === 'ADMIN' && typeof seedCallback === 'function') {
      const dadSnap = await getDoc(doc(db, 'families', demoFamilyId, 'members', 'demo_dad'));
      if (!dadSnap.exists()) {
        await seedCallback(demoFamilyId, {
          uid,
          username: targetAcct.username,
          email: targetAcct.email,
          role: 'ADMIN',
          linkedParentIds: 'ALL'
        });
      }
    }

    await logAuthAudit(
      demoFamilyId,
      { username: targetAcct.username, role: targetAcct.role },
      'DEMO_ROLE_LOGIN',
      `Entered live showcase as ${targetAcct.role} (${targetAcct.fullName})`
    );
  } finally {
    suppressAuthWatch = false;
  }

  if (activeWatchHandler && auth.currentUser) {
    await activeWatchHandler(auth.currentUser);
  }
}

/**
 * Listen to Firebase Auth state changes and pass normalized RBAC session info.
 */
export function watchAuth(callback) {
  const handleUser = async (user) => {
    if (suppressAuthWatch) return;
    if (!user) {
      callback({ user: null, profile: null, familyId: null, family: null });
      return;
    }
    try {
      const baseDoc = await waitForUserProfile(user.uid);
      if (!baseDoc || !baseDoc.activeFamilyId) {
        callback({
          user,
          profile: null,
          familyId: null,
          family: null,
          error: new Error('No family workspace linked to this account.')
        });
        return;
      }

      const { family, memberDoc } = await reconcileFamilyAndMember(user, baseDoc);
      if (memberDoc && memberDoc.Status === 'INACTIVE') {
        await signOut(auth);
        callback({
          user: null,
          profile: null,
          familyId: null,
          family: null,
          error: new Error('Your account is inactive. Please contact your Family Admin.')
        });
        return;
      }

      const normalizedProfile = {
        uid: user.uid,
        username: (memberDoc && memberDoc.Username) || deriveUsername(user.email, baseDoc.username),
        fullName: (memberDoc && memberDoc.FullName) || baseDoc.name || user.displayName || 'Family Member',
        email: (memberDoc && memberDoc.Email) || user.email || '',
        role: normalizeRole((memberDoc && memberDoc.Role) || baseDoc.role),
        linkedParentIds: (memberDoc && memberDoc.LinkedParentIDs) || baseDoc.linkedParentIds || 'ALL',
        status: (memberDoc && memberDoc.Status) || 'ACTIVE'
      };

      callback({
        user,
        profile: normalizedProfile,
        familyId: baseDoc.activeFamilyId,
        family
      });
    } catch (err) {
      callback({ user, profile: null, familyId: null, family: null, error: err });
    }
  };

  activeWatchHandler = handleUser;
  return onAuthStateChanged(auth, handleUser);
}
