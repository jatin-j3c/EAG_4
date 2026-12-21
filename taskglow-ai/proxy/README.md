# Taskglow key proxy (keeps your API key out of the extension)

The extension talks to `http://127.0.0.1:8787` instead of Google. This small Node script reads your key from a file on
your computer, adds it to each request and forwards the request to Google. The key is never given to the extension,
never put in the repository, and never printed, logged or returned.

## One-time setup (Windows)

1. Create the key file **outside** the project, for example `C:\Users\<you>\.taskglow\.env`, containing one line:
   ```
   GEMINI_API_KEY=your_key_here
   ```
   (`proxy/.env.example` shows the format. A file holding only the key on a single line also works.)
2. Optional, only your account can read it (PowerShell):
   ```
   icacls "$env:USERPROFILE\.taskglow\.env" /inheritance:r /grant:r "$env:USERNAME:(R)"
   ```
3. In Taskglow: **AI quick add -> AI settings -> Provider: Gemini -> Key source: Local proxy**, then **Test proxy**.

## Every time you want to use AI features

Run the proxy (needs Node.js 18 or newer):

```
node proxy/proxy.js
```

or double-click `proxy/start-proxy.bat`. Leave the window open. The key file is re-read on every request, so you can
change the key without restarting.

Options: `--env <path>` (another key file, or set `TASKGLOW_ENV`), `--port <n>`, `--extension-id <id>`
(accept only your own extension; the id is on `chrome://extensions`).

## What it protects against

* Listens on `127.0.0.1` only, not on your network.
* Refuses any browser request whose origin is not a Chrome extension, so a web page cannot use your key through it.
* Forwards only `models/<name>:streamGenerateContent` and `:generateContent`; nothing else on Google's API.
* Ignores a key sent by the client; always uses the one from the file.
* Logs only the method, path and status code.

It does **not** protect against someone who can already read your files or run programs as you.
