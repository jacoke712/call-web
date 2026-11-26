# 📞 Call Web

A website for calling friends, like FaceTime in your browser.

- Pick a **call name** (e.g. `jack`). It's saved on your device.
- Type a friend's call name and tap 📞 for a **voice call** or 🎥 for a **video call**.
- Their screen **rings**, and they tap Answer or Decline.
- In a call you can mute, turn your camera off, flip the camera, and hang up.
- Your friend needs the site open to get your call.
- The first device to use a name keeps it. If you clear Safari's website data, you'll need a new name.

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
