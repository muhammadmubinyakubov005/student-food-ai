# Per-Migration Backup & Recovery Plan (`student-food-ai`)

> **Qat'iy qoida:** Rollback SQL fayllari (`005_p0_security_hardening_rollback.sql`, `006_p1_production_architecture_rollback.sql`) **HECH QACHON forward migration sifatida ishlatilmaydi.** Production bazasiga migratsiya qo‘llashdan oldin barcha 4 bosqichdan o‘tish majburiy:
> **1. To‘liq xavfsizlik auditi → 2. Staging migratsiyalari → 3. Staging E2E testlari → 4. Faqat alohida ruxsat bilan Production.**

---

## Umumiy Pre-Migration Backup (har bir bosqichdan oldin)

1. Supabase Dashboard → **Database → Backups** bo‘limida oxirgi Daily Backup/PITR sog‘lomligini tasdiqlang.
2. Maxfiy `DATABASE_URL` orqali schema + data zaxira nusxasini oling (Git repozitoriydan **tashqarida** saqlang):
   ```bash
   pg_dump "$DATABASE_URL" --format=custom --no-owner --no-privileges \
     -f "backup_$(date +%Y%m%d_%H%M%S)_pre_migration.dump"
   ```
3. Boshlang‘ich qatorlar sonini qayd eting:
   ```sql
   SELECT table_name,
          (xpath('/row/cnt/text()',
                 query_to_xml(format('SELECT count(*) AS cnt FROM %I.%I', table_schema, table_name), false, true, '')
          ))[1]::text::int AS row_count
   FROM information_schema.tables
   WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
   ORDER BY table_name;
   ```

---

## Har bir forward migratsiya bo‘yicha Backup, Tekshiruv va Recovery

### 1. `001_core_schema.sql`
- **Ta’siri:** 7 ta enum, 16 ta asosiy jadval, `v_user_access_status` view va immutable `audit_logs` trigger yaratadi (`CREATE ... IF NOT EXISTS`).
- **Pre-check:** Bo‘sh bazada `public` sxemasida ziddiyatli jadval nomlari yo‘qligini tekshiring.
- **Post-check:** 16 ta jadval mavjud, `audit_logs` UPDATE/DELETE trigger’i faol.
- **Recovery:** Faqat yangi bo‘sh staging bazada xatolik chiqsa, oldingi `pg_dump` dan tiklang. Production’da jadval mavjud bo‘lsa `DROP TABLE` qilmang.

### 2. `002_rls_security.sql`
- **Ta’siri:** Barcha 16 ta jadvalda RLS yoqadi va owner-scoped siyosatlarni o‘rnatadi.
- **Pre-check:** `001_core_schema.sql` muvaffaqiyatli qo‘llanganligini tasdiqlang.
- **Post-check:** `SELECT tablename, rowsecurity FROM pg_tables WHERE schemaname = 'public';` — barcha jadvallarda `rowsecurity = true`, `pg_policies` da 22 ta siyosat mavjud.
- **Recovery:** `002_rls_security.sql` `DROP POLICY` ishlatmaydi; `pg_policies` orqali fail-closed tekshiruv qiladi va mavjud siyosat kutilgan ta’rifdan farq qilsa avtomatik o‘zgartirmasdan to‘xtaydi. Muammo bo‘lsa pre-migration `pg_dump` dan tiklang yoki aniq noto‘g‘ri siyosatni alohida audit bilan tuzating.

### 3. `003_seed_pilot.sql` *(Faqat dev/staging — Production’da ishlatilmaydi!)*
- **Ta’siri:** 3 ta sintetik restoran, 2 ta talaba, 1 ta kuryer va 4 ta taom partiyasini qo‘shadi. Barcha emaillar RFC 2606 `@seed.studentfood.invalid`, telefonlar non-routable `+99800000...`, Student ID lar `DEMO-TSUE-...`. Barcha `INSERT` lar to‘liq `ON CONFLICT DO NOTHING` va parent `EXISTS` himoyasi bilan yozilgan.
- **Xavfsizlik:** `auth_user_id` siz demo **admin** akkaunti **olib tashlangan** (`admin` = 0). `auth_user_id IS NULL` bo‘lgani uchun hech bir `authenticated` foydalanuvchi PostgREST RLS orqali seed qatorlarini egallab ololmaydi.
- **Post-check:** `SELECT COUNT(*) FROM public.users WHERE role = 'admin' AND auth_user_id IS NULL;` → **`0`**.
- **Recovery (faqat dev/staging, teskari FK tartibida):**
  ```sql
  BEGIN;
  DELETE FROM public.food_batches WHERE id IN (
    '77777777-7777-7777-7777-777777777701',
    '77777777-7777-7777-7777-777777777702',
    '77777777-7777-7777-7777-777777777703',
    '77777777-7777-7777-7777-777777777704'
  );
  DELETE FROM public.couriers WHERE id = '66666666-6666-6666-6666-666666666601';
  DELETE FROM public.restaurants WHERE id IN (
    '55555555-5555-5555-5555-555555555501',
    '55555555-5555-5555-5555-555555555502',
    '55555555-5555-5555-5555-555555555503'
  );
  DELETE FROM public.students WHERE id IN (
    '44444444-4444-4444-4444-444444444401',
    '44444444-4444-4444-4444-444444444402'
  );
  DELETE FROM public.users WHERE id IN (
    '11111111-1111-1111-1111-111111111101',
    '11111111-1111-1111-1111-111111111102',
    '11111111-1111-1111-1111-111111111103',
    '22222222-2222-2222-2222-222222222201',
    '22222222-2222-2222-2222-222222222202'
  ) AND email LIKE '%@seed.studentfood.invalid';
  COMMIT;
  ```
  *Eslatma:* Agar buyurtma (`orders` / `order_items`) seed qatorlariga bog‘langan bo‘lsa, `ON DELETE RESTRICT` ularning tasodifan o‘chirib yuborilishini bloklaydi.

### 4. `004_realtime_and_auth.sql`
- **Ta’siri:**
  - `supabase_realtime` publikatsiyasini fail-closed tekshiradi (`FOR ALL TABLES` yoki begona jadval bo‘lsa to‘xtaydi) va faqat `public.food_batches` ni qo‘shadi.
  - Eski `orders_student_insert` / `order_items_student_insert` siyosatlari olib tashlangan (mavjud bo‘lsa fail-closed rad etadi) — buyurtmalar faqat backend `service_role` orqali yaratiladi.
  - `users_self_insert` va `students_self_insert` `DROP POLICY` siz, fail-closed `pg_policies` tekshiruvi bilan qattiqlashtirilgan (`admin` roli, `is_active`, `unpaid_debt`, `suspended_until`, `suspension_reason`, `trust_weight`, `verification_state='pending'`, `daily_order_limit<=2`, nol statistika majburiy).
  - Supabase default `ALL`/`TRUNCATE`/`MAINTAIN` grantlarini bekor qilib, `anon` (faqat `restaurants`/`foods`/`food_batches` da `SELECT`) va `authenticated` uchun least-privilege `REVOKE`/`GRANT` o‘rnatadi.
- **Xavfsizlik:** `public.orders` **ataylab** `supabase_realtime` dan chiqarib tashlangan (`delivery_pin` WAL orqali tarqalmasligi uchun). `SECURITY DEFINER` funksiyalar yo‘q.
- **Post-check:** `SELECT tablename FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public';` → faqat `food_batches` (**`orders` yo‘q**), `anon` da `TRUNCATE`/`UPDATE`/`DELETE`/`INSERT` = `false`.
- **Recovery:** `004_realtime_and_auth.sql` idempotent va fail-closed (`DROP` ishlatmaydi); agar oldingi muhitda `public.orders` qo‘shilib qolgan bo‘lsa, `ALTER PUBLICATION supabase_realtime DROP TABLE public.orders;` ni alohida ko‘rib chiqing.

### 5. `005_p0_security_hardening.sql`
- **Ta’siri:**
  - `public.users` da privileged column trigger (`role`, `is_active`, `unpaid_debt`, `suspended_until`, `suspension_reason`, `trust_weight`).
  - `public.orders` da cancel/payment/PIN lockout ustunlari.
  - `public.foods` va `public.food_batches` da `dietary_tags` ajratilishi (faqat aniq `'halal'`/`'Halal'` yozuvlari ko‘chiriladi, case/whitespace-safe, non-halal qatorlarga tegilmaydi).
  - `delivery_pin` column-level revocation + `get_my_order_pin(UUID)` `SECURITY DEFINER` RPC.
  - Ichki `BEGIN;`/`COMMIT;` olib tashlangan — Supabase migration runner tranzaksiyasida xavfsiz ishlaydi.
- **Pre-check:** `foods` va `food_batches` jadvalidagi `allergens` snapshot’ini CSV/SQL orqali saqlang.
- **Post-check:**
  - `SELECT id, dietary_tags, allergens FROM public.food_batches ORDER BY id;` — `halal` faqat `dietary_tags` da, non-halal qatorlar bo‘sh `dietary_tags` bilan.
  - `authenticated` rolida `SELECT delivery_pin FROM public.orders;` → `permission denied`.
- **Recovery:** Zarurat bo‘lsa `pg_restore` orqali `foods`/`food_batches` ustunlarini pre-migration dump’dan tiklang. `005_p0_security_hardening_rollback.sql` faqat oxirgi chora sifatida va **hech qachon** `delivery_pin` ga keng `SELECT` qaytarmasdan ishlatiladi.

### 6. `006_p1_production_architecture.sql`
- **Ta’siri:**
  - `order_status` enum’ga `'confirmed'`, `'expired'` qo‘shadi (`::text` solishtirish bilan Supabase runner tranzaksiyasida xatosiz ishlaydi).
  - `chk_users_admin_requires_auth_uid` (`NOT VALID`) cheklovi — `auth_user_id` siz yangi admin yaratishni bloklaydi.
  - `public.idempotency_keys` jadvali (`anon`/`authenticated` dan to‘liq yopiq).
  - `orders` lifecycle trigger, `students` normalized unique ID + verified ID lock trigger/RLS, `couriers`/`restaurants` privileged column triggers.
  - `public.orders` ni `supabase_realtime` dan himoyaviy olib tashlash + dead `004` insert siyosatlarini o‘chirish + `public.complaints` RLS qattiqlashtirish.
  - Ichki `BEGIN;`/`COMMIT;` olib tashlangan — Supabase migration runner tranzaksiyasida xatosiz ishlaydi.
- **Pre-check:** Duplikat normalized Student ID va orphan FK tekshiruvlari (0 qator qaytarishi shart).
- **Post-check:**
  - Barcha 17 ta jadvalda `rls_enabled = true`.
  - `supabase_realtime` da `orders` yo‘q.
  - `chk_users_admin_requires_auth_uid` mavjud.
  - `anon` va `authenticated` `idempotency_keys` ga kira olmaydi.
- **Recovery:** Muammo chiqsa pre-migration `pg_dump` dan tiklang yoki ilova deploy’ini oldingi commit’ga qaytaring. `006_p1_production_architecture_rollback.sql` faqat favqulodda holatda va P0 `delivery_pin`/`complaints`/`audit_logs` himoyalarini saqlagan holda ishlatiladi.

---

## Restore Verification (Staging’da tekshirish)
Backup’ning haqiqatan ishlashini tasdiqlash uchun:
```bash
pg_restore --list backup_pre_migration.dump | head -n 40
```
Va zarur bo‘lsa alohida test/staging bazaga tiklab, jadval qatorlari sonini solishtiring.
