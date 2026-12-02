export const watchPage = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>C2000 Watch</title>
<style>
  :root { color-scheme: light dark; --muted: #536779; --line: #d4dee5; --accent: #006b68; --error: #a03925; }
  @media (prefers-color-scheme: dark) {
    :root { --muted: #a9b9c7; --line: #34434c; --accent: #74dbcb; --error: #ffa98f; }
  }
  * { box-sizing: border-box }
  body { margin: 0 auto; max-width: 800px; padding: 18px; font: 14px/1.5 Inter, system-ui, sans-serif; }
  h1 { font-size: 23px; margin: 0 } h2 { font-size: 15px; margin: 0; overflow-wrap: anywhere }
  header, section { border-bottom: 1px solid var(--line); padding-bottom: 14px }
  section { margin-top: 20px } section div { display: flex; align-items: baseline; justify-content: space-between; gap: 8px }
  #session, th, time, .pending { color: var(--muted) } #session { font-size: 12px; overflow-wrap: anywhere }
  #notice, .error { color: var(--error) } #notice:empty { display: none } .state { color: var(--accent) }
  table { width: 100%; border-collapse: collapse; margin-top: 8px; text-align: left; table-layout: fixed }
  th, td { padding: 6px 5px 6px 0; vertical-align: top; overflow-wrap: anywhere } th { font-size: 12px; font-weight: 500 }
  th:first-child { width: 39% } th:last-child { width: 6.8em }
  td { font: 13px/1.5 ui-monospace, monospace } time { font-size: 12px }
</style>
</head>
<body>
<header><h1>C2000 Watch</h1><div id="session"></div></header>
<p id="notice" role="status">Connecting…</p><main></main>
<script>
const notice = document.querySelector('#notice');
const token = location.hash.slice(1);
let lastSnapshot;
function element(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}
function renderCore(core) {
  const section = document.createElement('section');
  const header = document.createElement('div');
  header.append(element('h2', core.coreName), element('span', core.state, 'state'));
  const table = document.createElement('table');
  table.setAttribute('aria-label', core.coreName);
  const columns = table.createTHead().insertRow();
  for (const label of ['Register / variable', 'Last value', 'Sample time']) columns.append(element('th', label));
  const body = table.createTBody();
  for (const item of core.rows) {
    const row = body.insertRow();
    row.append(element('td', item.name), element('td', item.error ?? item.value ?? '—',
      item.error ? 'error' : item.observedAt ? '' : 'pending'));
    const cell = row.insertCell();
    if (item.observedAt) {
      const date = new Date(item.observedAt);
      const stamp = element('time', date.toLocaleTimeString([], {hour12: false}));
      stamp.dateTime = item.observedAt;
      stamp.title = date.toLocaleString() + ' · ' + item.observedAt;
      cell.append(stamp);
    } else cell.append(element('span', 'Awaiting read', 'pending'));
  }
  section.append(header, table);
  return section;
}
async function refresh() {
  try {
    const response = await fetch('/snapshot', { headers: {Authorization: 'Bearer ' + token}, cache: 'no-store' });
    if (!response.ok) {
      notice.textContent = 'Watch link unavailable. Open the current session link.';
      return;
    }
    const snapshot = await response.text();
    if (snapshot !== lastSnapshot) {
      const {sessionId, adapter, cores} = JSON.parse(snapshot);
      document.querySelector('#session').textContent = adapter + ' · ' + sessionId;
      document.querySelector('main').replaceChildren(...cores.map(renderCore));
      lastSnapshot = snapshot;
    }
    notice.textContent = '';
  } catch {
    notice.textContent = 'Disconnected. Displayed values are the last observations.';
  }
  setTimeout(refresh, 1000);
}
if (token) refresh(); else notice.textContent = 'Open the complete watch link from the debug session.';
</script>
</body></html>`;
