'use strict';
const $ = (id) => document.getElementById(id);

async function load() {
  const s = await browser.storage.local.get(['label', 'denyList', 'audit']);
  $('label').value = s.label || 'Firefox';
  $('deny').value = (s.denyList ?? CifPolicy.STARTER_DENY_LIST).join('\n');
  const rows = (s.audit ?? []).slice(-100).reverse();
  if (!rows.length) {
    const tr = document.createElement('tr');
    tr.append(Object.assign(document.createElement('td'), { colSpan: 4, className: 'empty', textContent: 'Nothing yet.' }));
    $('audit').replaceChildren(tr);
    return;
  }
  $('audit').replaceChildren(...rows.map((a) => {
    const tr = document.createElement('tr');
    for (const v of [new Date(a.t).toLocaleString(), a.tool + (a.action ? ` · ${a.action}` : ''), a.summary, a.host]) {
      const td = document.createElement('td');
      td.textContent = v;
      tr.append(td);
    }
    return tr;
  }));
}

$('save').addEventListener('click', async () => {
  const denyList = [...new Set($('deny').value.split('\n').map(CifPolicy.normalize).filter(Boolean))];
  await browser.storage.local.set({ label: $('label').value.trim() || 'Firefox', denyList });
  $('deny').value = denyList.join('\n');
  $('saved').classList.add('on');
  setTimeout(() => $('saved').classList.remove('on'), 1500);
});

load();
