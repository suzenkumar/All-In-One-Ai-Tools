/*
 * Firebase configuration for Google sign-in and cross-device accounts.
 *
 * HOW TO ENABLE CLOUD ACCOUNTS (free Spark plan):
 * 1. Go to https://console.firebase.google.com/ and create a project.
 * 2. Project settings (gear icon) -> General -> Your apps -> Web app (</>).
 * 3. Register the app and copy the firebaseConfig values into the object below.
 * 4. Authentication -> Sign-in method: enable Email/Password and Google.
 * 5. Firestore Database -> Create database -> production mode, then paste the
 *    rules from README.md ("Cloud sign-in").
 * 6. Authentication -> Settings -> Authorized domains: add localhost and your
 *    deployed domain.
 *
 * Leave the values empty to keep the demo's local, device-only accounts.
 */
window.FIREBASE_CONFIG = {
  apiKey: "AIzaSyA1-wVu0OzTUYJIb-2jEx8AEqadOxBVS2U",
  authDomain: "fir-config-5cb53.firebaseapp.com",
  projectId: "fir-config-5cb53",
  storageBucket: "fir-config-5cb53.firebasestorage.app",
  messagingSenderId: "508980828792",
  appId: "1:508980828792:web:c7f151d3d85c0c0b4f6b8d"
};
