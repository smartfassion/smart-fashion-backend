/* Firebase Cloud Messaging service worker for Smart Fashion & Gadgets. */
importScripts('https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js');

firebase.initializeApp({
  apiKey: 'AIzaSyA5OwM63Iuk1N06JVNL9yK-6zbrqKNEK28',
  authDomain: 'rafi-website.firebaseapp.com',
  projectId: 'rafi-website',
  storageBucket: 'rafi-website.firebasestorage.app',
  messagingSenderId: '413373972853',
  appId: '1:413373972853:web:564f3aabe9937b6f9f933c'
});

const messaging = firebase.messaging();
messaging.onBackgroundMessage(payload => {
  const data = payload.data || {};
  const title = data.title || 'Smart Fashion & Gadgets';
  const options = {
    body: data.body || 'আপনার স্টোরে নতুন আপডেট এসেছে।',
    tag: data.tag || 'smart-fashion-update',
    data: { url: data.url || 'https://smartfassion.github.io/smart-fashion-backend/#admin' },
    icon: 'https://smartfassion.github.io/smart-fashion-backend/favicon.ico'
  };
  return self.registration.showNotification(title, options);
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) ||
    'https://smartfassion.github.io/smart-fashion-backend/#admin';
  event.waitUntil((async () => {
    const windows = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if ('focus' in client) {
        await client.focus();
        if ('navigate' in client) await client.navigate(target);
        return;
      }
    }
    if (clients.openWindow) await clients.openWindow(target);
  })());
});
