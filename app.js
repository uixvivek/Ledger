(function () {
  "use strict";

  // ---------- Supabase config ----------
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
      age: null,
      heightCm: null,
      lastWeight: null,
      calorieTargets: { nonCollege: 1900, college: 2150 },
      proteinTarget: 120,
      foods: [
        { id: 'food_default_1', name: 'Whole Eggs', brand: '', unit: 'piece', refQty: 1, cal: 70, protein: 6, lastQty: 5, lastUsedAt: 0, isStaple: true },
        { id: 'food_default_2', name: 'Soya Chunks', brand: '', unit: 'g', refQty: 100, cal: 340, protein: 52, lastQty: 50, lastUsedAt: 0, isStaple: true },
        { id: 'food_default_3', name: 'HP Milk', brand: '', unit: 'ml', refQty: 100, cal: 68, protein: 5, lastQty: 450, lastUsedAt: 0, isStaple: true },
        { id: 'food_default_4', name: 'Banana', brand: '', unit: 'piece', refQty: 1, cal: 105, protein: 1, lastQty: 1, lastUsedAt: 0, isStaple: true },
        { id: 'food_default_5', name: 'Bhuna Chana', brand: '', unit: 'g', refQty: 100, cal: 380, protein: 19, lastQty: 50, lastUsedAt: 0, isStaple: true }
      ],
      loggedDates: []
    };
  }
  function defaultDay() {
    return { dayMode: 'nonCollege', foods: [], workouts: [], weight: null, sleep: null, checkinDone: false };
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

  // ---------- Usage event logging ----------
  function logEvent(eventType, meta) {
    if (!currentUser) return;
    sb.from('usage_events')
      .insert({ user_id: currentUser.id, event_type: eventType, meta: meta || {} })
      .then(({ error }) => { if (error) console.warn('logEvent failed', eventType, error); })
      .catch(e => console.warn('logEvent failed', eventType, e));
  }

  // ---------- App state ----------
  let profile = null;
  let day = null;
  let historyCache = {};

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

  const PRESET_VISIBLE_LIMIT = 8;
  let presetsExpanded = false;

  const UNIT_LABELS = { piece: 'pc', g: 'g', ml: 'ml' };
  const STEP_SIZES = { g: 10, ml: 10, piece: 1 };
  const RECENT_FOODS_LIMIT = 5;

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
    renderHeader();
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

  // ---------- Food helpers ----------
  function findFoodById(id) {
    return profile.foods.find(f => f.id === id);
  }

  function findFoodByName(name, brand) {
    const n = name.trim().toLowerCase();
    const b = (brand || '').trim().toLowerCase();
    return profile.foods.find(f => f.name.toLowerCase() === n && (f.brand || '').toLowerCase() === b);
  }

  function computeNutrition(food, qty) {
    const ratio = qty / food.refQty;
    return {
      cal: Math.round(food.cal * ratio),
      protein: Math.round(food.protein * ratio * 10) / 10
    };
  }

  function generateFoodId() {
    return 'food_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6);
  }

  function getStapleFoods() {
    return profile.foods.filter(f => f.isStaple);
  }

  function getRecentFoods() {
    return profile.foods
      .filter(f => f.lastUsedAt > 0)
      .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
      .slice(0, RECENT_FOODS_LIMIT);
  }

  // ---------- Migration ----------
  function migrateProfile(p) {
    let migrated = false;

    if (p.foods && Array.isArray(p.foods)) return migrated;

    p.foods = [];

    if (p.ingredients && Array.isArray(p.ingredients)) {
      p.ingredients.forEach(ing => {
        const existing = p.foods.find(f =>
          f.name.toLowerCase() === ing.name.toLowerCase() &&
          (f.brand || '').toLowerCase() === (ing.brand || '').toLowerCase() &&
          f.unit === ing.unit
        );
        if (!existing) {
          p.foods.push({
            id: generateFoodId(),
            name: ing.name.trim(),
            brand: (ing.brand || '').trim(),
            unit: ing.unit,
            refQty: ing.refQty,
            cal: ing.cal,
            protein: ing.protein,
            lastQty: ing.refQty,
            lastUsedAt: 0,
            isStaple: false
          });
        }
      });
      migrated = true;
    }

    if (p.presets && Array.isArray(p.presets)) {
      p.presets.forEach(pr => {
        let parsed = null;
        let m = pr.name.match(/^(\d+(?:\.\d+)?)\s*(g|ml)\s+(.+)$/i);
        if (m) {
          parsed = { qty: parseFloat(m[1]), unit: m[2].toLowerCase(), name: m[3].trim() };
        }

        if (!parsed) {
          m = pr.name.match(/^(\d+)\s+(.+)$/);
          if (m) {
            parsed = { qty: parseFloat(m[1]), unit: 'piece', name: m[2].trim() };
          }
        }

        if (!parsed) {
          m = pr.name.match(/^(.+?)\s*\((\d+(?:\.\d+)?)\s*(g|ml)\)$/i);
          if (m) {
            parsed = { name: m[1].trim(), qty: parseFloat(m[2]), unit: m[3].toLowerCase() };
          }
        }

        if (parsed) {
          const existingFood = p.foods.find(f =>
            f.name.toLowerCase() === parsed.name.toLowerCase() && f.unit === parsed.unit
          );
          if (existingFood) {
            existingFood.lastQty = parsed.qty;
            existingFood.isStaple = true;
          } else {
            p.foods.push({
              id: generateFoodId(),
              name: parsed.name,
              brand: '',
              unit: parsed.unit,
              refQty: parsed.qty,
              cal: pr.cal,
              protein: pr.protein,
              lastQty: parsed.qty,
              lastUsedAt: 0,
              isStaple: true
            });
          }
        } else {
          const existing = p.foods.find(f => f.name.toLowerCase() === pr.name.toLowerCase());
          if (!existing) {
            p.foods.push({
              id: generateFoodId(),
              name: pr.name,
              brand: '',
              unit: 'piece',
              refQty: 1,
              cal: pr.cal,
              protein: pr.protein,
              lastQty: 1,
              lastUsedAt: 0,
              isStaple: true
            });
          }
        }
      });
      migrated = true;
    }

    if (!p.foods.length) {
      p.foods = defaultProfile().foods;
      migrated = true;
    }

    return migrated;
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
    if (!wrap) return;
    wrap.innerHTML = '';
    const staples = getStapleFoods();
    const showAll = presetsExpanded || staples.length <= PRESET_VISIBLE_LIMIT;
    const visible = showAll ? staples : staples.slice(0, PRESET_VISIBLE_LIMIT);

    visible.forEach((food) => {
      const chip = document.createElement('button');
      chip.className = 'chip';
      chip.type = 'button';
      chip.textContent = food.name + (food.brand ? ` (${food.brand})` : '');
      chip.addEventListener('click', () => openQtyEditor(food));
      wrap.appendChild(chip);
    });

    if (staples.length > PRESET_VISIBLE_LIMIT) {
      const toggle = document.createElement('button');
      toggle.className = 'chip load-more';
      toggle.type = 'button';
      toggle.textContent = showAll ? 'Show less' : `+${staples.length - PRESET_VISIBLE_LIMIT} more`;
      toggle.addEventListener('click', () => {
        presetsExpanded = !presetsExpanded;
        renderPresets();
      });
      wrap.appendChild(toggle);
    }
  }

  // ---------- Recent Foods ----------
  function renderRecentFoods() {
    const section = document.getElementById('recent-foods-section');
    const list = document.getElementById('recent-foods-list');
    const recents = getRecentFoods();

    if (!recents.length) {
      section.style.display = 'none';
      return;
    }

    section.style.display = 'block';
    list.innerHTML = '';
    recents.forEach(food => {
      const qty = food.lastQty || food.refQty;
      const { cal, protein } = computeNutrition(food, qty);
      const row = document.createElement('div');
      row.className = 'recent-food-row';
      row.innerHTML = `
        <div class="recent-food-info">
          <div class="recent-food-name">${escapeHtml(food.name)}${food.brand ? ' <span style="color:var(--ink-faint);">(' + escapeHtml(food.brand) + ')</span>' : ''}</div>
          <div class="recent-food-meta">${cal} kcal · ${protein}g protein</div>
        </div>
        <span class="recent-food-qty">${qty}${UNIT_LABELS[food.unit]}</span>`;
      row.addEventListener('click', () => openQtyEditor(food));
      list.appendChild(row);
    });
  }

  // ---------- Food search suggestions ----------
  function renderFoodSuggestions() {
    const list = document.getElementById('food-suggestions');
    if (!list) return;
    const seen = new Set();
    list.innerHTML = '';
    profile.foods.forEach(f => {
      const key = f.name.toLowerCase() + '||' + (f.brand || '').toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      const opt = document.createElement('option');
      opt.value = f.brand ? `${f.name} (${f.brand})` : f.name;
      list.appendChild(opt);
    });
  }

  // ---------- Quantity Editor Overlay ----------
  let qtyEditorFood = null;

  function openQtyEditor(food) {
    qtyEditorFood = food;
    const qty = food.lastQty || food.refQty;
    const unitLabel = UNIT_LABELS[food.unit] || food.unit;

    logEvent('qty_editor_opened', { foodName: food.name, prefilledQty: qty, unit: food.unit });

    document.getElementById('qty-editor-food-name').textContent = food.name;
    const brandEl = document.getElementById('qty-editor-brand');
    brandEl.textContent = food.brand || '';
    brandEl.style.display = food.brand ? 'block' : 'none';

    document.getElementById('qty-editor-basis').textContent =
      `${food.refQty}${unitLabel} = ${food.cal} kcal / ${food.protein}g protein`;

    const input = document.getElementById('qty-editor-input');
    input.value = qty;
    document.getElementById('qty-editor-unit-label').textContent = unitLabel;

    updateQtyPreview();
    updateQtyAddButton();

    document.getElementById('qty-editor-overlay').classList.add('show');
    setTimeout(() => { input.select(); input.focus(); }, 80);
  }

  function closeQtyEditor() {
    document.getElementById('qty-editor-overlay').classList.remove('show');
    qtyEditorFood = null;
  }

  function updateQtyPreview() {
    if (!qtyEditorFood) return;
    const qty = parseFloat(document.getElementById('qty-editor-input').value) || 0;
    const { cal, protein } = computeNutrition(qtyEditorFood, qty);
    document.getElementById('qty-editor-preview').innerHTML =
      `<span class="preview-cal">${cal} kcal</span> · <span class="preview-protein">${protein}g protein</span>`;
  }

  function updateQtyAddButton() {
    document.getElementById('qty-editor-add-btn').textContent =
      `Add to ${MEAL_LABELS[currentMeal]}`;
  }

  function qtyEditorStep(direction) {
    const input = document.getElementById('qty-editor-input');
    const step = STEP_SIZES[qtyEditorFood.unit] || 1;
    let val = parseFloat(input.value) || 0;
    val = Math.max(0, val + direction * step);
    val = Math.round(val * 100) / 100;
    input.value = val;
    updateQtyPreview();
  }

  function qtyEditorConfirm() {
    if (!qtyEditorFood) return;
    const qty = parseFloat(document.getElementById('qty-editor-input').value);
    if (!qty || qty <= 0) return;

    const food = qtyEditorFood;
    const { cal, protein } = computeNutrition(food, qty);
    const prefilledQty = food.lastQty || food.refQty;

    addFoodEntry(food.name, cal, protein, qty, food.unit, food.id);
    logEvent('qty_editor_confirmed', { foodName: food.name, qtyChanged: qty !== prefilledQty, finalQty: qty });

    food.lastQty = qty;
    food.lastUsedAt = Date.now();
    storageSet('profile', profile);

    closeQtyEditor();
    renderRecentFoods();
    renderPresets();
  }

  // ---------- Nutrition stat display ----------
  let nutritionViewMode = 'remaining';

  function computeNutritionStat(kind, total, target) {
    const over = total > target;
    const diff = Math.abs(total - target);
    const round1 = n => Math.round(n * 10) / 10;
    const unit = kind === 'cal' ? 'kcal' : 'g';
    const fmt = kind === 'cal' ? Math.round : round1;

    let primaryText, primaryClass;
    if (kind === 'cal') {
      if (nutritionViewMode === 'remaining') {
        primaryText = over ? `${fmt(diff)} ${unit} over` : `${fmt(diff)} ${unit} left`;
      } else {
        primaryText = over ? `${fmt(total)} ${unit} (+${fmt(diff)} over)` : `${fmt(total)} ${unit} consumed`;
      }
      primaryClass = over ? 'over' : '';
    } else {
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
      foodListEl.innerHTML = '<p class="empty-state">No meals logged yet. Tap a staple or search for a food.</p>';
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
          const qtyTxt = (f.qty != null && f.unit) ? ` <span class="qty-tag">${f.qty}${UNIT_LABELS[f.unit] || ''}</span>` : '';
          row.innerHTML = `<span class="name">${escapeHtml(f.name)}${qtyTxt}</span>
            <span class="meta">${f.cal}k / ${f.protein}p</span>
            <button class="del-x" data-id="${f.id}" aria-label="Delete">✕</button>`;
          row.querySelector('.del-x').addEventListener('click', () => deleteFood(f.id));
          foodListEl.appendChild(row);
        });
      });
    }

    const formGroup = document.getElementById('checkin-form-group');
    const lockedGroup = document.getElementById('checkin-locked');
    if (day.checkinDone) {
      let parts = [];
      if (day.weight != null) parts.push(`${day.weight} kg`);
      if (day.sleep != null) parts.push(`${day.sleep} hrs sleep`);
      document.getElementById('checkin-locked-text').textContent = parts.length ? parts.join(' · ') : 'Logged';
      formGroup.style.display = 'none';
      lockedGroup.style.display = 'block';
    } else {
      formGroup.style.display = 'block';
      lockedGroup.style.display = 'none';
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
  function addFoodEntry(name, cal, protein, qty, unit, foodId) {
    const entry = { id: Date.now() + Math.random(), name, cal, protein, meal: currentMeal };
    if (qty != null && unit) { entry.qty = qty; entry.unit = unit; }
    if (foodId) { entry.foodId = foodId; }
    day.foods.push(entry);
    renderToday();
    persistDay();
    logEvent('food_logged', { meal: currentMeal, hasQty: qty != null, isNewFood: !foodId });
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
    el.innerHTML = '<p class="empty-state">Loading history…</p>';

    try {
      const { data: kvRows, error } = await sb
        .from('ledger_kv')
        .select('key, value')
        .eq('user_id', currentUser.id)
        .like('key', 'day:%');

      if (error) throw error;

      if (!kvRows || !kvRows.length) {
        el.innerHTML = '<p class="empty-state">Nothing logged yet. Your history starts today.</p>';
        return;
      }

      const fetchedDates = kvRows.map(row => row.key.replace('day:', ''));
      const combinedDates = Array.from(new Set([...profile.loggedDates, ...fetchedDates])).sort();

      if (combinedDates.length !== profile.loggedDates.length) {
        profile.loggedDates = combinedDates;
        await storageSet('profile', profile);
      }

      const sortedDates = [...combinedDates].reverse().slice(0, 14);

      const rows = await Promise.all(sortedDates.map(async dk => {
        const found = kvRows.find(r => r.key === 'day:' + dk);
        const d = dk === todayKey ? day : (found ? found.value : (await storageGet('day:' + dk)) || defaultDay());
        historyCache[dk] = d;
        const cal = (d.foods || []).reduce((s, f) => s + f.cal, 0);
        const protein = (d.foods || []).reduce((s, f) => s + f.protein, 0);
        const calTarget = d.dayMode === 'college' ? profile.calorieTargets.college : profile.calorieTargets.nonCollege;
        return { dk, cal, protein, calTarget, weight: d.weight, workouts: (d.workouts || []).length };
      }));

      el.innerHTML = '';
      rows.forEach(r => {
        const parts = r.dk.split('-');
        const dObj = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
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

      document.getElementById('streak-num').textContent = computeStreak(profile.loggedDates);

    } catch (e) {
      console.error('Failed to load history', e);
      el.innerHTML = '<p class="empty-state">Failed to load history. Check connection.</p>';
    }
  }

  // ---------- Day detail sheet ----------
  function openDayDetail(dk) {
    const d = historyCache[dk];
    if (!d) return;
    logEvent('history_day_opened');

    const parts = dk.split('-');
    const dObj = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
    document.getElementById('day-detail-title').textContent = dObj.toLocaleDateString('en-IN', { weekday: 'long', month: 'short', day: 'numeric' });

    const totalCal = (d.foods || []).reduce((s, f) => s + f.cal, 0);
    const totalProtein = (d.foods || []).reduce((s, f) => s + f.protein, 0);
    const calTarget = d.dayMode === 'college' ? profile.calorieTargets.college : profile.calorieTargets.nonCollege;
    const proteinTarget = profile.proteinTarget;
    const calStat = computeNutritionStat('cal', totalCal, calTarget);
    const proteinStat = computeNutritionStat('protein', totalProtein, proteinTarget);

    const foodsHtml = (d.foods || []).length
      ? MEAL_ORDER.map(m => {
        const items = d.foods.filter(f => (MEAL_ORDER.includes(f.meal) ? f.meal : 'snacks') === m);
        if (!items.length) return '';
        const rows = items.map(f => {
          const qtyTxt = (f.qty != null && f.unit) ? ` <span class="qty-tag">${f.qty}${UNIT_LABELS[f.unit] || ''}</span>` : '';
          return `<div class="entry"><span class="name">${escapeHtml(f.name)}${qtyTxt}</span><span class="meta">${f.cal}k / ${f.protein}p</span></div>`;
        }).join('');
        return `<div class="meal-group-label">${MEAL_LABELS[m]}</div>${rows}`;
      }).join('')
      : '<p class="empty-state">No meals logged.</p>';

    const workoutsHtml = (d.workouts || []).length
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
    document.getElementById('profile-age').value = profile.age != null ? profile.age : '';
    document.getElementById('profile-height').value = profile.heightCm != null ? profile.heightCm : '';
    const weightEl = document.getElementById('profile-weight-display');
    weightEl.textContent = profile.lastWeight != null ? `${profile.lastWeight} kg` : 'Not yet logged';
    document.getElementById('target-noncollege').value = profile.calorieTargets.nonCollege;
    document.getElementById('target-college').value = profile.calorieTargets.college;
    document.getElementById('target-protein').value = profile.proteinTarget;

    renderFoodManageList();
  }

  function renderFoodManageList() {
    const listEl = document.getElementById('food-manage-list');
    if (!listEl) return;
    listEl.innerHTML = '';
    if (!profile.foods.length) {
      listEl.innerHTML = '<p class="empty-state">No saved foods yet.</p>';
      return;
    }
    profile.foods.forEach((food) => {
      const row = document.createElement('div');
      row.className = 'food-manage-row';
      const brandTxt = food.brand ? ` (${escapeHtml(food.brand)})` : '';
      const unitLabel = UNIT_LABELS[food.unit] || food.unit;
      row.innerHTML = `
        <div class="food-manage-info">
          <div class="food-manage-name">${escapeHtml(food.name)}${brandTxt}</div>
          <div class="food-manage-detail">${food.refQty}${unitLabel} = ${food.cal}k / ${food.protein}p</div>
        </div>
        <div class="food-manage-actions">
          <button class="staple-toggle ${food.isStaple ? 'active' : ''}" data-id="${food.id}">Staple</button>
          <button class="danger-ghost" data-id="${food.id}">Remove</button>
        </div>`;
      row.querySelector('.staple-toggle').addEventListener('click', () => {
        food.isStaple = !food.isStaple;
        storageSet('profile', profile);
        renderFoodManageList();
        renderPresets();
      });
      row.querySelector('.danger-ghost').addEventListener('click', () => {
        profile.foods = profile.foods.filter(f => f.id !== food.id);
        storageSet('profile', profile);
        renderFoodManageList();
        renderPresets();
        renderRecentFoods();
        renderFoodSuggestions();
        toast('Removed');
      });
      listEl.appendChild(row);
    });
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
    logEvent('tab_switch', { tab });
    if (tab === 'history') renderHistory();
  }

  // ---------- App bootstrap ----------
  async function loadApp() {
    profile = await storageGet('profile');
    if (!profile) {
      profile = defaultProfile();
      await storageSet('profile', profile);
    }

    const migrated = migrateProfile(profile);
    if (migrated) {
      await storageSet('profile', profile);
    }

    day = await storageGet('day:' + todayKey);
    if (!day) {
      day = defaultDay();
    }

    renderHeader();
    renderPresets();
    renderRecentFoods();
    renderFoodSuggestions();
    renderToday();
    renderTrain();
    renderProfile();
    renderMealPills();

    // Re-sync history and missing loggedDates in background on boot
    renderHistory();

    document.getElementById('loading-screen').style.display = 'none';
    document.getElementById('app').style.visibility = 'visible';

    document.querySelectorAll('.meal-pill').forEach(btn => {
      btn.addEventListener('click', () => {
        currentMeal = btn.dataset.meal;
        renderMealPills();
        updateQtyAddButton();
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

    // ----- Quantity editor events -----
    document.getElementById('qty-step-down').addEventListener('click', () => qtyEditorStep(-1));
    document.getElementById('qty-step-up').addEventListener('click', () => qtyEditorStep(1));
    document.getElementById('qty-editor-input').addEventListener('input', updateQtyPreview);
    document.getElementById('qty-editor-add-btn').addEventListener('click', qtyEditorConfirm);
    document.getElementById('qty-editor-close').addEventListener('click', closeQtyEditor);
    document.getElementById('qty-editor-overlay').addEventListener('click', e => {
      if (e.target.id === 'qty-editor-overlay') closeQtyEditor();
    });
    document.getElementById('qty-editor-input').addEventListener('keydown', e => {
      if (e.key === 'Enter') qtyEditorConfirm();
    });

    // ----- Food search -----
    const foodSearchEl = document.getElementById('food-search');

    foodSearchEl.addEventListener('change', () => {
      const val = foodSearchEl.value.trim();
      if (!val) return;

      let searchName = val;
      let searchBrand = '';
      const brandMatch = val.match(/^(.+?)\s*\((.+?)\)\s*$/);
      if (brandMatch) {
        searchName = brandMatch[1].trim();
        searchBrand = brandMatch[2].trim();
      }

      const food = profile.foods.find(f => {
        const nameMatch = f.name.toLowerCase() === searchName.toLowerCase();
        if (searchBrand) {
          return nameMatch && (f.brand || '').toLowerCase() === searchBrand.toLowerCase();
        }
        return nameMatch;
      });

      if (food) {
        foodSearchEl.value = '';
        openQtyEditor(food);
      } else {
        document.getElementById('teach-food-name').textContent = searchName;
        document.getElementById('teach-panel').style.display = 'flex';
        document.getElementById('teach-ref-qty').focus();
      }
    });

    // ----- Teach panel -----
    document.getElementById('teach-save-btn').addEventListener('click', () => {
      const name = document.getElementById('teach-food-name').textContent.trim();
      const refQty = parseFloat(document.getElementById('teach-ref-qty').value);
      const unit = document.getElementById('teach-unit').value;
      const cal = parseFloat(document.getElementById('teach-cal').value) || 0;
      const protein = parseFloat(document.getElementById('teach-protein').value) || 0;
      const brand = document.getElementById('teach-brand').value.trim();

      if (!name || !refQty || refQty <= 0 || (cal <= 0 && protein <= 0)) return;

      const newFood = {
        id: generateFoodId(),
        name,
        brand,
        unit,
        refQty,
        cal,
        protein,
        lastQty: refQty,
        lastUsedAt: 0,
        isStaple: false
      };
      profile.foods.push(newFood);
      storageSet('profile', profile);

      document.getElementById('teach-panel').style.display = 'none';
      document.getElementById('teach-ref-qty').value = '';
      document.getElementById('teach-cal').value = '';
      document.getElementById('teach-protein').value = '';
      document.getElementById('teach-brand').value = '';
      foodSearchEl.value = '';

      renderFoodSuggestions();
      renderFoodManageList();

      openQtyEditor(newFood);
      toast('Food saved');
    });

    document.getElementById('teach-cancel-btn').addEventListener('click', () => {
      document.getElementById('teach-panel').style.display = 'none';
      foodSearchEl.value = '';
    });

    // ----- Profile: Add food definition -----
    document.getElementById('add-food-def-btn').addEventListener('click', () => {
      const nameEl = document.getElementById('new-food-name');
      const brandEl = document.getElementById('new-food-brand');
      const refQtyEl = document.getElementById('new-food-ref-qty');
      const unitEl = document.getElementById('new-food-unit');
      const calEl = document.getElementById('new-food-cal');
      const proteinEl = document.getElementById('new-food-protein');

      const name = nameEl.value.trim();
      const refQty = parseFloat(refQtyEl.value);
      const cal = parseFloat(calEl.value) || 0;
      const protein = parseFloat(proteinEl.value) || 0;

      if (!name || !refQty || refQty <= 0 || (cal <= 0 && protein <= 0)) return;

      profile.foods.push({
        id: generateFoodId(),
        name,
        brand: brandEl.value.trim(),
        unit: unitEl.value,
        refQty,
        cal,
        protein,
        lastQty: refQty,
        lastUsedAt: 0,
        isStaple: false
      });
      storageSet('profile', profile);
      renderFoodManageList();
      renderPresets();
      renderFoodSuggestions();

      nameEl.value = '';
      brandEl.value = '';
      refQtyEl.value = '';
      calEl.value = '';
      proteinEl.value = '';
      toast('Food added');
    });

    // ----- Workouts -----
    document.getElementById('add-workout-btn').addEventListener('click', () => {
      const nameEl = document.getElementById('workout-name');
      const detailsEl = document.getElementById('workout-details');
      const name = nameEl.value.trim();
      const details = detailsEl.value.trim();
      if (name && details) {
        day.workouts.push({ id: Date.now() + Math.random(), name, details });
        renderTrain();
        persistDay();
        logEvent('workout_logged');
        nameEl.value = ''; detailsEl.value = '';
        toast('Logged');
      }
    });

    document.getElementById('save-checkin-btn').addEventListener('click', () => {
      const w = document.getElementById('morning-weight').value;
      const s = document.getElementById('sleep-hours').value;
      if (w) {
        day.weight = parseFloat(w);
        profile.lastWeight = day.weight;
        storageSet('profile', profile);
        renderProfile();
      }
      if (s) day.sleep = parseFloat(s);
      if (w || s) day.checkinDone = true;
      logEvent('checkin_saved', { hasWeight: !!w, hasSleep: !!s });
      renderToday();
      persistDay();
      toast('Check-in saved');
    });

    document.getElementById('checkin-edit-btn').addEventListener('click', () => {
      document.getElementById('morning-weight').value = day.weight != null ? day.weight : '';
      document.getElementById('sleep-hours').value = day.sleep != null ? day.sleep : '';
      day.checkinDone = false;
      renderToday();
      persistDay();
    });

    document.getElementById('save-targets-btn').addEventListener('click', () => {
      profile.calorieTargets.nonCollege = parseInt(document.getElementById('target-noncollege').value, 10) || profile.calorieTargets.nonCollege;
      profile.calorieTargets.college = parseInt(document.getElementById('target-college').value, 10) || profile.calorieTargets.college;
      profile.proteinTarget = parseInt(document.getElementById('target-protein').value, 10) || profile.proteinTarget;
      storageSet('profile', profile);
      renderToday();
      toast('Targets saved');
    });

    document.querySelectorAll('.profile-section-toggle').forEach(btn => {
      btn.addEventListener('click', () => {
        const body = document.getElementById(btn.dataset.target);
        const isOpen = body.style.display !== 'none';
        body.style.display = isOpen ? 'none' : 'block';
        btn.classList.toggle('open', !isOpen);
      });
    });

    document.getElementById('profile-name').addEventListener('change', e => {
      profile.name = e.target.value.trim() || 'You';
      storageSet('profile', profile);
      renderHeader();
    });

    document.getElementById('profile-age').addEventListener('change', e => {
      const val = parseInt(e.target.value, 10);
      profile.age = val > 0 ? val : null;
      storageSet('profile', profile);
    });

    document.getElementById('profile-height').addEventListener('change', e => {
      const val = parseFloat(e.target.value);
      profile.heightCm = val > 0 ? val : null;
      storageSet('profile', profile);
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
  let authMode = 'signin';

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
        logEvent('sign_in');
      } else {
        const { data, error } = await sb.auth.signUp({ email, password });
        if (error) throw error;
        if (!data.session) {
          setAuthError('Check your email to confirm, then sign in.');
          btn.disabled = false;
          return;
        }
        currentUser = data.user;
        logEvent('sign_up');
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
      logEvent('session_start');
      await loadApp();
      document.getElementById('app').style.visibility = 'visible';
      return;
    }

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