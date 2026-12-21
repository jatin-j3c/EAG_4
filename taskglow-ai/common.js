// Shared helpers for the popup, the tasks tab, the background worker and the screen saver.
const PRIORITY_RANK = { high: 0, medium: 1, low: 2 };
const STATUS_RANK = { active: 0, overdue: 1, upcoming: 2 };

// A task is only "done" when the user marks it done (task.done === true).
// Time never completes a task: once its end time passes it simply becomes "overdue".
function statusOf(task, now) {
  if (task.done) return 'done';
  if (task.end < now) return 'overdue';
  if (task.start <= now) return 'active';
  return 'upcoming';
}

// Order: In progress -> Overdue -> Upcoming.
// Inside each group: priority (high first), then end time, then start time.
function sortTasks(tasks, now = Date.now()) {
  return [...tasks].sort((a, b) => {
    const sa = STATUS_RANK[statusOf(a, now)] ?? 3;
    const sb = STATUS_RANK[statusOf(b, now)] ?? 3;
    if (sa !== sb) return sa - sb;
    const pa = PRIORITY_RANK[a.priority];
    const pb = PRIORITY_RANK[b.priority];
    if (pa !== pb) return pa - pb;
    if (a.end !== b.end) return a.end - b.end;
    return a.start - b.start;
  });
}

// Shift a task later by deltaMs, keeping its duration.
// If it would still end in the past (an overdue task), it is rescheduled
// to end deltaMs from now instead.
function shiftTask(task, deltaMs, now = Date.now()) {
  const duration = task.end - task.start;
  let end = task.end + deltaMs;
  if (end < now) end = now + deltaMs;
  return { start: end - duration, end };
}

async function loadTasks() {
  const { tasks = [] } = await chrome.storage.local.get('tasks');
  return tasks;
}

async function saveTasks(tasks) {
  await chrome.storage.local.set({ tasks });
}

function formatDateTime(ms) {
  return new Date(ms).toLocaleString([], {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
  });
}

function formatDuration(ms) {
  const mins = Math.max(1, Math.round(ms / 60000));
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function timingText(task, now = Date.now()) {
  const s = statusOf(task, now);
  if (s === 'done') return 'Completed';
  if (s === 'active') return `Ends in ${formatDuration(task.end - now)}`;
  if (s === 'overdue') return `Overdue by ${formatDuration(now - task.end)}`;
  return `Starts in ${formatDuration(task.start - now)}`;
}

// Value for <input type="datetime-local"> in local time.
function toLocalInputValue(ms) {
  const d = new Date(ms);
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
}
