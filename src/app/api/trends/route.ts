import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { getUserId } from '@/lib/auth';
import { supplementFiberBonus, supplementSolubleFiberBonus } from '@/lib/supplements';
import type { Supplement } from '@/types/database';
import {
  FALLBACK_ACTIVITY_MULTIPLIER,
  calculateBMR,
  proteinTargetGrams,
  resolveActivityMultiplier,
} from '@/lib/tdee';
import {
  GoalSnapshot,
  resolveGoalsAsOf,
  resolveWeightAsOf,
} from '@/lib/goal-history';
import { addDaysToDateString } from '@/lib/date-resolution';
import { roundLbs } from '@/lib/units';
import {
  DEFAULT_SATURATED_FAT_PERCENT,
  DEFAULT_SOLUBLE_FIBER_TARGET_G,
  saturatedFatPercentOfCalories,
} from '@/lib/targets';

// Averages are reported for every window regardless of which one the charts are
// showing, so the fetch always spans the longest of them.
const AVERAGE_WINDOWS = [7, 14, 30, 90];
const LONGEST_WINDOW = Math.max(...AVERAGE_WINDOWS);

function getSupabase() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
}

export async function GET(request: NextRequest) {
  const userId = await getUserId();
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const days = parseInt(searchParams.get('days') || '30');

  const supabase = getSupabase();

  // Get user settings for TDEE calculation
  const { data: settings } = await supabase
    .from('user_settings')
    .select('*')
    .eq('id', userId)
    .single();

  // Every goal change ever recorded. Cheap (a handful of rows) and deliberately
  // unbounded by the date range: a day in the window is scored against whichever
  // snapshot was in force then, which may long predate the window itself.
  const { data: goalRows } = await supabase
    .from('goal_history')
    .select('effective_from, calorie_deficit, protein_g_per_kg, protein_floor_g, saturated_fat_percent, supplements')
    .eq('user_id', userId)
    .order('effective_from', { ascending: true });

  const goalHistory: GoalSnapshot[] = (goalRows ?? []).map((g) => ({
    effectiveFrom: g.effective_from,
    calorieDeficit: Number(g.calorie_deficit),
    proteinGPerKg: Number(g.protein_g_per_kg),
    proteinFloorG: Number(g.protein_floor_g),
    saturatedFatPercent: Number(g.saturated_fat_percent),
    supplements: Array.isArray(g.supplements) ? g.supplements : [],
  }));

  // Falls back to the live settings row for an account with no history yet, so the
  // page still works before the seed rows are in place.
  const currentGoals: GoalSnapshot = {
    effectiveFrom: '0000-01-01',
    calorieDeficit: settings?.calorie_deficit ?? 0,
    proteinGPerKg: settings?.protein_g_per_kg ?? 1.8,
    proteinFloorG: settings?.protein_floor_g ?? 150,
    saturatedFatPercent: settings?.saturated_fat_percent ?? DEFAULT_SATURATED_FAT_PERCENT,
    supplements: Array.isArray(settings?.supplements) ? settings.supplements : [],
  };

  // Calculate date range. Always reach back far enough for the longest average
  // window; the charts are narrowed to `days` further down.
  const endDate = new Date();
  const startDate = new Date();
  startDate.setDate(startDate.getDate() - Math.max(days, LONGEST_WINDOW));

  const startDateStr = startDate.toISOString().split('T')[0];
  const endDateStr = endDate.toISOString().split('T')[0];

  // Get daily totals for the date range (only days with entries)
  const { data: entries } = await supabase
    .from('entries')
    .select(`
      resolved_date,
      entry_items (
        calories,
        calories_low,
        calories_high,
        protein_g,
        carbs_g,
        fat_g,
        saturated_fat_g,
        fiber_g,
        soluble_fiber_g,
        added_sugar_g,
        sodium_mg,
        potassium_mg
      )
    `)
    .eq('user_id', userId)
    .gte('resolved_date', startDateStr)
    .lte('resolved_date', endDateStr)
    .order('resolved_date', { ascending: true });

  // Get activity levels for each day. `multiplier` is the newer continuous estimate;
  // `activity_level_id` is the legacy 5-way level and is null whenever the former is set.
  const { data: activities } = await supabase
    .from('daily_activity')
    .select('resolved_date, activity_level_id, multiplier')
    .eq('user_id', userId)
    .gte('resolved_date', startDateStr)
    .lte('resolved_date', endDateStr);

  // Get supplement checklist for each day
  const { data: checklists } = await supabase
    .from('daily_checklist')
    .select('resolved_date, supplements_taken, bp_systolic, bp_diastolic')
    .eq('user_id', userId)
    .gte('resolved_date', startDateStr)
    .lte('resolved_date', endDateStr);

  // Blood pressure lookup (sparse — only days the user logged a reading)
  const bpMap: Record<string, { sys: number | null; dia: number | null }> = {};
  checklists?.forEach((c) => {
    if (c.bp_systolic != null || c.bp_diastolic != null) {
      bpMap[c.resolved_date] = { sys: c.bp_systolic ?? null, dia: c.bp_diastolic ?? null };
    }
  });

  // Weight series. Deliberately ignores both the selected day range and the
  // exclude-today rule: a months-long view is the whole point of a weight trend,
  // it's one number per day so full history is cheap, and a morning weigh-in is
  // complete the moment it's entered (unlike an accumulating calorie total).
  const { data: weightRows } = await supabase
    .from('daily_checklist')
    .select('resolved_date, weight_kg')
    .eq('user_id', userId)
    .not('weight_kg', 'is', null)
    .order('resolved_date', { ascending: true });

  const weightData = (weightRows ?? []).map((w) => ({
    date: w.resolved_date,
    weightLbs: roundLbs(Number(w.weight_kg)),
  }));

  // The same rows in kg, for the per-day BMR and protein target below. The display
  // series above is rounded to a tenth of a pound, which is lossy for arithmetic.
  const weighIns = (weightRows ?? []).map((w) => ({
    date: w.resolved_date,
    weightKg: Number(w.weight_kg),
  }));

  // Supplements taken per day, for folding psyllium's fiber into daily totals.
  const supplementsTakenByDate: Record<string, string[]> = {};
  checklists?.forEach((c) => {
    supplementsTakenByDate[c.resolved_date] = c.supplements_taken ?? [];
  });

  // Build activity lookup, keyed by resolved multiplier so both row shapes are honored.
  const multiplierByDate: Record<string, number> = {};
  activities?.forEach((a) => {
    multiplierByDate[a.resolved_date] = resolveActivityMultiplier(a);
  });

  // BMR is computed per day from that day's weight rather than once from the
  // current one. Weight is the only term in Mifflin-St Jeor that moves week to
  // week, and using today's value for a day three months ago quietly reduced the
  // deficit already earned there by roughly 10 kcal per pound since lost.
  const configForDate = (date: string): GoalSnapshot =>
    resolveGoalsAsOf(goalHistory, date) ?? currentGoals;

  // Falls back to the settings weight only when there are no weigh-ins at all.
  const weightForDate = (date: string): number | null =>
    resolveWeightAsOf(weighIns, date) ?? settings?.weight_kg ?? null;

  const bmrForDate = (date: string): number | null => {
    if (!settings?.height_cm || !settings?.age_years || !settings?.sex) return null;

    const weightKg = weightForDate(date);
    if (!weightKg) return null;

    return calculateBMR(weightKg, settings.height_cm, settings.age_years, settings.sex).bmr;
  };

  // Aggregate by date
  const dailyData: Record<string, {
    calories: number;
    // Estimation range from parsing each food item, summed across the day.
    caloriesLow: number;
    caloriesHigh: number;
    protein: number;
    carbs: number;
    fat: number;
    saturatedFat: number;
    fiber: number;
    solubleFiber: number;
    addedSugar: number;
    sodium: number;
    potassium: number;
    tdee: number | null;
    targetCalories: number | null;
    targetProtein: number | null;
    satFatLimitPercent: number;
  }> = {};

  entries?.forEach((entry) => {
    const date = entry.resolved_date;
    if (!dailyData[date]) {
      // Calculate TDEE for this day
      const multiplier = multiplierByDate[date] ?? FALLBACK_ACTIVITY_MULTIPLIER;
      const bmr = bmrForDate(date);
      const tdee = bmr ? Math.round(bmr * multiplier) : null;

      // The goals as they stood on this date, so a later change to them can't
      // rewrite how well the day went.
      const goals = configForDate(date);
      const weightKg = weightForDate(date);

      const targetCalories = tdee && goals.calorieDeficit
        ? tdee - goals.calorieDeficit
        : null;
      const targetProtein = weightKg
        ? proteinTargetGrams(weightKg, goals.proteinGPerKg, goals.proteinFloorG)
        : null;

      dailyData[date] = {
        calories: 0,
        caloriesLow: 0,
        caloriesHigh: 0,
        protein: 0,
        carbs: 0,
        fat: 0,
        saturatedFat: 0,
        fiber: 0,
        solubleFiber: 0,
        addedSugar: 0,
        sodium: 0,
        potassium: 0,
        tdee,
        targetCalories,
        targetProtein,
        satFatLimitPercent: goals.saturatedFatPercent,
      };
    }

    entry.entry_items?.forEach((item: Record<string, number>) => {
      dailyData[date].calories += item.calories || 0;
      // Fall back to the point estimate so a day with older rows still spans a range.
      dailyData[date].caloriesLow += item.calories_low ?? item.calories ?? 0;
      dailyData[date].caloriesHigh += item.calories_high ?? item.calories ?? 0;
      dailyData[date].protein += item.protein_g || 0;
      dailyData[date].carbs += item.carbs_g || 0;
      dailyData[date].fat += item.fat_g || 0;
      dailyData[date].saturatedFat += item.saturated_fat_g || 0;
      dailyData[date].fiber += item.fiber_g || 0;
      dailyData[date].solubleFiber += Number(item.soluble_fiber_g) || 0;
      dailyData[date].addedSugar += item.added_sugar_g || 0;
      dailyData[date].sodium += item.sodium_mg || 0;
      dailyData[date].potassium += item.potassium_mg || 0;
    });
  });

  // Fold supplement fiber into each day's total, matching the daily view. Uses the
  // dose configured on that date, so raising psyllium from 5g to 10g credits the
  // days you actually took 10g rather than every day you ever ticked the box.
  // Only days with logged food appear here; a psyllium-only day with no food
  // logged won't show in trends, which is an acceptable edge case.
  Object.keys(dailyData).forEach((date) => {
    dailyData[date].fiber += supplementFiberBonus(
      configForDate(date).supplements,
      supplementsTakenByDate[date]
    );
    dailyData[date].solubleFiber += supplementSolubleFiberBonus(
      configForDate(date).supplements,
      supplementsTakenByDate[date]
    );
  });

  // Convert to array and sort
  const allChartData = Object.entries(dailyData)
    .map(([date, data]) => ({
      date,
      ...data,
      deficit: data.tdee ? data.tdee - data.calories : null,
      proteinPercent: data.targetProtein 
        ? Math.round((data.protein / data.targetProtein) * 100) 
        : null,
      kNaRatio: data.sodium > 0 && data.potassium > 0
        ? data.potassium / data.sodium
        : null,
      // Share of the day's consumed calories from saturated fat. Charted instead of
      // grams so the limit is a flat line rather than one that steps with activity.
      satFatPercent: saturatedFatPercentOfCalories(data.saturatedFat, data.calories),
      bpSystolic: bpMap[date]?.sys ?? null,
      bpDiastolic: bpMap[date]?.dia ?? null,
    }))
    .sort((a, b) => a.date.localeCompare(b.date));

  // Exclude today so charts and averages only use complete days (today is still in progress)
  const todayStr = endDateStr;
  const completeDays = allChartData.filter((d) => d.date !== todayStr);

  // Cutoffs are date strings compared against date strings: the previous version
  // compared a UTC-midnight parse of d.date against a Date carrying the current time
  // of day, so the oldest day of each window almost always fell just outside it and
  // "7 days" was really 6.
  const sevenDayCutoff = addDaysToDateString(todayStr, -7);
  const thirtyDayCutoff = addDaysToDateString(todayStr, -30);

  // Only the requested window reaches the charts, even though the fetch spans 90 days.
  const chartData = completeDays.filter((d) => d.date >= addDaysToDateString(todayStr, -days));

  const calculateAverages = (data: typeof completeDays) => {
    if (data.length === 0) return null;
    
    const withDeficit = data.filter(d => d.deficit !== null);
    const withProtein = data.filter(d => d.proteinPercent !== null);
    const withKNaRatio = data.filter(d => d.kNaRatio !== null);

    return {
      avgCalories: Math.round(data.reduce((sum, d) => sum + d.calories, 0) / data.length),
      avgProtein: Math.round(data.reduce((sum, d) => sum + d.protein, 0) / data.length),
      avgDeficit: withDeficit.length > 0 
        ? Math.round(withDeficit.reduce((sum, d) => sum + (d.deficit || 0), 0) / withDeficit.length)
        : null,
      avgProteinPercent: withProtein.length > 0
        ? Math.round(withProtein.reduce((sum, d) => sum + (d.proteinPercent || 0), 0) / withProtein.length)
        : null,
      avgSaturatedFat: Math.round(data.reduce((sum, d) => sum + d.saturatedFat, 0) / data.length),
      // Aggregate ratio, not a mean of daily ratios — a 1200 kcal day shouldn't weigh
      // as heavily as a 3000 kcal one when describing overall diet composition.
      avgSatFatPercent: (() => {
        const totalCalories = data.reduce((sum, d) => sum + d.calories, 0);
        const pct = saturatedFatPercentOfCalories(
          data.reduce((sum, d) => sum + d.saturatedFat, 0),
          totalCalories
        );
        return pct === null ? null : Math.round(pct * 10) / 10;
      })(),
      avgAddedSugar: Math.round(data.reduce((sum, d) => sum + d.addedSugar, 0) / data.length),
      avgSodium: Math.round(data.reduce((sum, d) => sum + d.sodium, 0) / data.length),
      avgPotassium: Math.round(data.reduce((sum, d) => sum + d.potassium, 0) / data.length),
      avgKNaRatio: withKNaRatio.length > 0
        ? withKNaRatio.reduce((sum, d) => sum + (d.kNaRatio || 0), 0) / withKNaRatio.length
        : null,
      avgFiber: Math.round(data.reduce((sum, d) => sum + d.fiber, 0) / data.length),
      avgSolubleFiber: Math.round((data.reduce((sum, d) => sum + d.solubleFiber, 0) / data.length) * 10) / 10,
      daysTracked: data.length,
    };
  };

  // Keyed by window length so the table can show every one of them at once.
  const averagesByWindow = Object.fromEntries(
    AVERAGE_WINDOWS.map((window) => [
      window,
      calculateAverages(completeDays.filter((d) => d.date >= addDaysToDateString(todayStr, -window))),
    ])
  );

  // Get recommendations for comparison
  const isMale = settings?.sex === 'male';

  const recommendations = {
    // A percentage rather than a gram cap: grams would have to be derived from a
    // single assumed activity level for the whole period, which contradicted the
    // dashboard's per-day budget.
    saturatedFatPercent: settings?.saturated_fat_percent ?? DEFAULT_SATURATED_FAT_PERCENT,
    addedSugarLimit: isMale ? 36 : 25,
    sodiumLimit: 2300,
    fiberTarget: isMale ? 38 : 25,
    solubleFiberTarget: Number(settings?.soluble_fiber_target_g ?? DEFAULT_SOLUBLE_FIBER_TARGET_G),
  };

  // --- Supplement adherence ---
  // Denominator is days that have a checklist row (so pre-feature days don't count against you).
  const supplementsList: Supplement[] = Array.isArray(settings?.supplements)
    ? settings.supplements
    : [];

  const todayStrForChecklist = endDateStr;
  const checklistRows = (checklists ?? []).filter((c) => c.resolved_date !== todayStrForChecklist);

  // Same string-vs-string comparison as the averages above; this window was short
  // by a day for the same reason.
  const computeAdherence = (cutoff: string) => {
    const rows = checklistRows.filter((c) => c.resolved_date >= cutoff);
    if (rows.length === 0) return null;

    // Each supplement gets its own denominator: the days in the window on which it
    // was actually on your list. Scoring against every tracked day meant adding a
    // supplement showed it at near 0% — counting as missed the weeks before you had
    // ever heard of it — which made the whole table untrustworthy after any edit.
    const supplements = supplementsList.map((s) => {
      const eligible = rows.filter((r) =>
        configForDate(r.resolved_date).supplements.some((x) => x.id === s.id)
      );
      const taken = eligible.filter((r) => (r.supplements_taken ?? []).includes(s.id)).length;

      return {
        id: s.id,
        name: s.name,
        taken,
        days: eligible.length,
        pct: eligible.length > 0 ? Math.round((taken / eligible.length) * 100) : null,
      };
    });

    return {
      days: rows.length,
      supplements,
    };
  };

  return NextResponse.json({
    chartData,
    weightData,
    averages: averagesByWindow,
    adherence: {
      week: computeAdherence(sevenDayCutoff),
      month: computeAdherence(thirtyDayCutoff),
    },
    recommendations,
    settings: settings ? {
      targetProtein: settings.weight_kg
        ? Math.max(
            Math.round(settings.weight_kg * (settings.protein_g_per_kg ?? 1.8)),
            settings.protein_floor_g ?? 150
          )
        : null,
      calorieDeficit: settings.calorie_deficit,
    } : null,
  });
}
