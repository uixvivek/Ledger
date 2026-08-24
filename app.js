(function () {
  "use strict";

  // ---------- Supabase config ----------
  // Fill these in with your Project URL and publishable key from
  // Supabase > Project Settings > API.
  const SUPABASE_URL = 'https://ozblgwzzsawzcygorxsx.supabase.co';
  const SUPABASE_ANON_KEY = 'sb_publishable_ShkyIMjFlq_indUT_Vn4zA_qdKeIKD4';

  const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  let currentUser = null;

  // ---------- Date helpers ----------
  function fmtKey(d) {
    const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, '0'), day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
  const today = new Date();
  const todayKey = fmtKey(today);

  // ---------- Defaults ----------
  function defaultProfile() {
    return {
      name: 'Vivek',
      calorieTargets: { nonCollege: 1900, college: 2150 },
      proteinTarget: 120,
      presets: [
        { name: '5 Whole Eggs', cal: 350, protein: 30 },
        { name: '50g Soya Chunks', cal: 170, protein: 26 },
        { name: '30g Soya Chunks', cal: 102, protein: 15.6 },
        { name: 'HP Milk (250ml)', cal: 170, protein: 12.5 },
        { name: 'HP Milk (450ml)', cal: 306, protein: 22.5 },
        { name: '1 Banana', cal: 105, protein: 1 },
        { name: '50g Bhuna Chana', cal: 190, protein: 9.5 }
      ],
      loggedDates: []
    };
  }
  function defaultDay() {
    return { dayMode: 'nonCollege', foods: [], workouts: [], weight: null, sleep: null };
  }

  // ---------- Storage layer ----------
  async function storageGet(key) {
    try {
      const { data, error } = await sb
        .from('ledger_kv')
        .select('value')
        .eq('user_id', currentUser.id)
        .eq('key', key)
        .maybeSingle();
      if (error) throw error;
      return data ? data.value : null;
    } catch (e) {
      console.error('Storage read failed', key, e);
      return null;
    }
  }
  async function storageSet(key, obj) {
    try {
      const { error } = await sb
        .from('ledger_kv')
        .upsert({ user_id: currentUser.id, key, value: obj, updated_at: new Date().toISOString() }, { onConflict: 'user_id,key' });
      if (error) throw error;
      return true;
    } catch (e) {
      console.error('Storage save failed', key, e);
      showBackupStatus('Sync failed — check your connection.', true);
      return false;
    }
  }

  // ---------- App state ----------
  let profile = null;
  let day = null;
  let historyCache = {}; // dateKey -> full day object, populated by renderHistory

  const MEAL_ORDER = ['breakfast', 'lunch', 'dinner', 'snacks'];
  const MEAL_LABELS = { breakfast: 'Breakfast', lunch: 'Lunch', dinner: 'Dinner', snacks: 'Snacks' };
  function defaultMealForNow() {
    const h = new Date().getHours();
    if (h < 11) return 'breakfast';
    if (h < 16) return 'lunch';
    if (h < 21) return 'dinner';
    return 'snacks';
  }
  let currentMeal = defaultMealForNow();

  const PRESET_VISIBLE_LIMIT = 6;
  let presetsExpanded = false;

  function groupFoodsByMeal(foods) {
    const groups = {};
    MEAL_ORDER.forEach(m => groups[m] = []);
    foods.forEach(f => {
      const m = MEAL_ORDER.includes(f.meal) ? f.meal : 'snacks';
      groups[m].push(f);
    });
    return groups;
  }

  function toast(msg) {
    const el = document.getElementById('save-toast');
    el.textContent = msg || 'Saved';
    el.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.remove('show'), 1200);
  }

  async function persistDay() {
    if (day.foods.length || day.workouts.length || day.weight != null || day.sleep != null) {
      if (!profile.loggedDates.includes(todayKey)) {
        profile.loggedDates.push(todayKey);
        profile.loggedDates.sort();
        await storageSet('profile', profile);
      }
    }
    await storageSet('day:' + todayKey, day);
  }

  function computeStreak(loggedDates) {
    if (!loggedDates || !loggedDates.length) return 0;
    const set = new Set(loggedDates);
    let cursor = new Date();
    let key = fmtKey(cursor);
    if (!set.has(key)) {
      cursor.setDate(cursor.getDate() - 1);
      key = fmtKey(cursor);
      if (!set.has(key)) return 0;
    }
    let streak = 0;
    while (set.has(fmtKey(cursor))) {
      streak++;
      cursor.setDate(cursor.getDate() - 1);
    }
    return streak;
  }

  // ---------- Rendering: Today ----------
  function currentCalorieTarget() {
    return day.dayMode === 'college' ? profile.calorieTargets.college : profile.calorieTargets.nonCollege;
  }

  function renderMealPills() {
    document.querySelectorAll('.meal-pill').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.meal === currentMeal);
    });
  }

  function renderPresets() {
    const wrap = document.getElementById('preset-chips');
    wrap.innerHTML = '';
    const showAll = presetsExpanded || profile.presets.length <= PRESET_VISIBLE_LIMIT;
    const visible = showAll ? profile.presets : profile.presets.slice(0, PRESET_VISIBLE_LIMIT);

    visible.forEach((p) => {
      const chip = document.createElement('button');
      chip.className = 'chip';
      chip.type = 'button';
      chip.textContent = `${p.name} (${p.cal}k/${p.protein}p)`;
      chip.addEventListener('click', () => addFoodEntry(p.name, p.cal, p.protein));
      wrap.appendChild(chip);
    });

    if (profile.presets.length > PRESET_VISIBLE_LIMIT) {
      const toggle = document.createElement('button');
      toggle.className = 'chip load-more';
      toggle.type = 'button';
      toggle.textContent = showAll ? 'Show less' : `+${profile.presets.length - PRESET_VISIBLE_LIMIT} more`;
      toggle.addEventListener('click', () => {
        presetsExpanded = !presetsExpanded;
        renderPresets();
      });
      wrap.appendChild(toggle);
    }
  }

  // ---------- Nutrition stat display (shared by Today + History detail) ----------
  let nutritionViewMode = 'remaining'; // 'remaining' | 'consumed'

  function computeNutritionStat(kind, total, target) {
    const over = total > target;
    const diff = Math.abs(total - target);
    const round1 = n => Math.round(n * 10) / 10;
    const unit = kind === 'cal' ? 'kcal' : 'g';
    const fmt = kind === 'cal' ? Math.round : round1;

    let primaryText, primaryClass;
    if (kind === 'cal') {
      // Calories: going over is the thing to watch — keep the warning framing.
      if (nutritionViewMode === 'remaining') {
        primaryText = over ? `${fmt(diff)} ${unit} over` : `${fmt(diff)} ${unit} left`;
      } else {
        primaryText = over ? `${fmt(total)} ${unit} (+${fmt(diff)} over)` : `${fmt(total)} ${unit} consumed`;
      }
      primaryClass = over ? 'over' : '';
    } else {
      // Protein: exceeding target is a good outcome, not a warning.
      if (nutritionViewMode === 'remaining') {
        primaryText = over ? `+${fmt(diff)}${unit} over target` : `${fmt(diff)}${unit} left`;
      } else {
        primaryText = over ? `${fmt(total)}${unit} (+${fmt(diff)}${unit} over)` : `${fmt(total)}${unit} consumed`;
      }
      primaryClass = over ? 'protein-over' : '';
    }

    const caption = kind === 'cal'
      ? `${Math.round(total)} / ${target} kcal`
      : `${round1(total)} / ${target} g`;

    return { primaryText, primaryClass, caption, over, barClass: kind === 'cal' ? (over ? 'over' : '') : (over ? 'protein-over' : '') };
  }

  function renderToday() {
    document.getElementById('day-mode').value = day.dayMode;

    const totalCal = day.foods.reduce((s, f) => s + f.cal, 0);
    const totalProtein = day.foods.reduce((s, f) => s + f.protein, 0);
    const calTarget = currentCalorieTarget();
    const proteinTarget = profile.proteinTarget;

    const calStat = computeNutritionStat('cal', totalCal, calTarget);
    const proteinStat = computeNutritionStat('protein', totalProtein, proteinTarget);

    const calTextEl = document.getElementById('cal-text');
    const proteinTextEl = document.getElementById('protein-text');
    calTextEl.textContent = calStat.primaryText;
    proteinTextEl.textContent = proteinStat.primaryText;
    calTextEl.className = 'value' + (calStat.primaryClass ? ' ' + calStat.primaryClass : '');
    proteinTextEl.className = 'value' + (proteinStat.primaryClass ? ' ' + proteinStat.primaryClass : '');
    document.getElementById('cal-caption').textContent = calStat.caption;
    document.getElementById('protein-caption').textContent = proteinStat.caption;

    const calBarEl = document.getElementById('cal-bar');
    const proteinBarEl = document.getElementById('protein-bar');
    calBarEl.style.width = Math.min((totalCal / calTarget) * 100, 100) + '%';
    proteinBarEl.style.width = Math.min((totalProtein / proteinTarget) * 100, 100) + '%';
    calBarEl.className = 'bar-fill amber' + (calStat.barClass ? ' ' + calStat.barClass : '');
    proteinBarEl.className = 'bar-fill sage' + (proteinStat.barClass ? ' ' + proteinStat.barClass : '');

    const foodListEl = document.getElementById('food-list');
    foodListEl.innerHTML = '';
    if (!day.foods.length) {
      foodListEl.innerHTML = '<p class="empty-state">No meals logged yet. Tap a staple or add one.</p>';
    } else {
      const groups = groupFoodsByMeal(day.foods);
      MEAL_ORDER.forEach(m => {
        if (!groups[m].length) return;
        const label = document.createElement('div');
        label.className = 'meal-group-label';
        label.textContent = MEAL_LABELS[m];
        foodListEl.appendChild(label);
        groups[m].forEach(f => {
          const row = document.createElement('div');
          row.className = 'entry';
          row.innerHTML = `<span class="name">${escapeHtml(f.name)}</span>
            <span class="meta">${f.cal}k / ${f.protein}p</span>
            <button class="del-x" data-id="${f.id}" aria-label="Delete">✕</button>`;
          row.querySelector('.del-x').addEventListener('click', () => deleteFood(f.id));
          foodListEl.appendChild(row);
        });
      });
    }

    // checkin summary
    const summaryEl = document.getElementById('checkin-summary');
    if (day.weight != null || day.sleep != null) {
      let parts = [];
      if (day.weight != null) parts.push(`${day.weight} kg`);
      if (day.sleep != null) parts.push(`${day.sleep} hrs sleep`);
      summaryEl.textContent = 'Logged: ' + parts.join(' · ');
      summaryEl.style.display = 'block';
    } else {
      summaryEl.style.display = 'none';
    }
  }

  function renderTrain() {
    const el = document.getElementById('workout-list');
    el.innerHTML = '';
    if (!day.workouts.length) {
      el.innerHTML = '<p class="empty-state">No training logged yet today.</p>';
      return;
    }
    day.workouts.forEach(w => {
      const row = document.createElement('div');
      row.className = 'entry';
      row.innerHTML = `<span class="name"><strong>${escapeHtml(w.name)}</strong> — ${escapeHtml(w.details)}</span>
        <button class="del-x" data-id="${w.id}" aria-label="Delete">✕</button>`;
      row.querySelector('.del-x').addEventListener('click', () => deleteWorkout(w.id));
      el.appendChild(row);
    });
  }

  function greetingForNow() {
    const h = new Date().getHours();
    if (h < 12) return 'Good Morning';
    if (h < 17) return 'Good Afternoon';
    if (h < 21) return 'Good Evening';
    return 'Good Night';
  }

  function renderHeader() {
    document.getElementById('header-greeting-sub').textContent = greetingForNow();
    document.getElementById('header-name').textContent = profile.name || 'You';
    document.getElementById('today-date-label').textContent = today.toLocaleDateString('en-IN', { weekday: 'long', month: 'short', day: 'numeric' });
    document.getElementById('streak-num').textContent = computeStreak(profile.loggedDates);
  }

  function escapeHtml(str) {
    const d = document.createElement('div');
    d.textContent = str;
    return d.innerHTML;
  }

  // ---------- Actions: Food ----------
  function addFoodEntry(name, cal, protein) {
    day.foods.push({ id: Date.now() + Math.random(), name, cal, protein, meal: currentMeal });
    renderToday();
    persistDay();
    toast(`Logged to ${MEAL_LABELS[currentMeal]}`);
  }

  function deleteFood(id) {
    day.foods = day.foods.filter(f => f.id !== id);
    renderToday();
    persistDay();
  }

  function deleteWorkout(id) {
    day.workouts = day.workouts.filter(w => w.id !== id);
    renderTrain();
    persistDay();
  }

  // ---------- History ----------
  async function renderHistory() {
    const el = document.getElementById('history-list');
    const dates = [...profile.loggedDates].sort().reverse().slice(0, 14);
    if (!dates.length) {
      el.innerHTML = '<p class="empty-state">Nothing logged yet. Your history starts today.</p>';
      return;
    }
    el.innerHTML = '<p class="empty-state">Loading history…</p>';
    const rows = await Promise.all(dates.map(async dk => {
      const d = dk === todayKey ? day : (await storageGet('day:' + dk)) || defaultDay();
      historyCache[dk] = d;
      const cal = d.foods.reduce((s, f) => s + f.cal, 0);
      const protein = d.foods.reduce((s, f) => s + f.protein, 0);
      const calTarget = d.dayMode === 'college' ? profile.calorieTargets.college : profile.calorieTargets.nonCollege;
      return { dk, cal, protein, calTarget, weight: d.weight, workouts: d.workouts.length };
    }));
    el.innerHTML = '';
    rows.forEach(r => {
      const dObj = new Date(r.dk + 'T00:00:00');
      const label = dObj.toLocaleDateString('en-IN', { month: 'short', day: 'numeric' });
      const calPct = Math.min((r.cal / r.calTarget) * 100, 100);
      const proteinPct = Math.min((r.protein / profile.proteinTarget) * 100, 100);
      const row = document.createElement('div');
      row.className = 'history-row';
      row.setAttribute('role', 'button');
      row.setAttribute('tabindex', '0');
      row.innerHTML = `
        <span class="history-date">${label}</span>
        <span class="history-bars">
          <span class="mini-bar-row"><span class="mini-bar-label">Cal</span><span class="mini-bar-track"><span class="mini-bar-fill" style="width:${calPct}%;background:var(--amber);"></span></span></span>
          <span class="mini-bar-row"><span class="mini-bar-label">Pro</span><span class="mini-bar-track"><span class="mini-bar-fill" style="width:${proteinPct}%;background:var(--sage);"></span></span></span>
        </span>
        <span class="history-side">${r.weight != null ? r.weight + 'kg' : '—'}${r.workouts ? ' · ' + r.workouts + 'x' : ''}<span class="history-chevron">›</span></span>`;
      row.addEventListener('click', () => openDayDetail(r.dk));
      row.addEventListener('keydown', e => { if (e.key === 'Enter') openDayDetail(r.dk); });
      el.appendChild(row);
    });
  }

  // ---------- Day detail sheet ----------
  function openDayDetail(dk) {
    const d = historyCache[dk];
    if (!d) return;

    const dObj = new Date(dk + 'T00:00:00');
    document.getElementById('day-detail-title').textContent = dObj.toLocaleDateString('en-IN', { weekday: 'long', month: 'short', day: 'numeric' });

    const totalCal = d.foods.reduce((s, f) => s + f.cal, 0);
    const totalProtein = d.foods.reduce((s, f) => s + f.protein, 0);
    const calTarget = d.dayMode === 'college' ? profile.calorieTargets.college : profile.calorieTargets.nonCollege;
    const proteinTarget = profile.proteinTarget;
    const calStat = computeNutritionStat('cal', totalCal, calTarget);
    const proteinStat = computeNutritionStat('protein', totalProtein, proteinTarget);

    const foodsHtml = d.foods.length
      ? MEAL_ORDER.map(m => {
        const items = d.foods.filter(f => (MEAL_ORDER.includes(f.meal) ? f.meal : 'snacks') === m);
        if (!items.length) return '';
        const rows = items.map(f => `<div class="entry"><span class="name">${escapeHtml(f.name)}</span><span class="meta">${f.cal}k / ${f.protein}p</span></div>`).join('');
        return `<div class="meal-group-label">${MEAL_LABELS[m]}</div>${rows}`;
      }).join('')
      : '<p class="empty-state">No meals logged.</p>';

    const workoutsHtml = d.workouts.length
      ? d.workouts.map(w => `<div class="entry"><span class="name"><strong>${escapeHtml(w.name)}</strong> — ${escapeHtml(w.details)}</span></div>`).join('')
      : '<p class="empty-state">No training logged.</p>';

    const checkinParts = [];
    if (d.weight != null) checkinParts.push(`${d.weight} kg`);
    if (d.sleep != null) checkinParts.push(`${d.sleep} hrs sleep`);
    const checkinHtml = checkinParts.length
      ? `<p class="empty-state" style="font-style:normal;text-align:left;color:var(--ink-dim);">${checkinParts.join(' · ')}</p>`
      : '<p class="empty-state">No check-in logged.</p>';

    document.getElementById('day-detail-body').innerHTML = `
      <div class="day-detail-section">
        <span class="eyebrow">Nutrition</span>
        <div class="stat-row"><span class="label">Calories</span><span class="value${calStat.primaryClass ? ' ' + calStat.primaryClass : ''}">${calStat.primaryText}</span></div>
        <div class="stat-caption">${calStat.caption}</div>
        <div class="bar-track"><div class="bar-fill amber${calStat.barClass ? ' ' + calStat.barClass : ''}" style="width:${Math.min((totalCal / calTarget) * 100, 100)}%;"></div></div>
        <div class="stat-row"><span class="label">Protein</span><span class="value${proteinStat.primaryClass ? ' ' + proteinStat.primaryClass : ''}">${proteinStat.primaryText}</span></div>
        <div class="stat-caption">${proteinStat.caption}</div>
        <div class="bar-track"><div class="bar-fill sage${proteinStat.barClass ? ' ' + proteinStat.barClass : ''}" style="width:${Math.min((totalProtein / proteinTarget) * 100, 100)}%;"></div></div>
      </div>
      <div class="day-detail-section">
        <span class="eyebrow">Meals</span>
        ${foodsHtml}
      </div>
      <div class="day-detail-section">
        <span class="eyebrow">Training &amp; cardio</span>
        ${workoutsHtml}
      </div>
      <div class="day-detail-section">
        <span class="eyebrow">Morning check-in</span>
        ${checkinHtml}
      </div>
    `;

    document.getElementById('day-detail-overlay').classList.add('show');
  }

  function closeDayDetail() {
    document.getElementById('day-detail-overlay').classList.remove('show');
  }

  // ---------- Profile ----------
  function renderProfile() {
    document.getElementById('profile-name').value = profile.name || '';
    document.getElementById('target-noncollege').value = profile.calorieTargets.nonCollege;
    document.getElementById('target-college').value = profile.calorieTargets.college;
    document.getElementById('target-protein').value = profile.proteinTarget;

    const list = document.getElementById('preset-manage-list');
    list.innerHTML = '';
    if (!profile.presets.length) {
      list.innerHTML = '<p class="empty-state">No staples saved.</p>';
    } else {
      profile.presets.forEach((p, idx) => {
        const row = document.createElement('div');
        row.className = 'preset-manage-row';
        row.innerHTML = `<span>${escapeHtml(p.name)} <span style="color:var(--ink-faint);">(${p.cal}k/${p.protein}p)</span></span>
          <button class="danger-ghost" data-idx="${idx}">Remove</button>`;
        row.querySelector('button').addEventListener('click', () => removePreset(idx));
        list.appendChild(row);
      });
    }
  }

  function removePreset(idx) {
    profile.presets.splice(idx, 1);
    storageSet('profile', profile);
    renderProfile();
    renderPresets();
    toast('Removed');
  }

  // ---------- Backup / Restore ----------
  async function collectAllData() {
    const { data, error } = await sb
      .from('ledger_kv')
      .select('key, value')
      .eq('user_id', currentUser.id);
    if (error) { console.error(error); return {}; }
    const out = {};
    data.forEach(row => { out[row.key] = row.value; });
    return out;
  }

  async function exportBackup() {
    const data = await collectAllData();
    const payload = { app: 'the-ledger', exportedAt: new Date().toISOString(), data };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `the-ledger-backup-${todayKey}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showBackupStatus('Backup downloaded.');
  }

  function showBackupStatus(msg, isError) {
    const el = document.getElementById('backup-status');
    el.textContent = msg;
    el.style.color = isError ? 'var(--ember)' : 'var(--ink-faint)';
    el.style.display = 'block';
  }

  async function importBackup(file) {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const data = parsed && parsed.data ? parsed.data : parsed;
      if (!data || typeof data !== 'object') throw new Error('bad format');
      const rows = Object.keys(data)
        .filter(key => key === 'profile' || key.startsWith('day:'))
        .map(key => ({ user_id: currentUser.id, key, value: data[key], updated_at: new Date().toISOString() }));
      const { error } = await sb.from('ledger_kv').upsert(rows, { onConflict: 'user_id,key' });
      if (error) throw error;
      showBackupStatus('Restored. Reloading…');
      setTimeout(() => location.reload(), 700);
    } catch (e) {
      console.error(e);
      showBackupStatus('That file could not be read as a valid backup.', true);
    }
  }

  // ---------- Tabs ----------
  function switchTab(tab) {
    document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
    document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
    document.getElementById('panel-' + tab).classList.add('active');
    document.querySelector(`.nav-btn[data-tab="${tab}"]`).classList.add('active');
    if (tab === 'history') renderHistory();
  }

  // ---------- App bootstrap (runs once signed in) ----------
  async function loadApp() {
    profile = await storageGet('profile');
    if (!profile) {
      profile = defaultProfile();
      await storageSet('profile', profile);
    }
    day = await storageGet('day:' + todayKey);
    if (!day) {
      day = defaultDay();
    }

    renderHeader();
    renderPresets();
    renderToday();
    renderTrain();
    renderProfile();
    renderMealPills();

    document.getElementById('loading-screen').style.display = 'none';
    document.getElementById('app').style.visibility = 'visible';

    document.querySelectorAll('.meal-pill').forEach(btn => {
      btn.addEventListener('click', () => {
        currentMeal = btn.dataset.meal;
        renderMealPills();
      });
    });

    // ----- Event wiring -----
    document.getElementById('cal-stat-row').addEventListener('click', () => {
      nutritionViewMode = nutritionViewMode === 'remaining' ? 'consumed' : 'remaining';
      renderToday();
    });
    document.getElementById('protein-stat-row').addEventListener('click', () => {
      nutritionViewMode = nutritionViewMode === 'remaining' ? 'consumed' : 'remaining';
      renderToday();
    });

    document.getElementById('day-mode').addEventListener('change', e => {
      day.dayMode = e.target.value;
      renderToday();
      persistDay();
    });

    document.getElementById('add-food-btn').addEventListener('click', () => {
      const nameEl = document.getElementById('food-name');
      const calEl = document.getElementById('food-cal');
      const proteinEl = document.getElementById('food-protein');
      const name = nameEl.value.trim() || 'Custom Item';
      const cal = parseFloat(calEl.value) || 0;
      const protein = parseFloat(proteinEl.value) || 0;
      if (cal > 0 || protein > 0) {
        addFoodEntry(name, cal, protein);
        nameEl.value = ''; calEl.value = ''; proteinEl.value = '';
      }
    });

    document.getElementById('add-workout-btn').addEventListener('click', () => {
      const nameEl = document.getElementById('workout-name');
      const detailsEl = document.getElementById('workout-details');
      const name = nameEl.value.trim();
      const details = detailsEl.value.trim();
      if (name && details) {
        day.workouts.push({ id: Date.now() + Math.random(), name, details });
        renderTrain();
        persistDay();
        nameEl.value = ''; detailsEl.value = '';
        toast('Logged');
      }
    });

    document.getElementById('save-checkin-btn').addEventListener('click', () => {
      const w = document.getElementById('morning-weight').value;
      const s = document.getElementById('sleep-hours').value;
      if (w) day.weight = parseFloat(w);
      if (s) day.sleep = parseFloat(s);
      renderToday();
      persistDay();
      toast('Check-in saved');
    });

    document.getElementById('save-targets-btn').addEventListener('click', () => {
      profile.calorieTargets.nonCollege = parseInt(document.getElementById('target-noncollege').value, 10) || profile.calorieTargets.nonCollege;
      profile.calorieTargets.college = parseInt(document.getElementById('target-college').value, 10) || profile.calorieTargets.college;
      profile.proteinTarget = parseInt(document.getElementById('target-protein').value, 10) || profile.proteinTarget;
      storageSet('profile', profile);
      renderToday();
      toast('Targets saved');
    });

    document.getElementById('profile-name').addEventListener('change', e => {
      profile.name = e.target.value.trim() || 'You';
      storageSet('profile', profile);
      renderHeader();
    });

    document.getElementById('add-preset-btn').addEventListener('click', () => {
      const nameEl = document.getElementById('new-preset-name');
      const calEl = document.getElementById('new-preset-cal');
      const proteinEl = document.getElementById('new-preset-protein');
      const name = nameEl.value.trim();
      const cal = parseFloat(calEl.value) || 0;
      const protein = parseFloat(proteinEl.value) || 0;
      if (name && (cal > 0 || protein > 0)) {
        profile.presets.push({ name, cal, protein });
        storageSet('profile', profile);
        renderProfile();
        renderPresets();
        nameEl.value = ''; calEl.value = ''; proteinEl.value = '';
        toast('Staple added');
      }
    });

    document.getElementById('export-btn').addEventListener('click', exportBackup);
    document.getElementById('import-btn').addEventListener('click', () => {
      document.getElementById('import-file').click();
    });
    document.getElementById('import-file').addEventListener('change', e => {
      const file = e.target.files[0];
      if (file) importBackup(file);
    });

    document.getElementById('signout-btn').addEventListener('click', async () => {
      await sb.auth.signOut();
      location.reload();
    });

    document.getElementById('day-detail-close').addEventListener('click', closeDayDetail);
    document.getElementById('day-detail-overlay').addEventListener('click', e => {
      if (e.target.id === 'day-detail-overlay') closeDayDetail();
    });

    document.querySelectorAll('.nav-btn').forEach(btn => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });
  }

  // ---------- Auth screen wiring ----------
  let authMode = 'signin'; // 'signin' | 'signup'

  function setAuthError(msg) {
    document.getElementById('auth-error').textContent = msg || '';
  }

  function renderAuthMode() {
    const label = document.getElementById('auth-mode-label');
    const submitBtn = document.getElementById('auth-submit-btn');
    const toggleText = document.getElementById('auth-toggle-text');
    const toggleLink = document.getElementById('auth-toggle-link');
    if (authMode === 'signin') {
      label.textContent = 'Sign in to sync your log';
      submitBtn.textContent = 'Sign in';
      toggleText.textContent = 'New here? ';
      toggleLink.textContent = 'Create an account';
    } else {
      label.textContent = 'Create your account';
      submitBtn.textContent = 'Create account';
      toggleText.textContent = 'Already have one? ';
      toggleLink.textContent = 'Sign in';
    }
    setAuthError('');
  }

  async function handleAuthSubmit() {
    const email = document.getElementById('auth-email').value.trim();
    const password = document.getElementById('auth-password').value;
    if (!email || !password) { setAuthError('Enter an email and password.'); return; }
    setAuthError('');
    const btn = document.getElementById('auth-submit-btn');
    btn.disabled = true;
    try {
      if (authMode === 'signin') {
        const { data, error } = await sb.auth.signInWithPassword({ email, password });
        if (error) throw error;
        currentUser = data.user;
      } else {
        const { data, error } = await sb.auth.signUp({ email, password });
        if (error) throw error;
        if (!data.session) {
          setAuthError('Check your email to confirm, then sign in.');
          btn.disabled = false;
          return;
        }
        currentUser = data.user;
      }
      document.getElementById('auth-screen').style.display = 'none';
      await loadApp();
      document.getElementById('loading-screen').style.display = 'none';
      document.getElementById('app').style.visibility = 'visible';
    } catch (e) {
      setAuthError(e.message || 'Something went wrong.');
    } finally {
      btn.disabled = false;
    }
  }

  async function bootstrap() {
    const { data: { session } } = await sb.auth.getSession();
    document.getElementById('loading-screen').style.display = 'none';

    if (session) {
      currentUser = session.user;
      await loadApp();
      document.getElementById('app').style.visibility = 'visible';
      return;
    }

    // No session: show auth screen
    document.getElementById('app').style.visibility = 'visible';
    document.getElementById('auth-screen').style.display = 'flex';
    renderAuthMode();

    document.getElementById('auth-toggle-link').addEventListener('click', () => {
      authMode = authMode === 'signin' ? 'signup' : 'signin';
      renderAuthMode();
    });
    document.getElementById('auth-submit-btn').addEventListener('click', handleAuthSubmit);
    document.getElementById('auth-password').addEventListener('keydown', e => {
      if (e.key === 'Enter') handleAuthSubmit();
    });
  }

  bootstrap();
})();