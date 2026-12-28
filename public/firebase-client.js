/**
 * Lazy-loads the official Firebase Web SDK (v11.9.1) from Google's CDN inside
 * the user's browser for Google Sign-In on the protected Moderation Console
 * and gated live moderation_cases updates.
 */
let sdkPromise = null;

export function normalizeLocalhostUrl() {
  const url = new URL(window.location.href);
  if (url.hostname === '127.0.0.1') {
    url.hostname = 'localhost';
    window.location.replace(url.toString());
    return null;
  }
  return url.toString();
}

export async function getFirebaseClient() {
  if (sdkPromise) return sdkPromise;
  sdkPromise = (async () => {
    const cfgRes = await fetch('/api/v1/config/firebase');
    if (!cfgRes.ok) throw new Error('Unable to load auth configuration.');
    const firebaseConfig = await cfgRes.json();

    const [{ initializeApp }, authMod, fsMod] = await Promise.all([
      import('https://www.gstatic.com/firebasejs/11.9.1/firebase-app.js'),
      import('https://www.gstatic.com/firebasejs/11.9.1/firebase-auth.js'),
      import('https://www.gstatic.com/firebasejs/11.9.1/firebase-firestore.js'),
    ]);

    const app = initializeApp(firebaseConfig);
    const auth = authMod.getAuth(app);
    const db = fsMod.getFirestore(app, firebaseConfig.firestoreDatabaseId);
    const provider = new authMod.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });

    return {
      app,
      auth,
      db,
      provider,
      signInWithPopup: authMod.signInWithPopup,
      signOut: authMod.signOut,
      onAuthStateChanged: authMod.onAuthStateChanged,
      collection: fsMod.collection,
      query: fsMod.query,
      orderBy: fsMod.orderBy,
      limit: fsMod.limit,
      onSnapshot: fsMod.onSnapshot,
    };
  })();
  return sdkPromise;
}
