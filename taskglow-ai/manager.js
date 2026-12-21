// Task manager UI, shared by the toolbar popup (popup.html) and the full tab (tasks.html).
const $ = (id) => document.getElementById(id);
const DEFAULT_SETTINGS = { enabled: true, idleMinutes: 2, notify: true };
const IS_TAB = document.body.dataset.mode === 'tab';

const SHIFT_OPTIONS = [
  [30, '+30 minutes'],
  [60, '+1 hour'],
  [180, '+3 hours'],
  [1440, '+1 day'],
  [10080, '+1 week']
];

let editingId = null;
let filter = 'pending';

/* ---------- storage helpers ---------- */

async function updateTask(id, fn) {
  const all = await loadTasks();
  const task = all.find((t) => t.id === id);
  if (!task) return;
  fn(task);
  await saveTasks(all);
}

/* ---------- form (add + edit) ---------- */

function showError(msg) {
  $('error').textContent = msg || '';
  $('error').hidden = !msg;
}

function setWhen(startMs, endMs) {
  const [sd, st] = toLocalInputValue(startMs).split('T');
  const [ed, et] = toLocalInputValue(endMs).split('T');
  $('startDate').value = sd;
  $('startTime').value = st;
  $('endDate').value = ed;
  $('endTime').value = et;
}

function readWhen() {
  const ms = (d, t) => (d && t ? new Date(`${d}T${t}`).getTime() : NaN);
  return {
    start: ms($('startDate').value, $('startTime').value),
    end: ms($('endDate').value, $('endTime').value)
  };
}

function resetForm() {
  editingId = null;
  const now = Date.now();
  $('title').value = '';
  setWhen(now, now + 60 * 60 * 1000);
  $('priority').value = 'medium';
  $('formTitle').textContent = 'Add a task';
  $('submitBtn').textContent = 'Add task';
  $('cancelEdit').hidden = true;
  $('taskForm').classList.remove('editing');
  showError('');
}

function startEdit(task) {
  editingId = task.id;
  $('title').value = task.title;
  setWhen(task.start, task.end);
  $('priority').value = task.priority;
  $('formTitle').textContent = 'Edit task';
  $('submitBtn').textContent = 'Save changes';
  $('cancelEdit').hidden = false;
  $('taskForm').classList.add('editing');
  showError('');
  window.scrollTo({ top: 0, behavior: 'smooth' });
  $('title').focus();
  render();
}

$('taskForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const title = $('title').value.trim();
  const { start, end } = readWhen();
  if (!title) return showError('Please enter a task name.');
  if (Number.isNaN(start) || Number.isNaN(end)) return showError('Please set a start and end time.');
  if (end <= start) return showError('End time must be after the start time.');
  showError('');

  const priority = $('priority').value;
  if (editingId) {
    await updateTask(editingId, (t) => {
      t.title = title;
      t.start = start;
      t.end = end;
      t.priority = priority;
    });
  } else {
    const tasks = await loadTasks();
    tasks.push({ id: crypto.randomUUID(), title, start, end, priority, done: false });
    await saveTasks(tasks);
  }
  resetForm();
  render();
});

$('cancelEdit').addEventListener('click', () => {
  resetForm();
  render();
});

/* ---------- list ---------- */

function statusLabel(status) {
  return {
    active: 'In progress',
    overdue: 'Overdue',
    upcoming: 'Upcoming',
    done: 'Done'
  }[status];
}

function makeItem(t, now) {
  const status = statusOf(t, now);
  const li = document.createElement('li');
  li.className = `task ${t.priority}${t.done ? ' done' : ''}${t.id === editingId ? ' editing' : ''}`;

  const check = document.createElement('input');
  check.type = 'checkbox';
  check.checked = !!t.done;
  check.title = t.done ? 'Mark as not done' : 'Mark as done';
  check.addEventListener('change', () => updateTask(t.id, (x) => { x.done = check.checked; }));

  const body = document.createElement('div');
  body.className = 'body';

  const name = document.createElement('div');
  name.className = 'name';
  name.textContent = t.title;

  const meta = document.createElement('div');
  meta.className = 'meta';
  const badge = document.createElement('span');
  badge.className = `badge ${status}`;
  badge.textContent = statusLabel(status);
  const prio = document.createElement('span');
  prio.className = 'badge';
  prio.textContent = t.priority;
  meta.append(badge, prio, `${formatDateTime(t.start)} → ${formatDateTime(t.end)}`);

  body.append(name, meta);

  if (!t.done) {
    const timing = document.createElement('div');
    timing.className = `timing ${status}`;
    timing.textContent = timingText(t, now);
    body.append(timing);
  }

  const actions = document.createElement('div');
  actions.className = 'actions';

  const doneBtn = document.createElement('button');
  doneBtn.type = 'button';
  if (t.done) {
    doneBtn.textContent = 'Undo';
    doneBtn.title = 'Move back to pending';
  } else {
    doneBtn.textContent = '✓ Done';
    doneBtn.className = 'done-btn';
    doneBtn.title = 'Mark as completed';
  }
  doneBtn.addEventListener('click', () => updateTask(t.id, (x) => { x.done = !x.done; }));
  actions.append(doneBtn);

  if (!t.done) {
    const shift = document.createElement('select');
    shift.title = 'Move this task later (keeps its duration)';
    const first = document.createElement('option');
    first.value = '';
    first.textContent = 'Shift later…';
    shift.append(first);
    for (const [mins, label] of SHIFT_OPTIONS) {
      const o = document.createElement('option');
      o.value = String(mins);
      o.textContent = label;
      shift.append(o);
    }
    shift.addEventListener('change', () => {
      const mins = parseInt(shift.value, 10);
      if (!mins) return;
      updateTask(t.id, (x) => {
        const r = shiftTask(x, mins * 60000, Date.now());
        x.start = r.start;
        x.end = r.end;
      });
    });
    actions.append(shift);
  }

  const edit = document.createElement('button');
  edit.type = 'button';
  edit.textContent = 'Edit';
  edit.addEventListener('click', () => startEdit(t));
  actions.append(edit);

  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'danger';
  del.textContent = 'Delete';
  del.addEventListener('click', async () => {
    if (editingId === t.id) resetForm();
    await saveTasks((await loadTasks()).filter((x) => x.id !== t.id));
  });
  actions.append(del);

  body.append(actions);
  li.append(check, body);
  return li;
}

const PAGE = 100;
let shown = PAGE;
let renderQueued = false;

// Many storage events in a row (or the form + list updating together) -> one paint.
function render() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; draw(); });
}

async function draw() {
  const all = await loadTasks();
  const now = Date.now();
  const pending = sortTasks(all.filter((t) => !t.done), now);
  const done = all.filter((t) => t.done).sort((a, b) => b.end - a.end);
  const overdue = pending.filter((t) => t.end < now).length;

  $('summary').textContent =
    pending.length === 0
      ? 'Nothing pending.'
      : `${pending.length} pending` + (overdue ? ` · ${overdue} overdue` : '');

  const opts = $('filter').options;
  opts[0].textContent = `Pending (${pending.length})`;
  opts[1].textContent = `Completed (${done.length})`;
  opts[2].textContent = `All (${all.length})`;
  $('filter').value = filter;
  $('clearDone').hidden = done.length === 0;

  const list = filter === 'pending' ? pending : filter === 'done' ? done : [...pending, ...done];

  const ul = $('taskList');
  const frag = document.createDocumentFragment();
  for (const t of list.slice(0, shown)) frag.append(makeItem(t, now));
  if (list.length > shown) {
    const more = document.createElement('button');
    more.type = 'button';
    more.textContent = `Show ${Math.min(PAGE, list.length - shown)} more (${list.length - shown} hidden)`;
    more.addEventListener('click', () => { shown += PAGE; render(); });
    const li = document.createElement('li');
    li.append(more);
    frag.append(li);
  }
  ul.replaceChildren(frag);

  const empty = $('empty');
  empty.hidden = list.length > 0;
  empty.textContent =
    filter === 'done' ? 'No completed tasks yet.' : filter === 'all' ? 'No tasks yet.' : 'No pending tasks.';
}

$('filter').addEventListener('change', () => {
  filter = $('filter').value;
  shown = PAGE;
  render();
});

$('clearDone').addEventListener('click', async () => {
  if (!confirm('Delete all completed tasks?')) return;
  const remaining = (await loadTasks()).filter((t) => !t.done);
  if (editingId && !remaining.some((t) => t.id === editingId)) resetForm();
  await saveTasks(remaining);
});

// Keep popup and tab in sync, and keep countdowns fresh.
chrome.storage.onChanged.addListener((changes) => {
  if (changes.tasks) render();
});
// Countdown text changes once a minute. One timer, aligned to the minute boundary,
// that does nothing while the page is hidden and never redraws under an open dropdown.
let minuteTimer = null;
function scheduleMinute() {
  clearTimeout(minuteTimer);
  minuteTimer = setTimeout(() => {
    const a = document.activeElement;
    if (!document.hidden && !(a && a.closest && a.closest('#taskList'))) render();
    scheduleMinute();
  }, 60000 - (Date.now() % 60000) + 50);
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { clearTimeout(minuteTimer); minuteTimer = null; }
  else { render(); scheduleMinute(); }
});
scheduleMinute();

/* ---------- settings + header buttons ---------- */

async function initSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  const s = { ...DEFAULT_SETTINGS, ...settings };
  $('enabled').checked = s.enabled;
  $('notify').checked = s.notify;
  $('idleMinutes').value = s.idleMinutes;

  const save = async () => {
    const minutes = parseFloat($('idleMinutes').value);
    await chrome.storage.local.set({
      settings: {
        enabled: $('enabled').checked,
        notify: $('notify').checked,
        idleMinutes: Number.isFinite(minutes) && minutes >= 0.25 ? minutes : DEFAULT_SETTINGS.idleMinutes
      }
    });
  };
  $('enabled').addEventListener('change', save);
  $('notify').addEventListener('change', save);
  $('idleMinutes').addEventListener('change', save);
}

$('preview').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'preview' });
  if (document.body.dataset.mode === 'popup') window.close();
});

if (IS_TAB) {
  $('openTab').hidden = true;
} else {
  $('openTab').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('tasks.html') });
    window.close();
  });
}

// Time suggestions every 15 minutes (you can still type any exact time).
const slots = document.createElement('datalist');
slots.id = 'timeSlots';
for (let h = 0; h < 24; h++) {
  for (let m = 0; m < 60; m += 15) {
    const o = document.createElement('option');
    o.value = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    slots.append(o);
  }
}
document.body.append(slots);

// Close the native picker as soon as a value is chosen with the mouse.
// (Changes made by typing keep focus so you can finish typing.)
for (const id of ['startDate', 'startTime', 'endDate', 'endTime']) {
  const el = $(id);
  let lastKey = 0;
  el.addEventListener('keydown', () => { lastKey = Date.now(); });
  el.addEventListener('change', () => {
    if (Date.now() - lastKey > 600) el.blur();
  });
}

// Picking a start date or time moves the end to exactly 1 hour later
// (the end date rolls over to the next day automatically if needed).
function syncEnd() {
  const d = $('startDate').value;
  const t = $('startTime').value;
  if (!d || !t) return;
  const start = new Date(`${d}T${t}`).getTime();
  if (Number.isNaN(start)) return;
  const [ed, et] = toLocalInputValue(start + 60 * 60 * 1000).split('T');
  $('endDate').value = ed;
  $('endTime').value = et;
}
$('startDate').addEventListener('change', syncEnd);
$('startTime').addEventListener('change', syncEnd);

resetForm();
initSettings();
render();
