-- ============================================================
-- Security Hardening: Restrict public.format_blueprints write RLS policies
-- Applied to Supabase project gucycejpglknqvdnysao (version 20261202035335)
--
-- 1. Scopes INSERT, UPDATE, and DELETE policies to `authenticated` (not `public`).
-- 2. Prevents authenticated users from self-publishing global/official blueprints
--    via direct PostgREST INSERT or UPDATE (`is_official = true` or `is_public = true`).
--    Official/public formats remain exclusively managed via service_role admin routes.
-- 3. Prevents authenticated users from mutating or deleting official blueprints even
--    if `user_id` matches.
-- 4. Preserves `(select auth.uid())` initPlan caching for per-query RLS performance.
-- ============================================================

ALTER POLICY "Users can create own formats" ON public.format_blueprints
  TO authenticated
  WITH CHECK (
    (select auth.uid()) = user_id
    AND COALESCE(is_official, false) = false
    AND COALESCE(is_public, false) = false
  );

ALTER POLICY "Users can update own formats" ON public.format_blueprints
  TO authenticated
  USING (
    (select auth.uid()) = user_id
    AND COALESCE(is_official, false) = false
  )
  WITH CHECK (
    (select auth.uid()) = user_id
    AND COALESCE(is_official, false) = false
    AND COALESCE(is_public, false) = false
  );

ALTER POLICY "Users can delete own formats" ON public.format_blueprints
  TO authenticated
  USING (
    (select auth.uid()) = user_id
    AND COALESCE(is_official, false) = false
  );
