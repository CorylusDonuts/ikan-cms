<script lang="ts">
  import { onMount } from 'svelte';
  import EmptyState from './components/EmptyState.svelte';
  import FishLogo from './components/FishLogo.svelte';
  import Icon from './components/Icon.svelte';
  import Spinner from './components/Spinner.svelte';
  import ThemeToggle from './components/ThemeToggle.svelte';
  import ToastHost from './components/ToastHost.svelte';
  import { basePath, panelUrl } from './lib/base.ts';
  import { hasAnyRolePerm, hasAnyUserPerm, visibleNav } from './lib/capabilities.ts';
  import { sanitizeNext } from './lib/router.ts';
  import { handleLinkClick, navigate, router } from './lib/router.svelte.ts';
  import { boot, logout, sessionStore } from './lib/session.svelte.ts';
  import { initTheme } from './lib/theme.svelte.ts';
  import AccountMenu from './screens/AccountMenu.svelte';
  import Files from './screens/Files.svelte';
  import Login from './screens/Login.svelte';
  import NoAccess from './screens/NoAccess.svelte';
  import RbacRoles from './screens/RbacRoles.svelte';
  import RbacUsers from './screens/RbacUsers.svelte';
  import Rows from './screens/Rows.svelte';
  import TableEditor from './screens/TableEditor.svelte';
  import TablesList from './screens/TablesList.svelte';

  onMount(() => {
    initTheme();
    void boot();
  });

  const base = basePath();
  const route = $derived(router.route);
  const session = $derived(sessionStore.session);
  const status = $derived(sessionStore.status);
  const bootError = $derived(sessionStore.error);
  const nav = $derived(session !== null ? visibleNav(session) : []);

  function currentPathWithSearch(): string {
    const path = router.subPath === '' ? '/' : router.subPath;
    if (typeof window !== 'undefined') {
      return `${path}${window.location.search}`;
    }
    const href = router.href;
    if (href.startsWith(path) && href.length > path.length) {
      return href.split('#')[0] ?? path;
    }
    return path;
  }

  $effect(() => {
    if (status !== 'ready') return;
    const currentRoute = route;
    const currentSession = session;

    if (currentSession === null) {
      if (currentRoute.name !== 'login') {
        const intended = currentRoute.name === 'root' ? '' : currentPathWithSearch();
        const target =
          intended !== '' && intended !== '/'
            ? `/login?next=${encodeURIComponent(intended)}`
            : '/login';
        navigate(target, { replace: true });
      }
      return;
    }

    if (currentSession.panel !== true) return;

    if (currentRoute.name === 'root') {
      navigate('/tables', { replace: true });
      return;
    }
    if (currentRoute.name === 'login') {
      navigate(sanitizeNext(currentRoute.query.next), { replace: true });
    }
  });

  function isTablesActive(name: string): boolean {
    return name === 'tables' || name === 'tableRows' || name === 'tableEdit';
  }

  function isRolesActive(name: string): boolean {
    return name === 'rbacRoles' || name === 'rbacRole';
  }
</script>

{#if status === 'loading'}
  <div class="boot-screen">
    <Spinner size={28} label="Loading" />
    <p class="muted">Loading…</p>
  </div>
{:else if status === 'error'}
  <div class="auth-shell">
    <ThemeToggle class="auth-theme-toggle" />
    <div class="auth-card card no-access-card">
      <div class="no-access-icon"><Icon name="alert" size={28} /></div>
      <div class="auth-heading">
        <h1 class="auth-title">Unable to load panel</h1>
        <p class="auth-subtitle">{bootError ?? 'Server unavailable.'}</p>
      </div>
      <button type="button" class="btn btn-primary btn-block" onclick={() => boot()}>Retry</button>
    </div>
  </div>
{:else if session === null}
  <Login />
{:else if session.panel !== true}
  <NoAccess {session} />
{:else if route.name === 'login' || route.name === 'root'}
  <div class="boot-screen">
    <Spinner size={24} label="Redirecting" />
  </div>
{:else}
  <div class="app-shell">
    <header class="app-header">
      <div class="app-header-inner">
        <a class="brand" href={panelUrl(base, '/tables')} onclick={handleLinkClick}>
          <span class="brand-mark"><FishLogo size={17} /></span>
          <span>@ikan/cms</span>
        </a>
        <div class="app-header-actions">
          <ThemeToggle />
          <AccountMenu {session} />
        </div>
      </div>
    </header>

    <div class="app-body">
      <aside class="sidebar" aria-label="Primary navigation">
        <nav class="nav">
          {#if nav.includes('tables')}
            <a
              class="nav-link"
              class:active={isTablesActive(route.name)}
              aria-current={isTablesActive(route.name) ? 'page' : undefined}
              href={panelUrl(base, '/tables')}
              onclick={handleLinkClick}
            >
              <Icon name="table" size={18} />
              <span>Tables</span>
            </a>
          {/if}

          {#if nav.includes('files')}
            <a
              class="nav-link"
              class:active={route.name === 'files'}
              aria-current={route.name === 'files' ? 'page' : undefined}
              href={panelUrl(base, '/files')}
              onclick={handleLinkClick}
            >
              <Icon name="folder" size={18} />
              <span>Files</span>
            </a>
          {/if}

          {#if nav.includes('rbac')}
            <div class="nav-group">
              <div class="nav-heading">RBAC</div>
              {#if hasAnyRolePerm(session.permissions)}
                <a
                  class="nav-link nav-sublink"
                  class:active={isRolesActive(route.name)}
                  aria-current={isRolesActive(route.name) ? 'page' : undefined}
                  href={panelUrl(base, '/rbac/roles')}
                  onclick={handleLinkClick}
                >
                  <Icon name="shield" size={18} />
                  <span>Roles</span>
                </a>
              {/if}
              {#if hasAnyUserPerm(session.permissions)}
                <a
                  class="nav-link nav-sublink"
                  class:active={route.name === 'rbacUsers'}
                  aria-current={route.name === 'rbacUsers' ? 'page' : undefined}
                  href={panelUrl(base, '/rbac/users')}
                  onclick={handleLinkClick}
                >
                  <Icon name="users" size={18} />
                  <span>Users</span>
                </a>
              {/if}
            </div>
          {/if}
        </nav>
      </aside>

      <main class="app-main">
        {#if nav.length === 0}
          <EmptyState title="Nothing here yet" description="No permissions yet." icon="lock">
            <button type="button" class="btn btn-primary" onclick={() => logout()}>
              <Icon name="logout" size={16} />
              Logout
            </button>
          </EmptyState>
        {:else if route.name === 'tables'}
          {#if route.query.new === '1'}
            <TableEditor params={{}} query={route.query} />
          {:else}
            <TablesList params={route.params} query={route.query} />
          {/if}
        {:else if route.name === 'tableEdit'}
          <TableEditor params={route.params} query={route.query} />
        {:else if route.name === 'tableRows'}
          <Rows params={route.params} query={route.query} />
        {:else if route.name === 'files'}
          <Files params={route.params} query={route.query} />
        {:else if route.name === 'rbacRoles' || route.name === 'rbacRole'}
          <RbacRoles params={route.params} query={route.query} />
        {:else if route.name === 'rbacUsers'}
          <RbacUsers params={route.params} query={route.query} />
        {:else}
          <EmptyState title="Page not found" icon="alert">
            <a class="btn btn-primary" href={panelUrl(base, '/tables')} onclick={handleLinkClick}>
              Go to tables
            </a>
          </EmptyState>
        {/if}
      </main>
    </div>
  </div>
{/if}

<ToastHost />
