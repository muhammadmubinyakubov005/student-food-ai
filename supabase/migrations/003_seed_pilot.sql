-- ============================================================================
-- Migration 003: Pilot Seed Data — Student Food AI
-- 3 Verified Restaurants, 2 Verified Students, 1 Active Runner, 4 Live Batches
-- Idempotent (ON CONFLICT DO NOTHING)
-- ============================================================================

INSERT INTO public.users (id, email, phone, full_name, role, trust_weight)
VALUES
    ('11111111-1111-1111-1111-111111111101', 'dilshod@choyxona.uz', '+998901001001', 'Dilshod Karimov', 'restaurant', 1.00),
    ('11111111-1111-1111-1111-111111111102', 'malika@bakery.uz', '+998901001002', 'Malika Usmanova', 'restaurant', 1.00),
    ('11111111-1111-1111-1111-111111111103', 'bobur@dormcafe.uz', '+998901001003', 'Bobur Rahimov', 'restaurant', 1.00),
    ('22222222-2222-2222-2222-222222222201', 'aziz@student.edu', '+998902002001', 'Azizbek Tursunov', 'student', 1.20),
    ('22222222-2222-2222-2222-222222222202', 'madina@student.edu', '+998902002002', 'Madina Aliyeva', 'courier', 1.15)
ON CONFLICT (email) DO NOTHING;

-- SECURITY NOTE: No demo admin row is seeded here.
-- Admin privileges MUST only be granted server-side to an existing verified
-- Supabase Auth account (auth_user_id IS NOT NULL).

INSERT INTO public.students (id, user_id, university_name, university_email, student_id_code, dorm_name, dorm_room, verification_state, zero_waste_points, total_saved_usd, meals_rescued)
VALUES
    ('44444444-4444-4444-4444-444444444401', '22222222-2222-2222-2222-222222222201', 'Tashkent State University of Economics', 'aziz@student.edu', 'TSUE-2027-0412', 'Dorm #3', '308', 'verified', 180, 42.60, 14),
    ('44444444-4444-4444-4444-444444444402', '22222222-2222-2222-2222-222222222202', 'Tashkent State University of Economics', 'madina@student.edu', 'TSUE-2027-0889', 'Dorm #1', '214', 'verified', 260, 58.20, 19)
ON CONFLICT (student_id_code) DO NOTHING;

INSERT INTO public.restaurants (id, owner_user_id, name, category, address, campus_zone, distance_km, phone, commission_rate, freshness_score, verified_fresh, contract_accepted_at, total_recovered_usd)
VALUES
    ('55555555-5555-5555-5555-555555555501', '11111111-1111-1111-1111-111111111101', 'Central Choyxona', 'Choyxona', 'Islam Karimov St 49', 'Main Campus', 0.35, '+998901001001', 0.10, 99.10, TRUE, NOW() - INTERVAL '45 days', 648.50),
    ('55555555-5555-5555-5555-555555555502', '11111111-1111-1111-1111-111111111102', 'Campus Bakery & Pastry', 'Bakery', 'Almazar District 12', 'North Gate', 0.55, '+998901001002', 0.10, 98.40, TRUE, NOW() - INTERVAL '32 days', 412.00),
    ('55555555-5555-5555-5555-555555555503', '11111111-1111-1111-1111-111111111103', 'Dorm Cafe Express', 'Cafe', 'Student Town Ave 8', 'Dorm #3', 0.25, '+998901001003', 0.12, 95.80, TRUE, NOW() - INTERVAL '20 days', 295.40)
ON CONFLICT DO NOTHING;

INSERT INTO public.couriers (id, user_id, student_id, is_online, transport_mode, current_zone, trust_tier, max_batch_size, completed_deliveries, rating_avg, courier_agreement_accepted_at, rolling_reserve_usd, total_earnings_usd)
VALUES
    ('66666666-6666-6666-6666-666666666601', '22222222-2222-2222-2222-222222222202', '44444444-4444-4444-4444-444444444402', TRUE, 'walk', 'Main Campus', 2, 4, 24, 4.95, NOW() - INTERVAL '30 days', 4.00, 68.40)
ON CONFLICT (user_id) DO NOTHING;

INSERT INTO public.food_batches (id, restaurant_id, title, storage_type, allergens, cooked_at, expires_at, pickup_window_end, original_price_usd, min_price_usd, initial_qty, remaining_qty, source_channel)
VALUES
    ('77777777-7777-7777-7777-777777777701', '55555555-5555-5555-5555-555555555501', 'Evening Samarkand Plov + Salad', 'hot', ARRAY['halal'], NOW() - INTERVAL '90 minutes', NOW() + INTERVAL '2 hours', NOW() + INTERVAL '95 minutes', 4.50, 1.35, 12, 9, 'voice_ai'),
    ('77777777-7777-7777-7777-777777777702', '55555555-5555-5555-5555-555555555501', 'Tandoor Beef Samsa (Pair)', 'bakery', ARRAY['halal', 'gluten'], NOW() - INTERVAL '60 minutes', NOW() + INTERVAL '3 hours', NOW() + INTERVAL '110 minutes', 2.80, 0.90, 10, 6, 'voice_ai'),
    ('77777777-7777-7777-7777-777777777703', '55555555-5555-5555-5555-555555555502', 'Student Mystery Bakery Box', 'bakery', ARRAY['gluten', 'dairy'], NOW() - INTERVAL '120 minutes', NOW() + INTERVAL '4 hours', NOW() + INTERVAL '75 minutes', 5.00, 1.50, 8, 5, 'voice_ai'),
    ('77777777-7777-7777-7777-777777777704', '55555555-5555-5555-5555-555555555503', 'Hot Hand-Pulled Lagman Bowl', 'hot', ARRAY['halal', 'gluten'], NOW() - INTERVAL '45 minutes', NOW() + INTERVAL '2 hours', NOW() + INTERVAL '55 minutes', 4.00, 1.20, 7, 4, 'merchant_web')
ON CONFLICT DO NOTHING;
