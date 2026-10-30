(function () {
  "use strict";

  // ---------- Supabase config ----------
  const SUPABASE_URL = 'https://ozblgwzzsawzcygorxsx.supabase.co';
  const SUPABASE_ANON_KEY = 'sb_publishable_ShkyIMjFlq_indUT_Vn4zA_qdKeIKD4';

  const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  let currentUser = null;

  // ---------- Local preview mode ----------
  // Both conditions must hold, so this can never switch on when hosted.
  const DEMO = (location.hostname === 'localhost' || location.hostname === '127.0.0.1')
    && new URLSearchParams(location.search).get('demo') === '1';
  const demoStore = {};

  // ---------- Date helpers ----------
  function fmtKey(d) {
    const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, '0'), day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
  const today = new Date();
  const todayKey = fmtKey(today);

  function dateFromKey(dk) {
    const p = dk.split('-');
    return new Date(parseInt(p[0], 10), parseInt(p[1], 10) - 1, parseInt(p[2], 10));
  }

  // ---------- Defaults ----------
  function seedFoods() {
    return [
      { id: 'food_default_1', name: 'Whole Eggs', brand: '', unit: 'piece', refQty: 1, cal: 70, protein: 6, lastQty: 5, lastUsedAt: 0, isStaple: true },
      { id: 'food_default_2', name: 'Soya Chunks', brand: '', unit: 'g', refQty: 100, cal: 340, protein: 52, lastQty: 50, lastUsedAt: 0, isStaple: true },
      { id: 'food_default_3', name: 'HP Milk', brand: '', unit: 'ml', refQty: 100, cal: 68, protein: 5, lastQty: 450, lastUsedAt: 0, isStaple: true },
      { id: 'food_default_4', name: 'Banana', brand: '', unit: 'piece', refQty: 1, cal: 105, protein: 1, lastQty: 1, lastUsedAt: 0, isStaple: true },
      { id: 'food_default_5', name: 'Bhuna Chana', brand: '', unit: 'g', refQty: 100, cal: 380, protein: 19, lastQty: 50, lastUsedAt: 0, isStaple: true }
    ];
  }

  function defaultProfile() {
    return {
      name: '',
      age: null,
      heightCm: null,
      lastWeight: null,
      calorieTargets: { nonCollege: 1900, college: 2150 },
      proteinTarget: 120,
      foods: [],
      meals: [],
      loggedDates: [],
      onboarded: false
    };
  }
  function defaultDay() {
    return { dayMode: 'nonCollege', foods: [], workouts: [], weight: null, sleep: null, notes: '', checkinDone: false };
  }

  // ---------- Storage layer ----------
  async function storageGet(key) {
    if (DEMO) return demoStore[key] != null ? JSON.parse(JSON.stringify(demoStore[key])) : null;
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
  // Like storageGet, but for critical bootstrap reads (profile, today's day)
  // where treating a FETCH FAILURE the same as "doesn't exist yet" is
  // destructive — loadApp() would create a blank record and it could later
  // get saved over real data. This throws on genuine errors so the caller
  // can halt instead of silently fabricating an empty state.
  async function storageGetCritical(key) {
    if (DEMO) return demoStore[key] != null ? JSON.parse(JSON.stringify(demoStore[key])) : null;
    const { data, error } = await sb
      .from('ledger_kv')
      .select('value')
      .eq('user_id', currentUser.id)
      .eq('key', key)
      .maybeSingle();
    if (error) throw error;
    return data ? data.value : null;
  }
  async function storageSet(key, obj) {
    if (DEMO) { demoStore[key] = JSON.parse(JSON.stringify(obj)); return true; }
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

  async function fetchDayRows() {
    if (DEMO) {
      return Object.keys(demoStore)
        .filter(k => k.indexOf('day:') === 0)
        .map(k => ({ key: k, value: demoStore[k] }));
    }
    const { data, error } = await sb
      .from('ledger_kv')
      .select('key, value')
      .eq('user_id', currentUser.id)
      .like('key', 'day:%');
    if (error) throw error;
    return data || [];
  }

  // ---------- Usage event logging ----------
  function logEvent(eventType, meta) {
    if (DEMO || !currentUser) return;
    sb.from('usage_events')
      .insert({ user_id: currentUser.id, event_type: eventType, meta: meta || {} })
      .then(({ error }) => { if (error) console.warn('logEvent failed', eventType, error); })
      .catch(e => console.warn('logEvent failed', eventType, e));
  }

  // ---------- App state ----------
  let profile = null;
  let day = null;
  let realTodayDay = null;
  let editingDateKey = null;
  let originalTargetDaySnapshot = null;
  let historyCache = {};
  let historyRows = [];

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

  const DRAFT_STORAGE_KEY = 'ledger_meal_draft';
  let mealDraft = null;
  let qtyEditorReplaceDraftId = null;

  const UNIT_LABELS = { piece: 'pc', g: 'g', ml: 'ml' };
  const UNIT_WORDS = { piece: 'pieces', g: 'g', ml: 'ml' };
  const STEP_SIZES = { g: 10, ml: 10, piece: 1 };
  const RECENT_FOODS_LIMIT = 5;
  const USUALS_VISIBLE_LIMIT = 8;
  const TREND_WINDOW = 7;
  const CHART_POINTS = 14;

  let usualsExpanded = false;
  let balanceView = 'left';
  let displayedBalance = null;
  let displayedBalanceView = null;
  let streakCalendarDate = new Date();
  let sheetView = 'browse';
  let qtyFood = null;
  let qtyReplaceEntryId = null;
  let lastAction = null;
  let currentDetailDateKey = null;

  const $ = id => document.getElementById(id);
  const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const round1 = n => Math.round(n * 10) / 10;
  function num(n) {
    const v = Math.round(n);
    return (v < 0 ? '−' : '') + Math.abs(v).toLocaleString('en-IN');
  }
  function plural(n, one, many) { return n === 1 ? one : many; }

  function groupFoodsByMeal(foods) {
    const groups = {};
    MEAL_ORDER.forEach(m => groups[m] = []);
    foods.forEach(f => {
      const m = MEAL_ORDER.includes(f.meal) ? f.meal : 'snacks';
      groups[m].push(f);
    });
    return groups;
  }

  function escapeHtml(str) {
    const d = document.createElement('div');
    d.textContent = str == null ? '' : str;
    return d.innerHTML;
  }

  // ---------- Snackbar ----------
  function snack(text, actions, ms) {
    const bar = $('snackbar');
    $('snack-text').textContent = text;
    const wrap = $('snack-actions');
    wrap.innerHTML = '';
    (actions || []).forEach(a => {
      const btn = document.createElement('button');
      btn.className = 'snack-btn';
      btn.type = 'button';
      btn.textContent = a.label;
      btn.addEventListener('click', () => { hideSnack(); a.fn(); });
      wrap.appendChild(btn);
    });
    bar.hidden = false;
    clearTimeout(snack._t);
    snack._t = setTimeout(hideSnack, ms || ((actions && actions.length) ? 5200 : 2200));
  }
  function hideSnack() {
    clearTimeout(snack._t);
    $('snackbar').hidden = true;
  }
  function toast(msg) { snack(msg || 'Saved'); }

  async function persistDay() {
    day.calorieTarget = currentCalorieTarget();
    day.proteinTarget = profile.proteinTarget;

    const dk = editingDateKey || todayKey;

    if (day.foods.length || day.workouts.length || day.weight != null || day.sleep != null || (day.notes && day.notes.trim())) {
      if (!profile.loggedDates.includes(dk)) {
        profile.loggedDates.push(dk);
        profile.loggedDates.sort();
        await storageSet('profile', profile);
      }
    }
    const saved = await storageSet('day:' + dk, day);
    if (editingDateKey) {
      historyCache[editingDateKey] = JSON.parse(JSON.stringify(day));
    }
    renderHeader();
    return saved;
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

  function generateMealId() {
    return 'meal_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6);
  }

  function generateEntryId() {
    return Date.now() + Math.random();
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

  function foodBasis(food) {
    const u = UNIT_LABELS[food.unit] || food.unit;
    return `${food.refQty} ${u} = ${num(food.cal)} kcal · ${round1(food.protein)} g protein`;
  }

  // ---------- Meal drafts ----------
  function ensureMealsArray() {
    if (!profile.meals || !Array.isArray(profile.meals)) profile.meals = [];
  }

  function persistMealDraftLocal() {
    try {
      if (!mealDraft) sessionStorage.removeItem(DRAFT_STORAGE_KEY);
      else sessionStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify({
        meal: currentMeal,
        items: mealDraft.items,
        name: mealDraft.name || ''
      }));
    } catch (e) { /* ignore quota / private mode */ }
  }

  function restoreMealDraftLocal() {
    try {
      const raw = sessionStorage.getItem(DRAFT_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.items) || !parsed.items.length) return;
      mealDraft = { items: parsed.items, name: parsed.name || '' };
      if (MEAL_ORDER.includes(parsed.meal)) currentMeal = parsed.meal;
    } catch (e) {
      sessionStorage.removeItem(DRAFT_STORAGE_KEY);
    }
  }

  function startMealDraft(opts) {
    opts = opts || {};
    if (!mealDraft) mealDraft = { items: opts.items ? opts.items.slice() : [], name: opts.name || '' };
    else if (opts.items) {
      mealDraft.items = opts.items.slice();
      mealDraft.name = opts.name || mealDraft.name || '';
    }
    logEvent('meal_draft_started', { itemCount: mealDraft.items.length, fromSaved: !!opts.fromSaved });
    persistMealDraftLocal();
    renderMealDraft();
    renderDraftBanner();
  }

  function cancelMealDraft() {
    mealDraft = null;
    qtyEditorReplaceDraftId = null;
    persistMealDraftLocal();
    $('draft-name').value = '';
    renderMealDraft();
    renderDraftBanner();
  }

  function draftNutrition(item) {
    const lib = item.foodId ? findFoodById(item.foodId) : null;
    if (lib) return computeNutrition(lib, item.qty);
    return { cal: item.cal, protein: item.protein };
  }

  function foodForDraftItem(item) {
    const lib = item.foodId ? findFoodById(item.foodId) : null;
    if (lib) return lib;
    return {
      id: item.foodId || generateFoodId(),
      name: item.name,
      brand: item.brand || '',
      unit: item.unit,
      refQty: item.qty,
      cal: item.cal,
      protein: item.protein,
      lastQty: item.qty
    };
  }

  function addOrReplaceDraftItem(food, qty, replaceId) {
    const { cal, protein } = computeNutrition(food, qty);
    const next = {
      id: replaceId || generateEntryId(),
      foodId: food.id,
      name: food.name,
      brand: food.brand || '',
      qty,
      unit: food.unit,
      cal,
      protein
    };
    if (!mealDraft) mealDraft = { items: [], name: '' };
    if (replaceId) {
      const idx = mealDraft.items.findIndex(i => i.id === replaceId);
      if (idx >= 0) mealDraft.items[idx] = next;
      else mealDraft.items.push(next);
    } else {
      mealDraft.items.push(next);
    }
    persistMealDraftLocal();
    renderMealDraft();
    renderDraftBanner();
  }

  function removeDraftItem(id) {
    if (!mealDraft) return;
    mealDraft.items = mealDraft.items.filter(i => i.id !== id);
    persistMealDraftLocal();
    renderMealDraft();
    renderDraftBanner();
  }

  function savedMealTotals(meal) {
    return meal.items.reduce((acc, item) => {
      const n = draftNutrition(item);
      acc.cal += n.cal;
      acc.protein += n.protein;
      return acc;
    }, { cal: 0, protein: 0 });
  }

  function copyMealItems(items) {
    return items.map(item => {
      const n = draftNutrition(item);
      return {
        id: generateEntryId(),
        foodId: item.foodId,
        name: item.name,
        brand: item.brand || '',
        qty: item.qty,
        unit: item.unit,
        cal: n.cal,
        protein: n.protein
      };
    });
  }

  function loadSavedMeal(meal) {
    startMealDraft({
      items: copyMealItems(meal.items),
      name: meal.name,
      fromSaved: true
    });
    $('draft-name').value = meal.name;
    setSheetView('builder');
    snack('Loaded — change any amount, then log it');
  }

  function saveMealFromDraft() {
    if (!mealDraft || !mealDraft.items.length) {
      snack('Add a food first');
      return;
    }
    const name = ($('draft-name').value || '').trim();
    if (!name) {
      snack('Name the meal to save it');
      $('draft-name').focus();
      return;
    }
    ensureMealsArray();
    const existing = profile.meals.find(m => m.name.toLowerCase() === name.toLowerCase());
    const payload = {
      id: existing ? existing.id : generateMealId(),
      name,
      items: copyMealItems(mealDraft.items),
      lastUsedAt: Date.now()
    };
    if (existing) {
      const idx = profile.meals.indexOf(existing);
      profile.meals[idx] = payload;
    } else {
      profile.meals.push(payload);
    }
    mealDraft.name = name;
    persistMealDraftLocal();
    storageSet('profile', profile);
    renderUsuals();
    renderMealManageList();
    logEvent('meal_saved', { itemCount: payload.items.length, updated: !!existing });
    snack(existing ? `${name} updated` : `${name} saved`);
  }

  function logMealDraft() {
    if (!mealDraft || !mealDraft.items.length) {
      snack('Add a food first');
      return;
    }
    const ids = [];
    mealDraft.items.forEach(item => {
      const n = draftNutrition(item);
      const entry = {
        id: generateEntryId(),
        name: item.name,
        cal: n.cal,
        protein: n.protein,
        meal: currentMeal,
        qty: item.qty,
        unit: item.unit
      };
      if (item.foodId) entry.foodId = item.foodId;
      day.foods.push(entry);
      ids.push(entry.id);

      const lib = item.foodId ? findFoodById(item.foodId) : null;
      if (lib) {
        lib.lastQty = item.qty;
        lib.lastUsedAt = Date.now();
      }
    });

    const name = ($('draft-name').value || '').trim();
    ensureMealsArray();
    if (name) {
      const existing = profile.meals.find(m => m.name.toLowerCase() === name.toLowerCase());
      if (existing) existing.lastUsedAt = Date.now();
    }

    const count = mealDraft.items.length;
    logEvent('meal_logged', { meal: currentMeal, itemCount: count });
    lastAction = { type: 'added', ids };
    cancelMealDraft();
    storageSet('profile', profile);
    renderToday();
    persistDay();
    closeLogSheet();
    snack(`${count} ${plural(count, 'food', 'foods')} · ${MEAL_LABELS[currentMeal]}`, [
      { label: 'Undo', fn: undoLast }
    ]);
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
      p.foods = seedFoods();
      migrated = true;
    }

    return migrated;
  }

  // ---------- Today: header ----------
  function currentCalorieTarget() {
    return day.dayMode === 'college' ? profile.calorieTargets.college : profile.calorieTargets.nonCollege;
  }

  function renderHeader() {
    const streak = computeStreak(profile.loggedDates);
    $('streak-num').textContent = streak;
    $('streak-plural').textContent = streak === 1 ? '' : 's';
    if (editingDateKey) {
      $('today-date-label').textContent = dateFromKey(editingDateKey).toLocaleDateString('en-IN', { weekday: 'short', month: 'short', day: 'numeric' });
    } else {
      $('today-date-label').textContent = today.toLocaleDateString('en-IN', { weekday: 'short', month: 'short', day: 'numeric' });
    }
    $('you-name').textContent = profile.name || 'You';
  }

  // ---------- Today: balance ----------
  function renderDayMode() {
    document.querySelectorAll('.seg-btn[data-daymode]').forEach(b => {
      b.classList.toggle('is-on', b.dataset.daymode === day.dayMode);
    });
  }

  function animateNumber(el, from, to) {
    if (reduceMotion() || from == null || from === to) {
      el.textContent = num(to);
      return;
    }
    const t0 = performance.now();
    const dur = 420;
    function frame(now) {
      const p = Math.min(1, (now - t0) / dur);
      const eased = 1 - Math.pow(1 - p, 3);
      el.textContent = num(from + (to - from) * eased);
      if (p < 1) requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  }

  function renderBalance() {
    const totalCal = day.foods.reduce((s, f) => s + f.cal, 0);
    const totalProtein = day.foods.reduce((s, f) => s + f.protein, 0);
    const calTarget = currentCalorieTarget();
    const proteinTarget = profile.proteinTarget;
    const left = calTarget - totalCal;
    const over = left < 0;

    const amountEl = $('balance-amount');
    const shown = balanceView === 'spent' ? totalCal : Math.abs(left);
    animateNumber(amountEl, displayedBalanceView === balanceView ? displayedBalance : null, shown);
    displayedBalance = shown;
    displayedBalanceView = balanceView;
    amountEl.classList.toggle('is-over', balanceView === 'left' && over);

    if (balanceView === 'spent') {
      $('balance-sub').textContent = `kcal spent of ${num(calTarget)}`;
    } else if (over) {
      $('balance-sub').textContent = `kcal over your ${num(calTarget)} allowance`;
    } else if (!day.foods.length) {
      $('balance-sub').textContent = `kcal to spend today`;
    } else {
      $('balance-sub').textContent = `kcal left of ${num(calTarget)}`;
    }
    $('balance-view-toggle').textContent = balanceView === 'spent' ? 'Show left' : 'Show spent';

    const calBar = $('cal-bar');
    calBar.style.width = Math.min((totalCal / calTarget) * 100, 100) + '%';
    calBar.classList.toggle('is-over', over);

    $('protein-value').textContent = `${round1(totalProtein)} / ${proteinTarget} g`;
    const pBar = $('protein-bar');
    pBar.style.width = Math.min((totalProtein / proteinTarget) * 100, 100) + '%';

    const noteEl = $('protein-note');
    const pLeft = proteinTarget - totalProtein;
    if (totalProtein >= proteinTarget) {
      noteEl.textContent = pLeft < 0 ? `Target met, ${round1(-pLeft)} g over` : 'Target met';
      noteEl.classList.add('is-hit');
    } else {
      noteEl.textContent = `${round1(pLeft)} g to go`;
      noteEl.classList.remove('is-hit');
    }
  }

  // ---------- Today: usuals ----------
  function renderUsuals() {
    const grid = $('usuals-grid');
    grid.innerHTML = '';
    ensureMealsArray();

    const staples = getStapleFoods();
    const meals = profile.meals.slice();
    const tiles = staples.map(f => ({ kind: 'food', food: f }))
      .concat(meals.map(m => ({ kind: 'meal', meal: m })));

    if (!tiles.length) {
      const invite = document.createElement('button');
      invite.className = 'usual is-add';
      invite.type = 'button';
      invite.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" stroke-linecap="round"/></svg><span>Add your first usual</span>';
      invite.addEventListener('click', openFoodLibrary);
      grid.appendChild(invite);
      return;
    }

    const showAll = usualsExpanded || tiles.length <= USUALS_VISIBLE_LIMIT;
    const visible = showAll ? tiles : tiles.slice(0, USUALS_VISIBLE_LIMIT);

    visible.forEach(t => {
      const btn = document.createElement('button');
      btn.type = 'button';
      if (t.kind === 'food') {
        const food = t.food;
        const qty = food.lastQty || food.refQty;
        const n = computeNutrition(food, qty);
        btn.className = 'usual';
        btn.innerHTML = `<span class="usual-qty">${qty} ${UNIT_LABELS[food.unit] || food.unit}</span>
          <span class="usual-name">${escapeHtml(food.name)}</span>
          <span class="usual-macros">${num(n.cal)} · ${round1(n.protein)} g</span>`;
        btn.setAttribute('aria-label', `Log ${food.name}, ${qty} ${UNIT_WORDS[food.unit] || food.unit}`);
        btn.addEventListener('click', () => logUsualFood(food));
      } else {
        const meal = t.meal;
        const tot = savedMealTotals(meal);
        btn.className = 'usual is-meal';
        btn.innerHTML = `<span class="usual-qty">${meal.items.length} ${plural(meal.items.length, 'food', 'foods')}</span>
          <span class="usual-name">${escapeHtml(meal.name)}</span>
          <span class="usual-macros">${num(tot.cal)} · ${round1(tot.protein)} g</span>`;
        btn.setAttribute('aria-label', `Log the meal ${meal.name}`);
        btn.addEventListener('click', () => logSavedMeal(meal));
      }
      grid.appendChild(btn);
    });

    if (tiles.length > USUALS_VISIBLE_LIMIT) {
      const more = document.createElement('button');
      more.className = 'usual is-add';
      more.type = 'button';
      more.innerHTML = `<span>${showAll ? 'Show fewer' : '+' + (tiles.length - USUALS_VISIBLE_LIMIT) + ' more'}</span>`;
      more.addEventListener('click', () => { usualsExpanded = !usualsExpanded; renderUsuals(); });
      grid.appendChild(more);
    }
  }

  function openFoodLibrary() {
    switchTab('you');
    openFold('fold-foods');
    setTimeout(() => $('fold-foods').scrollIntoView({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'start' }), 60);
  }

  // ---------- Today: the ledger ----------
  function ledgerHtml(dayObj, calTarget, deletable) {
    const foods = dayObj.foods || [];
    let running = calTarget;
    let html = `<div class="led-row is-open"><div class="led-main"><span class="led-name">Allowance</span></div>`
      + `<span class="led-amt"></span><span class="led-bal">${num(calTarget)}</span><span></span></div>`;

    const groups = groupFoodsByMeal(foods);
    MEAL_ORDER.forEach(m => {
      if (!groups[m].length) return;
      html += `<div class="led-group">${MEAL_LABELS[m]}</div>`;
      groups[m].forEach(f => {
        running -= f.cal;
        const qtyTag = (f.qty != null && f.unit)
          ? ` <span class="qty-tag">${f.qty} ${UNIT_LABELS[f.unit] || f.unit}</span>` : '';
        const del = deletable
          ? `<button class="led-del" type="button" data-entry="${f.id}" aria-label="Remove ${escapeHtml(f.name)}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke-linecap="round"/></svg></button>`
          : '<span></span>';
        html += `<div class="led-row"><div class="led-main">`
          + `<span class="led-name">${escapeHtml(f.name)}${qtyTag}</span>`
          + `<span class="led-sub">${round1(f.protein)} g protein</span></div>`
          + `<span class="led-amt">−${num(f.cal)}</span>`
          + `<span class="led-bal">${num(running)}</span>${del}</div>`;
      });
    });

    html += `<div class="led-row is-close"><div class="led-main"><span class="led-name">Balance left</span></div>`
      + `<span class="led-amt"></span><span class="led-bal${running < 0 ? ' is-over' : ''}">${num(running)}</span><span></span></div>`;
    return html;
  }

  function renderLedger() {
    const el = $('ledger');
    const totalCal = day.foods.reduce((s, f) => s + f.cal, 0);
    const count = day.foods.length;

    $('ledger-count').textContent = count
      ? `${num(totalCal)} kcal · ${count} ${plural(count, 'entry', 'entries')}`
      : '';

    if (!count) {
      el.innerHTML = '<p class="empty"><strong>Nothing logged yet</strong>Tap a usual above, or use the Log button.</p>';
      return;
    }

    el.innerHTML = ledgerHtml(day, currentCalorieTarget(), true);
    el.querySelectorAll('.led-del').forEach(btn => {
      btn.addEventListener('click', () => removeEntry(parseFloat(btn.dataset.entry)));
    });
  }

  // ---------- Today: training and check-in ----------
  function renderTrain() {
    const el = $('workout-list');
    el.innerHTML = '';
    if (!day.workouts.length) return;
    day.workouts.forEach(w => {
      const row = document.createElement('div');
      row.className = 'row';
      row.innerHTML = `<div class="row-main">
          <span class="row-name">${escapeHtml(w.name)}</span>
          <span class="row-sub">${escapeHtml(w.details)}</span>
        </div>
        <div class="row-actions"><button class="danger-btn" type="button">Remove</button></div>`;
      row.querySelector('.danger-btn').addEventListener('click', () => deleteWorkout(w.id));
      el.appendChild(row);
    });
  }

  function renderCheckin() {
    const form = $('checkin-form');
    const done = $('checkin-done');
    if (day.checkinDone) {
      const parts = [];
      if (day.weight != null) parts.push(`${day.weight} kg`);
      if (day.sleep != null) parts.push(`${day.sleep} ${plural(day.sleep, 'hour', 'hours')} sleep`);
      $('checkin-done-text').textContent = parts.length ? parts.join(' · ') : 'Logged';
      form.hidden = true;
      done.hidden = false;
    } else {
      form.hidden = false;
      done.hidden = true;
    }
  }

  function renderToday() {
    renderDayMode();
    renderBalance();
    renderUsuals();
    renderLedger();
    renderTrain();
    renderCheckin();
  }

  // ---------- Logging actions ----------
  function pushEntry(food, qty) {
    const n = computeNutrition(food, qty);
    const entry = {
      id: generateEntryId(),
      name: food.name,
      cal: n.cal,
      protein: n.protein,
      meal: currentMeal,
      qty,
      unit: food.unit
    };
    if (food.id) entry.foodId = food.id;
    day.foods.push(entry);
    return entry;
  }

  function logUsualFood(food) {
    const qty = food.lastQty || food.refQty;
    const entry = pushEntry(food, qty);
    food.lastUsedAt = Date.now();
    food.lastQty = qty;
    lastAction = { type: 'added', ids: [entry.id] };
    storageSet('profile', profile);
    renderToday();
    persistDay();
    logEvent('food_logged', { meal: currentMeal, source: 'usual', hasQty: true, isNewFood: false });
    snack(`${food.name} · ${MEAL_LABELS[currentMeal]}`, [
      { label: 'Adjust', fn: () => adjustEntry(entry.id) },
      { label: 'Undo', fn: undoLast }
    ]);
  }

  function logSavedMeal(meal) {
    const items = copyMealItems(meal.items);
    const ids = [];
    items.forEach(item => {
      const entry = {
        id: generateEntryId(),
        name: item.name,
        cal: item.cal,
        protein: item.protein,
        meal: currentMeal,
        qty: item.qty,
        unit: item.unit
      };
      if (item.foodId) entry.foodId = item.foodId;
      day.foods.push(entry);
      ids.push(entry.id);
      const lib = item.foodId ? findFoodById(item.foodId) : null;
      if (lib) { lib.lastQty = item.qty; lib.lastUsedAt = Date.now(); }
    });
    meal.lastUsedAt = Date.now();
    lastAction = { type: 'added', ids };
    storageSet('profile', profile);
    renderToday();
    persistDay();
    logEvent('meal_logged', { meal: currentMeal, itemCount: items.length, source: 'usual' });
    snack(`${meal.name} · ${MEAL_LABELS[currentMeal]}`, [
      { label: 'Undo', fn: undoLast }
    ]);
  }

  function removeEntry(id) {
    const idx = day.foods.findIndex(f => f.id === id);
    if (idx < 0) return;
    const entry = day.foods[idx];
    day.foods.splice(idx, 1);
    lastAction = { type: 'removed', items: [{ entry, index: idx }] };
    renderToday();
    persistDay();
    snack(`Removed ${entry.name}`, [{ label: 'Undo', fn: undoLast }]);
  }

  function undoLast() {
    if (!lastAction) return;
    if (lastAction.type === 'added') {
      const set = new Set(lastAction.ids);
      day.foods = day.foods.filter(f => !set.has(f.id));
      snack('Removed again');
    } else if (lastAction.type === 'removed') {
      lastAction.items.forEach(it => {
        const at = Math.min(it.index, day.foods.length);
        day.foods.splice(at, 0, it.entry);
      });
      snack('Put back');
    }
    lastAction = null;
    renderToday();
    persistDay();
    logEvent('undo_used');
  }

  function adjustEntry(id) {
    const entry = day.foods.find(f => f.id === id);
    if (!entry) return;
    const food = entry.foodId ? findFoodById(entry.foodId) : null;
    const basis = food || {
      id: null, name: entry.name, brand: '', unit: entry.unit || 'g',
      refQty: entry.qty || 1, cal: entry.cal, protein: entry.protein, lastQty: entry.qty
    };
    openLogSheet({ silent: true });
    openQty(basis, { initialQty: entry.qty != null ? entry.qty : basis.refQty, replaceEntryId: id });
  }

  function deleteWorkout(id) {
    day.workouts = day.workouts.filter(w => w.id !== id);
    renderTrain();
    persistDay();
  }

  // ---------- Log sheet ----------
  function openLogSheet(opts) {
    opts = opts || {};
    $('log-sheet').hidden = false;
    $('teach-panel').hidden = true;
    $('quick-log-panel').hidden = true;
    $('quick-log-btn').hidden = false;
    renderMealSeg();
    renderDraftBanner();
    if (!opts.silent) {
      $('food-search').value = '';
      $('search-clear').hidden = true;
      renderSearchResults('');
      setSheetView(mealDraft && mealDraft.items.length ? 'builder' : 'browse');
      logEvent('log_sheet_opened');
    }
  }

  function closeLogSheet() {
    $('log-sheet').hidden = true;
    $('teach-panel').hidden = true;
    closeQuickLog();
    qtyFood = null;
    qtyReplaceEntryId = null;
  }

  function setSheetView(v) {
    sheetView = v;
    $('view-browse').hidden = v !== 'browse';
    $('view-qty').hidden = v !== 'quantity';
    $('view-builder').hidden = v !== 'builder';
    // scroll-to-top for the appropriate scrollable container
    if (v === 'browse') {
      const sr = $('search-results');
      if (sr) sr.scrollTop = 0;
    } else {
      const sheet = document.querySelector('#log-sheet .sheet');
      if (sheet) sheet.scrollTop = 0;
    }
    if (v === 'builder') renderMealDraft();
  }

  function renderMealSeg() {
    document.querySelectorAll('.seg-btn[data-meal]').forEach(b => {
      b.classList.toggle('is-on', b.dataset.meal === currentMeal);
    });
    $('draft-log-btn').textContent = `Log ${MEAL_LABELS[currentMeal]}`;
    $('builder-label').textContent = `Building ${MEAL_LABELS[currentMeal]}`;
  }

  function renderDraftBanner() {
    const banner = $('draft-banner');
    const buildBtn = $('build-meal-btn');
    if (!mealDraft) {
      banner.hidden = true;
      buildBtn.hidden = false;
      return;
    }
    const t = mealDraft.items.reduce((acc, i) => {
      const n = draftNutrition(i);
      acc.cal += n.cal;
      return acc;
    }, { cal: 0 });
    const c = mealDraft.items.length;
    banner.hidden = false;
    banner.innerHTML = `<b>Building ${MEAL_LABELS[currentMeal]}</b> — ${c} ${plural(c, 'food', 'foods')}, ${num(t.cal)} kcal. Tap to finish.`;
    buildBtn.hidden = true;
  }

  // ---------- Search ----------
  function resultRow(name, sub, onClick, aria) {
    const btn = document.createElement('button');
    btn.className = 'row row-btn';
    btn.type = 'button';
    btn.innerHTML = `<div class="row-main">
        <span class="row-name">${name}</span>
        <span class="row-sub">${sub}</span>
      </div>
      <svg class="chev-r" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5l7 7-7 7" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    if (aria) btn.setAttribute('aria-label', aria);
    btn.addEventListener('click', onClick);
    return btn;
  }

  function foodResultRow(food) {
    const qty = food.lastQty || food.refQty;
    const n = computeNutrition(food, qty);
    const nameHtml = escapeHtml(food.name) + (food.brand ? ` <span class="qty-tag">${escapeHtml(food.brand)}</span>` : '');
    const sub = `${qty} ${UNIT_LABELS[food.unit] || food.unit} · ${num(n.cal)} kcal · ${round1(n.protein)} g protein`;
    return resultRow(nameHtml, sub, () => openQty(food), `${food.name}, usually ${qty} ${UNIT_WORDS[food.unit] || food.unit}`);
  }

  function mealResultRow(meal) {
    const t = savedMealTotals(meal);
    const sub = `${meal.items.length} ${plural(meal.items.length, 'food', 'foods')} · ${num(t.cal)} kcal · ${round1(t.protein)} g protein`;
    return resultRow(escapeHtml(meal.name), sub, () => loadSavedMeal(meal), `Open the meal ${meal.name}`);
  }

  function groupLabel(text) {
    const s = document.createElement('span');
    s.className = 'res-group';
    s.textContent = text;
    return s;
  }

  function renderSearchResults(query) {
    const wrap = $('search-results');
    wrap.innerHTML = '';
    ensureMealsArray();
    const q = (query || '').trim().toLowerCase();

    if (!q) {
      const recents = getRecentFoods();
      if (recents.length) {
        wrap.appendChild(groupLabel('Recent'));
        recents.forEach(f => wrap.appendChild(foodResultRow(f)));
      }
      const staples = getStapleFoods().filter(f => !recents.includes(f));
      if (staples.length) {
        wrap.appendChild(groupLabel('Your usuals'));
        staples.forEach(f => wrap.appendChild(foodResultRow(f)));
      }
      if (profile.meals.length) {
        wrap.appendChild(groupLabel('Saved meals'));
        profile.meals.slice().sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0))
          .forEach(m => wrap.appendChild(mealResultRow(m)));
      }
      if (!recents.length && !staples.length && !profile.meals.length) {
        wrap.innerHTML = '<p class="empty"><strong>Your library is empty</strong>Type a food name to add it.</p>';
      }
      return;
    }

    const foods = profile.foods.filter(f =>
      f.name.toLowerCase().indexOf(q) >= 0 || (f.brand || '').toLowerCase().indexOf(q) >= 0
    );
    const meals = profile.meals.filter(m => m.name.toLowerCase().indexOf(q) >= 0);

    if (foods.length) {
      wrap.appendChild(groupLabel(`${foods.length} ${plural(foods.length, 'food', 'foods')}`));
      foods.forEach(f => wrap.appendChild(foodResultRow(f)));
    }
    if (meals.length) {
      wrap.appendChild(groupLabel('Saved meals'));
      meals.forEach(m => wrap.appendChild(mealResultRow(m)));
    }

    const teach = document.createElement('button');
    teach.className = 'teach-row';
    teach.type = 'button';
    teach.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" stroke-linecap="round"/></svg>
      <span class="teach-row-text"><b>Teach it “${escapeHtml(query.trim())}”</b>
        <span class="teach-row-sub">${foods.length || meals.length ? 'Not what you meant? Add it as a new food.' : 'Nothing matched. Add it once, log it in one tap after.'}</span></span>`;
    teach.addEventListener('click', () => openTeach(query.trim()));
    wrap.appendChild(teach);
  }

  function openTeach(name) {
    $('teach-food-name').textContent = name;
    $('teach-error').textContent = '';
    $('teach-panel').hidden = false;
    $('teach-save-btn').textContent = mealDraft ? 'Save and add to meal' : 'Save and log';
    $('teach-ref-qty').focus();
    logEvent('teach_opened');
  }

  function closeTeach() {
    $('teach-panel').hidden = true;
    ['teach-ref-qty', 'teach-cal', 'teach-protein', 'teach-brand'].forEach(id => $(id).value = '');
    $('teach-error').textContent = '';
  }

  // ---------- Quick log (one-off, never saved to library) ----------
  function openQuickLog() {
    $('quick-log-panel').hidden = false;
    $('quick-log-btn').hidden = true;
    // close teach panel if open
    $('teach-panel').hidden = true;
    $('ql-name').focus();
    logEvent('quick_log_opened');
  }

  function closeQuickLog() {
    $('quick-log-panel').hidden = true;
    $('quick-log-btn').hidden = false;
    ['ql-name', 'ql-cal', 'ql-protein'].forEach(id => $(id).value = '');
    $('ql-error').textContent = '';
  }

  function logQuickEntry() {
    const name = ($('ql-name').value || '').trim();
    const cal  = parseFloat($('ql-cal').value) || 0;
    const protein = parseFloat($('ql-protein').value) || 0;
    const err  = $('ql-error');

    if (!name) { err.textContent = 'Give the item a name.'; $('ql-name').focus(); return; }
    if (cal <= 0 && protein <= 0) { err.textContent = 'Enter calories, protein, or both.'; $('ql-cal').focus(); return; }

    const entry = {
      id: generateEntryId(),
      name,
      cal,
      protein,
      meal: currentMeal,
      qty: null,
      unit: null,
      temporary: true   // flag: not in library, just a one-off
    };
    day.foods.push(entry);
    lastAction = { type: 'added', ids: [entry.id] };
    renderToday();
    persistDay();
    logEvent('quick_log_entry', { meal: currentMeal, cal, protein });
    closeQuickLog();
    closeLogSheet();
    snack(`${name} · ${MEAL_LABELS[currentMeal]}`, [{ label: 'Undo', fn: undoLast }]);
  }

  function saveTaughtFood() {
    const name = $('teach-food-name').textContent.trim();
    const refQty = parseFloat($('teach-ref-qty').value);
    const unit = $('teach-unit').value;
    const cal = parseFloat($('teach-cal').value) || 0;
    const protein = parseFloat($('teach-protein').value) || 0;
    const brand = $('teach-brand').value.trim();
    const err = $('teach-error');

    if (!name) { err.textContent = 'Give the food a name first.'; return; }
    if (!refQty || refQty <= 0) { err.textContent = 'Enter the amount these numbers are for.'; return; }
    if (cal <= 0 && protein <= 0) { err.textContent = 'Enter calories, protein, or both.'; return; }

    const newFood = {
      id: generateFoodId(), name, brand, unit, refQty, cal, protein,
      lastQty: refQty, lastUsedAt: 0, isStaple: false
    };
    profile.foods.push(newFood);
    storageSet('profile', profile);
    renderFoodManageList();

    closeTeach();
    $('food-search').value = '';
    $('search-clear').hidden = true;
    renderSearchResults('');
    openQty(newFood);
    logEvent('food_taught', { unit });
  }

  // ---------- Quantity view ----------
  function qtyChipValues(food, current) {
    let vals;
    if (food.unit === 'piece') {
      vals = [1, 2, 3, 4, 5, 6];
    } else {
      vals = [0.5, 1, 1.5, 2].map(m => Math.round(food.refQty * m));
    }
    if (current > 0) vals.push(current);
    return Array.from(new Set(vals.filter(v => v > 0))).sort((a, b) => a - b).slice(0, 6);
  }

  function openQty(food, opts) {
    opts = opts || {};
    qtyFood = food;
    qtyEditorReplaceDraftId = opts.replaceDraftId || null;
    qtyReplaceEntryId = opts.replaceEntryId != null ? opts.replaceEntryId : null;
    const qty = opts.initialQty != null ? opts.initialQty : (food.lastQty || food.refQty);

    logEvent('qty_editor_opened', { foodName: food.name, prefilledQty: qty, unit: food.unit, mealDraft: !!mealDraft });

    $('qty-food-name').textContent = food.name;
    const brandEl = $('qty-brand');
    brandEl.textContent = food.brand || '';
    brandEl.hidden = !food.brand;
    $('qty-basis').textContent = foodBasis(food);
    $('qty-input').value = qty;
    $('qty-unit').textContent = UNIT_LABELS[food.unit] || food.unit;

    updateQtyView();
    setSheetView('quantity');
    if (!('ontouchstart' in window)) setTimeout(() => { $('qty-input').select(); }, 60);
  }

  function renderQtyChips(current) {
    const wrap = $('qty-chips');
    wrap.innerHTML = '';
    qtyChipValues(qtyFood, current).forEach(v => {
      const chip = document.createElement('button');
      chip.className = 'qty-chip' + (v === current ? ' is-on' : '');
      chip.type = 'button';
      chip.textContent = `${v} ${UNIT_LABELS[qtyFood.unit] || qtyFood.unit}`;
      chip.addEventListener('click', () => {
        $('qty-input').value = v;
        updateQtyView();
      });
      wrap.appendChild(chip);
    });
  }

  function updateQtyView() {
    if (!qtyFood) return;
    const qty = parseFloat($('qty-input').value) || 0;
    const n = computeNutrition(qtyFood, qty);
    $('qty-cal').textContent = `${num(n.cal)} kcal`;
    $('qty-protein').textContent = `${round1(n.protein)} g`;
    renderQtyChips(qty);

    const impactRow = $('qty-impact-row');
    if (mealDraft && qtyReplaceEntryId == null) {
      impactRow.hidden = true;
    } else {
      impactRow.hidden = false;
      let logged = day.foods.reduce((s, f) => s + f.cal, 0);
      if (qtyReplaceEntryId != null) {
        const old = day.foods.find(f => f.id === qtyReplaceEntryId);
        if (old) logged -= old.cal;
      }
      const after = currentCalorieTarget() - logged - n.cal;
      const dd = $('qty-impact');
      dd.textContent = after < 0 ? `${num(-after)} kcal over` : `${num(after)} kcal`;
      dd.classList.toggle('is-over', after < 0);
    }

    const btn = $('qty-add');
    if (qtyReplaceEntryId != null) btn.textContent = 'Update this entry';
    else if (mealDraft) btn.textContent = qtyEditorReplaceDraftId ? 'Update in meal' : 'Add to meal';
    else btn.textContent = `Add to ${MEAL_LABELS[currentMeal]}`;
  }

  function qtyStep(direction) {
    if (!qtyFood) return;
    const input = $('qty-input');
    const step = STEP_SIZES[qtyFood.unit] || 1;
    let val = parseFloat(input.value) || 0;
    val = Math.max(0, val + direction * step);
    input.value = Math.round(val * 100) / 100;
    updateQtyView();
  }

  function qtyConfirm() {
    if (!qtyFood) return;
    const qty = parseFloat($('qty-input').value);
    if (!qty || qty <= 0) { snack('Enter an amount above zero'); return; }

    const food = qtyFood;
    const n = computeNutrition(food, qty);
    const prefilledQty = food.lastQty || food.refQty;

    if (qtyReplaceEntryId != null) {
      const entry = day.foods.find(f => f.id === qtyReplaceEntryId);
      if (entry) {
        entry.qty = qty;
        entry.unit = food.unit;
        entry.cal = n.cal;
        entry.protein = n.protein;
      }
      if (food.id) {
        food.lastQty = qty;
        food.lastUsedAt = Date.now();
        storageSet('profile', profile);
      }
      lastAction = null;
      renderToday();
      persistDay();
      closeLogSheet();
      snack(`${food.name} set to ${qty} ${UNIT_LABELS[food.unit] || food.unit}`);
      logEvent('entry_adjusted', { foodName: food.name, finalQty: qty });
      return;
    }

    if (mealDraft) {
      addOrReplaceDraftItem(food, qty, qtyEditorReplaceDraftId);
      logEvent('qty_editor_confirmed', { foodName: food.name, qtyChanged: qty !== prefilledQty, finalQty: qty, mealDraft: true });
      food.lastQty = qty;
      food.lastUsedAt = Date.now();
      storageSet('profile', profile);
      setSheetView('builder');
      return;
    }

    const entry = pushEntry(food, qty);
    food.lastQty = qty;
    food.lastUsedAt = Date.now();
    storageSet('profile', profile);
    lastAction = { type: 'added', ids: [entry.id] };
    renderToday();
    persistDay();
    closeLogSheet();
    logEvent('qty_editor_confirmed', { foodName: food.name, qtyChanged: qty !== prefilledQty, finalQty: qty });
    snack(`${food.name} · ${MEAL_LABELS[currentMeal]}`, [{ label: 'Undo', fn: undoLast }]);
  }

  // ---------- Builder view ----------
  function renderMealDraft() {
    const list = $('draft-list');
    const totals = $('draft-totals');
    if (!mealDraft) {
      list.innerHTML = '';
      totals.innerHTML = '';
      return;
    }

    $('builder-label').textContent = `Building ${MEAL_LABELS[currentMeal]}`;
    const nameEl = $('draft-name');
    if (mealDraft.name && !nameEl.value) nameEl.value = mealDraft.name;

    list.innerHTML = '';
    if (!mealDraft.items.length) {
      list.innerHTML = '<p class="empty"><strong>No foods in this meal yet</strong>Add one below. Nothing is logged until you tap Log.</p>';
    } else {
      mealDraft.items.forEach(item => {
        const n = draftNutrition(item);
        const row = document.createElement('div');
        row.className = 'row';
        const qtyTag = item.qty != null
          ? ` <span class="qty-tag">${item.qty} ${UNIT_LABELS[item.unit] || item.unit}</span>` : '';
        row.innerHTML = `<button class="row-main" type="button" style="background:none;border:none;padding:0;text-align:left;font-family:inherit;cursor:pointer;">
            <span class="row-name">${escapeHtml(item.name)}${qtyTag}</span>
            <span class="row-sub">${num(n.cal)} kcal · ${round1(n.protein)} g protein</span>
          </button>
          <div class="row-actions"><button class="danger-btn" type="button">Remove</button></div>`;
        row.querySelector('.row-main').addEventListener('click', () => {
          openQty(foodForDraftItem(item), { initialQty: item.qty, replaceDraftId: item.id });
        });
        row.querySelector('.danger-btn').addEventListener('click', () => removeDraftItem(item.id));
        list.appendChild(row);
      });
    }

    const t = mealDraft.items.reduce((acc, item) => {
      const n = draftNutrition(item);
      acc.cal += n.cal;
      acc.protein += n.protein;
      return acc;
    }, { cal: 0, protein: 0 });
    const after = currentCalorieTarget() - day.foods.reduce((s, f) => s + f.cal, 0) - t.cal;
    totals.innerHTML = `
      <div class="summary-row"><dt>Calories</dt><dd>${num(t.cal)} kcal</dd></div>
      <div class="summary-row"><dt>Protein</dt><dd>${round1(t.protein)} g</dd></div>
      <div class="summary-row is-total"><dt>Balance after</dt><dd${after < 0 ? ' class="is-over"' : ''}>${after < 0 ? num(-after) + ' kcal over' : num(after) + ' kcal'}</dd></div>`;

    $('draft-log-btn').textContent = `Log ${MEAL_LABELS[currentMeal]}`;
  }

  // ---------- History ----------
  // ---------- History ----------
  function renderHistoryView() {
    // Single view in history tab - no-op for backward compatibility
  }

  async function renderHistory() {
    const el = $('history-list');
    if (!historyRows.length) el.innerHTML = '<p class="empty">Loading your record…</p>';

    try {
      const kvRows = await fetchDayRows();

      if (!kvRows.length) {
        el.innerHTML = '<p class="empty"><strong>Your record starts today</strong>Log something and it shows up here.</p>';
        renderHistoryAverages();
        renderStreakCalendar();
        return;
      }

      const fetchedDates = kvRows.map(row => row.key.replace('day:', ''));
      const combinedDates = Array.from(new Set([...profile.loggedDates, ...fetchedDates])).sort();

      if (combinedDates.length !== profile.loggedDates.length) {
        profile.loggedDates = combinedDates;
        await storageSet('profile', profile);
      }

      const priorWeekStart = new Date();
      priorWeekStart.setHours(0, 0, 0, 0);
      priorWeekStart.setDate(priorWeekStart.getDate() - 7);
      const priorWeekStartKey = fmtKey(priorWeekStart);
      const sortedDates = combinedDates
        .filter(dk => dk >= priorWeekStartKey && dk < todayKey)
        .sort()
        .reverse();

      if (!sortedDates.length) {
        historyRows = [];
        el.innerHTML = '<p class="empty"><strong>No history in the past 7 days</strong>Older entries are still available from the calendar above.</p>';
        renderHeader();
        renderHistoryAverages();
        renderStreakCalendar();
        return;
      }

      historyRows = await Promise.all(sortedDates.map(async dk => {
        const found = kvRows.find(r => r.key === 'day:' + dk);
        const d = dk === todayKey ? day : (found ? found.value : (await storageGet('day:' + dk)) || defaultDay());
        historyCache[dk] = d;
        const cal = (d.foods || []).reduce((s, f) => s + f.cal, 0);
        const protein = (d.foods || []).reduce((s, f) => s + f.protein, 0);
        const calTarget = d.calorieTarget != null
          ? d.calorieTarget
          : (d.dayMode === 'college' ? profile.calorieTargets.college : profile.calorieTargets.nonCollege);
        const proteinTarget = d.proteinTarget != null ? d.proteinTarget : profile.proteinTarget;
        return { dk, cal, protein, calTarget, proteinTarget, weight: d.weight, workouts: (d.workouts || []).length };
      }));

      el.innerHTML = '';
      historyRows.forEach(r => {
        const label = dateFromKey(r.dk).toLocaleDateString('en-IN', { month: 'short', day: 'numeric' });
        const calPct = Math.min((r.cal / r.calTarget) * 100, 100);
        const proteinPct = Math.min((r.protein / r.proteinTarget) * 100, 100);

        const row = document.createElement('button');
        row.className = 'hist-row';
        row.type = 'button';
        row.setAttribute('aria-label',
          `${label}: ${num(r.cal)} of ${num(r.calTarget)} kcal, ${round1(r.protein)} of ${r.proteinTarget} g protein${r.weight != null ? ', ' + r.weight + ' kg' : ''}`);
        row.innerHTML = `
          <span class="hist-date">${r.dk === todayKey ? 'Today' : label}</span>
          <span class="hist-bars">
            <span class="mini"><span class="mini-label">Cal</span><span class="mini-track"><span class="mini-fill" style="width:${calPct}%;background:var(--brass);"></span></span></span>
            <span class="mini"><span class="mini-label">Pro</span><span class="mini-track"><span class="mini-fill" style="width:${proteinPct}%;background:var(--mint);"></span></span></span>
          </span>
          <span class="hist-side">${r.weight != null ? r.weight + ' kg' : '—'}<span class="hist-side-sub">${num(r.cal)} kcal${r.workouts ? ' · ' + r.workouts + ' logged' : ''}</span></span>
          <svg class="chev-r" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5l7 7-7 7" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
        row.addEventListener('click', () => openDayDetail(r.dk));
        el.appendChild(row);
      });

      renderHeader();
      renderHistoryAverages();
      renderStreakCalendar();

    } catch (e) {
      console.error('Failed to load history', e);
      el.innerHTML = '<p class="empty"><strong>Could not load your record</strong>Check your connection and open History again.</p>';
      renderHistoryAverages();
      renderStreakCalendar();
    }
  }

  // ---------- Previous 7 calendar days (today excluded) ----------
  function renderHistoryAverages() {
    const avgCalEl = $('hist-avg-cal');
    const avgProEl = $('hist-avg-pro');
    if (!avgCalEl || !avgProEl) return;

    const start = new Date();
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - 7);
    const startKey = fmtKey(start);
    const window7 = historyRows.filter(r => r.dk >= startKey && r.dk < todayKey);
    if (!window7.length) {
      avgCalEl.textContent = '—';
      avgProEl.textContent = '—';
      return;
    }

    const avgCal = window7.reduce((s, r) => s + (r.cal || 0), 0) / window7.length;
    const avgProtein = window7.reduce((s, r) => s + (r.protein || 0), 0) / window7.length;

    avgCalEl.textContent = num(avgCal);
    avgProEl.textContent = round1(avgProtein);
  }

  // ---------- Streak Calendar ----------
  function renderStreakCalendar(viewDate) {
    const gridEl = $('streak-calendar-grid');
    const monthLabelEl = $('cal-month-label');
    const countEl = $('hist-streak-count');
    const summaryEl = $('cal-month-summary');
    if (!gridEl) return;

    if (!viewDate) viewDate = streakCalendarDate;
    const y = viewDate.getFullYear();
    const m = viewDate.getMonth();

    if (monthLabelEl) {
      monthLabelEl.textContent = viewDate.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
    }

    const streak = computeStreak(profile.loggedDates || []);
    if (countEl) countEl.textContent = streak;

    const loggedSet = new Set(profile.loggedDates || []);

    const firstDay = new Date(y, m, 1);
    const totalDays = new Date(y, m + 1, 0).getDate();
    const startOffset = (firstDay.getDay() + 6) % 7;

    gridEl.innerHTML = '';

    for (let i = 0; i < startOffset; i++) {
      const empty = document.createElement('div');
      empty.className = 'cal-day is-empty';
      empty.setAttribute('aria-hidden', 'true');
      gridEl.appendChild(empty);
    }

    let monthLoggedCount = 0;

    for (let d = 1; d <= totalDays; d++) {
      const dk = `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const isLogged = loggedSet.has(dk);
      const isToday = dk === todayKey;
      if (isLogged) monthLoggedCount++;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `cal-day${isLogged ? ' is-logged' : ''}${isToday ? ' is-today' : ''}`;
      btn.textContent = d;
      btn.setAttribute('data-dk', dk);

      const isFuture = dk > todayKey;
      const dayDate = new Date(y, m, d);
      const dayLabel = dayDate.toLocaleDateString('en-IN', { month: 'short', day: 'numeric' });
      btn.setAttribute('aria-label', `${dayLabel}: ${isLogged ? 'Logged' : 'Not logged'}${isToday ? ', Today' : ''}`);

      if (!isFuture) {
        btn.title = isLogged
          ? `${dayLabel} — Tap to view details`
          : `${dayLabel} — Tap to add data`;
        btn.addEventListener('click', () => openDayDetail(dk));
      } else {
        btn.disabled = true;
        btn.classList.add('is-future');
      }

      gridEl.appendChild(btn);
    }

    if (summaryEl) {
      summaryEl.textContent = `${monthLoggedCount} ${plural(monthLoggedCount, 'day', 'days')} logged`;
    }
  }

  // ---------- Day detail ----------
  async function openDayDetail(dk) {
    currentDetailDateKey = dk;

    let d = historyCache[dk] || (dk === todayKey && !editingDateKey ? day : null);
    if (!d) {
      d = await storageGet('day:' + dk);
      if (d) historyCache[dk] = d;
    }
    // For unlogged days, create a blank default to allow viewing and editing
    if (!d) {
      d = defaultDay();
      historyCache[dk] = d;
    }

    logEvent('history_day_opened');

    const label = dk === todayKey
      ? 'Today'
      : dateFromKey(dk).toLocaleDateString('en-IN', { weekday: 'long', month: 'short', day: 'numeric' });
    $('day-detail-title').textContent = label;

    renderDayDetailView(dk, d);

    $('day-detail-body').scrollTop = 0;
    $('day-detail').hidden = false;
  }

  function renderDayDetailView(dk, d) {
    const totalProtein = (d.foods || []).reduce((s, f) => s + f.protein, 0);
    const calTarget = d.calorieTarget != null
      ? d.calorieTarget
      : (d.dayMode === 'college' ? profile.calorieTargets.college : profile.calorieTargets.nonCollege);
    const proteinTarget = d.proteinTarget != null ? d.proteinTarget : profile.proteinTarget;
    const pPct = Math.min((totalProtein / proteinTarget) * 100, 100);

    const foodsHtml = (d.foods || []).length
      ? ledgerHtml(d, calTarget, true)
      : '<p class="empty">Nothing logged that day.</p>';

    const workoutsHtml = (d.workouts || []).length
      ? d.workouts.map(w => `<div class="row"><div class="row-main"><span class="row-name">${escapeHtml(w.name)}</span><span class="row-sub">${escapeHtml(w.details)}</span></div></div>`).join('')
      : '<p class="empty">No training logged.</p>';

    const checkinParts = [];
    if (d.weight != null) checkinParts.push(`${d.weight} kg`);
    if (d.sleep != null) checkinParts.push(`${d.sleep} ${plural(d.sleep, 'hour', 'hours')} sleep`);
    const checkinHtml = checkinParts.length
      ? `<p class="dd-note">${checkinParts.join(' · ')}</p>`
      : '<p class="empty">No check-in logged.</p>';
    const notesHtml = `
      <label class="field history-note-field" for="history-note-input">
        <span class="field-label">Note for this day</span>
        <textarea id="history-note-input" rows="4" maxlength="2000" placeholder="Add a note about this day…">${escapeHtml(d.notes || '')}</textarea>
      </label>
      <button class="btn btn-ghost btn-block history-note-save" id="save-history-note-btn" type="button">Save note</button>`;

    $('day-detail-body').innerHTML = `
      <div class="dd-sec">
        <span class="eyebrow">${d.dayMode === 'college' ? 'College day' : 'Regular day'}</span>
        ${foodsHtml}
      </div>
      <div class="dd-sec">
        <span class="eyebrow">Protein</span>
        <p class="dd-note">${round1(totalProtein)} / ${proteinTarget} g</p>
        <div class="meter meter-sm"><span class="meter-fill is-protein" style="width:${pPct}%"></span></div>
      </div>
      <div class="dd-sec">
        <span class="eyebrow">Training</span>
        ${workoutsHtml}
      </div>
      <div class="dd-sec">
        <span class="eyebrow">Morning check-in</span>
        ${checkinHtml}
      </div>
      <div class="dd-sec">
        <span class="eyebrow">Daily note</span>
        ${notesHtml}
      </div>`;

    $('day-detail-body').querySelectorAll('.led-del').forEach(btn => {
      btn.addEventListener('click', () => removeHistoryFood(btn.dataset.entry));
    });
    $('save-history-note-btn').addEventListener('click', saveHistoryNote);
  }

  // ---------- Historical Day Edit Mode ----------
  async function enterDayEditMode(dk) {
    if (!dk) return;

    // If clicking edit on today when not in edit mode, simply go to today
    if (dk === todayKey && !editingDateKey) {
      closeDayDetail();
      switchTab('today');
      snack('Opened today');
      return;
    }

    // Save backup of today's live day object
    if (!editingDateKey) {
      realTodayDay = JSON.parse(JSON.stringify(day));
    }

    editingDateKey = dk;

    let targetDay = historyCache[dk];
    if (!targetDay) {
      targetDay = await storageGet('day:' + dk);
      if (targetDay) historyCache[dk] = targetDay;
    }
    if (!targetDay) {
      targetDay = defaultDay();
      historyCache[dk] = targetDay;
    }

    originalTargetDaySnapshot = JSON.parse(JSON.stringify(targetDay));
    day = JSON.parse(JSON.stringify(targetDay));

    closeDayDetail();
    switchTab('today');

    const dObj = dateFromKey(dk);
    const shortLabel = dObj.toLocaleDateString('en-IN', { month: 'short', day: 'numeric' });
    const fullLabel = dObj.toLocaleDateString('en-IN', { weekday: 'long', month: 'short', day: 'numeric', year: 'numeric' });

    // Update bottom nav: replace Today with that day's date and show Save button
    const tabbar = document.querySelector('.tabbar');
    if (tabbar) tabbar.classList.add('is-editing');
    const todayLabel = $('tab-today-label');
    if (todayLabel) todayLabel.textContent = shortLabel;

    // Update top edit banner
    const editBar = $('edit-mode-bar');
    if (editBar) {
      editBar.hidden = false;
      const dateEl = $('edit-mode-date-label');
      if (dateEl) dateEl.textContent = fullLabel;
    }

    // Update statement title
    $('today-date-label').textContent = shortLabel;

    // Populate notes and check-in inputs
    $('daily-note-input').value = day.notes || '';
    if (day.weight != null) $('morning-weight').value = day.weight;
    if (day.sleep != null) $('sleep-hours').value = day.sleep;

    // Render today panel with this day's data
    renderToday();
    window.scrollTo({ top: 0, behavior: 'smooth' });

    logEvent('history_day_edit_mode_entered', { date: dk });
    snack(`Editing ${shortLabel}. Make changes and tap Save.`, [
      { label: 'Save', fn: () => exitDayEditMode(true) },
      { label: 'Cancel', fn: () => exitDayEditMode(false) }
    ]);
  }

  async function exitDayEditMode(shouldSave) {
    if (!editingDateKey) return;
    const dk = editingDateKey;
    const dObj = dateFromKey(dk);
    const shortLabel = dObj.toLocaleDateString('en-IN', { month: 'short', day: 'numeric' });

    if (shouldSave) {
      day.calorieTarget = day.calorieTarget != null
        ? day.calorieTarget
        : (day.dayMode === 'college' ? profile.calorieTargets.college : profile.calorieTargets.nonCollege);
      day.proteinTarget = profile.proteinTarget;

      const hasData = (day.foods && day.foods.length) || (day.workouts && day.workouts.length) || day.weight != null || day.sleep != null || (day.notes && day.notes.trim());

      let profChanged = false;
      if (hasData && !profile.loggedDates.includes(dk)) {
        profile.loggedDates.push(dk);
        profile.loggedDates.sort();
        profChanged = true;
      } else if (!hasData && profile.loggedDates.includes(dk)) {
        profile.loggedDates = profile.loggedDates.filter(k => k !== dk);
        profChanged = true;
      }
      if (profChanged) {
        await storageSet('profile', profile);
      }

      const saved = await storageSet('day:' + dk, day);
      if (!saved) {
        snack('Failed to save edits — check your connection');
        return;
      }
      historyCache[dk] = JSON.parse(JSON.stringify(day));
      logEvent('history_day_edit_saved', { date: dk });
    } else {
      // Cancelled: revert storage and cache if we had a prior snapshot
      if (originalTargetDaySnapshot) {
        historyCache[dk] = originalTargetDaySnapshot;
        await storageSet('day:' + dk, originalTargetDaySnapshot);
      }
      snack('Edits cancelled');
    }

    // Clean up edit mode
    editingDateKey = null;
    originalTargetDaySnapshot = null;

    if (realTodayDay) {
      day = realTodayDay;
      realTodayDay = null;
    } else {
      day = (await storageGet('day:' + todayKey)) || defaultDay();
    }

    // Restore bottom nav
    const tabbar = document.querySelector('.tabbar');
    if (tabbar) tabbar.classList.remove('is-editing');
    const todayLabel = $('tab-today-label');
    if (todayLabel) todayLabel.textContent = 'Today';

    // Restore top banner
    const editBar = $('edit-mode-bar');
    if (editBar) editBar.hidden = true;

    // Restore today date label
    $('today-date-label').textContent = today.toLocaleDateString('en-IN', { weekday: 'short', month: 'short', day: 'numeric' });
    $('daily-note-input').value = day.notes || '';

    // Re-render
    renderToday();
    renderHistory();
    renderStreakCalendar();

    if (shouldSave) {
      snack(`Saved edits for ${shortLabel}`);
    }
  }

  async function saveHistoryNote() {
    const dk = currentDetailDateKey;
    const target = dk === todayKey ? day : historyCache[dk];
    if (!dk || !target) return;

    const previous = target.notes || '';
    target.notes = $('history-note-input').value.trim();
    const saved = await storageSet('day:' + dk, target);
    if (!saved) {
      target.notes = previous;
      $('history-note-input').value = previous;
      return;
    }

    historyCache[dk] = target;
    if (dk === todayKey || dk === editingDateKey) $('daily-note-input').value = target.notes;
    logEvent('history_note_saved', { date: dk, hasNote: !!target.notes });
    snack(target.notes ? 'Note saved for this day' : 'Note cleared for this day');
  }

  async function removeHistoryFood(entryId) {
    const dk = currentDetailDateKey;
    if (!dk) return;
    const target = dk === todayKey ? day : historyCache[dk];
    const foods = target && Array.isArray(target.foods) ? target.foods : [];
    const index = foods.findIndex(entry => String(entry.id) === String(entryId));
    if (index < 0) return;

    const [entry] = foods.splice(index, 1);
    historyCache[dk] = target;
    const saved = await storageSet('day:' + dk, target);
    if (!saved) {
      foods.splice(index, 0, entry);
      return;
    }

    if (dk === todayKey || dk === editingDateKey) renderToday();
    await openDayDetail(dk);
    renderHistory();
    logEvent('history_food_removed');
    snack(`Removed ${entry.name}`, [{
      label: 'Undo',
      fn: async () => {
        const restoredFoods = target.foods || (target.foods = []);
        restoredFoods.splice(Math.min(index, restoredFoods.length), 0, entry);
        const restored = await storageSet('day:' + dk, target);
        if (!restored) {
          const at = restoredFoods.findIndex(item => String(item.id) === String(entry.id));
          if (at >= 0) restoredFoods.splice(at, 1);
          return;
        }
        historyCache[dk] = target;
        if (dk === todayKey || dk === editingDateKey) renderToday();
        await openDayDetail(dk);
        renderHistory();
        logEvent('history_food_remove_undone');
      }
    }]);
  }

  function closeDayDetail() {
    currentDetailDateKey = null;
    $('day-detail').hidden = true;
  }

  // ---------- Day report image generation ----------
  function downloadDayReport(dk) {
    const d = historyCache[dk] || (dk === todayKey ? day : null);
    if (!d) {
      snack('Could not load record for this day');
      return;
    }

    const foods = d.foods || [];
    const workouts = d.workouts || [];
    const groups = groupFoodsByMeal(foods);

    const totalCal = foods.reduce((s, f) => s + f.cal, 0);
    const totalProtein = foods.reduce((s, f) => s + f.protein, 0);
    const calTarget = d.calorieTarget != null
      ? d.calorieTarget
      : (d.dayMode === 'college' ? profile.calorieTargets.college : profile.calorieTargets.nonCollege);
    const proteinTarget = d.proteinTarget != null ? d.proteinTarget : profile.proteinTarget;
    const calLeft = calTarget - totalCal;

    // Estimate height
    let estimatedH = 45 + 50 + 90 + 35 + 40 + 30; // base header, info, metrics, food title, table header
    MEAL_ORDER.forEach(m => {
      if (groups[m].length) {
        estimatedH += 28; // meal group header
        estimatedH += groups[m].length * 28; // food rows
      }
    });
    if (!foods.length) estimatedH += 40;
    else estimatedH += 45; // total row

    estimatedH += 40; // workouts section header
    if (!workouts.length) {
      estimatedH += 40;
    } else {
      workouts.forEach(w => {
        estimatedH += 26;
        if (w.details) {
          const numLines = Math.max(1, Math.ceil(w.details.length / 80));
          estimatedH += numLines * 18 + 8;
        }
      });
    }
    estimatedH += 80; // footer & padding

    const width = 800;
    const height = Math.max(650, estimatedH);
    const scale = 2; // High-DPI for crisp text

    const canvas = document.createElement('canvas');
    canvas.width = width * scale;
    canvas.height = height * scale;

    const ctx = canvas.getContext('2d');
    ctx.scale(scale, scale);

    // Background
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, width, height);

    function drawLine(x1, y1, x2, y2, color, lineWidth) {
      ctx.beginPath();
      ctx.strokeStyle = color || '#E5E7EB';
      ctx.lineWidth = lineWidth || 1;
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    }

    function truncate(str, maxW) {
      let s = String(str || '');
      if (ctx.measureText(s).width <= maxW) return s;
      while (s.length > 3 && ctx.measureText(s + '…').width > maxW) {
        s = s.slice(0, -1);
      }
      return s + '…';
    }

    function wrapText(text, x, startY, maxWidth, lineHeight) {
      const words = String(text || '').split(/\s+/);
      let line = '';
      let curY = startY;
      for (let n = 0; n < words.length; n++) {
        const testLine = line + (line ? ' ' : '') + words[n];
        const metrics = ctx.measureText(testLine);
        if (metrics.width > maxWidth && line) {
          ctx.fillText(line, x, curY);
          line = words[n];
          curY += lineHeight;
        } else {
          line = testLine;
        }
      }
      if (line) {
        ctx.fillText(line, x, curY);
        curY += lineHeight;
      }
      return curY;
    }

    const padL = 40;
    const padR = 760;
    const contentW = padR - padL;

    // --- 1. HEADER ---
    let y = 45;
    ctx.fillStyle = '#111827';
    ctx.font = 'bold 22px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText('DAILY FITNESS REPORT', padL, y);

    ctx.font = 'bold 12px system-ui, -apple-system, sans-serif';
    ctx.fillStyle = '#4B5563';
    ctx.textAlign = 'right';
    ctx.fillText('THE LEDGER', padR, y);

    y += 24;
    const fullDate = dateFromKey(dk).toLocaleDateString('en-IN', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric'
    });
    const dayModeText = d.dayMode === 'college' ? 'College Day' : 'Regular Day';
    const userName = (profile && profile.name) ? profile.name : 'You';

    ctx.font = '500 13px system-ui, -apple-system, sans-serif';
    ctx.fillStyle = '#4B5563';
    ctx.textAlign = 'left';
    ctx.fillText(`${fullDate}   ·   ${dayModeText}   ·   ${userName}`, padL, y);

    y += 16;
    drawLine(padL, y, padR, y, '#111827', 2);

    // --- 2. SUMMARY METRICS CARDS ---
    y += 18;
    const cardGap = 12;
    const numCards = 4;
    const cardW = (contentW - (cardGap * (numCards - 1))) / numCards;
    const cardH = 68;

    const cards = [
      {
        label: 'MORNING WEIGHT',
        val: d.weight != null ? `${d.weight} kg` : '—',
        sub: d.weight != null ? 'Check-in recorded' : 'Not recorded'
      },
      {
        label: 'SLEEP',
        val: d.sleep != null ? `${d.sleep} hrs` : '—',
        sub: d.sleep != null ? 'Sleep recorded' : 'Not recorded'
      },
      {
        label: 'CALORIES',
        val: `${num(totalCal)} kcal`,
        sub: calLeft < 0 ? `${num(-calLeft)} kcal over` : `${num(calLeft)} kcal left`
      },
      {
        label: 'PROTEIN',
        val: `${round1(totalProtein)} / ${proteinTarget} g`,
        sub: totalProtein >= proteinTarget ? 'Target met' : `${round1(proteinTarget - totalProtein)} g to go`
      }
    ];

    cards.forEach((c, idx) => {
      const cx = padL + idx * (cardW + cardGap);
      ctx.fillStyle = '#F9FAFB';
      ctx.fillRect(cx, y, cardW, cardH);
      ctx.strokeStyle = '#E5E7EB';
      ctx.lineWidth = 1;
      ctx.strokeRect(cx, y, cardW, cardH);

      ctx.textAlign = 'left';
      ctx.font = '600 10px system-ui, -apple-system, sans-serif';
      ctx.fillStyle = '#6B7280';
      ctx.fillText(c.label, cx + 10, y + 18);

      ctx.font = 'bold 15px system-ui, -apple-system, sans-serif';
      ctx.fillStyle = '#111827';
      ctx.fillText(c.val, cx + 10, y + 39);

      ctx.font = '500 11px system-ui, -apple-system, sans-serif';
      ctx.fillStyle = '#4B5563';
      ctx.fillText(c.sub, cx + 10, y + 56);
    });

    y += cardH + 28;

    // --- 3. FOOD & NUTRITION LEDGER ---
    ctx.textAlign = 'left';
    ctx.font = 'bold 13px system-ui, -apple-system, sans-serif';
    ctx.fillStyle = '#111827';
    ctx.fillText('FOOD & NUTRITION LEDGER', padL, y);

    y += 10;
    drawLine(padL, y, padR, y, '#E5E7EB', 1);
    y += 18;

    // Table Columns:
    ctx.font = '600 11px system-ui, -apple-system, sans-serif';
    ctx.fillStyle = '#6B7280';
    ctx.textAlign = 'left';
    ctx.fillText('ITEM / PORTION', padL + 8, y);
    ctx.textAlign = 'right';
    ctx.fillText('PROTEIN', 510, y);
    ctx.fillText('CALORIES', 630, y);
    ctx.fillText('BALANCE', padR - 8, y);

    y += 8;
    drawLine(padL, y, padR, y, '#D1D5DB', 1);

    // Initial Allowance row
    y += 20;
    ctx.fillStyle = '#111827';
    ctx.font = '600 12px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText('Allowance', padL + 8, y);
    ctx.textAlign = 'right';
    ctx.fillText('—', 510, y);
    ctx.fillText('—', 630, y);
    ctx.fillText(`${num(calTarget)} kcal`, padR - 8, y);

    y += 8;
    drawLine(padL, y, padR, y, '#F3F4F6', 1);

    let runningBal = calTarget;

    if (!foods.length) {
      y += 24;
      ctx.textAlign = 'left';
      ctx.font = 'italic 12px system-ui, -apple-system, sans-serif';
      ctx.fillStyle = '#9CA3AF';
      ctx.fillText('Nothing logged for this day.', padL + 8, y);
      y += 12;
    } else {
      MEAL_ORDER.forEach(m => {
        const mealFoods = groups[m];
        if (!mealFoods.length) return;

        y += 14;
        // Meal Header Row
        ctx.fillStyle = '#F3F4F6';
        ctx.fillRect(padL, y, contentW, 22);
        ctx.textAlign = 'left';
        ctx.font = 'bold 11px system-ui, -apple-system, sans-serif';
        ctx.fillStyle = '#374151';
        const mealCal = mealFoods.reduce((s, f) => s + f.cal, 0);
        const mealPro = mealFoods.reduce((s, f) => s + f.protein, 0);
        ctx.fillText(`${MEAL_LABELS[m].toUpperCase()}   (${num(mealCal)} kcal · ${round1(mealPro)} g protein)`, padL + 8, y + 15);
        y += 22;

        mealFoods.forEach(f => {
          runningBal -= f.cal;
          y += 18;

          ctx.font = '500 12px system-ui, -apple-system, sans-serif';
          ctx.fillStyle = '#1F2937';
          ctx.textAlign = 'left';

          const qtyStr = (f.qty != null && f.unit) ? ` (${f.qty} ${UNIT_LABELS[f.unit] || f.unit})` : '';
          const brandStr = f.brand ? ` · ${f.brand}` : '';
          const desc = truncate(`${f.name}${qtyStr}${brandStr}`, 390);
          ctx.fillText(desc, padL + 12, y);

          ctx.font = '500 12px system-ui, -apple-system, sans-serif';
          ctx.textAlign = 'right';
          ctx.fillStyle = '#4B5563';
          ctx.fillText(`${round1(f.protein)} g`, 510, y);
          ctx.fillText(`−${num(f.cal)}`, 630, y);
          ctx.fillStyle = '#111827';
          ctx.fillText(`${num(runningBal)}`, padR - 8, y);

          y += 6;
          drawLine(padL, y, padR, y, '#F3F4F6', 1);
        });
      });

      // Closing Summary Row
      y += 8;
      ctx.fillStyle = '#F9FAFB';
      ctx.fillRect(padL, y, contentW, 30);
      ctx.strokeStyle = '#D1D5DB';
      ctx.lineWidth = 1;
      ctx.strokeRect(padL, y, contentW, 30);

      ctx.textAlign = 'left';
      ctx.font = 'bold 11px system-ui, -apple-system, sans-serif';
      ctx.fillStyle = '#111827';
      ctx.fillText(`TOTAL CONSUMED: ${num(totalCal)} kcal · ${round1(totalProtein)} g protein`, padL + 10, y + 19);

      ctx.textAlign = 'right';
      ctx.font = 'bold 12px system-ui, -apple-system, sans-serif';
      const balStr = runningBal < 0
        ? `FINAL BALANCE: ${num(-runningBal)} kcal OVER`
        : `FINAL BALANCE: ${num(runningBal)} kcal LEFT`;
      ctx.fillStyle = runningBal < 0 ? '#B91C1C' : '#111827';
      ctx.fillText(balStr, padR - 10, y + 19);

      y += 30;
    }

    // --- 4. TRAINING & WORKOUTS ---
    y += 28;
    ctx.textAlign = 'left';
    ctx.font = 'bold 13px system-ui, -apple-system, sans-serif';
    ctx.fillStyle = '#111827';
    ctx.fillText('TRAINING & WORKOUTS', padL, y);

    y += 10;
    drawLine(padL, y, padR, y, '#E5E7EB', 1);

    if (!workouts.length) {
      y += 24;
      ctx.font = 'italic 12px system-ui, -apple-system, sans-serif';
      ctx.fillStyle = '#9CA3AF';
      ctx.fillText('No training logged for this day.', padL + 8, y);
      y += 16;
    } else {
      workouts.forEach((w, i) => {
        y += 20;
        ctx.font = 'bold 12px system-ui, -apple-system, sans-serif';
        ctx.fillStyle = '#111827';
        ctx.fillText(`${i + 1}. ${w.name}`, padL + 8, y);

        if (w.details) {
          y += 16;
          ctx.font = '400 12px system-ui, -apple-system, sans-serif';
          ctx.fillStyle = '#4B5563';
          y = wrapText(w.details, padL + 24, y, contentW - 30, 16);
        } else {
          y += 6;
        }
        drawLine(padL, y, padR, y, '#F3F4F6', 1);
      });
    }

    // --- 5. FOOTER ---
    y += 30;
    drawLine(padL, y, padR, y, '#E5E7EB', 1);
    y += 18;

    ctx.textAlign = 'left';
    ctx.font = '400 11px system-ui, -apple-system, sans-serif';
    ctx.fillStyle = '#9CA3AF';
    const now = new Date();
    const generatedStr = `Generated by The Ledger · ${now.toLocaleDateString('en-IN', {
      year: 'numeric',
      month: 'short',
      day: 'numeric'
    })} at ${now.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}`;
    ctx.fillText(generatedStr, padL, y);

    ctx.textAlign = 'right';
    ctx.fillText('Fitness Tracking Report', padR, y);

    // Download as PNG
    canvas.toBlob(blob => {
      if (!blob) {
        snack('Could not generate report image');
        return;
      }
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `ledger-report-${dk}.png`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      toast(`Report saved: ledger-report-${dk}.png`);
      logEvent('report_downloaded', { dateKey: dk });
    }, 'image/png');
  }

  // ---------- You ----------
  function openFold(id) {
    const btn = document.querySelector(`.fold-toggle[data-target="${id}"]`);
    const body = $(id);
    body.hidden = false;
    if (btn) btn.setAttribute('aria-expanded', 'true');
  }

  function renderProfile() {
    $('profile-name').value = profile.name || '';
    $('profile-age').value = profile.age != null ? profile.age : '';
    $('profile-height').value = profile.heightCm != null ? profile.heightCm : '';
    $('profile-weight-display').textContent = profile.lastWeight != null ? `${profile.lastWeight} kg` : 'Not logged yet';
    $('target-noncollege').value = profile.calorieTargets.nonCollege;
    $('target-college').value = profile.calorieTargets.college;
    $('target-protein').value = profile.proteinTarget;
    $('account-email').textContent = DEMO
      ? 'Local preview — nothing is saved'
      : (currentUser && currentUser.email ? `Signed in as ${currentUser.email}` : 'Signed in');

    renderFoodManageList();
    renderMealManageList();
  }

  function renderFoodManageList() {
    const listEl = $('food-manage-list');
    listEl.innerHTML = '';
    if (!profile.foods.length) {
      listEl.innerHTML = '<p class="empty"><strong>No foods yet</strong>Add one below and it becomes a one-tap log.</p>';
      return;
    }
    profile.foods.forEach(food => {
      const row = document.createElement('div');
      row.className = 'row';
      const brandTxt = food.brand ? ` <span class="qty-tag">${escapeHtml(food.brand)}</span>` : '';
      row.innerHTML = `
        <div class="row-main">
          <span class="row-name">${escapeHtml(food.name)}${brandTxt}</span>
          <span class="row-sub">${foodBasis(food)}</span>
        </div>
        <div class="row-actions">
          <button class="staple-toggle${food.isStaple ? ' is-on' : ''}" type="button" aria-pressed="${!!food.isStaple}">Usual</button>
          <button class="danger-btn" type="button">Remove</button>
        </div>`;
      row.querySelector('.staple-toggle').addEventListener('click', () => {
        food.isStaple = !food.isStaple;
        storageSet('profile', profile);
        renderFoodManageList();
        renderUsuals();
        snack(food.isStaple ? `${food.name} is now a usual` : `${food.name} removed from usuals`);
      });
      row.querySelector('.danger-btn').addEventListener('click', () => {
        profile.foods = profile.foods.filter(f => f.id !== food.id);
        storageSet('profile', profile);
        renderFoodManageList();
        renderUsuals();
        snack(`${food.name} removed`);
      });
      listEl.appendChild(row);
    });
  }

  function renderMealManageList() {
    const listEl = $('meal-manage-list');
    if (!profile) return;
    ensureMealsArray();
    listEl.innerHTML = '';
    if (!profile.meals.length) {
      listEl.innerHTML = '<p class="empty"><strong>No saved meals yet</strong>Build one from the Log button, name it, then tap Save meal.</p>';
      return;
    }
    profile.meals.forEach(meal => {
      const t = savedMealTotals(meal);
      const row = document.createElement('div');
      row.className = 'row';
      row.innerHTML = `
        <div class="row-main">
          <span class="row-name">${escapeHtml(meal.name)}</span>
          <span class="row-sub">${meal.items.length} ${plural(meal.items.length, 'food', 'foods')} · ${num(t.cal)} kcal · ${round1(t.protein)} g protein</span>
        </div>
        <div class="row-actions"><button class="danger-btn" type="button">Remove</button></div>`;
      row.querySelector('.danger-btn').addEventListener('click', () => {
        profile.meals = profile.meals.filter(m => m.id !== meal.id);
        storageSet('profile', profile);
        renderMealManageList();
        renderUsuals();
        snack(`${meal.name} removed`);
      });
      listEl.appendChild(row);
    });
  }

  // ---------- Backup / Restore ----------
  async function collectAllData() {
    if (DEMO) return JSON.parse(JSON.stringify(demoStore));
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

  // ---------- CSV Export ----------
  function setExportDates(fromKey, toKey) {
    $('export-from').value = fromKey;
    $('export-to').value = toKey;
  }

  function applyExportPreset(days) {
    const to = new Date();
    const toKey = fmtKey(to);
    if (days === 0) {
      setExportDates('', toKey);
    } else {
      const from = new Date();
      from.setDate(from.getDate() - (days - 1));
      setExportDates(fmtKey(from), toKey);
    }
  }

  function initExportDates() {
    // Default: last 30 days
    applyExportPreset(30);
  }

  async function exportCsv() {
    const fromVal = $('export-from').value;  // 'YYYY-MM-DD' or ''
    const toVal   = $('export-to').value;    // 'YYYY-MM-DD'
    const statusEl = $('export-status');

    const btn = $('export-csv-btn');
    btn.disabled = true;
    statusEl.hidden = true;

    try {
      const rows = await fetchDayRows();
      const filtered = rows
        .filter(r => r.key.startsWith('day:'))
        .map(r => ({ dateKey: r.key.slice(4), value: r.value }))
        .filter(r => {
          if (fromVal && r.dateKey < fromVal) return false;
          if (toVal   && r.dateKey > toVal)   return false;
          return true;
        })
        .sort((a, b) => a.dateKey.localeCompare(b.dateKey));

      if (!filtered.length) {
        statusEl.textContent = 'No data found for that period.';
        statusEl.className = 'form-note';
        statusEl.hidden = false;
        return;
      }

      const lines = ['date,calories_kcal,protein_g,weight_kg,sleep_hrs'];
      filtered.forEach(({ dateKey, value }) => {
        const d = value || {};
        const foods = d.foods || [];
        const cal  = foods.reduce((s, f) => s + (f.cal     || 0), 0);
        const prot = foods.reduce((s, f) => s + (f.protein || 0), 0);
        lines.push([
          dateKey,
          Math.round(cal),
          Math.round(prot * 10) / 10,
          d.weight  != null ? d.weight  : '',
          d.sleep   != null ? d.sleep   : ''
        ].join(','));
      });

      const csv  = lines.join('\n');
      const blob = new Blob([csv], { type: 'text/csv' });
      const url  = URL.createObjectURL(blob);
      const a    = document.createElement('a');
      const from = fromVal || 'start';
      const to   = toVal   || fmtKey(new Date());
      a.href     = url;
      a.download = `ledger-export-${from}-to-${to}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      logEvent('csv_exported', { rows: filtered.length, from: fromVal, to: toVal });
      statusEl.textContent = `✓ ${filtered.length} day${filtered.length === 1 ? '' : 's'} exported`;
      statusEl.className = 'form-note';
      statusEl.hidden = false;
    } catch (e) {
      console.error('CSV export failed', e);
      statusEl.textContent = 'Export failed — check your connection.';
      statusEl.className = 'form-note is-error';
      statusEl.hidden = false;
    } finally {
      btn.disabled = false;
    }
  }

  function showBackupStatus(msg, isError) {
    const el = $('backup-status');
    if (!el) return;
    el.textContent = msg;
    el.classList.toggle('is-error', !!isError);
    el.hidden = false;
  }

  async function importBackup(file) {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const data = parsed && parsed.data ? parsed.data : parsed;
      if (!data || typeof data !== 'object') throw new Error('bad format');
      const keys = Object.keys(data).filter(key => key === 'profile' || key.startsWith('day:'));
      if (!keys.length) throw new Error('nothing to restore');
      if (DEMO) {
        keys.forEach(k => demoStore[k] = data[k]);
      } else {
        const rows = keys.map(key => ({ user_id: currentUser.id, key, value: data[key], updated_at: new Date().toISOString() }));
        const { error } = await sb.from('ledger_kv').upsert(rows, { onConflict: 'user_id,key' });
        if (error) throw error;
      }
      showBackupStatus('Restored. Reloading…');
      setTimeout(() => location.reload(), 700);
    } catch (e) {
      console.error(e);
      showBackupStatus('That file could not be read as a valid backup.', true);
    }
  }

  // ---------- Tabs ----------
  function switchTab(tab) {
    document.querySelectorAll('.panel').forEach(p => p.classList.remove('is-active'));
    document.querySelectorAll('.tab').forEach(b => {
      const on = b.dataset.tab === tab;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-current', on ? 'page' : 'false');
    });
    $('panel-' + tab).classList.add('is-active');
    window.scrollTo({ top: 0, behavior: 'auto' });
    logEvent('tab_switch', { tab });
    if (tab === 'history') { renderHistoryView(); renderHistory(); }
    if (tab === 'you') renderProfile();
  }

  // ---------- First run ----------
  function runOnboarding() {
    const gate = $('onboard-screen');
    let step = 1;
    const obFoods = [];

    function setStep(n) {
      step = n;
      document.querySelectorAll('.onboard-step').forEach(el => {
        el.hidden = parseInt(el.dataset.step, 10) !== n;
      });
      document.querySelectorAll('.op-step').forEach((el, i) => {
        el.classList.toggle('is-on', i < n);
      });
      gate.scrollTop = 0;
    }

    function renderObFoods() {
      const list = $('ob-food-list');
      list.innerHTML = '';
      if (!obFoods.length) return;
      obFoods.forEach(f => {
        const row = document.createElement('div');
        row.className = 'row';
        row.innerHTML = `<div class="row-main">
            <span class="row-name">${escapeHtml(f.name)}</span>
            <span class="row-sub">${foodBasis(f)}</span>
          </div>
          <div class="row-actions"><button class="danger-btn" type="button">Remove</button></div>`;
        row.querySelector('.danger-btn').addEventListener('click', () => {
          const i = obFoods.indexOf(f);
          if (i >= 0) obFoods.splice(i, 1);
          renderObFoods();
        });
        list.appendChild(row);
      });
    }

    $('ob-next-1').addEventListener('click', () => {
      profile.name = $('ob-name').value.trim();
      setStep(2);
    });

    $('ob-back-2').addEventListener('click', () => setStep(1));
    $('ob-back-3').addEventListener('click', () => setStep(2));

    $('ob-next-2').addEventListener('click', () => {
      const reg = parseInt($('ob-cal-regular').value, 10) || parseInt($('ob-cal-regular').placeholder, 10);
      const col = parseInt($('ob-cal-college').value, 10) || parseInt($('ob-cal-college').placeholder, 10);
      const pro = parseInt($('ob-protein').value, 10) || parseInt($('ob-protein').placeholder, 10);
      const err = $('ob-error-2');
      if (!(reg > 0) || !(col > 0) || !(pro > 0)) {
        err.textContent = 'Each target needs to be a number above zero.';
        return;
      }
      err.textContent = '';
      profile.calorieTargets = { nonCollege: reg, college: col };
      profile.proteinTarget = pro;
      setStep(3);
    });

    $('ob-add-food').addEventListener('click', () => {
      const name = $('ob-food-name').value.trim();
      const refQty = parseFloat($('ob-food-ref').value);
      const unit = $('ob-food-unit').value;
      const cal = parseFloat($('ob-food-cal').value) || 0;
      const protein = parseFloat($('ob-food-protein').value) || 0;
      const err = $('ob-error-3');

      if (!name) { err.textContent = 'Give the food a name.'; return; }
      if (!refQty || refQty <= 0) { err.textContent = 'Enter the amount these numbers are for.'; return; }
      if (cal <= 0 && protein <= 0) { err.textContent = 'Enter calories, protein, or both.'; return; }
      err.textContent = '';

      obFoods.push({
        id: generateFoodId(), name, brand: '', unit, refQty, cal, protein,
        lastQty: refQty, lastUsedAt: 0, isStaple: true
      });
      ['ob-food-name', 'ob-food-ref', 'ob-food-cal', 'ob-food-protein'].forEach(id => $(id).value = '');
      renderObFoods();
      $('ob-food-name').focus();
    });

    $('ob-finish').addEventListener('click', async () => {
      profile.foods = obFoods;
      profile.onboarded = true;
      await storageSet('profile', profile);
      logEvent('onboarding_finished', { foodCount: obFoods.length, named: !!profile.name });
      gate.hidden = true;
      renderHeader();
      renderToday();
      renderProfile();
      if (!obFoods.length) {
        snack('Add your regulars any time under You → Food library', null, 4200);
      }
    });

    setStep(1);
    gate.hidden = false;
    logEvent('onboarding_started');
  }

  // ---------- App bootstrap ----------
  async function loadApp() {
    let isNew = false;
    try {
      profile = await storageGetCritical('profile');
    } catch (e) {
      console.error('Failed to load profile — halting to avoid overwriting real data', e);
      $('boot').hidden = true;
      $('app').hidden = false;
      alert('Could not load your data. Check your connection and reload — nothing has been changed.');
      return;
    }

    if (!profile) {
      profile = defaultProfile();
      isNew = true;
      await storageSet('profile', profile);
    } else {
      let needSave = false;
      // Additive field: anyone who already has data has already onboarded.
      if (!('onboarded' in profile)) { profile.onboarded = true; needSave = true; }
      if (migrateProfile(profile)) needSave = true;
      if (needSave) await storageSet('profile', profile);
    }
    ensureMealsArray();
    if (!profile.loggedDates) profile.loggedDates = [];

    try {
      day = await storageGetCritical('day:' + todayKey);
    } catch (e) {
      console.error("Failed to load today's data — halting to avoid overwriting real data", e);
      $('boot').hidden = true;
      $('app').hidden = false;
      alert("Could not load today's data. Check your connection and reload — nothing has been changed.");
      return;
    }
    if (!day) day = defaultDay();
    $('daily-note-input').value = day.notes || '';

    restoreMealDraftLocal();

    renderHeader();
    renderToday();
    renderProfile();
    renderMealSeg();
    renderHistoryView();

    wireApp();

    $('boot').hidden = true;
    $('app').hidden = false;

    if (!profile.onboarded) runOnboarding();
    else renderHistory();
  }

  let wired = false;
  function wireApp() {
    if (wired) return;
    wired = true;

    // ----- Tabs and the Log button -----
    document.querySelectorAll('.tab').forEach(btn => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });
    $('log-btn').addEventListener('click', () => openLogSheet());

    // ----- Balance card -----
    $('balance-view-toggle').addEventListener('click', () => {
      balanceView = balanceView === 'left' ? 'spent' : 'left';
      renderBalance();
    });
    document.querySelectorAll('.seg-btn[data-daymode]').forEach(btn => {
      btn.addEventListener('click', () => {
        day.dayMode = btn.dataset.daymode;
        renderToday();
        persistDay();
        logEvent('day_mode_changed', { dayMode: day.dayMode });
      });
    });

    $('usuals-edit').addEventListener('click', openFoodLibrary);

    // ----- Log sheet: meal, search, teach -----
    document.querySelectorAll('.seg-btn[data-meal]').forEach(btn => {
      btn.addEventListener('click', () => {
        currentMeal = btn.dataset.meal;
        renderMealSeg();
        renderDraftBanner();
        if (mealDraft) persistMealDraftLocal();
        if (sheetView === 'quantity') updateQtyView();
      });
    });

    const searchEl = $('food-search');
    searchEl.addEventListener('input', () => {
      const v = searchEl.value;
      $('search-clear').hidden = !v;
      if ($('teach-panel').hidden === false && !v) closeTeach();
      renderSearchResults(v);
    });
    $('search-clear').addEventListener('click', () => {
      searchEl.value = '';
      $('search-clear').hidden = true;
      closeTeach();
      renderSearchResults('');
      searchEl.focus();
    });
    searchEl.addEventListener('keydown', e => {
      if (e.key !== 'Enter') return;
      const first = $('search-results').querySelector('.row-btn, .teach-row');
      if (first) first.click();
    });

    $('teach-save-btn').addEventListener('click', saveTaughtFood);
    $('teach-cancel-btn').addEventListener('click', closeTeach);

    // ----- Quick log -----
    $('quick-log-btn').addEventListener('click', openQuickLog);
    $('ql-cancel-btn').addEventListener('click', closeQuickLog);
    $('ql-log-btn').addEventListener('click', logQuickEntry);
    $('ql-name').addEventListener('keydown', e => { if (e.key === 'Enter') $('ql-cal').focus(); });
    $('ql-cal').addEventListener('keydown', e => { if (e.key === 'Enter') $('ql-protein').focus(); });
    $('ql-protein').addEventListener('keydown', e => { if (e.key === 'Enter') logQuickEntry(); });

    $('log-close').addEventListener('click', closeLogSheet);
    $('qty-close').addEventListener('click', closeLogSheet);
    $('builder-close').addEventListener('click', closeLogSheet);
    $('qty-back').addEventListener('click', () => setSheetView(mealDraft ? 'builder' : 'browse'));
    $('builder-back').addEventListener('click', () => setSheetView('browse'));
    $('log-sheet').addEventListener('click', e => {
      if (e.target.id === 'log-sheet') closeLogSheet();
    });

    // ----- Quantity view -----
    $('qty-down').addEventListener('click', () => qtyStep(-1));
    $('qty-up').addEventListener('click', () => qtyStep(1));
    $('qty-input').addEventListener('input', updateQtyView);
    $('qty-input').addEventListener('keydown', e => { if (e.key === 'Enter') qtyConfirm(); });
    $('qty-add').addEventListener('click', qtyConfirm);

    // ----- Meal builder -----
    $('build-meal-btn').addEventListener('click', () => {
      startMealDraft();
      setSheetView('builder');
    });
    $('draft-banner').addEventListener('click', () => setSheetView('builder'));
    $('draft-add-btn').addEventListener('click', () => setSheetView('browse'));
    $('draft-save-btn').addEventListener('click', saveMealFromDraft);
    $('draft-log-btn').addEventListener('click', logMealDraft);
    $('draft-discard-btn').addEventListener('click', () => {
      cancelMealDraft();
      setSheetView('browse');
      snack('Meal discarded');
    });
    $('draft-name').addEventListener('change', () => {
      if (!mealDraft) return;
      mealDraft.name = $('draft-name').value.trim();
      persistMealDraftLocal();
    });

    // ----- History streak calendar navigation -----
    const prevBtn = $('cal-prev-btn');
    if (prevBtn) {
      prevBtn.addEventListener('click', () => {
        streakCalendarDate.setMonth(streakCalendarDate.getMonth() - 1);
        renderStreakCalendar(streakCalendarDate);
      });
    }
    const nextBtn = $('cal-next-btn');
    if (nextBtn) {
      nextBtn.addEventListener('click', () => {
        streakCalendarDate.setMonth(streakCalendarDate.getMonth() + 1);
        renderStreakCalendar(streakCalendarDate);
      });
    }
    $('day-detail-close').addEventListener('click', closeDayDetail);
    $('day-detail-edit-btn').addEventListener('click', () => {
      if (currentDetailDateKey) enterDayEditMode(currentDetailDateKey);
    });

    // Historical Day Edit Mode controls
    const topSaveBtn = $('edit-mode-save-top-btn');
    if (topSaveBtn) {
      topSaveBtn.addEventListener('click', () => exitDayEditMode(true));
    }
    const topCancelBtn = $('edit-mode-cancel-btn');
    if (topCancelBtn) {
      topCancelBtn.addEventListener('click', () => exitDayEditMode(false));
    }

    $('day-detail-save-btn').addEventListener('click', () => {
      if (currentDetailDateKey) downloadDayReport(currentDetailDateKey);
    });
    $('day-detail').addEventListener('click', e => {
      if (e.target.id === 'day-detail') closeDayDetail();
    });

    // ----- Training -----
    $('add-workout-btn').addEventListener('click', () => {
      const nameEl = $('workout-name');
      const detailsEl = $('workout-details');
      const name = nameEl.value.trim();
      const details = detailsEl.value.trim();
      if (!name) { snack('Name the exercise first'); nameEl.focus(); return; }
      day.workouts.push({ id: Date.now() + Math.random(), name, details });
      renderTrain();
      persistDay();
      logEvent('workout_logged');
      nameEl.value = '';
      detailsEl.value = '';
      snack(`${name} added to training`);
    });

    // ----- Check-in -----
    $('save-daily-note-btn').addEventListener('click', async () => {
      day.notes = $('daily-note-input').value.trim();
      if (await persistDay()) {
        logEvent('daily_note_saved', { hasNote: !!day.notes });
        snack(day.notes ? 'Daily note saved' : 'Daily note cleared');
      }
    });

    $('save-checkin-btn').addEventListener('click', () => {
      const w = $('morning-weight').value;
      const s = $('sleep-hours').value;
      if (!w && !s) { snack('Enter a weight or your hours of sleep'); return; }
      if (w) {
        day.weight = parseFloat(w);
        profile.lastWeight = day.weight;
        storageSet('profile', profile);
        $('profile-weight-display').textContent = `${profile.lastWeight} kg`;
      }
      if (s) day.sleep = parseFloat(s);
      day.checkinDone = true;
      logEvent('checkin_saved', { hasWeight: !!w, hasSleep: !!s });
      renderCheckin();
      persistDay();
      snack('Check-in saved');
    });

    $('checkin-edit-btn').addEventListener('click', () => {
      $('morning-weight').value = day.weight != null ? day.weight : '';
      $('sleep-hours').value = day.sleep != null ? day.sleep : '';
      day.checkinDone = false;
      renderCheckin();
      persistDay();
    });

    // ----- You: folds -----
    document.querySelectorAll('.fold-toggle').forEach(btn => {
      btn.addEventListener('click', () => {
        const body = $(btn.dataset.target);
        const open = body.hidden;
        body.hidden = !open;
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      });
    });

    $('profile-name').addEventListener('change', e => {
      profile.name = e.target.value.trim();
      storageSet('profile', profile);
      renderHeader();
    });
    $('profile-age').addEventListener('change', e => {
      const val = parseInt(e.target.value, 10);
      profile.age = val > 0 ? val : null;
      storageSet('profile', profile);
    });
    $('profile-height').addEventListener('change', e => {
      const val = parseFloat(e.target.value);
      profile.heightCm = val > 0 ? val : null;
      storageSet('profile', profile);
    });

    $('save-targets-btn').addEventListener('click', () => {
      profile.calorieTargets.nonCollege = parseInt($('target-noncollege').value, 10) || profile.calorieTargets.nonCollege;
      profile.calorieTargets.college = parseInt($('target-college').value, 10) || profile.calorieTargets.college;
      profile.proteinTarget = parseInt($('target-protein').value, 10) || profile.proteinTarget;
      storageSet('profile', profile);
      renderProfile();
      renderToday();
      snack('Allowances saved');
    });

    // ----- You: food library -----
    $('add-food-def-btn').addEventListener('click', () => {
      const nameEl = $('new-food-name');
      const name = nameEl.value.trim();
      const refQty = parseFloat($('new-food-ref-qty').value);
      const cal = parseFloat($('new-food-cal').value) || 0;
      const protein = parseFloat($('new-food-protein').value) || 0;
      const err = $('new-food-error');

      if (!name) { err.textContent = 'Give the food a name.'; nameEl.focus(); return; }
      if (!refQty || refQty <= 0) { err.textContent = 'Enter the amount these numbers are for.'; return; }
      if (cal <= 0 && protein <= 0) { err.textContent = 'Enter calories, protein, or both.'; return; }
      err.textContent = '';

      profile.foods.push({
        id: generateFoodId(),
        name,
        brand: $('new-food-brand').value.trim(),
        unit: $('new-food-unit').value,
        refQty, cal, protein,
        lastQty: refQty,
        lastUsedAt: 0,
        isStaple: true
      });
      storageSet('profile', profile);
      renderFoodManageList();
      renderUsuals();

      ['new-food-name', 'new-food-brand', 'new-food-ref-qty', 'new-food-cal', 'new-food-protein'].forEach(id => $(id).value = '');
      snack(`${name} added to your usuals`);
      logEvent('food_added', { source: 'library' });
    });

    // ----- You: export CSV -----
    initExportDates();
    document.querySelectorAll('.preset-chip').forEach(chip => {
      chip.addEventListener('click', () => {
        document.querySelectorAll('.preset-chip').forEach(c => c.classList.remove('is-active'));
        chip.classList.add('is-active');
        applyExportPreset(parseInt(chip.dataset.days, 10));
      });
    });
    // Typing custom dates removes active preset highlight
    ['export-from', 'export-to'].forEach(id => {
      $(id).addEventListener('change', () => {
        document.querySelectorAll('.preset-chip').forEach(c => c.classList.remove('is-active'));
      });
    });
    $('export-csv-btn').addEventListener('click', exportCsv);

    // ----- You: data and account -----
    $('export-btn').addEventListener('click', exportBackup);
    $('import-btn').addEventListener('click', () => $('import-file').click());
    $('import-file').addEventListener('change', e => {
      const file = e.target.files[0];
      if (file) importBackup(file);
    });
    $('signout-btn').addEventListener('click', async () => {
      if (!DEMO) await sb.auth.signOut();
      location.reload();
    });

    // ----- Global keys -----
    document.addEventListener('keydown', e => {
      if (e.key !== 'Escape') return;
      if (!$('day-detail').hidden) closeDayDetail();
      else if (!$('log-sheet').hidden) closeLogSheet();
      else if (!$('snackbar').hidden) hideSnack();
    });
  }

  // ---------- Auth screen wiring ----------
  let authMode = 'signin';

  function setAuthError(msg) {
    $('auth-error').textContent = msg || '';
  }

  function renderAuthMode() {
    if (authMode === 'signin') {
      $('auth-title').textContent = 'Sign in';
      $('auth-note').textContent = 'Your log syncs to your account, on any device.';
      $('auth-submit-btn').textContent = 'Sign in';
      $('auth-toggle-text').textContent = 'New here?';
      $('auth-toggle-link').textContent = 'Create an account';
      $('auth-password').setAttribute('autocomplete', 'current-password');
    } else {
      $('auth-title').textContent = 'Create your account';
      $('auth-note').textContent = 'One account holds your allowances, your food library and every day you log.';
      $('auth-submit-btn').textContent = 'Create account';
      $('auth-toggle-text').textContent = 'Already have one?';
      $('auth-toggle-link').textContent = 'Sign in';
      $('auth-password').setAttribute('autocomplete', 'new-password');
    }
    setAuthError('');
  }

  async function handleAuthSubmit() {
    const email = $('auth-email').value.trim();
    const password = $('auth-password').value;
    if (!email || !password) { setAuthError('Enter an email and password.'); return; }
    setAuthError('');
    const btn = $('auth-submit-btn');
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
      $('auth-screen').hidden = true;
      await loadApp();
    } catch (e) {
      setAuthError(e.message || 'Something went wrong.');
    } finally {
      btn.disabled = false;
    }
  }

  function seedDemoData() {
    const p = defaultProfile();
    p.name = 'Vivek';
    p.age = 22;
    p.heightCm = 178;
    p.foods = seedFoods();
    p.proteinTarget = 120;
    p.onboarded = true;
    p.meals = [{
      id: 'meal_demo_1',
      name: 'Post-gym shake',
      lastUsedAt: Date.now() - 86400000,
      items: [
        { id: 1, foodId: 'food_default_3', name: 'HP Milk', brand: '', qty: 300, unit: 'ml', cal: 204, protein: 15 },
        { id: 2, foodId: 'food_default_4', name: 'Banana', brand: '', qty: 1, unit: 'piece', cal: 105, protein: 1 }
      ]
    }];
    const weights = [63.8, 63.9, 63.6, 63.5, 63.6, 63.2, 63.1, 62.9, 63.0, 62.7];
    const dates = [];
    for (let i = weights.length - 1; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const dk = fmtKey(d);
      dates.push(dk);
      demoStore['day:' + dk] = {
        dayMode: i % 3 === 0 ? 'college' : 'nonCollege',
        foods: [
          { id: 1 + i, name: 'Whole Eggs', cal: 350, protein: 30, meal: 'breakfast', qty: 5, unit: 'piece', foodId: 'food_default_1' },
          { id: 2 + i, name: 'HP Milk', cal: 306, protein: 22.5, meal: 'breakfast', qty: 450, unit: 'ml', foodId: 'food_default_3' },
          { id: 3 + i, name: 'Soya Chunks', cal: 170, protein: 26, meal: 'lunch', qty: 50, unit: 'g', foodId: 'food_default_2' }
        ],
        workouts: i % 2 ? [{ id: 9 + i, name: 'Bench press', details: '4 x 8 at 60 kg' }] : [],
        weight: weights[weights.length - 1 - i],
        sleep: 7,
        checkinDone: true
      };
    }
    // Leave today open so the empty and filled states are both reachable.
    demoStore['day:' + todayKey] = defaultDay();
    p.lastWeight = weights[weights.length - 1];
    p.loggedDates = dates;
    demoStore.profile = p;
  }

  async function bootstrap() {
    if (DEMO) {
      currentUser = { id: 'demo-user', email: 'preview@localhost' };
      if (new URLSearchParams(location.search).get('fresh') !== '1') seedDemoData();
      await loadApp();
      return;
    }

    const { data: { session } } = await sb.auth.getSession();

    if (session) {
      currentUser = session.user;
      logEvent('session_start');
      await loadApp();
      return;
    }

    $('boot').hidden = true;
    $('app').hidden = false;
    $('auth-screen').hidden = false;
    renderAuthMode();

    $('auth-toggle-link').addEventListener('click', () => {
      authMode = authMode === 'signin' ? 'signup' : 'signin';
      renderAuthMode();
    });
    $('auth-submit-btn').addEventListener('click', handleAuthSubmit);
    $('auth-password').addEventListener('keydown', e => {
      if (e.key === 'Enter') handleAuthSubmit();
    });
    $('auth-email').addEventListener('keydown', e => {
      if (e.key === 'Enter') $('auth-password').focus();
    });
  }

  bootstrap();
})();
