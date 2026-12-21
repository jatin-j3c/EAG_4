const MAX_TASKS = 7;
const GROUPS = [
  { key: 'active', label: 'In progress' },
  { key: 'overdue', label: 'Overdue' },
  { key: 'upcoming', label: 'Up next' }
];

const timeEl = document.getElementById('time');
const dateEl = document.getElementById('date');
const tasksEl = document.getElementById('tasks');
const stage = document.getElementById('stage');

let tasks = [];
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

function renderClock() {
  const now = new Date();
  timeEl.textContent = now.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  dateEl.textContent = now.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
}

function makeCard(task, status, now) {
  const card = document.createElement('div');
  card.className = `card ${task.priority} ${status}`;

  const main = document.createElement('div');
  main.className = 'main';
  const title = document.createElement('div');
  title.className = 'title';
  title.textContent = task.title;
  const range = document.createElement('div');
  range.className = 'range';
  range.textContent = `${formatDateTime(task.start)} → ${formatDateTime(task.end)}`;
  main.append(title, range);

  const side = document.createElement('div');
  side.className = 'side';
  const pill = document.createElement('span');
  pill.className = `pill ${task.priority}`;
  pill.textContent = task.priority;
  const countdown = document.createElement('div');
  countdown.className = 'countdown';
  countdown.textContent = timingText(task, now);
  side.append(pill, countdown);

  card.append(main, side);
  return card;
}

function renderTasks() {
  const now = Date.now();
  const pending = sortTasks(tasks.filter((t) => !t.done), now);
  tasksEl.replaceChildren();

  if (pending.length === 0) {
    const p = document.createElement('p');
    p.className = 'empty';
    p.textContent = 'Nothing on your list. Enjoy the quiet.';
    tasksEl.append(p);
    return;
  }

  const shown = pending.slice(0, MAX_TASKS);
  for (const g of GROUPS) {
    const inGroup = shown.filter((t) => statusOf(t, now) === g.key);
    if (inGroup.length === 0) continue;
    const h = document.createElement('h2');
    h.className = 'group-title';
    h.textContent = g.label;
    tasksEl.append(h);
    for (const t of inGroup) tasksEl.append(makeCard(t, g.key, now));
  }

  if (pending.length > shown.length) {
    const more = document.createElement('p');
    more.className = 'more';
    more.textContent = `+ ${pending.length - shown.length} more`;
    tasksEl.append(more);
  }
}

// Gently shift the layout so no pixels stay lit in the same place for hours.
function drift() {
  const x = (Math.random() - 0.5) * 6; // vw
  const y = (Math.random() - 0.5) * 6; // vh
  stage.style.transform = `translate(${x}vw, ${y}vh)`;
}

async function refresh() {
  tasks = await loadTasks();
  renderTasks();
}

// Exit on user activity, after a short grace period so the input that
// woke the machine doesn't instantly close the window.
let armed = false;
let lastX = null;
let lastY = null;
setTimeout(() => { armed = true; }, 1500);

async function exitSaver() {
  if (!armed) return;
  try {
    const win = await chrome.windows.getCurrent();
    await chrome.windows.remove(win.id);
  } catch (e) {
    window.close();
  }
}

window.addEventListener('mousemove', (e) => {
  if (lastX === null) { lastX = e.screenX; lastY = e.screenY; return; }
  if (Math.abs(e.screenX - lastX) + Math.abs(e.screenY - lastY) > 8) exitSaver();
});
window.addEventListener('mousedown', exitSaver, { passive: true });
window.addEventListener('keydown', exitSaver, { passive: true });
window.addEventListener('touchstart', exitSaver, { passive: true });
window.addEventListener('wheel', exitSaver, { passive: true });

chrome.storage.onChanged.addListener((changes) => {
  if (changes.tasks) {
    tasks = changes.tasks.newValue || [];
    renderTasks();
  }
});

renderClock();
refresh();
// One timer, aligned to the minute (the clock and countdowns only change
// per minute), and idle while the window is hidden.
function tick() {
  if (!document.hidden) {
    renderClock();
    renderTasks();
    if (!reduceMotion) drift();
  }
  setTimeout(tick, 60000 - (Date.now() % 60000) + 50);
}
setTimeout(tick, 60000 - (Date.now() % 60000) + 50);
