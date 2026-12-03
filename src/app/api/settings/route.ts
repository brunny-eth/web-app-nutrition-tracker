import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { getUserId, hashPassword, verifyPassword } from '@/lib/auth';
import { scoredConfigChanged } from '@/lib/goal-history';
import { getTodayInTimezone } from '@/lib/date-resolution';

function getSupabase() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
}

/**
 * GET /api/settings - Get user settings
 */
export async function GET() {
  try {
    const userId = await getUserId();
    if (!userId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const supabase = getSupabase();

    const { data: settings, error } = await supabase
      .from('user_settings')
      .select('id, email, name, weight_kg, height_cm, age_years, sex, calorie_deficit, saturated_fat_percent, soluble_fiber_target_g, protein_g_per_kg, protein_floor_g, supplements, timezone, created_at')
      .eq('id', userId)
      .single();

    if (error || !settings) {
      return NextResponse.json({ error: 'Settings not found' }, { status: 404 });
    }

    return NextResponse.json({ settings });
  } catch (error) {
    console.error('Settings fetch error:', error);
    return NextResponse.json({ error: 'Failed to fetch settings' }, { status: 500 });
  }
}

/**
 * PATCH /api/settings - Update user settings
 */
export async function PATCH(request: NextRequest) {
  try {
    const userId = await getUserId();
    if (!userId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const {
      name,
      weight_kg,
      height_cm,
      age_years,
      sex,
      calorie_deficit,
      saturated_fat_percent,
      soluble_fiber_target_g,
      protein_g_per_kg,
      protein_floor_g,
      supplements,
      timezone,
      current_password,
      new_password,
    } = body;

    const supabase = getSupabase();

    // Get current settings for this user
    const { data: current, error: fetchError } = await supabase
      .from('user_settings')
      .select('*')
      .eq('id', userId)
      .single();

    if (fetchError || !current) {
      return NextResponse.json({ error: 'Settings not found' }, { status: 404 });
    }

    // Build update object
    const updates: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };

    if (name !== undefined) updates.name = name;
    if (weight_kg !== undefined) updates.weight_kg = weight_kg || null;
    if (height_cm !== undefined) updates.height_cm = height_cm || null;
    if (age_years !== undefined) updates.age_years = age_years || null;
    if (sex !== undefined) updates.sex = sex || null;
    if (calorie_deficit !== undefined) updates.calorie_deficit = calorie_deficit;
    if (saturated_fat_percent !== undefined) updates.saturated_fat_percent = saturated_fat_percent;
    if (soluble_fiber_target_g !== undefined) updates.soluble_fiber_target_g = soluble_fiber_target_g;
    if (protein_g_per_kg !== undefined) updates.protein_g_per_kg = protein_g_per_kg;
    if (protein_floor_g !== undefined) updates.protein_floor_g = protein_floor_g;
    if (supplements !== undefined) updates.supplements = supplements;
    if (timezone !== undefined) updates.timezone = timezone;

    // Handle password change
    if (new_password) {
      if (!current_password) {
        return NextResponse.json({ error: 'Current password required' }, { status: 400 });
      }
      
      const valid = await verifyPassword(current_password, current.password_hash);
      if (!valid) {
        return NextResponse.json({ error: 'Current password is incorrect' }, { status: 401 });
      }

      if (new_password.length < 4) {
        return NextResponse.json({ error: 'New password must be at least 4 characters' }, { status: 400 });
      }

      updates.password_hash = await hashPassword(new_password);
    }

    // Update settings
    const { data: updated, error: updateError } = await supabase
      .from('user_settings')
      .update(updates)
      .eq('id', userId)
      .select('id, email, name, weight_kg, height_cm, age_years, sex, calorie_deficit, saturated_fat_percent, soluble_fiber_target_g, protein_g_per_kg, protein_floor_g, supplements, timezone')
      .single();

    if (updateError) {
      console.error('Settings update error:', updateError);
      return NextResponse.json({ error: 'Failed to update settings' }, { status: 500 });
    }

    // Record the new configuration so trends can score past days against what was
    // in force then. Without this the settings row is the only record of what you
    // were aiming at, and raising a target retroactively marks down every day you
    // already hit the old one.
    if (scoredConfigChanged(current, updates)) {
      // Effective from today, not from the update timestamp: goals apply to whole
      // logged days, and today's food is still being entered against the new ones.
      // Upserting on that date also collapses several edits in one day into a
      // single snapshot, rather than leaving a trail of intermediate values.
      const effectiveFrom = getTodayInTimezone(updated.timezone ?? current.timezone);

      const { error: historyError } = await supabase
        .from('goal_history')
        .upsert(
          {
            user_id: userId,
            effective_from: effectiveFrom,
            calorie_deficit: updated.calorie_deficit,
            protein_g_per_kg: updated.protein_g_per_kg,
            protein_floor_g: updated.protein_floor_g,
            saturated_fat_percent: updated.saturated_fat_percent,
            supplements: updated.supplements ?? [],
          },
          { onConflict: 'user_id,effective_from' }
        );

      // The settings themselves saved; failing the request would misreport that.
      if (historyError) {
        console.error('Goal history write error:', historyError);
      }
    }

    return NextResponse.json({ settings: updated });
  } catch (error) {
    console.error('Settings update error:', error);
    return NextResponse.json({ error: 'Failed to update settings' }, { status: 500 });
  }
}
