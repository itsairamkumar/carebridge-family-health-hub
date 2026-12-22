/**
 * CareBridge Family Health Hub — Authentication Module (js/auth.js)
 * Email/Password auth with automatic isolated family provisioning in Firestore.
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
  doc,
  getDoc,
  serverTimestamp,
  setDoc,
  updateDoc
} from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js';
import { auth, db } from './firebase.js';

let isSigningUp = false;

/**
 * Translate Firebase Auth error codes into clear, friendly messages.
 */
export function formatAuthError(err) {
  const code = (err && err.code) || '';
  switch (code) {
    case 'auth/email-already-in-use':
      return 'An account with this email already exists. Please sign in instead.';
    case 'auth/invalid-email':
      return 'Please enter a valid email address.';
    case 'auth/weak-password':
      return 'Password must be at least 6 characters long.';
    case 'auth/invalid-credential':
    case 'auth/user-not-found':
    case 'auth/wrong-password':
      return 'Incorrect email or password. Please check and try again.';
    case 'auth/too-many-requests':
      return 'Too many attempts. Please wait a moment and try again.';
    case 'auth/network-request-failed':
      return 'Network error. Please check your internet connection.';
    default:
      return (err && err.message) || 'Authentication failed. Please try again.';
  }
}

/**
 * Read the user profile document from users/{uid}.
 */
export async function getUserProfile(uid) {
  if (!uid) return null;
  const snap = await getDoc(doc(db, 'users', uid));
  return snap.exists() ? { id: snap.id, ...snap.data() } : null;
}

/**
 * Return the activeFamilyId stored in users/{uid}.
 */
export async function getActiveFamilyId(uid) {
  const profile = await getUserProfile(uid);
  return profile ? (profile.activeFamilyId || null) : null;
}

/**
 * Read family metadata from families/{familyId}.
 */
export async function getFamilyDetails(familyId) {
  if (!familyId) return null;
  const snap = await getDoc(doc(db, 'families', familyId));
  return snap.exists() ? { id: snap.id, ...snap.data() } : null;
}

function generateJoinCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = 'CB-';
  for (let i = 0; i < 4; i++) code += chars.charAt(Math.floor(Math.random() * chars.length));
  return code;
}

/**
 * Create a Firebase Auth user and either:
 *  - familyMode === 'create': create a new isolated family doc + joinCode lookup (role: 'owner')
 *  - familyMode === 'join': join an existing family via joinCode with chosen Account Type
 */
export async function signupUser(name, email, password, familyName, options = {}) {
  const cleanName = String(name || '').trim();
  const cleanEmail = String(email || '').trim().toLowerCase();
  const familyMode = String(options.familyMode || 'create').toLowerCase();
  const joinCode = String(options.joinCode || '').trim().toUpperCase();
  const allowedJoinRoles = ['co_caregiver', 'parent', 'attendant'];
  const requestedRole = String(options.accountRole || 'co_caregiver').toLowerCase();
  const cleanFamily = String(familyName || '').trim() || `${cleanName}'s Family Hub`;

  if (!cleanName) throw new Error('Full name is required.');
  if (!cleanEmail) throw new Error('Email address is required.');
  if (!password || String(password).length < 6) {
    throw new Error('Password must be at least 6 characters.');
  }
  if (familyMode === 'join' && !/^CB-[A-Z0-9]{4}$/.test(joinCode)) {
    throw new Error('Enter a valid Family Join Code (e.g. CB-7K2M).');
  }

  isSigningUp = true;
  try {
    const cred = await createUserWithEmailAndPassword(auth, cleanEmail, password);
    const uid = cred.user.uid;

    try {
      await updateProfile(cred.user, { displayName: cleanName });
    } catch { /* non-fatal */ }

    let targetFamilyId = '';
    let finalRole = 'owner';
    let finalJoinCode = '';

    if (familyMode === 'join') {
      // Lookup familyId by Join Code (requires joinCodes rule in Firestore Console)
      const codeSnap = await getDoc(doc(db, 'joinCodes', joinCode));
      if (!codeSnap.exists()) {
        throw new Error('Family Join Code not found. Check the code with your Family Admin.');
      }
      targetFamilyId = codeSnap.data().familyId;
      finalJoinCode = joinCode;
      finalRole = allowedJoinRoles.includes(requestedRole) ? requestedRole : 'co_caregiver';

      // Add this user's UID to the family's memberUids list
      await updateDoc(doc(db, 'families', targetFamilyId), {
        memberUids: arrayUnion(uid)
      });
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

      // Save lightweight Join Code lookup document so family members can join securely
      try {
        await setDoc(doc(db, 'joinCodes', finalJoinCode), {
          familyId: targetFamilyId,
          createdAt: serverTimestamp()
        });
      } catch { /* non-fatal if joinCodes rule isn't published yet */ }
    }

    // Create users/{uid} document pointing to the family + chosen account type
    const userDoc = {
      name: cleanName,
      email: cleanEmail,
      role: finalRole,
      activeFamilyId: targetFamilyId,
      createdAt: serverTimestamp()
    };
    await setDoc(doc(db, 'users', uid), userDoc);

    // If joining as a PARENT, auto-create their tracked profile in members subcollection
    if (familyMode === 'join' && finalRole === 'parent') {
      try {
        await addDoc(collection(db, 'families', targetFamilyId, 'members'), {
          name: cleanName,
          relation: cleanName.split(/\s+/)[0] || 'Parent',
          age: 0,
          bloodGroup: '',
          createdAt: serverTimestamp()
        });
      } catch { /* non-fatal */ }
    }

    return {
      user: cred.user,
      familyId: targetFamilyId,
      joinCode: finalJoinCode,
      profile: { id: uid, ...userDoc }
    };
  } finally {
    isSigningUp = false;
  }
}

/**
 * Sign in an existing user and return { user, familyId, profile }.
 */
export async function loginUser(email, password) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail || !password) {
    throw new Error('Email and password are required.');
  }
  const cred = await signInWithEmailAndPassword(auth, cleanEmail, password);
  const profile = await getUserProfile(cred.user.uid);
  const familyId = profile ? (profile.activeFamilyId || null) : null;
  return { user: cred.user, familyId, profile };
}

/**
 * Send password reset email via Firebase Auth.
 */
export async function sendPasswordReset(email) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail) throw new Error('Please enter your registered email address.');
  await sendPasswordResetEmail(auth, cleanEmail);
}

/**
 * Sign out cleanly.
 */
export async function logoutUser() {
  await signOut(auth);
}

/**
 * Helper to avoid race condition right after signup before users/{uid} is created.
 */
async function waitForUserProfile(uid, attempts = 8, delayMs = 250) {
  for (let i = 0; i < attempts; i++) {
    const profile = await getUserProfile(uid);
    if (profile && profile.activeFamilyId) return profile;
    if (!isSigningUp && i >= 1) return profile;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return getUserProfile(uid);
}

/**
 * Subscribe to Firebase Auth state changes.
 * Passes { user, profile, familyId, family } (or { user: null, familyId: null }).
 */
export function watchAuth(callback) {
  return onAuthStateChanged(auth, async (user) => {
    if (!user) {
      callback({ user: null, profile: null, familyId: null, family: null });
      return;
    }
    try {
      const profile = await waitForUserProfile(user.uid);
      const familyId = profile ? (profile.activeFamilyId || null) : null;
      const family = familyId ? await getFamilyDetails(familyId) : null;
      callback({ user, profile, familyId, family });
    } catch (err) {
      callback({ user, profile: null, familyId: null, family: null, error: err });
    }
  });
}
