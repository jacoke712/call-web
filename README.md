# 📞 FaceChat

A website for calling friends, like FaceTime in your browser.

- **Sign up / log in** on the front page. You must be logged in to use it.
- **Calls:** type a friend's username, tap 📞 for voice or 🎥 for video. Their screen rings.
- **Meetings:** tap *New meeting*, then 🔗 to invite. Up to **12 people**. Others join with the code (like `abc-defg`) or the link.
- Your friend needs the site open to get your call.
- **Messages:** tap 💬 to send private messages to friends, even when they're offline.
- **Group chats:** on the Chats tab tap 👥 New group. Rename it, add people, start a group call, or leave (up to 30 people).
- **Chat, reactions and ✋ raise hand** during calls and meetings.
- **Screen sharing** with 🖥️ (from a PC or Mac; iPads and phones can watch).
- **Profile pictures:** tap your name at the top to upload a photo or pick an emoji and colour.
- **Settings tab:** change password, log out everywhere, delete account, pick mic/camera, ringtones, do not disturb, appear offline, accent colour and text size.
- You can be logged in on your iPad and PC at the same time: both ring.
- Passwords are stored safely (hashed), never as plain text.

Runs on Cloudflare's **free** plan.

## How it works
- `public/index.html` is the website you see.
- `src/worker.js` is the Cloudflare Worker. It helps the two browsers find each other.
- The video and sound go straight from your browser to your friend's. They don't go through the server.

## Put it online (Windows)
1. Install **Node.js** (LTS) from https://nodejs.org
2. Make a free Cloudflare account at https://dash.cloudflare.com/sign-up
3. Open a terminal in this folder and run:
   ```
   npm install
   npx wrangler login
   npm run deploy
   ```
4. Wrangler gives you a link like `https://call-web.YOURNAME.workers.dev`. That's your website! 🎉

## Try it on your own computer
```
npm run dev
```
Then open http://localhost:8787 in two browser tabs.

## Optional: TURN (helps calls on school/work Wi-Fi)
Some networks block direct calls. Cloudflare TURN fixes that and has a free allowance.
1. In the Cloudflare dashboard go to **Realtime → TURN Server** and create a TURN key.
2. Run these and paste in each value when asked:
   ```
   npx wrangler secret put TURN_KEY_ID
   npx wrangler secret put TURN_KEY_API_TOKEN
   ```
3. Run `npm run deploy` again.

## Note
This calls other people **on the website**. It can't ring real phone numbers. That would need a paid service like Twilio.
