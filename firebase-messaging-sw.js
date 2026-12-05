/* Firebase Cloud Messaging service worker for Smart Fashion & Gadgets */
importScripts('https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js');

firebase.initializeApp({
  apiKey: "AIzaSyA5OwM63Iuk1N06JVNL9yK-6zbrqKNEK28",
  authDomain: "rafi-website.firebaseapp.com",
  projectId: "rafi-website",
  storageBucket: "rafi-website.firebasestorage.app",
  messagingSenderId: "413373972853",
  appId: "1:413373972853:web:564f3aabe9937b6f9f933c",
  measurementId: "G-RYFDLGP15F"
});

const messaging = firebase.messaging();
messaging.onBackgroundMessage(payload => {
  const title = payload.notification?.title || payload.data?.title || "Smart Fashion & Gadgets";
  const options = {
    body: payload.notification?.body || payload.data?.body || "নতুন আপডেট এসেছে।",
    icon: "https://smartfassion.github.io/smart-fashion-backend/icon-192.png",
    badge: "https://smartfassion.github.io/smart-fashion-backend/icon-192.png",
    data: { url: payload.data?.url || "https://smartfassion.github.io/smart-fashion-backend/" },
    tag: payload.data?.type || "smart-fashion-update",
    renotify: true
  };
  return self.registration.showNotification(title, options);
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const target = event.notification.data?.url || "https://smartfassion.github.io/smart-fashion-backend/";
  event.waitUntil((async () => {
    const windows = await clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of windows) {
      if ("focus" in client) {
        if ("navigate" in client) await client.navigate(target);
        return client.focus();
      }
    }
    if (clients.openWindow) return clients.openWindow(target);
  })());
});
