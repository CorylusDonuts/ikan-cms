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
  import {
    canRenderRoute,
    landingNeedsPlugins,
    resolveFallbackTablesRedirect,
    resolveLandingPath,
  } from './lib/landing.ts';
  import { loadPlugins, pluginsStore, resetPlugins } from './lib/plugins.svelte.ts';
  import { sanitizeNextOrNull } from './lib/router.ts';
  import { handleLinkClick, navigate, router } from './lib/router.svelte.ts';
  import { boot, logout, sessionStore } from './lib/session.svelte.ts';
  import { initTheme } from './lib/theme.svelte.ts';
  import AccountMenu from './screens/AccountMenu.svelte';
  import Files from './screens/Files.svelte';
  import Login from './screens/Login.svelte';
  import NoAccess from './screens/NoAccess.svelte';
  import PluginScreen from './screens/PluginScreen.svelte';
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
  const homePath = $derived(
    resolveLandingPath(session, pluginsStore.plugins) ?? '/tables',
  );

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

  // Keep the plugin manifest store in sync with the panel session identity.
  let pluginIdentity: string | null = null;
  $effect(() => {
    if (status !== 'ready') return;
    const current = sessionStore.session;
    if (current === null || current.panel !== true || current.username === '') {
      pluginIdentity = null;
      resetPlugins();
      return;
    }
    const identity = `${current.username}\u0000${current.role}\u0000${current.panel ? '1' : '0'}`;
    if (pluginIdentity !== identity) {
      pluginIdentity = identity;
      void loadPlugins();
    }
  });

  $effect(() => {
    if (status !== 'ready') return;
    const currentRoute = route;
    const currentSession = session;
    const pluginStatus = pluginsStore.status;
    const pluginList = pluginsStore.plugins;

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

    if (currentRoute.name === 'tables') {
      if (pluginStatus === 'ready') {
        const fallback = resolveFallbackTablesRedirect(
          currentSession,
          pluginList,
          currentRoute.name,
        );
        if (fallback !== null) navigate(fallback, { replace: true });
      }
      return;
    }

    if (currentRoute.name === 'login') {
      const explicit = sanitizeNextOrNull(currentRoute.query.next);
      if (explicit !== null) {
        navigate(explicit, { replace: true });
        return;
      }
    } else if (currentRoute.name !== 'root') {
      return;
    }

    const needsPlugins = landingNeedsPlugins(currentSession);
    if (needsPlugins && pluginStatus === 'loading') return;
    const landingPlugins =
      needsPlugins && pluginStatus === 'ready' ? pluginList : [];
    const landing = resolveLandingPath(currentSession, landingPlugins) ?? '/tables';
    navigate(landing, { replace: true });
  });

  function isTablesActive(name: string): boolean {
    return name === 'tables' || name === 'tableRows' || name === 'tableEdit';
  }

  function isRolesActive(name: string): boolean {
    return name === 'rbacRoles' || name === 'rbacRole';
  }
</script>

{#snippet pageNotFound()}
  <EmptyState title="Page not found" icon="alert">
    <a class="btn btn-primary" href={panelUrl(base, homePath)} onclick={handleLinkClick}>
      {homePath === '/tables' ? 'Go to tables' : 'Go home'}
    </a>
  </EmptyState>
{/snippet}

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
        <a class="brand" href={panelUrl(base, homePath)} onclick={handleLinkClick}>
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

          {#if pluginsStore.plugins.length > 0}
            <div class="nav-group">
              <div class="nav-heading">Plugins</div>
              {#each pluginsStore.plugins as plugin (plugin.id)}
                <a
                  class="nav-link nav-sublink"
                  class:active={route.name === 'plugin' && route.params.id === plugin.id}
                  aria-current={route.name === 'plugin' && route.params.id === plugin.id
                    ? 'page'
                    : undefined}
                  href={panelUrl(base, plugin.route)}
                  onclick={handleLinkClick}
                >
                  <Icon name={plugin.icon ?? 'plugin'} size={18} />
                  <span>{plugin.label}</span>
                </a>
              {/each}
            </div>
          {/if}
        </nav>
      </aside>

      <main class="app-main">
        {#if route.name === 'plugin'}
          <PluginScreen {route} />
        {:else if nav.length === 0 && pluginsStore.status === 'loading'}
          <div class="plugin-state">
            <Spinner size={22} label="Loading" />
            <p class="muted">Loading…</p>
          </div>
        {:else if nav.length === 0 && pluginsStore.status === 'error'}
          <EmptyState
            title="Unable to load plugins"
            description={pluginsStore.error ?? 'The plugin manifest could not be loaded.'}
            icon="alert"
          >
            <button type="button" class="btn btn-primary" onclick={() => loadPlugins()}>
              <Icon name="refresh" size={16} />
              Retry
            </button>
          </EmptyState>
        {:else if nav.length === 0 &&
        pluginsStore.status === 'ready' &&
        pluginsStore.plugins.length === 0}
          <EmptyState title="Nothing here yet" description="No permissions yet." icon="lock">
            <button type="button" class="btn btn-primary" onclick={() => logout()}>
              <Icon name="logout" size={16} />
              Logout
            </button>
          </EmptyState>
        {:else if route.name === 'tables' && canRenderRoute('tables', session)}
          {#if route.query.new === '1'}
            <TableEditor params={{}} query={route.query} />
          {:else}
            <TablesList params={route.params} query={route.query} />
          {/if}
        {:else if route.name === 'tableEdit' && canRenderRoute('tableEdit', session)}
          <TableEditor params={route.params} query={route.query} />
        {:else if route.name === 'tableRows' && canRenderRoute('tableRows', session)}
          <Rows params={route.params} query={route.query} />
        {:else if route.name === 'files' && canRenderRoute('files', session)}
          <Files params={route.params} query={route.query} />
        {:else if (route.name === 'rbacRoles' || route.name === 'rbacRole') &&
        canRenderRoute(route.name, session)}
          <RbacRoles params={route.params} query={route.query} />
        {:else if route.name === 'rbacUsers' && canRenderRoute('rbacUsers', session)}
          <RbacUsers params={route.params} query={route.query} />
        {:else}
          {@render pageNotFound()}
        {/if}
      </main>
    </div>
  </div>
{/if}

<ToastHost />
