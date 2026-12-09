import { supabaseUserClient, supabaseAdminClient, getSupabaseAuthUrls } from '../supabase/client.js'
import { signInSchema, signUpSchema, sendOtpSchema, verifyOtpSchema, emailSchema, passwordSchema } from '../utils/validators.js'
import googleOAuthService from '../services/googleOAuthService.js'
import githubOAuthService from '../services/githubOAuthService.js'
import secureSessionStore from '../services/sessionStore.js'
import { getUserSubscription, setSubscriptionTier } from '../services/subscriptionService.js'
import { invalidateCachedUser, isJwtFormat, setCachedUser } from '../middleware/authMiddleware.js'
import crypto from 'crypto'

const isProd = process.env.NODE_ENV === 'production'

function setSessionCookies(res, session) {
  if (!session) return
  const cookieOptions = {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? 'none' : 'lax',
    path: '/',
  }
  // Use 15-day cookie lifetime matching session validity so the browser does not prematurely
  // delete the cookie after 1 hour. JWT token validation inside middleware still respects cryptographic exp.
  const sessionLifetimeMs = 15 * 24 * 60 * 60 * 1000
  res.cookie('access_token', session.access_token, { ...cookieOptions, maxAge: sessionLifetimeMs })
  if (session.refresh_token) {
    res.cookie('refresh_token', session.refresh_token, { ...cookieOptions, maxAge: 30 * 24 * 60 * 60 * 1000 })
  }
}

function clearSessionCookies(res) {
  // Attributes must mirror setSessionCookies. A deletion sent without `secure` / `sameSite: 'none'`
  // is treated as SameSite=Lax, which browsers ignore on cross-site API responses - leaving the user
  // "signed out" in the UI but still holding a live cookie.
  const clearOptions = {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? 'none' : 'lax',
    path: '/',
  }
  res.clearCookie('access_token', clearOptions)
  res.clearCookie('refresh_token', clearOptions)
}

// Ensure Supabase GoTrue user objects expose top-level full_name, avatar_url, and provider
// consistently with OAuth session users across all frontend components and payment checkout.
function normalizeUserProfileFields(user) {
  if (!user) return user
  return {
    ...user,
    full_name: user.full_name || user.user_metadata?.full_name || user.user_metadata?.name || null,
    avatar_url: user.avatar_url || user.user_metadata?.avatar_url || null,
    provider: user.provider || user.app_metadata?.provider || 'email',
  }
}

const SUBSCRIPTION_CACHE_KEY_PATTERN = /^(subscription|ai_credits|chart_credits|wallet|credits|billing|current_period|cancel_at|dodo_|purchased_|tier|plan|has_active|is_subscribed)/i

// Strip mutable subscription/credit fields before caching auth identity so /auth/me always reads live billing state
function extractCacheableIdentity(user) {
  if (!user || typeof user !== 'object') return user
  const identity = {}
  for (const [key, value] of Object.entries(user)) {
    if (!SUBSCRIPTION_CACHE_KEY_PATTERN.test(key)) {
      identity[key] = value
    }
  }
  return identity
}

function resolveAuthRedirect(req, pathname) {
  const frontendBase = (process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/+$/, '')
  if (!req.body?.redirectTo) return { url: `${frontendBase}${pathname}` }

  const allowedOrigins = new Set(
    [process.env.ECHARTS_FRONTEND_URL, process.env.FRONTEND_URL, process.env.NODE_ENV === 'development' ? 'http://localhost:3002' : null]
      .filter(Boolean)
      .map((value) => {
        try { return new URL(value).origin } catch { return null }
      })
      .filter(Boolean)
  )

  let requested
  try { requested = new URL(req.body.redirectTo) } catch { return { error: 'Invalid authentication callback URL' } }
  if (
    requested.pathname !== pathname ||
    requested.search ||
    requested.hash ||
    requested.username ||
    requested.password ||
    !allowedOrigins.has(requested.origin)
  ) {
    return { error: 'Authentication callback URL is not an approved app origin' }
  }
  return { url: requested.toString() }
}

function oauthCookieOptions() {
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? 'none' : 'lax',
    path: '/',
    maxAge: 10 * 60 * 1000,
  }
}

function setOAuthAppCookie(req, res) {
  const app = req.query?.app === 'echarts' ? 'echarts' : 'original'
  res.cookie('oauth_app', app, oauthCookieOptions())
  return app
}

function clearOAuthCookies(res) {
  const options = oauthCookieOptions()
  delete options.maxAge
  res.clearCookie('oauth_state', options)
  res.clearCookie('oauth_app', options)
}

function getOAuthFrontendBase(req) {
  const isEchartsApp = req.cookies?.oauth_app === 'echarts'
  const frontendBase = isEchartsApp
    ? (process.env.ECHARTS_FRONTEND_URL || (process.env.NODE_ENV === 'development' ? 'http://localhost:3002' : process.env.FRONTEND_URL) || 'http://localhost:3002')
    : (process.env.FRONTEND_URL || 'http://localhost:3000')
  return frontendBase.replace(/\/+$/, '')
}

function oauthErrorUrl(req, frontendBase, message) {
  const error = encodeURIComponent(message)
  return req.cookies?.oauth_app === 'echarts'
    ? `${frontendBase}/?auth=signin&error=${error}`
    : `${frontendBase}/signin?error=${error}`
}

// Sign up with email/password
export async function signUp(req, res) {
  try {
    const { email, password, fullName } = signUpSchema.parse(req.body)
    const normalizedEmail = email.toLowerCase().trim()
    const callback = resolveAuthRedirect(req, '/auth/confirm')
    if (callback.error) return res.status(400).json({ error: callback.error })

    const { data, error } = await supabaseUserClient.auth.signUp({
      email: normalizedEmail,
      password,
      options: {
        data: { full_name: fullName },
        emailRedirectTo: callback.url,
      }
    })

    if (error) {
      return res.status(400).json({ error: error.message })
    }

    // When email confirmation is enabled, Supabase returns 200 with identities: []
    // for already-registered emails instead of an error.
    const isExistingUser = Boolean(
      data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0
    )

    if (isExistingUser) {
      return res.status(409).json({
        error: 'An account with this email already exists. Try signing in instead.',
        code: 'EMAIL_ALREADY_REGISTERED',
        wasNewUser: false,
        requiresEmailConfirmation: false,
      })
    }

    if (data.session) {
      setSessionCookies(res, data.session)
    }

    res.status(201).json({
      message: data.session
        ? 'User signed up successfully.'
        : 'User created successfully. Please check your email for verification.',
      user: normalizeUserProfileFields(data.user),
      wasNewUser: true,
      requiresEmailConfirmation: !data.session
    })
  } catch (error) {
    if (error?.name === 'ZodError') {
      return res.status(400).json({ error: error.errors?.[0]?.message || 'Invalid input data' })
    }
    console.error('Sign up error:', error)
    res.status(400).json({ error: 'Invalid input data' })
  }
}

// Sign in with email/password
export async function signIn(req, res) {
  try {
    const { email, password } = signInSchema.parse(req.body)
    const adminOnly = req.body?.adminOnly === true
    const normalizedEmail = email.toLowerCase().trim()

    // Per-account rate limiting / lockout check
    if (!secureSessionStore.checkRateLimit(`login:${normalizedEmail}`)) {
      return res.status(429).json({
        error: 'Too many failed login attempts for this account. Please wait 15 minutes before trying again.'
      })
    }

    const { data, error } = await supabaseUserClient.auth.signInWithPassword({
      email: normalizedEmail,
      password
    })

    if (error) {
      const msg = String(error.message || '')
      if (msg.toLowerCase().includes('email not confirmed')) {
        return res.status(403).json({
          error: 'Email not confirmed. Please verify your email address before signing in.',
          code: 'EMAIL_NOT_CONFIRMED',
        })
      }
      secureSessionStore.recordFailedAttempt(`login:${normalizedEmail}`)
      return res.status(401).json({ error: msg })
    }

    // Reset rate limit counter on successful login
    secureSessionStore.resetRateLimit(`login:${normalizedEmail}`)

    let user = normalizeUserProfileFields(data.user)

    // Look up admin status and subscription details (single query via getUserSubscription)
    try {
      const sub = await getUserSubscription(user.id)
      if (sub) {
        user = { ...user, ...sub }
      } else {
        user = { ...user, is_admin: false }
      }
    } catch (profileError) {
      console.warn('Failed to fetch admin/subscription status for user:', user.id, profileError?.message)
      user = { ...user, is_admin: false }
    }

    // Enforce adminOnly gate BEFORE issuing session cookies so non-admins cannot leave live cookies behind
    if (adminOnly && !user.is_admin) {
      if (data.session?.access_token) {
        supabaseAdminClient.auth.admin.signOut(data.session.access_token).catch(() => {})
      }
      clearSessionCookies(res)
      return res.status(403).json({
        error: 'This account does not have admin privileges.',
        code: 'ADMIN_REQUIRED',
      })
    }

    setSessionCookies(res, data.session)
    if (data.session?.access_token) {
      setCachedUser(data.session.access_token, extractCacheableIdentity(user))
    }
    res.json({
      message: 'Signed in successfully',
      user: user
    })
  } catch (error) {
    if (error?.name === 'ZodError') {
      return res.status(400).json({ error: error.errors?.[0]?.message || 'Invalid input data' })
    }
    console.error('Sign in error:', error)
    res.status(400).json({ error: 'Invalid input data' })
  }
}

// Send passwordless verification code (OTP) + magic link
export async function sendOtp(req, res) {
  const startedAt = Date.now()
  try {
    const { email, mode, fullName } = sendOtpSchema.parse(req.body)
    const normalizedEmail = email.toLowerCase().trim()
    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000'

    if (!secureSessionStore.checkRateLimit(`otp_send:${normalizedEmail}`)) {
      return res.status(429).json({
        error: 'Too many code requests for this email. Please wait 15 minutes before trying again.'
      })
    }

    const preCheckStart = Date.now()
    if (mode === 'signup') {
      if (!fullName) {
        return res.status(400).json({ error: 'Full name is required' })
      }
      const { data: existingProfile } = await supabaseAdminClient
        .from('profiles')
        .select('id')
        .eq('email', normalizedEmail)
        .maybeSingle()

      if (existingProfile) {
        const { data: authData } = await supabaseAdminClient.auth.admin.getUserById(existingProfile.id)
        if (authData?.user?.email_confirmed_at) {
          return res.status(409).json({
            error: 'An account with this email already exists. Please sign in instead.',
            code: 'EMAIL_ALREADY_REGISTERED',
          })
        }

        // Unconfirmed user re-signing up: update their pending name and let signInWithOtp send a fresh code
        await Promise.allSettled([
          supabaseAdminClient.auth.admin.updateUserById(existingProfile.id, {
            user_metadata: { ...(authData?.user?.user_metadata || {}), full_name: fullName },
          }),
          supabaseAdminClient
            .from('profiles')
            .update({ full_name: fullName })
            .eq('id', existingProfile.id),
        ])
      }
    }
    const preCheckMs = Date.now() - preCheckStart

    secureSessionStore.recordFailedAttempt(`otp_send:${normalizedEmail}`)

    const otpStart = Date.now()
    const { error } = await supabaseUserClient.auth.signInWithOtp({
      email: normalizedEmail,
      options: {
        shouldCreateUser: mode === 'signup',
        data: mode === 'signup' && fullName ? { full_name: fullName } : undefined,
        emailRedirectTo: `${frontendUrl}/auth/confirm`,
      }
    })
    const supabaseOtpMs = Date.now() - otpStart
    const totalMs = Date.now() - startedAt
    console.log(`[Auth][sendOtp] mode=${mode} status=${error ? 'error' : 'ok'} preCheckMs=${preCheckMs} supabaseOtpMs=${supabaseOtpMs} totalMs=${totalMs}`)

    if (error) {
      const msg = String(error.message || '')
      if (mode === 'signin' && (msg.toLowerCase().includes('signups not allowed') || msg.toLowerCase().includes('user not found'))) {
        return res.status(404).json({
          error: 'No account found with this email. Please sign up first.',
          code: 'USER_NOT_FOUND',
        })
      }
      return res.status(400).json({ error: msg })
    }

    res.json({
      success: true,
      message: 'Verification code sent to your email.'
    })
  } catch (error) {
    if (error?.name === 'ZodError') {
      return res.status(400).json({ error: error.errors?.[0]?.message || 'Invalid input data' })
    }
    console.error('Send OTP error:', error)
    res.status(500).json({ error: 'Failed to send verification code' })
  }
}

// Verify 6-digit email OTP and issue httpOnly session cookies
export async function verifyOtp(req, res) {
  try {
    const { email, token } = verifyOtpSchema.parse(req.body)
    const normalizedEmail = email.toLowerCase().trim()

    if (!secureSessionStore.checkRateLimit(`otp_verify:${normalizedEmail}`)) {
      return res.status(429).json({
        error: 'Too many failed verification attempts. Please wait 15 minutes before trying again.'
      })
    }

    let { data, error } = await supabaseUserClient.auth.verifyOtp({
      email: normalizedEmail,
      token,
      type: 'email'
    })

    // Fallback for first-time unconfirmed signup tokens in GoTrue
    if (error || !data?.session) {
      const signupVerify = await supabaseUserClient.auth.verifyOtp({
        email: normalizedEmail,
        token,
        type: 'signup'
      })
      if (!signupVerify.error && signupVerify.data?.session) {
        data = signupVerify.data
        error = null
      }
    }

    if (error || !data?.session || !data?.user) {
      secureSessionStore.recordFailedAttempt(`otp_verify:${normalizedEmail}`)
      return res.status(401).json({
        error: 'Invalid or expired verification code. Please try again.'
      })
    }

    secureSessionStore.resetRateLimit(`otp_verify:${normalizedEmail}`)
    secureSessionStore.resetRateLimit(`otp_send:${normalizedEmail}`)

    let user = normalizeUserProfileFields(data.user)
    try {
      const sub = await getUserSubscription(user.id)
      user = sub ? { ...user, ...sub } : { ...user, is_admin: false }
    } catch (profileError) {
      console.warn('Failed to fetch admin/subscription status for user:', user.id, profileError?.message)
      user = { ...user, is_admin: false }
    }

    setSessionCookies(res, data.session)
    if (data.session?.access_token) {
      setCachedUser(data.session.access_token, extractCacheableIdentity(user))
    }
    res.json({
      success: true,
      message: 'Verified successfully',
      user
    })
  } catch (error) {
    if (error?.name === 'ZodError') {
      return res.status(400).json({ error: error.errors?.[0]?.message || 'Invalid verification code' })
    }
    console.error('Verify OTP error:', error)
    res.status(500).json({ error: 'Verification failed' })
  }
}

// Get current user (req.user is guaranteed by requireAuthEnhanced middleware)
export async function me(req, res) {
  try {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' })
    }

    let user = normalizeUserProfileFields(req.user)
    const userId = user.user_id || user.id
    if (userId) {
      try {
        const sub = await getUserSubscription(userId)
        if (sub) {
          user = { ...user, ...sub }
        }
      } catch (subErr) {
        console.warn('Error fetching subscription for user:', userId, subErr?.message)
      }
    }

    res.json({ user })
  } catch (error) {
    console.error('Me endpoint error:', error)
    res.status(500).json({ error: 'Internal server error' })
  }
}

// Upgrade user subscription to Pro
// In production, direct upgrade is strictly disabled for non-admins to prevent payment bypass.
// Upgrades must occur via verified webhook fulfillment after checkout.
export async function upgradeSubscription(req, res) {
  try {
    const userId = req.user?.user_id || req.user?.id
    if (!userId) {
      return res.status(401).json({ error: 'Authentication required' })
    }

    if (isProd && !req.user?.is_admin) {
      return res.status(403).json({
        error: 'Direct subscription upgrade is disabled. Please upgrade via the checkout page.'
      })
    }

    const packOrTier = req.body?.packId || req.body?.tier || 'ai_pro'
    const updatedSub = await setSubscriptionTier(userId, packOrTier)
    res.json({ success: true, message: 'Credit pack applied successfully', subscription: updatedSub })
  } catch (error) {
    console.error('Upgrade subscription error:', error)
    res.status(500).json({ error: error.message || 'Failed to upgrade subscription' })
  }
}

// Downgrade user subscription to Free
export async function downgradeSubscription(req, res) {
  try {
    const userId = req.user?.user_id || req.user?.id
    if (!userId) {
      return res.status(401).json({ error: 'Authentication required' })
    }

    if (isProd && !req.user?.is_admin) {
      return res.status(403).json({
        error: 'Direct subscription reset is restricted to administrators.'
      })
    }

    const updatedSub = await setSubscriptionTier(userId, 'free')
    res.json({ success: true, message: 'Downgraded to Free', subscription: updatedSub })
  } catch (error) {
    console.error('Downgrade subscription error:', error)
    res.status(500).json({ error: error.message || 'Failed to downgrade subscription' })
  }
}

// Sign out
export async function signOut(req, res) {
  try {
    const accessToken = req.cookies.access_token || req.headers.authorization?.replace('Bearer ', '')

    if (accessToken) {
      // Invalidate in-memory auth cache immediately
      invalidateCachedUser(accessToken)

      // Revoke the DB-backed OAuth session and the Supabase session concurrently (they are
      // independent network calls, so awaiting them one after another just slowed logout down).
      // allSettled: a failure in either must never stop the cookies from being cleared below.
      await Promise.allSettled([
        secureSessionStore.deleteSession(accessToken),
        isJwtFormat(accessToken)
          ? supabaseAdminClient.auth.admin.signOut(accessToken)
          : Promise.resolve()
      ])
    }

    clearSessionCookies(res)
    res.json({ success: true, message: 'Signed out successfully' })
  } catch (error) {
    console.error('Sign out error:', error)
    clearSessionCookies(res)
    res.json({ success: true, message: 'Signed out successfully' })
  }
}

// Start Google OAuth flow
export async function googleStart(req, res) {
  try {
    const oauthApp = req.query?.app === 'echarts' ? 'echarts' : 'original'
    if (oauthApp === 'echarts' && process.env.NODE_ENV === 'production' && !process.env.ECHARTS_FRONTEND_URL) {
      return res.status(500).json({ error: 'ECHARTS_FRONTEND_URL must be configured before ECharts OAuth can start' })
    }
    setOAuthAppCookie(req, res)

    // Generate CSRF state token for security
    const state = crypto.randomBytes(32).toString('hex')

    // Store state in a short-lived httpOnly cookie for verification on callback
    res.cookie('oauth_state', state, {
      httpOnly: true,
      secure: isProd,
      sameSite: isProd ? 'none' : 'lax',
      path: '/',
      maxAge: 10 * 60 * 1000 // 10 minutes
    })

    const authUrl = await googleOAuthService.getAuthorizationUrl(state)
    res.json({ authUrl })
  } catch (error) {
    console.error('Google OAuth start error:', error)
    res.status(500).json({ error: 'Failed to start OAuth flow' })
  }
}

// Google OAuth callback
export async function googleCallback(req, res) {
  const frontendBase = getOAuthFrontendBase(req)
  try {
    const { code, state } = req.query

    if (!code) {
      const message = req.query?.error ? 'Google sign-in was cancelled or could not be completed.' : 'Google sign-in could not be completed.'
      const errorUrl = oauthErrorUrl(req, frontendBase, message)
      clearOAuthCookies(res)
      return res.redirect(errorUrl)
    }

    // Verify CSRF state token
    const storedState = req.cookies?.oauth_state
    if (!state || !storedState || state !== storedState) {
      console.warn('OAuth state mismatch - possible CSRF attack')
      await secureSessionStore.logSecurityEvent('suspicious_activity', req.ip, req.get('User-Agent'), {
        reason: 'OAuth state mismatch',
        provider: 'google'
      })
      const errorUrl = oauthErrorUrl(req, frontendBase, 'Authentication failed: invalid state')
      clearOAuthCookies(res)
      return res.redirect(errorUrl)
    }

    clearOAuthCookies(res)

    // Exchange code for tokens
    const tokens = await googleOAuthService.exchangeCodeForToken(code)

    // Get user info from Google via verified API call
    // (always uses the access_token validated by Google's servers)
    const userInfo = await googleOAuthService.getUserInfo(tokens.access_token)
    if (!userInfo?.email || userInfo.verified_email === false) {
      throw new Error('Google account email is missing or not verified')
    }

    // Generate our own secure opaque session token (decouples session lifetime from Google's 1-hour access token)
    const sessionToken = `oauth_${crypto.randomBytes(32).toString('hex')}`

    // Create or get user session
    const session = await secureSessionStore.createSession(
      sessionToken,
      userInfo,
      'google'
    )
    if (session?.user_id) {
      const expiresAtMs = session.expires_at ? new Date(session.expires_at).getTime() : null
      setCachedUser(
        sessionToken,
        {
          id: session.user_id,
          email: session.email,
          full_name: session.full_name,
          avatar_url: session.avatar_url,
          provider: 'google',
          is_admin: session.is_admin === true,
        },
        Number.isFinite(expiresAtMs) ? expiresAtMs : null
      )
    }

    // Set secure cookies and clear any stale Supabase refresh_token from prior email logins
    const cookieOptions = {
      httpOnly: true,
      secure: isProd,
      sameSite: isProd ? 'none' : 'lax',
      path: '/',
      maxAge: 15 * 24 * 60 * 60 * 1000 // 15 days
    }

    res.cookie('access_token', sessionToken, cookieOptions)
    res.clearCookie('refresh_token', {
      httpOnly: true,
      secure: isProd,
      sameSite: isProd ? 'none' : 'lax',
      path: '/',
    })

    // Redirect to frontend with success
    const redirectUrl = `${frontendBase}/auth/success?provider=google`
    res.redirect(redirectUrl)

  } catch (error) {
    console.error('Google OAuth callback error:', error)
    clearOAuthCookies(res)

    // Log security event (only critical failures)
    await secureSessionStore.logSecurityEvent('oauth_callback_failed', req.ip, req.get('User-Agent'), {
      provider: 'google',
      error: error.message
    })

    const errorUrl = oauthErrorUrl(req, frontendBase, 'OAuth authentication failed')
    res.redirect(errorUrl)
  }
}

// Start GitHub OAuth flow
export async function githubStart(req, res) {
  try {
    const oauthApp = req.query?.app === 'echarts' ? 'echarts' : 'original'
    if (oauthApp === 'echarts' && process.env.NODE_ENV === 'production' && !process.env.ECHARTS_FRONTEND_URL) {
      return res.status(500).json({ error: 'ECHARTS_FRONTEND_URL must be configured before ECharts OAuth can start' })
    }
    setOAuthAppCookie(req, res)

    const state = crypto.randomBytes(32).toString('hex')

    res.cookie('oauth_state', state, {
      httpOnly: true,
      secure: isProd,
      sameSite: isProd ? 'none' : 'lax',
      path: '/',
      maxAge: 10 * 60 * 1000
    })

    const authUrl = githubOAuthService.getAuthorizationUrl(state)
    res.json({ authUrl })
  } catch (error) {
    console.error('GitHub OAuth start error:', error)
    res.status(500).json({ error: 'Failed to start GitHub OAuth flow' })
  }
}

// GitHub OAuth callback
export async function githubCallback(req, res) {
  const frontendBase = getOAuthFrontendBase(req)
  try {
    const { code, state } = req.query

    if (!code) {
      const message = req.query?.error ? 'GitHub sign-in was cancelled or could not be completed.' : 'GitHub sign-in could not be completed.'
      const errorUrl = oauthErrorUrl(req, frontendBase, message)
      clearOAuthCookies(res)
      return res.redirect(errorUrl)
    }

    const storedState = req.cookies?.oauth_state
    if (!state || !storedState || state !== storedState) {
      console.warn('GitHub OAuth state mismatch - possible CSRF attack')
      await secureSessionStore.logSecurityEvent('suspicious_activity', req.ip, req.get('User-Agent'), {
        reason: 'OAuth state mismatch',
        provider: 'github'
      })
      const errorUrl = oauthErrorUrl(req, frontendBase, 'Authentication failed: invalid state')
      clearOAuthCookies(res)
      return res.redirect(errorUrl)
    }

    clearOAuthCookies(res)

    const tokens = await githubOAuthService.exchangeCodeForToken(code)
    const userInfo = await githubOAuthService.getUserInfo(tokens.access_token)

    const sessionToken = `oauth_${crypto.randomBytes(32).toString('hex')}`
    const session = await secureSessionStore.createSession(sessionToken, userInfo, 'github')
    if (session?.user_id) {
      const expiresAtMs = session.expires_at ? new Date(session.expires_at).getTime() : null
      setCachedUser(
        sessionToken,
        {
          id: session.user_id,
          email: session.email,
          full_name: session.full_name,
          avatar_url: session.avatar_url,
          provider: 'github',
          is_admin: session.is_admin === true,
        },
        Number.isFinite(expiresAtMs) ? expiresAtMs : null
      )
    }

    const cookieOptions = {
      httpOnly: true,
      secure: isProd,
      sameSite: isProd ? 'none' : 'lax',
      path: '/',
      maxAge: 15 * 24 * 60 * 60 * 1000
    }

    res.cookie('access_token', sessionToken, cookieOptions)
    // Clear any stale Supabase refresh_token from prior email logins so it cannot resurrect an old account
    res.clearCookie('refresh_token', {
      httpOnly: true,
      secure: isProd,
      sameSite: isProd ? 'none' : 'lax',
      path: '/',
    })
    const redirectUrl = `${frontendBase}/auth/success?provider=github`
    res.redirect(redirectUrl)
  } catch (error) {
    console.error('GitHub OAuth callback error:', error)
    clearOAuthCookies(res)
    await secureSessionStore.logSecurityEvent('oauth_callback_failed', req.ip, req.get('User-Agent'), {
      provider: 'github',
      error: error.message
    })
    const errorUrl = oauthErrorUrl(req, frontendBase, 'GitHub authentication failed')
    res.redirect(errorUrl)
  }
}

// Password forgot
export async function passwordForgot(req, res) {
  try {
    const email = emailSchema.parse(req.body?.email)
    const callback = resolveAuthRedirect(req, '/auth/reset')
    if (callback.error) return res.status(400).json({ error: callback.error })

    const { error } = await supabaseUserClient.auth.resetPasswordForEmail(email, {
      redirectTo: callback.url
    })

    if (error) {
      console.warn('Password forgot notice:', error.message)
    }

    // Generic response prevents email enumeration
    res.json({ success: true, message: 'If an account exists with this email, a password reset link has been sent.' })
  } catch (error) {
    if (error?.name === 'ZodError') {
      return res.status(400).json({ error: error.errors?.[0]?.message || 'Valid email is required' })
    }
    console.error('Password forgot error:', error)
    res.status(500).json({ error: 'Internal server error' })
  }
}

// Password reset
export async function passwordReset(req, res) {
  try {
    const password = passwordSchema.parse(req.body?.password)

    // The access_token should come from the explicit Authorization header or session cookie
    // Never accept tokens from request body — they may appear in proxy/server access logs
    const authHeader = req.headers.authorization
    const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null
    const tokenToUse = bearerToken || req.cookies?.access_token

    if (!tokenToUse) {
      return res.status(401).json({ error: 'Authentication token required for password reset' })
    }

    // Verify the user via the token before updating password
    const { data: { user }, error: verifyError } = await supabaseAdminClient.auth.getUser(tokenToUse)

    if (verifyError || !user) {
      return res.status(401).json({ error: 'Invalid or expired reset token' })
    }

    // Update password using admin client with the verified user ID
    const { error } = await supabaseAdminClient.auth.admin.updateUserById(user.id, {
      password: password
    })

    if (error) {
      return res.status(400).json({ error: error.message })
    }

    res.json({ success: true, message: 'Password updated successfully' })
  } catch (error) {
    if (error?.name === 'ZodError') {
      return res.status(400).json({ error: error.errors?.[0]?.message || 'Invalid password' })
    }
    console.error('Password reset error:', error)
    res.status(500).json({ error: 'Internal server error' })
  }
}

// Resend verification email
export async function resendVerification(req, res) {
  try {
    const email = emailSchema.parse(req.body?.email)
    const normalizedEmail = email.toLowerCase().trim()

    if (!secureSessionStore.checkRateLimit(`resend:${normalizedEmail}`)) {
      return res.status(429).json({
        error: 'Too many verification email requests. Please wait 15 minutes before trying again.'
      })
    }
    secureSessionStore.recordFailedAttempt(`resend:${normalizedEmail}`)
    const callback = resolveAuthRedirect(req, '/auth/confirm')
    if (callback.error) return res.status(400).json({ error: callback.error })

    const { error } = await supabaseUserClient.auth.resend({
      type: 'signup',
      email,
      options: {
        emailRedirectTo: callback.url,
      }
    })

    if (error) {
      return res.status(400).json({ error: error.message })
    }

    res.json({ success: true, message: 'Verification email resent' })
  } catch (error) {
    if (error?.name === 'ZodError') {
      return res.status(400).json({ error: error.errors?.[0]?.message || 'Valid email is required' })
    }
    console.error('Resend verification error:', error)
    res.status(500).json({ error: 'Internal server error' })
  }
}

// Exchange a Supabase confirmation/recovery access token for httpOnly session cookies
export async function exchangeSession(req, res) {
  try {
    const accessToken = req.headers.authorization?.replace('Bearer ', '')
    const refreshToken = req.body?.refresh_token

    if (!accessToken) {
      return res.status(401).json({ error: 'Access token required' })
    }

    const { data: { user: supabaseUser }, error } = await supabaseUserClient.auth.getUser(accessToken)
    if (error || !supabaseUser) {
      return res.status(401).json({ error: 'Invalid or expired verification token' })
    }

    let user = normalizeUserProfileFields(supabaseUser)
    try {
      const sub = await getUserSubscription(user.id)
      user = sub ? { ...user, ...sub } : { ...user, is_admin: false }
    } catch {
      user = { ...user, is_admin: false }
    }

    setSessionCookies(res, { access_token: accessToken, refresh_token: refreshToken })
    setCachedUser(accessToken, extractCacheableIdentity(user))
    res.json({ success: true, user })
  } catch (error) {
    console.error('Exchange session error:', error)
    res.status(500).json({ error: 'Internal server error' })
  }
}


