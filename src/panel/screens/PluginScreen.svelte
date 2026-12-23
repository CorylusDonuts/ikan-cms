<script lang="ts">
  import { onDestroy } from 'svelte';
  import EmptyState from '../components/EmptyState.svelte';
  import Icon from '../components/Icon.svelte';
  import Spinner from '../components/Spinner.svelte';
  import { request } from '../lib/api.ts';
  import { basePath } from '../lib/base.ts';
  import { createPanelHost } from '../lib/plugin-host.ts';
  import type { HostRequestFn } from '../lib/plugin-host.ts';
  import {
    createCssLinkManager,
    createPluginController,
    createPluginModuleLoader,
    validatePluginModule,
  } from '../lib/plugin-runtime.ts';
  import type { PluginActivationState } from '../lib/plugin-runtime.ts';
  import { loadPlugins, pluginsStore } from '../lib/plugins.svelte.ts';
  import type { PanelRoute } from '../lib/router.ts';
  import { handleLinkClick, navigate } from '../lib/router.svelte.ts';
  import { sessionStore, subscribeSession } from '../lib/session.svelte.ts';
  import { subscribeTheme, themeStore } from '../lib/theme.svelte.ts';
  import { toast as showToast } from '../lib/toast.svelte.ts';

  let { route }: { route: PanelRoute } = $props();

  const session = $derived(sessionStore.session);
  const pluginId = $derived(route.params.id ?? '');
  const rest = $derived(route.params.rest ?? '');
  const manifest = $derived(
    pluginsStore.plugins.find((plugin) => plugin.id === pluginId) ?? null,
  );
  const storeStatus = $derived(pluginsStore.status);
  const storeError = $derived(pluginsStore.error);

  let container = $state<HTMLDivElement | undefined>(undefined);
  let activationState = $state<PluginActivationState>({ status: 'idle' });
  let destroyed = false;

  const cssManager = createCssLinkManager({
    createLink: () => {
      const link = document.createElement('link');
      return {
        setAttribute(name: string, value: string) {
          link.setAttribute(name, value);
        },
        addEventListener(
          type: 'load' | 'error',
          listener: () => void,
          options?: { once?: boolean },
        ) {
          link.addEventListener(type, listener, options);
        },
        remove() {
          link.remove();
        },
      };
    },
    appendLink: (link) => {
      document.head.appendChild(link as unknown as HTMLLinkElement);
    },
    warn: (message, err) => {
      console.warn(message, err);
    },
  });

  const moduleLoader = createPluginModuleLoader(
    (url: string) => import(/* @vite-ignore */ url),
    (mod: unknown) => validatePluginModule(mod),
  );

  const controller = createPluginController({
    css: cssManager,
    loadPluginModule: (entryUrl, opts) =>
      opts.retry ? moduleLoader.retry(entryUrl) : moduleLoader.load(entryUrl),
    createHost: (id) =>
      createPanelHost({
        pluginId: id,
        request: request as unknown as HostRequestFn,
        sessionStore: {
          get: () => sessionStore.session,
          subscribe: subscribeSession,
        },
        themeStore: {
          get: () => themeStore.theme,
          subscribe: subscribeTheme,
        },
        toast: (message, kind) => {
          showToast(message, kind ?? 'info');
        },
        basePath,
        navigate,
        handleLinkClick,
      }),
    dom: {
      createTarget: (id) => {
        const el = document.createElement('div');
        el.className = 'plugin-root';
        el.dataset.pluginId = id;
        return el;
      },
      appendTarget: (target) => {
        if (container !== undefined) container.appendChild(target);
      },
      removeTarget: (target) => {
        target.remove();
      },
    },
    onStateChange: (next) => {
      if (!destroyed) activationState = next;
    },
  });

  $effect(() => {
    const currentSession = sessionStore.session;
    const status = pluginsStore.status;
    const routeName = route.name;
    const currentManifest = manifest;
    const currentRest = rest;
    const currentQuery = route.query;

    if (
      routeName !== 'plugin' ||
      currentSession === null ||
      currentSession.panel !== true ||
      status !== 'ready' ||
      currentManifest === null
    ) {
      void controller.deactivate();
      return;
    }

    void controller.setRoute({
      manifest: currentManifest,
      rest: currentRest,
      query: currentQuery,
    });
  });

  onDestroy(() => {
    destroyed = true;
    const disposal = controller.dispose();
    // Wait for controller teardown (host dispose → view.unmount → target removal
    // → CSS release) before disposing the CSS link manager / import cache.
    void disposal.then(
      () => {
        moduleLoader.clear();
        cssManager.dispose();
      },
      () => {
        moduleLoader.clear();
        cssManager.dispose();
      },
    );
  });
</script>

{#if session !== null && session.panel === true}
  {#if storeStatus === 'loading'}
    <div class="plugin-state">
      <Spinner size={22} label="Loading plugins" />
      <p class="muted">Loading plugins…</p>
    </div>
  {:else if storeStatus === 'error'}
    <EmptyState
      title="Unable to load plugins"
      description={storeError ?? 'The plugin manifest could not be loaded.'}
      icon="alert"
    >
      <button type="button" class="btn btn-primary" onclick={() => loadPlugins()}>
        <Icon name="refresh" size={16} />
        Retry
      </button>
    </EmptyState>
  {:else if manifest === null}
    <EmptyState
      title="Page not found"
      description="This plugin is not available."
      icon="alert"
    />
  {:else}
    <div class="plugin-screen" data-plugin-id={manifest.id}>
      {#if activationState.status === 'loading' || activationState.status === 'idle'}
        <div class="plugin-state">
          <Spinner size={22} label={`Loading ${manifest.label}`} />
          <p class="muted">Loading {manifest.label}…</p>
        </div>
      {:else if activationState.status === 'not-found'}
        <EmptyState
          title="Page not found"
          description="This plugin page was not found."
          icon="alert"
        />
      {:else if activationState.status === 'error'}
        <EmptyState
          title={`Plugin error: ${manifest.label} (${manifest.id})`}
          description={activationState.message}
          icon="alert"
        >
          <button type="button" class="btn btn-primary" onclick={() => controller.retry()}>
            <Icon name="refresh" size={16} />
            Retry
          </button>
        </EmptyState>
      {/if}
      <div class="plugin-root-host" bind:this={container}></div>
    </div>
  {/if}
{/if}
