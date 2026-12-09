-- ============================================================
-- Migration: 20261206000000_wave2_security_and_atomicity.sql
-- Wave 2 Security & Financial Integrity Hardening:
--   1. UNIQUE partial index on payment_transactions(gateway, gateway_payment_id)
--      to prevent duplicate payment fulfillment at the database layer.
--   2. Atomic RPC public.fulfill_payment_pack(...) with FOR UPDATE locking across
--      payment_transactions, profiles, and cloud_credit_grants.
--   3. Atomic RPC public.create_conversation_if_within_quota(...) with FOR UPDATE
--      locking on profiles to enforce saved-chart cloud quota under concurrency.
--   4. RLS hardening mirroring 20261202035335 onto chart_style_presets &
--      user_templates, extending trg_prevent_profile_privilege_escalation to
--      BEFORE INSERT OR UPDATE, and optimizing payment table RLS with (select ...).
-- ============================================================

-- 1. Enforce payment gateway idempotency at the database constraint layer
CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_transactions_gateway_payment_id_unique
  ON public.payment_transactions (gateway, gateway_payment_id)
  WHERE gateway_payment_id IS NOT NULL;

-- 2. Atomic one-time Credit Pack fulfillment RPC
CREATE OR REPLACE FUNCTION public.fulfill_payment_pack(
  p_user_id UUID,
  p_pack_id TEXT,
  p_gateway TEXT DEFAULT 'dodo',
  p_country_code TEXT DEFAULT 'GLOBAL',
  p_currency TEXT DEFAULT 'USD',
  p_order_id TEXT DEFAULT NULL,
  p_payment_id TEXT DEFAULT NULL,
  p_transaction_id UUID DEFAULT NULL,
  p_ai_credits INTEGER DEFAULT 0,
  p_cloud_credits INTEGER DEFAULT 0,
  p_bonus_cloud_credits INTEGER DEFAULT 5,
  p_validity_months INTEGER DEFAULT 2,
  p_badge TEXT DEFAULT 'lite'
)
RETURNS TABLE (
  success BOOLEAN,
  already_fulfilled BOOLEAN,
  out_purchased_ai_credits INTEGER,
  out_permanent_cloud_credits INTEGER,
  out_cloud_charts_limit INTEGER,
  out_first_ai_bonus_claimed BOOLEAN,
  out_subscription_tier TEXT,
  out_ai_credits_added INTEGER,
  out_permanent_cloud_bonus_added INTEGER,
  out_temporary_cloud_credits_added INTEGER,
  out_expires_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_free_cloud_base CONSTANT INTEGER := 5;
  v_curr_purchased_ai INTEGER;
  v_curr_perm_cloud INTEGER;
  v_bonus_claimed BOOLEAN;
  v_curr_tier TEXT;
  v_claimed_tx_id UUID;
  v_existing_tx_count INTEGER := 0;
  v_ai_added INTEGER := 0;
  v_perm_bonus_added INTEGER := 0;
  v_temp_cloud_added INTEGER := 0;
  v_expires_at TIMESTAMPTZ := NULL;
  v_active_bonus_cloud INTEGER := 0;
  v_effective_cloud_limit INTEGER;
  v_next_tier TEXT;
BEGIN
  IF p_user_id IS NULL THEN
    RETURN QUERY SELECT false, false, 0, 5, 5, false, 'free'::TEXT, 0, 0, 0, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  -- Lock profile row to serialize concurrent fulfillment & credit mutations for the same user
  SELECT
    GREATEST(0, COALESCE(purchased_ai_credits, 0)),
    GREATEST(v_free_cloud_base, COALESCE(permanent_cloud_credits, v_free_cloud_base)),
    COALESCE(first_ai_bonus_claimed, false),
    COALESCE(subscription_tier, 'free')
  INTO v_curr_purchased_ai, v_curr_perm_cloud, v_bonus_claimed, v_curr_tier
  FROM public.profiles
  WHERE id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, false, 0, 5, 5, false, 'free'::TEXT, 0, 0, 0, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  -- Guard against duplicate gateway_payment_id even across separate transaction rows
  IF p_payment_id IS NOT NULL AND p_gateway IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM public.payment_transactions
      WHERE gateway = p_gateway
        AND gateway_payment_id = p_payment_id
        AND fulfilled = true
    ) THEN
      SELECT
        v_curr_perm_cloud + COALESCE(SUM(credits_amount), 0)::INTEGER
      INTO v_effective_cloud_limit
      FROM public.cloud_credit_grants
      WHERE user_id = p_user_id AND expires_at > NOW();

      RETURN QUERY SELECT
        true, true, v_curr_purchased_ai, v_curr_perm_cloud,
        COALESCE(v_effective_cloud_limit, v_curr_perm_cloud),
        v_bonus_claimed, v_curr_tier, 0, 0, 0, NULL::TIMESTAMPTZ;
      RETURN;
    END IF;
  END IF;

  -- Claim matching payment_transactions row atomically inside this transaction
  IF p_transaction_id IS NOT NULL THEN
    UPDATE public.payment_transactions
    SET fulfilled = true,
        status = 'completed',
        updated_at = NOW()
    WHERE id = p_transaction_id
      AND user_id = p_user_id
      AND COALESCE(fulfilled, false) = false
    RETURNING id INTO v_claimed_tx_id;
  ELSIF p_order_id IS NOT NULL THEN
    UPDATE public.payment_transactions
    SET fulfilled = true,
        status = 'completed',
        updated_at = NOW()
    WHERE gateway_order_id = p_order_id
      AND user_id = p_user_id
      AND COALESCE(fulfilled, false) = false
    RETURNING id INTO v_claimed_tx_id;
  ELSIF p_payment_id IS NOT NULL THEN
    UPDATE public.payment_transactions
    SET fulfilled = true,
        status = 'completed',
        updated_at = NOW()
    WHERE gateway_payment_id = p_payment_id
      AND user_id = p_user_id
      AND COALESCE(fulfilled, false) = false
    RETURNING id INTO v_claimed_tx_id;
  END IF;

  IF v_claimed_tx_id IS NULL AND (p_transaction_id IS NOT NULL OR p_order_id IS NOT NULL OR p_payment_id IS NOT NULL) THEN
    SELECT COUNT(*)::INTEGER INTO v_existing_tx_count
    FROM public.payment_transactions
    WHERE user_id = p_user_id
      AND (
        (p_transaction_id IS NOT NULL AND id = p_transaction_id)
        OR (p_transaction_id IS NULL AND p_order_id IS NOT NULL AND gateway_order_id = p_order_id)
        OR (p_transaction_id IS NULL AND p_order_id IS NULL AND p_payment_id IS NOT NULL AND gateway_payment_id = p_payment_id)
      );

    IF v_existing_tx_count > 0 THEN
      SELECT
        v_curr_perm_cloud + COALESCE(SUM(credits_amount), 0)::INTEGER
      INTO v_effective_cloud_limit
      FROM public.cloud_credit_grants
      WHERE user_id = p_user_id AND expires_at > NOW();

      RETURN QUERY SELECT
        true, true, v_curr_purchased_ai, v_curr_perm_cloud,
        COALESCE(v_effective_cloud_limit, v_curr_perm_cloud),
        v_bonus_claimed, v_curr_tier, 0, 0, 0, NULL::TIMESTAMPTZ;
      RETURN;
    END IF;
  END IF;

  IF COALESCE(p_ai_credits, 0) > 0 THEN
    v_ai_added := GREATEST(0, p_ai_credits);
    v_curr_purchased_ai := v_curr_purchased_ai + v_ai_added;

    IF NOT v_bonus_claimed AND COALESCE(p_bonus_cloud_credits, 0) > 0 THEN
      v_perm_bonus_added := GREATEST(0, p_bonus_cloud_credits);
      v_curr_perm_cloud := v_free_cloud_base + v_perm_bonus_added;
      v_bonus_claimed := true;
    END IF;
  ELSIF COALESCE(p_cloud_credits, 0) > 0 AND p_pack_id IN ('cloud_lite', 'cloud_pro') THEN
    v_temp_cloud_added := GREATEST(0, p_cloud_credits);
    v_expires_at := NOW() + make_interval(months => GREATEST(1, COALESCE(p_validity_months, 2)));

    INSERT INTO public.cloud_credit_grants (
      user_id, pack_id, credits_amount, purchased_at, expires_at, transaction_id
    ) VALUES (
      p_user_id, p_pack_id, v_temp_cloud_added, NOW(), v_expires_at, v_claimed_tx_id
    );
  END IF;

  SELECT COALESCE(SUM(credits_amount), 0)::INTEGER
  INTO v_active_bonus_cloud
  FROM public.cloud_credit_grants
  WHERE user_id = p_user_id AND expires_at > NOW();

  v_effective_cloud_limit := v_curr_perm_cloud + COALESCE(v_active_bonus_cloud, 0);
  v_next_tier := CASE
    WHEN v_curr_tier = 'pro' OR p_badge = 'pro' THEN 'pro'
    ELSE 'lite'
  END;

  UPDATE public.profiles
  SET purchased_ai_credits = v_curr_purchased_ai,
      permanent_cloud_credits = v_curr_perm_cloud,
      first_ai_bonus_claimed = v_bonus_claimed,
      cloud_charts_limit = v_effective_cloud_limit,
      subscription_tier = v_next_tier,
      payment_gateway = COALESCE(p_gateway, payment_gateway),
      country_code = COALESCE(p_country_code, country_code),
      billing_currency = COALESCE(p_currency, billing_currency),
      subscription_status = 'active',
      updated_at = NOW()
  WHERE id = p_user_id;

  RETURN QUERY SELECT
    true,
    false,
    v_curr_purchased_ai,
    v_curr_perm_cloud,
    v_effective_cloud_limit,
    v_bonus_claimed,
    v_next_tier,
    v_ai_added,
    v_perm_bonus_added,
    v_temp_cloud_added,
    v_expires_at;
END;
$$;

-- 3. Atomic conversation creation enforcing saved-chart cloud quota under concurrency
CREATE OR REPLACE FUNCTION public.create_conversation_if_within_quota(
  p_user_id UUID,
  p_title TEXT,
  p_description TEXT DEFAULT NULL
)
RETURNS TABLE (
  allowed BOOLEAN,
  saved_charts_count INTEGER,
  cloud_charts_limit INTEGER,
  conversation_id UUID,
  conversation_user_id UUID,
  conversation_title TEXT,
  conversation_description TEXT,
  conversation_is_active BOOLEAN,
  conversation_created_at TIMESTAMPTZ,
  conversation_updated_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_free_cloud_base CONSTANT INTEGER := 5;
  v_perm_cloud INTEGER;
  v_active_bonus_cloud INTEGER := 0;
  v_effective_limit INTEGER;
  v_saved_count INTEGER := 0;
  v_new_conv public.conversations%ROWTYPE;
BEGIN
  IF p_user_id IS NULL THEN
    RETURN QUERY SELECT false, 0, 5, NULL::UUID, NULL::UUID, NULL::TEXT, NULL::TEXT, false, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  -- Lock user's profile row to serialize concurrent conversation creation
  SELECT GREATEST(v_free_cloud_base, COALESCE(permanent_cloud_credits, v_free_cloud_base))
  INTO v_perm_cloud
  FROM public.profiles
  WHERE id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 0, 5, NULL::UUID, NULL::UUID, NULL::TEXT, NULL::TEXT, false, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  SELECT COALESCE(SUM(credits_amount), 0)::INTEGER
  INTO v_active_bonus_cloud
  FROM public.cloud_credit_grants
  WHERE user_id = p_user_id AND expires_at > NOW();

  v_effective_limit := v_perm_cloud + COALESCE(v_active_bonus_cloud, 0);

  SELECT COUNT(*)::INTEGER
  INTO v_saved_count
  FROM public.conversations
  WHERE user_id = p_user_id AND is_active = true;

  IF v_saved_count >= v_effective_limit THEN
    RETURN QUERY SELECT
      false, v_saved_count, v_effective_limit,
      NULL::UUID, NULL::UUID, NULL::TEXT, NULL::TEXT, false, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  INSERT INTO public.conversations (user_id, title, description, is_active)
  VALUES (p_user_id, p_title, p_description, true)
  RETURNING * INTO v_new_conv;

  INSERT INTO public.chat_messages (conversation_id, role, content, action, message_order)
  VALUES (
    v_new_conv.id,
    'assistant',
    'Hi! Describe the chart you want to create, or ask me to modify an existing chart.',
    NULL,
    1
  );

  RETURN QUERY SELECT
    true,
    v_saved_count + 1,
    v_effective_limit,
    v_new_conv.id,
    v_new_conv.user_id,
    v_new_conv.title,
    v_new_conv.description,
    v_new_conv.is_active,
    v_new_conv.created_at,
    v_new_conv.updated_at;
END;
$$;

-- Restrict new SECURITY DEFINER RPCs exclusively to service_role
REVOKE EXECUTE ON FUNCTION public.fulfill_payment_pack(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, UUID, INTEGER, INTEGER, INTEGER, INTEGER, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fulfill_payment_pack(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, UUID, INTEGER, INTEGER, INTEGER, INTEGER, TEXT) TO service_role;

REVOKE EXECUTE ON FUNCTION public.create_conversation_if_within_quota(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_conversation_if_within_quota(UUID, TEXT, TEXT) TO service_role;

-- 4. Upgrade profile privilege escalation trigger to cover BEFORE INSERT as well as UPDATE
CREATE OR REPLACE FUNCTION public.prevent_profile_privilege_escalation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- Allow service_role / postgres superuser / backend admin operations
  IF current_setting('request.jwt.claim.role', true) IS DISTINCT FROM 'authenticated'
     AND current_user IN ('postgres', 'service_role', 'supabase_admin') THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.is_admin := false;
    NEW.subscription_tier := 'free';
    NEW.subscription_status := 'active';
    NEW.ai_credits_used := 0;
    NEW.ai_credits_limit := 10;
    NEW.purchased_ai_credits := 0;
    NEW.permanent_cloud_credits := 5;
    NEW.cloud_charts_limit := 5;
    NEW.first_ai_bonus_claimed := false;
    NEW.credits_reset_at := NOW() + INTERVAL '30 days';
    RETURN NEW;
  END IF;

  -- Preserve privileged and billing columns for standard authenticated users on UPDATE
  NEW.is_admin := OLD.is_admin;
  NEW.subscription_tier := OLD.subscription_tier;
  NEW.subscription_status := OLD.subscription_status;
  NEW.ai_credits_used := OLD.ai_credits_used;
  NEW.ai_credits_limit := OLD.ai_credits_limit;
  NEW.purchased_ai_credits := OLD.purchased_ai_credits;
  NEW.permanent_cloud_credits := OLD.permanent_cloud_credits;
  NEW.cloud_charts_limit := OLD.cloud_charts_limit;
  NEW.first_ai_bonus_claimed := OLD.first_ai_bonus_claimed;
  NEW.credits_reset_at := OLD.credits_reset_at;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_profile_privilege_escalation ON public.profiles;
CREATE TRIGGER trg_prevent_profile_privilege_escalation
  BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_profile_privilege_escalation();

REVOKE EXECUTE ON FUNCTION public.prevent_profile_privilege_escalation() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prevent_profile_privilege_escalation() TO service_role;

-- 5. Mirror format_blueprints RLS hardening onto chart_style_presets & user_templates
DROP POLICY IF EXISTS "insert_own_presets" ON public.chart_style_presets;
DROP POLICY IF EXISTS "update_own_presets" ON public.chart_style_presets;
DROP POLICY IF EXISTS "delete_own_presets" ON public.chart_style_presets;

CREATE POLICY "insert_own_presets" ON public.chart_style_presets
  FOR INSERT TO authenticated
  WITH CHECK (
    (select auth.uid()) = user_id
    AND COALESCE(is_official, false) = false
    AND COALESCE(is_public, false) = false
  );

CREATE POLICY "update_own_presets" ON public.chart_style_presets
  FOR UPDATE TO authenticated
  USING (
    (select auth.uid()) = user_id
    AND COALESCE(is_official, false) = false
  )
  WITH CHECK (
    (select auth.uid()) = user_id
    AND COALESCE(is_official, false) = false
    AND COALESCE(is_public, false) = false
  );

CREATE POLICY "delete_own_presets" ON public.chart_style_presets
  FOR DELETE TO authenticated
  USING (
    (select auth.uid()) = user_id
    AND COALESCE(is_official, false) = false
  );

DROP POLICY IF EXISTS "Users can insert own templates" ON public.user_templates;
DROP POLICY IF EXISTS "Users can update own templates" ON public.user_templates;
DROP POLICY IF EXISTS "Users can delete own templates" ON public.user_templates;

CREATE POLICY "Users can insert own templates" ON public.user_templates
  FOR INSERT TO authenticated
  WITH CHECK (
    (select auth.uid()) = user_id
    AND COALESCE(is_official, false) = false
    AND COALESCE(is_public, false) = false
  );

CREATE POLICY "Users can update own templates" ON public.user_templates
  FOR UPDATE TO authenticated
  USING (
    (select auth.uid()) = user_id
    AND COALESCE(is_official, false) = false
  )
  WITH CHECK (
    (select auth.uid()) = user_id
    AND COALESCE(is_official, false) = false
    AND COALESCE(is_public, false) = false
  );

CREATE POLICY "Users can delete own templates" ON public.user_templates
  FOR DELETE TO authenticated
  USING (
    (select auth.uid()) = user_id
    AND COALESCE(is_official, false) = false
  );

-- 6. Optimize payment RLS policies with initPlan caching & tight role scoping
DROP POLICY IF EXISTS "Users can view own transactions" ON public.payment_transactions;
DROP POLICY IF EXISTS "Service role can manage all transactions" ON public.payment_transactions;

CREATE POLICY "Users can view own transactions"
  ON public.payment_transactions
  FOR SELECT TO authenticated
  USING ((select auth.uid()) = user_id);

CREATE POLICY "Service role can manage all transactions"
  ON public.payment_transactions
  FOR ALL TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Users can view own cloud credit grants" ON public.cloud_credit_grants;
DROP POLICY IF EXISTS "Service role can manage all cloud credit grants" ON public.cloud_credit_grants;

CREATE POLICY "Users can view own cloud credit grants"
  ON public.cloud_credit_grants
  FOR SELECT TO authenticated
  USING ((select auth.uid()) = user_id);

CREATE POLICY "Service role can manage all cloud credit grants"
  ON public.cloud_credit_grants
  FOR ALL TO service_role
  USING (true)
  WITH CHECK (true);
