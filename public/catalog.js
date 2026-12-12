const searchForm = document.getElementById('search-form');
const searchKeyword = document.getElementById('search-keyword');
const searchBrand = document.getElementById('search-brand');
const searchMaterial = document.getElementById('search-material');
const searchMinOverall = document.getElementById('search-min-overall');
const nameList = document.getElementById('string-names');
const searchMsg = document.getElementById('catalog-msg');
const searchResult = document.getElementById('search-result');
const searchCount = document.getElementById('search-count');
const searchList = document.getElementById('search-list');
const searchToggle = document.getElementById('search-toggle');
const searchListWrap = document.getElementById('search-list-wrap');

let searchCollapsed = false;
function setSearchCollapsed(collapsed) {
  searchCollapsed = collapsed;
  searchListWrap.hidden = collapsed;
  searchToggle.setAttribute('aria-expanded', String(!collapsed));
}

const stringForm = document.getElementById('string-form');
const stringMsg = document.getElementById('string-msg');
const stringReset = document.getElementById('string-reset');
const ratingFields = document.getElementById('rating-fields');

const compareTray = document.getElementById('compare-tray');
const compareCount = document.getElementById('compare-count');
const compareGo = document.getElementById('compare-go');
const compareClear = document.getElementById('compare-clear');
const compareSection = document.getElementById('compare-section');
const compareRadar = document.getElementById('compare-radar');
const compareLegend = document.getElementById('compare-legend');
const compareSpec = document.getElementById('compare-spec');

const MAX_COMPARE = 4;
const selected = new Map();

// 雷達圖軸（1–5 評分，越大越好；順時針排列）
const RADAR_AXES = [
  { key: 'comfort', label: 'search.comfort' },
  { key: 'tension_retention', label: 'search.tensionRetention' },
  { key: 'control_v2', label: 'search.control' },
  { key: 'power', label: 'search.power' },
  { key: 'feel', label: 'search.feel' },
  { key: 'overall', label: 'search.overall' },
  { key: 'spin', label: 'search.spin' },
];
// 最多 4 條對比線，各分配一種顏色
const CMP_COLORS = ['#9a6b3f', '#3f7d8c', '#8c5a7d', '#6b8c3f'];

const STAR_FIELDS = [
  { key: 'comfort', label: 'search.comfort' },
  { key: 'tension_retention', label: 'search.tensionRetention' },
  { key: 'power', label: 'search.power' },
  { key: 'spin', label: 'search.spin' },
  { key: 'feel', label: 'search.feel' },
  { key: 'control_v2', label: 'search.control' },
  { key: 'overall', label: 'search.overall' },
  { key: 'ss_cof_rating', label: 'search.s2sCOF' },
  { key: 'sb_cof_rating', label: 'search.s2bCOF' },
];

const NUMERIC_FIELDS = [
  'gauge', 'test_lbs', 'stiffness', 'tension_loss',
  'energy_return', 'spin_potential', 's2s_cof', 's2b_cof',
];

let canEdit = false;
let allStrings = [];
// 名稱 -> 球線物件。搜尋結果（可能含不在前 200 名內的球線）也要進這個索引，
// 否則篩選材質後勾選的球線找不到物件，比較就出不來。
const stringIndex = new Map();

/* -------------------- 星級評分下拉（管理表單） -------------------- */

STAR_FIELDS.forEach(({ key, label }) => {
  const field = document.createElement('div');
  field.className = 'field';
  const labelEl = document.createElement('label');
  labelEl.htmlFor = `s-${key}`;
  labelEl.textContent = t(label);
  const select = document.createElement('select');
  select.className = 'select';
  select.id = labelEl.htmlFor;
  const empty = document.createElement('option');
  empty.value = '';
  empty.textContent = t('catalog.unrated');
  select.appendChild(empty);
  for (let value = 1; value <= 5; value += 1) {
    const option = document.createElement('option');
    option.value = String(value);
    option.textContent = `${value} / 5`;
    select.appendChild(option);
  }
  field.append(labelEl, select);
  ratingFields.appendChild(field);
});

/* -------------------- 星級 / 內容渲染 -------------------- */

function stars(value) {
  if (value === null || value === undefined) return '—';
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1 || n > 5) return '—';
  const pct = (n / 5) * 100;
  return `<span class="star-stars" role="img" aria-label="${n}/5">` +
    `<span class="star-bg">☆☆☆☆☆</span>` +
    `<span class="star-fg" style="width:${pct}%">★★★★★</span>` +
    `</span>`;
}

function starRow(label, value) {
  return `<div class="star-row">
    <span class="star-label">${escapeHtml(label)}</span>
    <span class="star-value">${stars(value)}</span>
  </div>`;
}

function miniRadar(s) {
  const axes = RADAR_AXES;
  const cx = 110, cy = 100, R = 72;
  const angles = axes.map((_, i) => -Math.PI / 2 + i * 2 * Math.PI / axes.length);
  let grid = '';
  for (let ring = 1; ring <= 5; ring += 1) {
    const r = R * ring / 5;
    grid += `<polygon points="${angles.map((a) => `${cx + r * Math.cos(a)},${cy + r * Math.sin(a)}`).join(' ')}" fill="none" stroke="var(--line)" />`;
  }
  let labels = '';
  axes.forEach((axis, i) => {
    const a = angles[i];
    const lx = cx + (R + 18) * Math.cos(a);
    const ly = cy + (R + 18) * Math.sin(a);
    const anchor = Math.cos(a) > 0.3 ? 'start' : Math.cos(a) < -0.3 ? 'end' : 'middle';
    labels += `<line x1="${cx}" y1="${cy}" x2="${cx + R * Math.cos(a)}" y2="${cy + R * Math.sin(a)}" stroke="var(--line)" />`;
    labels += `<text x="${lx}" y="${ly}" text-anchor="${anchor}" dominant-baseline="middle" class="search-radar-label">${escapeHtml(t(axis.label))}</text>`;
  });
  const pts = axes.map((axis, i) => {
    const v = Math.min(5, Math.max(0, Number(s[axis.key]) || 0));
    const r = R * v / 5;
    return `${cx + r * Math.cos(angles[i])},${cy + r * Math.sin(angles[i])}`;
  }).join(' ');
  return `<svg viewBox="0 0 220 200" class="search-radar-svg" role="img" aria-label="${escapeHtml(t('search.radar'))}">${grid}${labels}<polygon points="${pts}" fill="#9a6b3f" fill-opacity=".18" stroke="#9a6b3f" stroke-width="2" /></svg>`;
}

function brandOf(name) {
  return (name || '').split(/\s+/)[0] || '';
}

function renderString(s) {
  const meta = [
    s.gauge ? `${t('search.gauge')} ${Number(s.gauge).toFixed(2)} mm` : '',
    s.test_lbs ? `${t('search.testLbs')} ${Number(s.test_lbs).toFixed(0)} lbs` : '',
    s.stiffness ? `${t('search.stiffness')} ${Number(s.stiffness).toFixed(1)}` : '',
  ].filter(Boolean).join(' · ');
  const extra = [
    s.tension_loss != null ? `${t('search.tensionLoss')} ${Number(s.tension_loss).toFixed(1)}%` : '',
    s.energy_return != null ? `${t('search.energyReturn')} ${Number(s.energy_return).toFixed(1)}%` : '',
    s.spin_potential != null ? `${t('search.spinPotential')} ${Number(s.spin_potential).toFixed(1)}` : '',
    s.s2s_cof != null ? `${t('search.s2sCOF')} ${Number(s.s2s_cof).toFixed(3)}` : '',
    s.s2b_cof != null ? `${t('search.s2bCOF')} ${Number(s.s2b_cof).toFixed(3)}` : '',
  ].filter(Boolean).join(' · ');
  return `
    <div class="search-item">
      <div class="search-head">
        <strong>${escapeHtml(s.name)}</strong>
        ${s.material ? `<span class="badge">${escapeHtml(s.material)}</span>` : ''}
        ${canEdit ? `<button type="button" class="link-btn" data-edit-string="${escapeHtml(s.name)}">${escapeHtml(t('catalog.editString'))}</button>` : ''}
      </div>
      ${meta ? `<div class="search-meta">${meta}</div>` : ''}
      <button type="button" class="search-radar-toggle" aria-expanded="false">
        <span>${escapeHtml(t('search.radar'))}</span><span aria-hidden="true">＋</span>
      </button>
      <div class="search-radar" hidden>${miniRadar(s)}</div>
      ${extra ? `<div class="search-extra">${extra}</div>` : ''}
      <div class="search-compare">
        <label class="cmp-check">
          <input type="checkbox" data-cmp-name="${escapeHtml(s.name)}" ${selected.has(s.name) ? 'checked' : ''} />
          <span>${escapeHtml(t('compare.add'))}</span>
        </label>
      </div>
    </div>`;
}

/* -------------------- 下拉 / datalist 選項 -------------------- */

function fillSelect(select, values, allLabel) {
  const current = select.value;
  select.replaceChildren();
  const first = document.createElement('option');
  first.value = '';
  first.textContent = allLabel;
  select.appendChild(first);
  values.forEach((value) => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = value;
    select.appendChild(option);
  });
  select.value = current;
}

function refreshOptions() {
  allStrings.forEach((s) => stringIndex.set(s.name, s));
  const materials = [...new Set(allStrings.map((s) => s.material).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const brands = [...new Set(allStrings.map((s) => brandOf(s.name)).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  fillSelect(searchMaterial, materials, t('search.materialAll'));
  fillSelect(searchBrand, brands, t('search.brandAll'));
  nameList.innerHTML = allStrings
    .map((s) => `<option value="${escapeHtml(s.name)}"></option>`)
    .join('');
}

/* -------------------- 資料載入 -------------------- */

async function loadAllStrings() {
  try {
    const res = await api('/api/catalog/strings', { method: 'POST', body: JSON.stringify({ keyword: '', limit: 2000 }) });
    if (res.ok) {
      allStrings = res.data.strings || [];
      refreshOptions();
    }
  } catch {
    /* 忽略：下拉選項少一點不影響搜尋 */
  }
}

async function loadIdentity() {
  try {
    const res = await api('/api/me');
    if (!res.ok) return;
    canEdit = Boolean(res.data.is_stringer);
    document.getElementById('catalog-admin').hidden = !canEdit;
    document.getElementById('catalog-signin').hidden = canEdit;
  } catch {
    /* 忽略 */
  }
}

/* -------------------- 搜尋 -------------------- */

async function runSearch() {
  hideMessage(searchMsg);
  const payload = {
    keyword: searchKeyword.value.trim(),
    brand: searchBrand.value,
    material: searchMaterial.value,
    min_overall: searchMinOverall.value ? Number(searchMinOverall.value) : null,
    limit: 200,
  };
  try {
    const res = await api('/api/catalog/strings', { method: 'POST', body: JSON.stringify(payload) });
    if (!res.ok) {
      showMessage(searchMsg, errText(res.data));
      return;
    }
    const strings = res.data.strings || [];
    strings.forEach((s) => stringIndex.set(s.name, s));
    searchResult.hidden = false;
    setSearchCollapsed(false);
    searchCount.textContent = t('search.count', { n: strings.length });
    if (!strings.length) {
      searchList.innerHTML = `<p class="hint">${escapeHtml(t('search.empty'))}</p>`;
      return;
    }
    searchList.innerHTML = strings.map(renderString).join('');
  } catch {
    showMessage(searchMsg, t('msg.netError'));
  }
}

searchForm.addEventListener('submit', (event) => {
  event.preventDefault();
  runSearch();
});

/* -------------------- 穿線師：新增 / 調整球線 -------------------- */

function fillForm(s) {
  document.getElementById('s-name').value = s.name || '';
  document.getElementById('s-material').value = s.material || '';
  NUMERIC_FIELDS.forEach((key) => {
    const el = document.getElementById(`s-${key}`);
    const value = s[key];
    el.value = value === null || value === undefined ? '' : String(value);
  });
  STAR_FIELDS.forEach(({ key }) => {
    const value = s[key];
    document.getElementById(`s-${key}`).value = value === null || value === undefined ? '' : String(value);
  });
}

function resetForm() {
  stringForm.reset();
  hideMessage(stringMsg);
}

stringReset.addEventListener('click', resetForm);

searchList.addEventListener('click', (event) => {
  const button = event.target.closest('[data-edit-string]');
  if (!button || !canEdit) return;
  const name = button.dataset.editString;
  const found = allStrings.find((item) => item.name === name);
  if (!found) return;
  fillForm(found);
  stringForm.scrollIntoView({ behavior: 'smooth', block: 'start' });
  document.getElementById('s-name').focus();
});

stringForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  hideMessage(stringMsg);
  const payload = { name: document.getElementById('s-name').value.trim() };
  if (!payload.name) {
    showMessage(stringMsg, t('err.CATALOG_NAME_INVALID'));
    return;
  }
  const material = document.getElementById('s-material').value.trim();
  if (material) payload.material = material;
  NUMERIC_FIELDS.forEach((key) => {
    const raw = document.getElementById(`s-${key}`).value.trim();
    if (raw !== '') payload[key] = Number(raw);
  });
  STAR_FIELDS.forEach(({ key }) => {
    const raw = document.getElementById(`s-${key}`).value;
    payload[key] = raw === '' ? null : Number(raw);
  });

  const button = stringForm.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const res = await api('/api/catalog/strings/save', { method: 'POST', body: JSON.stringify(payload) });
    if (!res.ok) {
      showMessage(stringMsg, errText(res.data));
      return;
    }
    showMessage(stringMsg, t('catalog.saved'), 'ok');
    await loadAllStrings();
    await runSearch();
  } catch {
    showMessage(stringMsg, t('msg.netError'));
  } finally {
    button.disabled = false;
  }
});

/* -------------------- 比較球線 -------------------- */

const SPEC_ROWS = [
  { label: 'catalog.material', type: 'text', get: (s) => s.material },
  { label: 'search.gauge', type: 'num', get: (s) => s.gauge, fmt: (v) => `${Number(v).toFixed(2)} mm` },
  { label: 'search.testLbs', type: 'num', get: (s) => s.test_lbs, fmt: (v) => `${Number(v).toFixed(0)} lbs` },
  { label: 'search.stiffness', type: 'num', get: (s) => s.stiffness, fmt: (v) => Number(v).toFixed(1) },
  { label: 'search.tensionRetention', type: 'star', get: (s) => s.tension_retention },
  { label: 'search.tensionLoss', type: 'num', get: (s) => s.tension_loss, fmt: (v) => `${Number(v).toFixed(1)}%` },
  { label: 'search.energyReturn', type: 'num', get: (s) => s.energy_return, fmt: (v) => `${Number(v).toFixed(1)}%` },
  { label: 'search.spinPotential', type: 'num', get: (s) => s.spin_potential, fmt: (v) => Number(v).toFixed(1) },
  { label: 'search.s2sCOF', type: 'num', get: (s) => s.s2s_cof, fmt: (v) => Number(v).toFixed(3) },
  { label: 'search.s2bCOF', type: 'num', get: (s) => s.s2b_cof, fmt: (v) => Number(v).toFixed(3) },
];

function updateCompareTray() {
  const n = selected.size;
  compareTray.hidden = n === 0;
  compareCount.textContent = t('compare.count', { n });
  compareGo.disabled = n < 2;
}

function radarPoint(cx, cy, R, angle, value) {
  const v = Math.min(5, Math.max(0, Number(value) || 0));
  const r = (R * v) / 5;
  return [cx + r * Math.cos(angle), cy + r * Math.sin(angle)];
}

function renderCompare() {
  const items = [...selected.values()];
  if (items.length < 2) return;

  // ---- 雷達圖 ----
  const N = RADAR_AXES.length;
  const cx = 180, cy = 162, R = 108;
  const angles = RADAR_AXES.map((_, i) => -Math.PI / 2 + (i * 2 * Math.PI) / N);

  let grid = '';
  for (let ring = 1; ring <= 5; ring += 1) {
    const r = (R * ring) / 5;
    const pts = angles.map((a) => `${cx + r * Math.cos(a)},${cy + r * Math.sin(a)}`).join(' ');
    grid += `<polygon points="${pts}" fill="none" stroke="var(--line)" stroke-width="1"/>`;
  }

  let axes = '';
  RADAR_AXES.forEach((axis, i) => {
    const a = angles[i];
    const x = cx + R * Math.cos(a);
    const y = cy + R * Math.sin(a);
    axes += `<line x1="${cx}" y1="${cy}" x2="${x}" y2="${y}" stroke="var(--line)" stroke-width="1"/>`;
    const lx = cx + (R + 24) * Math.cos(a);
    const ly = cy + (R + 24) * Math.sin(a);
    const anchor = Math.cos(a) > 0.3 ? 'start' : Math.cos(a) < -0.3 ? 'end' : 'middle';
    axes += `<text x="${lx}" y="${ly}" text-anchor="${anchor}" dominant-baseline="middle" class="cmp-radar-label">${escapeHtml(t(axis.label))}</text>`;
  });

  let polygons = '';
  items.forEach((s, idx) => {
    const color = CMP_COLORS[idx % CMP_COLORS.length];
    const pts = RADAR_AXES.map((axis, i) => {
      const [px, py] = radarPoint(cx, cy, R, angles[i], s[axis.key]);
      return `${px},${py}`;
    }).join(' ');
    polygons += `<polygon points="${pts}" fill="${color}" fill-opacity="0.12" stroke="${color}" stroke-width="2" stroke-linejoin="round"/>`;
    RADAR_AXES.forEach((axis, i) => {
      const [px, py] = radarPoint(cx, cy, R, angles[i], s[axis.key]);
      polygons += `<circle cx="${px}" cy="${py}" r="3" fill="${color}"/>`;
    });
  });

  compareRadar.innerHTML =
    `<svg viewBox="0 0 360 324" class="cmp-radar-svg" role="img" aria-label="radar chart">` +
    `${grid}${axes}${polygons}</svg>`;

  compareLegend.innerHTML = items.map((s, idx) => {
    const color = CMP_COLORS[idx % CMP_COLORS.length];
    return `<span class="cmp-legend-item"><span class="cmp-legend-dot" style="background:${color}"></span>${escapeHtml(s.name)}</span>`;
  }).join('');

  // ---- 規格表 ----
  const head = `<tr><th class="cmp-rowlabel"></th>${items.map((s) => `<th>${escapeHtml(s.name)}</th>`).join('')}</tr>`;
  const body = SPEC_ROWS.map((row) => {
    const cells = items.map((s) => {
      const v = row.get(s);
      const empty = v === null || v === undefined || v === '';
      let content;
      if (empty) content = '—';
      else if (row.type === 'star') content = stars(v);
      else if (row.type === 'num') content = row.fmt ? row.fmt(v) : String(v);
      else content = escapeHtml(String(v));
      return `<td>${content}</td>`;
    }).join('');
    return `<tr><th class="cmp-rowlabel">${escapeHtml(t(row.label))}</th>${cells}</tr>`;
  }).join('');
  compareSpec.innerHTML = `<table class="cmp-table"><thead>${head}</thead><tbody>${body}</tbody></table>`;
}

searchList.addEventListener('click', (event) => {
  const toggle = event.target.closest('.search-radar-toggle');
  if (!toggle) return;
  const chart = toggle.nextElementSibling;
  const expanded = toggle.getAttribute('aria-expanded') === 'true';
  toggle.setAttribute('aria-expanded', String(!expanded));
  toggle.lastElementChild.textContent = expanded ? '＋' : '−';
  chart.hidden = expanded;
});

searchList.addEventListener('change', (event) => {
  const box = event.target.closest('[data-cmp-name]');
  if (!box) return;
  const name = box.dataset.cmpName;
  if (box.checked) {
    if (selected.size >= MAX_COMPARE) {
      box.checked = false;
      showMessage(searchMsg, t('compare.max'));
      return;
    }
    const found = stringIndex.get(name) || allStrings.find((item) => item.name === name);
    if (found) selected.set(name, found);
  } else {
    selected.delete(name);
  }
  updateCompareTray();
  if (!compareSection.hidden) renderCompare();
});

searchToggle.addEventListener('click', () => setSearchCollapsed(!searchCollapsed));

compareGo.addEventListener('click', () => {
  if (selected.size < 2) {
    showMessage(searchMsg, t('compare.needTwo'));
    return;
  }
  renderCompare();
  compareSection.hidden = false;
  setSearchCollapsed(true);
  compareSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
});

compareClear.addEventListener('click', () => {
  selected.clear();
  searchList.querySelectorAll('[data-cmp-name]').forEach((box) => { box.checked = false; });
  compareSection.hidden = true;
  compareRadar.innerHTML = '';
  compareLegend.innerHTML = '';
  compareSpec.innerHTML = '';
  setSearchCollapsed(false);
  updateCompareTray();
});

updateCompareTray();

// 从球拍页「找类似 / 推荐」跳过来时，?keyword= 预填关键词并直接搜
const initKeyword = new URLSearchParams(location.search).get('keyword') || '';
if (initKeyword) searchKeyword.value = initKeyword;

loadAllStrings().then(loadIdentity).then(runSearch);