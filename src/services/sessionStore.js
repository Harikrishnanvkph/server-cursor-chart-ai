import crypto from 'crypto';
import { supabaseAdminClient } from '../supabase/client.js';

// Reject a promise that does not settle within `ms` (keeps auth checks from hanging on slow DB calls)
function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

// Secure database-backed session store for OAuth users with minimal logging
class SecureSessionStore {
  constructor() {
    this.rateLimitMap = new Map();
    this.maxFailedAttempts = 5;
    this.lockoutDuration = 15 * 60 * 1000; // 15 minutes
    this.maxMapSize = 1000;

    // Periodic cleanup of in-memory maps to prevent memory leaks
    setInterval(() => {
      const now = Date.now();
      for (const [key, val] of this.rateLimitMap.entries()) {
        if (now - val.firstAttempt > this.lockoutDuration) {
          this.rateLimitMap.delete(key);
        }
      }
      if (this._sessionLastWrite) {
        const cutoff = now - 30 * 60 * 1000;
        for (const [sessionId, lastWrite] of this._sessionLastWrite.entries()) {
          if (lastWrite < cutoff) {
            this._sessionLastWrite.delete(sessionId);
          }
        }
      }
    }, 15 * 60 * 1000).unref();
  }

  /**
   * Hash access token for secure storage
   */
  hashToken(accessToken) {
    return crypto.createHash('sha256').update(accessToken).digest('hex');
  }

  /**
   * Check rate limiting for failed attempts
   */
  checkRateLimit(identifier) {
    const now = Date.now();
    const attempts = this.rateLimitMap.get(identifier) || { count: 0, firstAttempt: now };

    if (now - attempts.firstAttempt > this.lockoutDuration) {
      // Reset if lockout period has passed
      attempts.count = 0;
      attempts.firstAttempt = now;
    }

    if (attempts.count >= this.maxFailedAttempts) {
      return false; // Blocked
    }

    return true; // Allowed
  }

  /**
   * Record failed attempt
   */
  recordFailedAttempt(identifier) {
    if (this.rateLimitMap.size >= this.maxMapSize) {
      const oldest = this.rateLimitMap.keys().next().value;
      if (oldest) this.rateLimitMap.delete(oldest);
    }
    const attempts = this.rateLimitMap.get(identifier) || { count: 0, firstAttempt: Date.now() };
    attempts.count++;
    this.rateLimitMap.set(identifier, attempts);
  }

  /**
   * Reset rate limiting for an identifier (e.g., on successful authentication)
   */
  resetRateLimit(identifier) {
    this.rateLimitMap.delete(identifier);
  }

  /**
   * Create or update OAuth session
   */
  async createSession(accessToken, userData, provider) {
    try {
      const normalizedEmail = String(userData?.email || '').trim().toLowerCase();
      if (!normalizedEmail) {
        throw new Error('OAuth provider did not return an email address');
      }

      const tokenHash = this.hashToken(accessToken);
      const expiresAt = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000); // 15 days

      // First, create or get user via Supabase Auth (this triggers profile creation via trigger)
      let user = await this.getUserByEmail(normalizedEmail);

      if (!user) {
        // Create user in Supabase Auth first (this will auto-create profile via trigger)
        const { data: authData, error: authError } = await supabaseAdminClient.auth.admin.createUser({
          email: normalizedEmail,
          email_confirm: true, // Auto-confirm email for OAuth users
          user_metadata: {
            full_name: userData.name || userData.full_name,
            name: userData.name || userData.full_name,
            avatar_url: userData.picture,
            provider_id: userData.sub || userData.id
          },
          app_metadata: {
            provider: provider
          }
        });

        if (authError) {
          console.error('Error creating Supabase auth user:', authError);
          throw new Error('Failed to create user account');
        }

        // Wait a moment for trigger to create profile
        await new Promise(resolve => setTimeout(resolve, 100));

        // Get the newly created profile
        user = await this.getUserByEmail(normalizedEmail);

        if (!user) {
          console.error('Profile not created by trigger for user:', authData.user.id);
          throw new Error('Failed to create user profile');
        }
      } else {
        // Preserve existing full_name, avatar_url, provider, and provider_id if already set
        const nextFullName = user.full_name || userData.name || userData.full_name || null;
        const nextAvatarUrl = user.avatar_url || userData.picture || null;
        const nextProvider = user.provider || provider;
        const nextProviderId = user.provider_id || String(userData.sub || userData.id);

        const needsUpdate =
          user.full_name !== nextFullName ||
          user.avatar_url !== nextAvatarUrl ||
          user.provider !== nextProvider ||
          user.provider_id !== nextProviderId;

        if (needsUpdate) {
          const { data: updatedUser, error: updateError } = await supabaseAdminClient
            .from('profiles')
            .update({
              full_name: nextFullName,
              avatar_url: nextAvatarUrl,
              provider: nextProvider,
              provider_id: nextProviderId,
              updated_at: new Date().toISOString()
            })
            .eq('id', user.id)
            .select()
            .single();

          if (updateError) {
            console.error('Error updating user profile:', updateError);
            // Don't throw error, continue with existing user data
          } else {
            user = updatedUser;
          }
        }
      }

      // Create OAuth session
      const { data: session, error: sessionError } = await supabaseAdminClient
        .from('oauth_sessions')
        .upsert({
          access_token_hash: tokenHash,
          user_id: user.id,
          provider: provider,
          expires_at: expiresAt.toISOString()
        }, {
          onConflict: 'access_token_hash'
        })
        .select()
        .single();

      if (sessionError) {
        console.error('Error creating OAuth session:', sessionError);
        throw new Error('Failed to create OAuth session');
      }

      // Only log critical security events (new user creation)
      if (!user.created_at || new Date(user.created_at).getTime() > Date.now() - 60000) {
        await this.logSecurityEvent('new_oauth_user_created', null, null, {
          user_id: user.id,
          provider: provider,
          email: normalizedEmail
        });
      }

      // Enforce session concurrency limit: keep at most 5 active sessions per user
      // to allow "sign out all devices" behavior and prevent unbounded session growth
      const MAX_SESSIONS_PER_USER = 5;
      try {
        const { data: userSessions } = await supabaseAdminClient
          .from('oauth_sessions')
          .select('id, created_at')
          .eq('user_id', user.id)
          .order('created_at', { ascending: false });

        if (userSessions && userSessions.length > MAX_SESSIONS_PER_USER) {
          const sessionsToDelete = userSessions.slice(MAX_SESSIONS_PER_USER).map(s => s.id);
          await supabaseAdminClient
            .from('oauth_sessions')
            .delete()
            .in('id', sessionsToDelete);
        }
      } catch (concurrencyErr) {
        console.warn('Failed to enforce session concurrency limit:', concurrencyErr.message);
      }

      return {
        id: session.id,
        user_id: user.id,
        email: user.email,
        full_name: user.full_name,
        avatar_url: user.avatar_url,
        provider: provider,
        is_admin: user.is_admin === true,
        expires_at: session.expires_at
      };

    } catch (error) {
      console.error('Error in createSession:', error);
      throw error;
    }
  }

  /**
   * Validate OAuth session.
   *
   * Returns the session user, or `null` when the session definitively does not exist / has expired.
   * THROWS on transient infrastructure failures (DB timeout, network error, 5xx) so callers can
   * tell "session is invalid" (-> 401, client signs out) apart from "could not check right now"
   * (-> 503, client keeps the session). Previously every error was reported as "invalid", which made
   * random Supabase blips look like logouts.
   */
  async validateSession(accessToken) {
    const tokenHash = this.hashToken(accessToken);

    let session;
    try {
      const { data, error } = await withTimeout(
        supabaseAdminClient
          .from('oauth_sessions')
          .select(`
            id,
            user_id,
            expires_at,
            profiles:user_id (
              id,
              email,
              full_name,
              avatar_url,
              provider,
              is_admin
            )
          `)
          .eq('access_token_hash', tokenHash)
          .gt('expires_at', new Date().toISOString())
          .maybeSingle(),
        6000,
        'Session lookup timed out'
      );

      if (error) {
        // PGRST116 = "no rows" (kept for older PostgREST); anything else is an infrastructure error
        if (error.code === 'PGRST116') return null;
        throw Object.assign(new Error(error.message || 'Session lookup failed'), { transient: true });
      }
      session = data;
    } catch (err) {
      console.error('Error in validateSession (transient):', err.message);
      err.transient = true;
      throw err;
    }

    if (!session || !session.profiles) {
      return null;
    }

    try {

      // Throttle last_used_at DB writes: only write if >5 minutes since last update
      // This avoids a DB write on every authenticated request
      const SESSION_WRITE_THROTTLE_MS = 5 * 60 * 1000; // 5 minutes
      const lastWrite = this._sessionLastWrite?.get(session.id) || 0;
      if (Date.now() - lastWrite > SESSION_WRITE_THROTTLE_MS) {
        if (!this._sessionLastWrite) this._sessionLastWrite = new Map();
        if (this._sessionLastWrite.size >= this.maxMapSize) {
          const oldest = this._sessionLastWrite.keys().next().value;
          if (oldest) this._sessionLastWrite.delete(oldest);
        }
        this._sessionLastWrite.set(session.id, Date.now());
        // Fire-and-forget — don't await, don't block the request
        supabaseAdminClient
          .from('oauth_sessions')
          .update({ last_used_at: new Date().toISOString() })
          .eq('id', session.id)
          .then(() => { })
          .catch(err => console.warn('Failed to update session last_used_at:', err.message));
      }

      return {
        id: session.id,
        user_id: session.profiles.id,
        email: session.profiles.email,
        full_name: session.profiles.full_name,
        avatar_url: session.profiles.avatar_url,
        provider: session.profiles.provider,
        is_admin: session.profiles.is_admin === true,
        expires_at: session.expires_at
      };

    } catch (error) {
      // Only the optional bookkeeping above can land here; the session itself is already verified.
      console.error('Error in validateSession:', error);
      return {
        id: session.id,
        user_id: session.profiles.id,
        email: session.profiles.email,
        full_name: session.profiles.full_name,
        avatar_url: session.profiles.avatar_url,
        provider: session.profiles.provider,
        is_admin: session.profiles.is_admin === true,
        expires_at: session.expires_at
      };
    }
  }

  /**
   * Get user by email
   */
  async getUserByEmail(email) {
    try {
      const normalizedEmail = String(email || '').trim().toLowerCase();
      if (!normalizedEmail) return null;

      const { data, error } = await supabaseAdminClient
        .from('profiles')
        .select('*')
        .eq('email', normalizedEmail)
        .maybeSingle();

      if (error) return null;
      return data;
    } catch (error) {
      console.error('Error getting user by email:', error);
      return null;
    }
  }

  /**
   * Delete OAuth session
   */
  async deleteSession(accessToken) {
    try {
      const tokenHash = this.hashToken(accessToken);

      const { error } = await supabaseAdminClient
        .from('oauth_sessions')
        .delete()
        .eq('access_token_hash', tokenHash);

      if (error) {
        console.error('Error deleting session:', error);
        return false;
      }

      return true;
    } catch (error) {
      console.error('Error in deleteSession:', error);
      return false;
    }
  }

  /**
   * Delete all OAuth sessions for a given user (revoke all devices)
   */
  async deleteAllUserSessions(userId) {
    try {
      const { error } = await supabaseAdminClient
        .from('oauth_sessions')
        .delete()
        .eq('user_id', userId);

      if (error) {
        console.error('Error deleting all user sessions:', error);
        return false;
      }

      return true;
    } catch (error) {
      console.error('Error in deleteAllUserSessions:', error);
      return false;
    }
  }

  /**
   * Clean up expired sessions
   */
  async cleanupExpiredSessions() {
    try {
      const { error } = await supabaseAdminClient
        .rpc('cleanup_expired_oauth_sessions');

      if (error) {
        console.error('Error cleaning up expired sessions:', error);
      }
    } catch (error) {
      console.error('Error in cleanupExpiredSessions:', error);
    }
  }

  /**
   * Log only critical security events to minimize storage usage
   */
  async logSecurityEvent(action, ipAddress, userAgent, details) {
    try {
      // Only log critical security events, skip routine operations
      const criticalEvents = [
        'failed_login',
        'suspicious_activity',
        'rate_limit_exceeded',
        'new_oauth_user_created',
        'oauth_callback_failed'
      ];

      if (criticalEvents.includes(action)) {
        await supabaseAdminClient
          .rpc('log_security_event', {
            action: action,
            ip_address: ipAddress,
            user_agent: userAgent,
            details: details
          });
      }
    } catch (error) {
      console.error('Error logging security event:', error);
    }
  }

  /**
   * Get active sessions count
   */
  async getActiveSessionsCount() {
    try {
      const { data, error } = await supabaseAdminClient
        .from('active_sessions')
        .select('id', { count: 'exact' });

      if (error) return 0;
      return data?.length || 0;
    } catch (error) {
      console.error('Error getting active sessions count:', error);
      return 0;
    }
  }
}

export default new SecureSessionStore();
