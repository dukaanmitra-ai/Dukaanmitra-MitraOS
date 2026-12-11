
import { initializeApp } from 'firebase/app';
import { getAuth } from 'firebase/auth';
import { getFirestore } from 'firebase/firestore';

interface FirebaseAppletConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket: string;
  messagingSenderId: string;
  appId: string;
  firestoreDatabaseId?: string;
}

const localConfigModules = import.meta.glob<{ default: FirebaseAppletConfig }>(
  './firebase-applet-config.json',
  { eager: true },
);
const localConfig = localConfigModules['./firebase-applet-config.json']?.default;

const env = import.meta.env ?? {};
const firebaseConfig: FirebaseAppletConfig = localConfig ?? {
  apiKey: env.VITE_FIREBASE_API_KEY || 'demo-api-key',
  authDomain: env.VITE_FIREBASE_AUTH_DOMAIN || 'dukaanmitra-demo.firebaseapp.com',
  projectId: env.VITE_FIREBASE_PROJECT_ID || 'dukaanmitra-demo',
  storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET || 'dukaanmitra-demo.appspot.com',
  messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID || '000000000000',
  appId: env.VITE_FIREBASE_APP_ID || '1:000000000000:web:000000000000',
  firestoreDatabaseId: env.VITE_FIREBASE_DATABASE_ID,
};

// Initialize Firebase SDK
const app = initializeApp(firebaseConfig);
export const db = firebaseConfig.firestoreDatabaseId
  ? getFirestore(app, firebaseConfig.firestoreDatabaseId)
  : getFirestore(app);
export const auth = getAuth(app);
