<script lang="ts">
  import Icon from '../components/Icon.svelte';
  import ThemeToggle from '../components/ThemeToggle.svelte';
  import { logout } from '../lib/session.svelte.ts';
  import type { SessionInfo } from '../../types.ts';

  let { session }: { session: SessionInfo } = $props();

  const roleLabel = $derived(session.role === '' ? 'public' : session.role);
</script>

<div class="auth-shell">
  <ThemeToggle class="auth-theme-toggle" />
  <div class="auth-card card no-access-card">
    <div class="no-access-icon"><Icon name="lock" size={28} /></div>
    <div class="auth-heading">
      <h1 class="auth-title">No panel access</h1>
      <p class="auth-subtitle">This role cannot use the panel.</p>
    </div>

    <div class="identity-box">
      <div>
        <span class="label">Username</span>
        <strong>{session.username}</strong>
      </div>
      <div>
        <span class="label">Role</span>
        <strong>{roleLabel}</strong>
      </div>
    </div>

    <button type="button" class="btn btn-primary btn-block" onclick={() => logout()}>
      <Icon name="logout" size={16} />
      Logout
    </button>
  </div>
</div>
