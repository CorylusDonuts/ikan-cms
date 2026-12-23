<script lang="ts">
  import FishLogo from '../components/FishLogo.svelte';
  import Icon from '../components/Icon.svelte';
  import Spinner from '../components/Spinner.svelte';
  import ThemeToggle from '../components/ThemeToggle.svelte';
  import { ApiError } from '../lib/api.ts';
  import { errorMessage } from '../lib/format.ts';
  import { sanitizeNextOrNull } from '../lib/router.ts';
  import { navigate, router } from '../lib/router.svelte.ts';
  import { login } from '../lib/session.svelte.ts';

  let identifier = $state('');
  let password = $state('');
  let error = $state('');
  let pending = $state(false);

  async function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    if (pending) return;
    error = '';
    if (identifier.trim() === '' || password === '') {
      error = 'Enter your username or email and password.';
      return;
    }
    pending = true;
    try {
      const info = await login(identifier.trim(), password);
      if (info.panel === true) {
        // Explicit valid `next` (including plugin deep links) takes precedence;
        // otherwise land on the session-aware landing path via App root handling.
        const next = sanitizeNextOrNull(router.route.query.next);
        navigate(next ?? '/', { replace: true });
      }
      // If panel access is false, App renders the NoAccess screen for the new session.
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        error = 'Invalid username or password.';
      } else if (err instanceof ApiError && err.status === 400) {
        error = err.message !== '' ? err.message : 'Enter a valid username or password.';
      } else {
        error = errorMessage(err);
      }
    } finally {
      pending = false;
    }
  }
</script>

<div class="auth-shell">
  <ThemeToggle class="auth-theme-toggle" />
  <div class="auth-card card">
    <div class="auth-brand">
      <span class="brand-mark"><FishLogo size={18} /></span>
      <span>@ikan/cms</span>
    </div>
    <div class="auth-heading">
      <h1 class="auth-title">Sign in</h1>
      <p class="auth-subtitle">Admin panel</p>
    </div>

    {#if error !== ''}
      <div class="form-error" role="alert">
        <Icon name="alert" size={16} />
        <span>{error}</span>
      </div>
    {/if}

    <form class="form" onsubmit={handleSubmit} novalidate>
      <label class="field">
        <span class="label">Username or email</span>
        <input
          class="input"
          name="identifier"
          type="text"
          autocomplete="username"
          bind:value={identifier}
          disabled={pending}
          data-autofocus
        />
      </label>
      <label class="field">
        <span class="label">Password</span>
        <input
          class="input"
          name="password"
          type="password"
          autocomplete="current-password"
          bind:value={password}
          disabled={pending}
        />
      </label>
      <button type="submit" class="btn btn-primary btn-block" disabled={pending}>
        {#if pending}<Spinner size={15} />{/if}
        Sign in
      </button>
    </form>
  </div>
</div>
