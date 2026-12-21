importScripts('common.js');

const DEFAULTS = { enabled: true, idleMinutes: 2, notify: true };
const SAVER_URL = chrome.runtime.getURL('screensaver.html');

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULTS, ...settings };
}

// Chrome's idle API accepts a minimum of 15 seconds.
async function applyIdleInterval() {
  const s = await getSettings();
  chrome.idle.setDetectionInterval(Math.max(15, Math.round(s.idleMinutes * 60)));
}

// How the counts are shown (Chrome allows only one colour per badge):
//   - Only ONE kind of task:  Chrome's own badge only, icon stays the normal Taskglow icon.
//         only in progress -> BLUE badge      only overdue -> RED badge
//   - BOTH kinds at once:     in progress -> BLUE count drawn on the extension icon,
//                             overdue     -> RED Chrome badge.
// Tasks marked done, or not started yet, are never counted.
function drawIcon(size, count) {
  const k = size / 32;
  const g = new OffscreenCanvas(size, size).getContext('2d');
  g.fillStyle = '#3b5bdb';
  g.beginPath();
  g.arc(15 * k, 15 * k, 14 * k, 0, Math.PI * 2);
  g.fill();
  const label = count > 99 ? '99+' : String(count);
  const fontPx = label.length === 1 ? 20 : label.length === 2 ? 16 : 12;
  g.fillStyle = '#ffffff';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.font = `bold ${fontPx * k}px sans-serif`;
  g.fillText(label, 15 * k, 16 * k);
  return g.getImageData(0, 0, size, size);
}

// 0 = the normal icon; otherwise the in-progress count to draw on it.
const iconCount = (active, overdue) => (active > 0 && overdue > 0 ? Math.min(active, 100) : 0);

// Everything the badge shows is a pure function of (active, overdue). We remember the
// last pair in session storage, so waking the worker never repaints an unchanged
// badge and the browser's UI process is not poked for nothing.
async function runUpdate() {
  const tasks = await loadTasks();
  const now = Date.now();
  await reconcileNotifications(tasks, now);
  let active = 0;
  let overdue = 0;
  let next = Infinity; // next moment the numbers change by themselves

  for (const t of tasks) {
    if (t.done) continue;
    if (t.end < now) overdue++;
    else if (t.start <= now) { active++; if (t.end < next) next = t.end; }
    else if (t.start < next) next = t.start;
  }

  if (next === Infinity) chrome.alarms.clear('badge');
  else chrome.alarms.create('badge', { when: next + 500 });

  const key = `${active}|${overdue}`;
  const { badgeKey } = await chrome.storage.session.get('badgeKey');
  if (badgeKey === key) return;

  const parts = [];
  if (active) parts.push(`${active} in progress`);
  if (overdue) parts.push(`${overdue} overdue`);

  // Badge: the overdue count if there is one (red), otherwise the in-progress count (blue).
  const badgeCount = overdue > 0 ? overdue : active;
  const jobs = [
    chrome.action.setBadgeText({ text: badgeCount === 0 ? '' : badgeCount > 99 ? '99+' : String(badgeCount) }),
    chrome.action.setBadgeBackgroundColor({ color: overdue > 0 ? '#e03131' : '#3b5bdb' }),
    chrome.action.setTitle({
      title: parts.length ? `Taskglow: ${parts.join(', ')}` : 'Taskglow: nothing due right now'
    })
  ];
  const [pa, po] = badgeKey ? badgeKey.split('|').map(Number) : [-1, -1];
  const want = iconCount(active, overdue);
  if (!badgeKey || iconCount(pa, po) !== want) {
    jobs.push(chrome.action.setIcon(
      want === 0
        ? { path: { 16: 'icon16.png', 32: 'icon32.png', 48: 'icon48.png' } }
        : { imageData: { 16: drawIcon(16, want), 32: drawIcon(32, want), 48: drawIcon(48, want) } }
    ));
  }
  if (!badgeKey) jobs.push(chrome.action.setBadgeTextColor({ color: '#ffffff' })); // never changes
  await Promise.all(jobs);
  await chrome.storage.session.set({ badgeKey: key });
}

// ---------- notifications ----------
// Blue "started" when a task's start time arrives, red "overdue" when its end time
// passes without the task being marked done. A per-task record remembers which
// moment was already announced, so nothing repeats; new, edited or shifted tasks are
// re-armed silently, and crossings older than 30 minutes (browser was closed) are
// recorded without a popup.
const STALE_MS = 30 * 60 * 1000;
const hhmm = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const cap = (p) => p.charAt(0).toUpperCase() + p.slice(1);

function notify(kind, tasks) {
  const overdue = kind === 'overdue';
  const base = {
    type: 'basic',
    iconUrl: overdue ? 'notify-overdue.png' : 'notify-start.png',
    priority: overdue ? 2 : 1,
    requireInteraction: overdue // red warnings stay until you dismiss them
  };
  if (tasks.length <= 3) {
    for (const t of tasks) {
      chrome.notifications.create(`tg:${kind}:${t.id}`, {
        ...base,
        title: overdue ? '🔴 Task overdue' : '🔵 Task started',
        message: t.title,
        contextMessage: overdue
          ? `Was due at ${hhmm(t.end)} · ${cap(t.priority)} priority`
          : `${hhmm(t.start)} → ${hhmm(t.end)} · ${cap(t.priority)} priority`
      });
    }
  } else {
    chrome.notifications.create(`tg:${kind}:summary`, {
      ...base,
      title: `${overdue ? '🔴' : '🔵'} ${tasks.length} tasks ${overdue ? 'overdue' : 'started'}`,
      message: tasks.slice(0, 4).map((t) => t.title).join('\n') + (tasks.length > 4 ? `\n+ ${tasks.length - 4} more` : '')
    });
  }
}

async function reconcileNotifications(tasks, now) {
  const { notified = {} } = await chrome.storage.local.get('notified');
  const next = {};
  const started = [];
  const overdue = [];
  let changed = false;

  for (const t of tasks) {
    const sig = `${t.start}|${t.end}`;
    let rec = notified[t.id];
    if (!rec || rec.sig !== sig) {
      // New, edited or shifted: treat the present as the baseline (no popup).
      rec = { sig, s: t.start <= now ? 1 : 0, o: t.end < now ? 1 : 0 };
      changed = true;
    } else if (!t.done) {
      if (t.end < now && !rec.o) {
        rec = { sig, s: 1, o: 1 };
        changed = true;
        if (now - t.end <= STALE_MS) overdue.push(t);
      } else if (t.start <= now && !rec.s) {
        rec = { sig, s: 1, o: rec.o };
        changed = true;
        if (now - t.start <= STALE_MS) started.push(t);
      }
    }
    next[t.id] = rec;
  }
  if (Object.keys(next).length !== Object.keys(notified).length) changed = true; // pruned deleted tasks
  if (changed) await chrome.storage.local.set({ notified: next });

  if (started.length || overdue.length) {
    const { notify: enabled } = await getSettings();
    if (enabled) {
      if (started.length) notify('started', started);
      if (overdue.length) notify('overdue', overdue);
    }
  }
}

chrome.notifications.onClicked.addListener(async (id) => {
  chrome.notifications.clear(id);
  const url = chrome.runtime.getURL('tasks.html');
  const [tab] = await chrome.tabs.query({ url });
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
});

// Alarm, storage change and startup can fire together: run updates one at a time.
let queue = Promise.resolve();
function updateBadge() {
  queue = queue.then(runUpdate).catch((e) => console.error('Taskglow update failed', e));
  return queue;
}

// Burst writes (e.g. several edits in a row) collapse into one update.
let badgeTimer = null;
function scheduleBadge() {
  clearTimeout(badgeTimer);
  badgeTimer = setTimeout(updateBadge, 150);
}

async function openSaver(force = false) {
  const settings = await getSettings();
  if (!force && !settings.enabled) return;

  const existing = await chrome.tabs.query({ url: SAVER_URL });
  if (existing.length > 0) return;

  await chrome.windows.create({ url: SAVER_URL, state: 'fullscreen' });
}

// Cheap configuration that must be present every time the worker starts.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
applyIdleInterval();

// Real work only when something actually changed.
chrome.runtime.onInstalled.addListener(updateBadge);
chrome.runtime.onStartup.addListener(updateBadge);

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'badge') updateBadge();
});

chrome.storage.onChanged.addListener((changes) => {
  if (changes.settings) applyIdleInterval();
  if (changes.tasks) scheduleBadge();
});

chrome.idle.onStateChanged.addListener((state) => {
  if (state === 'idle') openSaver(false);
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'preview') openSaver(true);
});
