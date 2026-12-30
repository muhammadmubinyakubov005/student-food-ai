-- ============================================================================
-- Migration 003: Pilot Seed Data — Student Food AI
-- ENVIRONMENT: DEV / STAGING ONLY — DO NOT APPLY TO PRODUCTION.
-- 3 Verified Restaurants, 2 Verified Students, 1 Active Runner, 4 Live Batches
-- All emails use RFC 2606 .invalid; all phones use non-routable +99800 prefix.
-- Idempotent (full-constraint ON CONFLICT DO NOTHING + parent EXISTS guards).
-- ============================================================================

INSERT INTO public.users (id, email, phone, full_name, role, trust_weight)
VALUES
    ('11111111-1111-1111-1111-111111111101', 'dilshod.demo@seed.studentfood.invalid', '+998000001001', 'Dilshod Karimov (Demo)', 'restaurant', 1.00),
    ('11111111-1111-1111-1111-111111111102', 'malika.demo@seed.studentfood.invalid',  '+998000001002', 'Malika Usmanova (Demo)', 'restaurant', 1.00),
    ('11111111-1111-1111-1111-111111111103', 'bobur.demo@seed.studentfood.invalid',   '+998000001003', 'Bobur Rahimov (Demo)',   'restaurant', 1.00),
    ('22222222-2222-2222-2222-222222222201', 'aziz.demo@seed.studentfood.invalid',    '+998000002001', 'Azizbek Tursunov (Demo)', 'student',   1.20),
    ('22222222-2222-2222-2222-222222222202', 'madina.demo@seed.studentfood.invalid',  '+998000002002', 'Madina Aliyeva (Demo)',   'courier',   1.15)
ON CONFLICT DO NOTHING;

-- SECURITY NOTE: No demo admin row is seeded here.
-- Admin privileges MUST only be granted server-side to an existing verified
-- Supabase Auth account (auth_user_id IS NOT NULL).

INSERT INTO public.students (id, user_id, university_name, university_email, student_id_code, dorm_name, dorm_room, verification_state, zero_waste_points, total_saved_usd, meals_rescued)
SELECT
    v.id::uuid,
    v.user_id::uuid,
    v.university_name,
    v.university_email,
    v.student_id_code,
    v.dorm_name,
    v.dorm_room,
    v.verification_state::public.verification_status,
    v.zero_waste_points,
    v.total_saved_usd,
    v.meals_rescued
FROM (VALUES
    ('44444444-4444-4444-4444-444444444401', '22222222-2222-2222-2222-222222222201', 'Tashkent State University of Economics', 'aziz.demo@seed.studentfood.invalid',   'DEMO-TSUE-2027-0412', 'Dorm #3', '308', 'verified', 180, 42.60, 14),
    ('44444444-4444-4444-4444-444444444402', '22222222-2222-2222-2222-222222222202', 'Tashkent State University of Economics', 'madina.demo@seed.studentfood.invalid', 'DEMO-TSUE-2027-0889', 'Dorm #1', '214', 'verified', 260, 58.20, 19)
) AS v(id, user_id, university_name, university_email, student_id_code, dorm_name, dorm_room, verification_state, zero_waste_points, total_saved_usd, meals_rescued)
WHERE EXISTS (
    SELECT 1 FROM public.users u WHERE u.id = v.user_id::uuid
)
ON CONFLICT DO NOTHING;

INSERT INTO public.restaurants (id, owner_user_id, name, category, address, campus_zone, distance_km, phone, commission_rate, freshness_score, verified_fresh, contract_accepted_at, total_recovered_usd)
SELECT
    v.id::uuid,
    v.owner_user_id::uuid,
    v.name,
    v.category,
    v.address,
    v.campus_zone,
    v.distance_km,
    v.phone,
    v.commission_rate,
    v.freshness_score,
    v.verified_fresh,
    v.contract_accepted_at,
    v.total_recovered_usd
FROM (VALUES
    ('55555555-5555-5555-5555-555555555501', '11111111-1111-1111-1111-111111111101', 'Central Choyxona',       'Choyxona', 'Islam Karimov St 49', 'Main Campus', 0.35, '+998000001001', 0.10, 99.10, TRUE, NOW() - INTERVAL '45 days', 648.50),
    ('55555555-5555-5555-5555-555555555502', '11111111-1111-1111-1111-111111111102', 'Campus Bakery & Pastry', 'Bakery',   'Almazar District 12', 'North Gate',  0.55, '+998000001002', 0.10, 98.40, TRUE, NOW() - INTERVAL '32 days', 412.00),
    ('55555555-5555-5555-5555-555555555503', '11111111-1111-1111-1111-111111111103', 'Dorm Cafe Express',      'Cafe',     'Student Town Ave 8',  'Dorm #3',     0.25, '+998000001003', 0.12, 95.80, TRUE, NOW() - INTERVAL '20 days', 295.40)
) AS v(id, owner_user_id, name, category, address, campus_zone, distance_km, phone, commission_rate, freshness_score, verified_fresh, contract_accepted_at, total_recovered_usd)
WHERE EXISTS (
    SELECT 1 FROM public.users u WHERE u.id = v.owner_user_id::uuid
)
ON CONFLICT DO NOTHING;

INSERT INTO public.couriers (id, user_id, student_id, is_online, transport_mode, current_zone, trust_tier, max_batch_size, completed_deliveries, rating_avg, courier_agreement_accepted_at, rolling_reserve_usd, total_earnings_usd)
SELECT
    v.id::uuid,
    v.user_id::uuid,
    v.student_id::uuid,
    v.is_online,
    v.transport_mode,
    v.current_zone,
    v.trust_tier,
    v.max_batch_size,
    v.completed_deliveries,
    v.rating_avg,
    v.courier_agreement_accepted_at,
    v.rolling_reserve_usd,
    v.total_earnings_usd
FROM (VALUES
    ('66666666-6666-6666-6666-666666666601', '22222222-2222-2222-2222-222222222202', '44444444-4444-4444-4444-444444444402', TRUE, 'walk', 'Main Campus', 2, 4, 24, 4.95, NOW() - INTERVAL '30 days', 4.00, 68.40)
) AS v(id, user_id, student_id, is_online, transport_mode, current_zone, trust_tier, max_batch_size, completed_deliveries, rating_avg, courier_agreement_accepted_at, rolling_reserve_usd, total_earnings_usd)
WHERE EXISTS (
    SELECT 1 FROM public.users u WHERE u.id = v.user_id::uuid
)
AND EXISTS (
    SELECT 1 FROM public.students s WHERE s.id = v.student_id::uuid
)
ON CONFLICT DO NOTHING;

INSERT INTO public.food_batches (id, restaurant_id, title, storage_type, allergens, cooked_at, expires_at, pickup_window_end, original_price_usd, min_price_usd, initial_qty, remaining_qty, source_channel)
SELECT
    v.id::uuid,
    v.restaurant_id::uuid,
    v.title,
    v.storage_type::public.storage_condition,
    v.allergens::text[],
    v.cooked_at,
    v.expires_at,
    v.pickup_window_end,
    v.original_price_usd,
    v.min_price_usd,
    v.initial_qty,
    v.remaining_qty,
    v.source_channel
FROM (VALUES
    ('77777777-7777-7777-7777-777777777701', '55555555-5555-5555-5555-555555555501', 'Evening Samarkand Plov + Salad', 'hot',    ARRAY['halal'],           NOW() - INTERVAL '90 minutes',  NOW() + INTERVAL '2 hours', NOW() + INTERVAL '95 minutes',  4.50, 1.35, 12, 9, 'voice_ai'),
    ('77777777-7777-7777-7777-777777777702', '55555555-5555-5555-5555-555555555501', 'Tandoor Beef Samsa (Pair)',      'bakery', ARRAY['halal', 'gluten'], NOW() - INTERVAL '60 minutes',  NOW() + INTERVAL '3 hours', NOW() + INTERVAL '110 minutes', 2.80, 0.90, 10, 6, 'voice_ai'),
    ('77777777-7777-7777-7777-777777777703', '55555555-5555-5555-5555-555555555502', 'Student Mystery Bakery Box',     'bakery', ARRAY['gluten', 'dairy'], NOW() - INTERVAL '120 minutes', NOW() + INTERVAL '4 hours', NOW() + INTERVAL '75 minutes',  5.00, 1.50, 8,  5, 'voice_ai'),
    ('77777777-7777-7777-7777-777777777704', '55555555-5555-5555-5555-555555555503', 'Hot Hand-Pulled Lagman Bowl',    'hot',    ARRAY['halal', 'gluten'], NOW() - INTERVAL '45 minutes',  NOW() + INTERVAL '2 hours', NOW() + INTERVAL '55 minutes',  4.00, 1.20, 7,  4, 'merchant_web')
) AS v(id, restaurant_id, title, storage_type, allergens, cooked_at, expires_at, pickup_window_end, original_price_usd, min_price_usd, initial_qty, remaining_qty, source_channel)
WHERE EXISTS (
    SELECT 1 FROM public.restaurants r WHERE r.id = v.restaurant_id::uuid
)
ON CONFLICT DO NOTHING;
