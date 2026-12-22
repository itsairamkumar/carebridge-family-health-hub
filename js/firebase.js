/**
 * CareBridge Family Health Hub — Firebase Initialization (js/firebase.js)
 * Modular Firebase SDK v11 via CDN (zero build step, GitHub Pages ready).
 */

import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js';
import { getAuth } from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js';
import { getFirestore } from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js';

const firebaseConfig = {
  apiKey: 'AIzaSyD97suvtQ808TgHmX_G3SXFaaQfSrZ_-AI',
  authDomain: 'carebridge-hub.firebaseapp.com',
  projectId: 'carebridge-hub',
  storageBucket: 'carebridge-hub.firebasestorage.app',
  messagingSenderId: '227364293780',
  appId: '1:227364293780:web:370826476eee4703ea7881'
};

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app);
