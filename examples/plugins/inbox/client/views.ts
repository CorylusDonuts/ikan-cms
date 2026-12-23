// Framework-agnostic vanilla DOM views for the example inbox plugin.
// No framework runtime and no DOM access at module scope: browser globals are
// only used inside `mount` (via the target's ownerDocument). See
// PLUGIN_SYSTEM.md §7 for the view contract.
import type {
  PanelHost,
  PanelRouteProps,
  PanelRouteView,
  PanelRouteViewFactory,
} from 'ikan-cms/panel-client';
import { INBOX_FOLDER, INBOX_TABLE } from '../constants.ts';

type InboxMessage = {
  id: number | string;
  subject: string;
  body: string;
  read: boolean | number;
  created_at: string;
};

type InboxListResponse = {
  columns: string[];
  messages: InboxMessage[];
};

function make(
  doc: Document,
  tag: string,
  className?: string,
  text?: string,
): HTMLElement {
  const node = doc.createElement(tag);
  if (className !== undefined) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isRead(message: InboxMessage): boolean {
  return message.read === true || Number(message.read) === 1;
}

function resolveDocument(target: HTMLElement): Document {
  const doc = target.ownerDocument ?? (typeof document === 'undefined' ? null : document);
  if (doc === null) {
    throw new Error('inbox plugin: no document available to create DOM nodes');
  }
  return doc;
}

function createSessionLabels(host: PanelHost, doc: Document): {
  meta: HTMLElement;
  render: () => void;
} {
  const meta = make(doc, 'div', 'inbox-meta');
  const userEl = make(doc, 'span', 'inbox-user');
  const themeEl = make(doc, 'span', 'inbox-theme');
  meta.append(userEl, themeEl);
  const render = (): void => {
    const session = host.session.get();
    userEl.textContent =
      session.username === '' ? 'signed out' : `${session.username} · ${session.role}`;
    themeEl.textContent = `theme: ${host.theme.get()}`;
  };
  render();
  return { meta, render };
}

function attachPanelLink(
  host: PanelHost,
  doc: Document,
  subPath: string,
  label: string,
): HTMLAnchorElement {
  const link = doc.createElement('a');
  link.className = 'inbox-link';
  link.textContent = label;
  link.setAttribute('href', host.routes.panel.href(subPath));
  link.addEventListener('click', (event) => {
    host.routes.handleLinkClick(event as MouseEvent);
  });
  return link;
}

/**
 * Route `/` view: lists inbox messages, filters on `?q=` query updates without
 * remounting, and shows the composer only when the session can write the
 * inbox table + folder.
 */
export const createInboxListView: PanelRouteViewFactory = (
  host: PanelHost,
  initialProps: PanelRouteProps,
): PanelRouteView => {
  let queryValue = initialProps.query.q ?? '';
  let active = false;
  let messages: InboxMessage[] = [];
  let root: HTMLElement | null = null;
  let listEl: HTMLElement | null = null;
  let statusEl: HTMLElement | null = null;
  let searchInput: HTMLInputElement | null = null;
  let subjectInput: HTMLInputElement | null = null;
  let bodyInput: HTMLTextAreaElement | null = null;
  let submitButton: HTMLButtonElement | null = null;
  let unsubSession: (() => void) | null = null;
  let unsubTheme: (() => void) | null = null;

  function canWrite(): boolean {
    return (
      host.canTable(INBOX_TABLE, 'write') && host.canFolder(INBOX_FOLDER, 'write')
    );
  }

  function renderList(): void {
    if (listEl === null) return;
    listEl.replaceChildren();
    const needle = queryValue.trim().toLowerCase();
    const visible = messages.filter((message) => {
      if (needle === '') return true;
      return `${message.subject}\n${message.body}`.toLowerCase().includes(needle);
    });
    if (visible.length === 0) {
      const empty = make(
        listEl.ownerDocument,
        'li',
        'inbox-status',
        needle === '' ? 'No messages yet.' : 'No messages match your search.',
      );
      listEl.append(empty);
      return;
    }
    for (const message of visible) {
      const item = make(
        listEl.ownerDocument,
        'li',
        isRead(message) ? 'inbox-item' : 'inbox-item inbox-item--unread',
      );
      const anchor = listEl.ownerDocument.createElement('a');
      anchor.className = 'inbox-item-link';
      anchor.setAttribute(
        'href',
        host.routes.plugin.href(`/messages/${encodeURIComponent(String(message.id))}`),
      );
      anchor.addEventListener('click', (event) => {
        host.routes.handleLinkClick(event as MouseEvent);
      });
      const subject = make(
        listEl.ownerDocument,
        'span',
        'inbox-item-subject',
        message.subject,
      );
      const badge = make(
        listEl.ownerDocument,
        'span',
        'inbox-badge',
        isRead(message) ? 'read' : 'unread',
      );
      anchor.append(subject, badge);
      item.append(anchor);
      listEl.append(item);
    }
  }

  async function loadMessages(): Promise<void> {
    if (statusEl === null) return;
    statusEl.textContent = 'Loading messages…';
    statusEl.className = 'inbox-status';
    try {
      const data = await host.pluginApi<InboxListResponse>('GET', '/messages', {
        signal: host.signal,
      });
      if (!active || host.signal.aborted) return;
      messages = data.messages;
      statusEl.textContent = '';
      renderList();
    } catch (err) {
      if (!active || host.signal.aborted) return;
      statusEl.textContent = `Could not load messages: ${errorMessage(err)}`;
      statusEl.className = 'inbox-status inbox-error';
    }
  }

  async function sendMessage(): Promise<void> {
    if (subjectInput === null || bodyInput === null || statusEl === null) return;
    const subject = subjectInput.value.trim();
    if (subject === '') {
      host.toast('Subject is required', 'error');
      return;
    }
    if (submitButton !== null) submitButton.disabled = true;
    try {
      await host.pluginApi<InboxMessage>('POST', '/messages', {
        body: { subject, body: bodyInput.value },
        signal: host.signal,
      });
      if (!active || host.signal.aborted) return;
      subjectInput.value = '';
      bodyInput.value = '';
      host.toast('Message sent', 'success');
      await loadMessages();
    } catch (err) {
      if (!active || host.signal.aborted) return;
      host.toast(errorMessage(err), 'error');
    } finally {
      if (submitButton !== null) submitButton.disabled = false;
    }
  }

  return {
    mount(target: HTMLElement): void {
      const doc = resolveDocument(target);
      active = true;
      root = make(doc, 'div', 'inbox-root');

      const header = make(doc, 'header', 'inbox-header');
      const title = make(doc, 'h1', 'inbox-title', 'Inbox');
      const labels = createSessionLabels(host, doc);
      const tablesLink = attachPanelLink(host, doc, '/tables', 'Open tables');
      header.append(title, labels.meta, tablesLink);

      const searchForm = doc.createElement('form');
      searchForm.className = 'inbox-search';
      searchInput = doc.createElement('input');
      searchInput.className = 'inbox-input';
      searchInput.setAttribute('type', 'search');
      searchInput.setAttribute('aria-label', 'Search messages');
      searchInput.setAttribute('placeholder', 'Search messages');
      searchInput.value = queryValue;
      const searchButton = make(doc, 'button', 'inbox-button', 'Search');
      searchButton.setAttribute('type', 'submit');
      searchForm.append(searchInput, searchButton);
      searchForm.addEventListener('submit', (event) => {
        event.preventDefault();
        const next = (searchInput?.value ?? '').trim();
        // Query-only change on the same `/` route; the shell calls
        // view.update(nextProps) without remounting this view.
        host.routes.plugin.navigate(
          next === '' ? '/' : `/?q=${encodeURIComponent(next)}`,
          { replace: true },
        );
      });

      statusEl = make(doc, 'p', 'inbox-status');
      listEl = make(doc, 'ul', 'inbox-list');
      root.append(header, searchForm, statusEl, listEl);

      if (canWrite()) {
        const composer = doc.createElement('form');
        composer.className = 'inbox-composer';
        subjectInput = doc.createElement('input');
        subjectInput.className = 'inbox-input';
        subjectInput.setAttribute('type', 'text');
        subjectInput.setAttribute('aria-label', 'Message subject');
        subjectInput.setAttribute('placeholder', 'Subject');
        bodyInput = doc.createElement('textarea');
        bodyInput.className = 'inbox-textarea';
        bodyInput.setAttribute('aria-label', 'Message body');
        bodyInput.setAttribute('placeholder', 'Message body');
        submitButton = doc.createElement('button');
        submitButton.className = 'inbox-button inbox-button--primary';
        submitButton.setAttribute('type', 'submit');
        submitButton.textContent = 'Send message';
        composer.append(subjectInput, bodyInput, submitButton);
        composer.addEventListener('submit', (event) => {
          event.preventDefault();
          void sendMessage();
        });
        root.append(composer);
      }

      target.append(root);
      unsubSession = host.session.subscribe(() => labels.render());
      unsubTheme = host.theme.subscribe(() => labels.render());
      void loadMessages();
    },

    update(nextProps: PanelRouteProps): void {
      // Same route `/`, only the query string changes: update in place.
      const nextQuery = nextProps.query.q ?? '';
      if (nextQuery === queryValue) return;
      queryValue = nextQuery;
      if (searchInput !== null && searchInput.value !== nextQuery) {
        searchInput.value = nextQuery;
      }
      if (active) renderList();
    },

    unmount(): void {
      active = false;
      if (unsubSession !== null) {
        unsubSession();
        unsubSession = null;
      }
      if (unsubTheme !== null) {
        unsubTheme();
        unsubTheme = null;
      }
      root?.remove();
      root = null;
      listEl = null;
      statusEl = null;
      searchInput = null;
      subjectInput = null;
      bodyInput = null;
      submitButton = null;
    },
  };
};

/**
 * Route `/messages/:id` view: parameter changes (`/messages/1` →
 * `/messages/2`) call `update`, which reloads content into the same DOM
 * without remounting. Exercises `pluginApi` typed + `raw: true`.
 */
export const createMessageView: PanelRouteViewFactory = (
  host: PanelHost,
  initialProps: PanelRouteProps,
): PanelRouteView => {
  let currentId = initialProps.params.id ?? '';
  let active = false;
  let loadSeq = 0;
  let root: HTMLElement | null = null;
  let statusEl: HTMLElement | null = null;
  let contentEl: HTMLElement | null = null;
  let prevButton: HTMLButtonElement | null = null;
  let nextButton: HTMLButtonElement | null = null;
  let unsubSession: (() => void) | null = null;
  let unsubTheme: (() => void) | null = null;

  function updateNav(): void {
    const numeric = Number(currentId);
    const valid = Number.isSafeInteger(numeric) && numeric > 0;
    if (prevButton !== null) prevButton.disabled = !valid || numeric <= 1;
    if (nextButton !== null) {
      nextButton.disabled = !valid || numeric >= Number.MAX_SAFE_INTEGER;
    }
  }

  function navigateTo(id: number): void {
    host.routes.plugin.navigate(`/messages/${id}`);
  }

  function renderMessage(message: InboxMessage): void {
    if (contentEl === null || statusEl === null) return;
    const doc = contentEl.ownerDocument;
    contentEl.replaceChildren();
    statusEl.textContent = '';
    statusEl.className = 'inbox-status';

    const subject = make(doc, 'h2', 'inbox-title', message.subject);
    const meta = make(
      doc,
      'p',
      'inbox-meta',
      `#${message.id} · ${message.created_at} · ${isRead(message) ? 'read' : 'unread'}`,
    );
    const body = make(doc, 'pre', 'inbox-message-body', message.body);
    contentEl.append(subject, meta, body);

    const actions = make(doc, 'div', 'inbox-composer');
    let hasActions = false;
    if (host.canTable(INBOX_TABLE, 'write') && !isRead(message)) {
      hasActions = true;
      const markRead = make(doc, 'button', 'inbox-button', 'Mark as read');
      markRead.setAttribute('type', 'button');
      markRead.addEventListener('click', () => {
        void (async () => {
          try {
            const updated = await host.pluginApi<InboxMessage>(
              'PATCH',
              `/messages/${encodeURIComponent(String(message.id))}/read`,
              { signal: host.signal },
            );
            if (!active || host.signal.aborted) return;
            renderMessage(updated);
            host.toast('Marked as read', 'success');
          } catch (err) {
            if (!active || host.signal.aborted) return;
            host.toast(errorMessage(err), 'error');
          }
        })();
      });
      actions.append(markRead);
    }

    if (
      host.canTable(INBOX_TABLE, 'read') &&
      host.canFolder(INBOX_FOLDER, 'read')
    ) {
      hasActions = true;
      const attachment = make(doc, 'pre', 'inbox-attachment', '');
      const viewAttachment = make(doc, 'button', 'inbox-button', 'View attachment');
      viewAttachment.setAttribute('type', 'button');
      viewAttachment.addEventListener('click', () => {
        void (async () => {
          try {
            // `raw: true` returns the Response so the caller owns body/headers.
            const response = await host.pluginApi<Response>(
              'GET',
              `/messages/${encodeURIComponent(String(message.id))}/attachment`,
              { raw: true, signal: host.signal },
            );
            const text = await response.text();
            if (!active || host.signal.aborted) return;
            attachment.textContent = text;
          } catch (err) {
            if (!active || host.signal.aborted) return;
            host.toast(errorMessage(err), 'error');
          }
        })();
      });
      actions.append(viewAttachment, attachment);
    }
    if (hasActions) contentEl.append(actions);
  }

  async function loadMessage(id: string): Promise<void> {
    if (statusEl === null || contentEl === null) return;
    const seq = ++loadSeq;
    contentEl.replaceChildren();
    if (id === '') {
      statusEl.textContent = 'Missing message id.';
      statusEl.className = 'inbox-status inbox-error';
      return;
    }
    statusEl.textContent = 'Loading message…';
    statusEl.className = 'inbox-status';
    try {
      const message = await host.pluginApi<InboxMessage>(
        'GET',
        `/messages/${encodeURIComponent(id)}`,
        { signal: host.signal },
      );
      if (!active || host.signal.aborted || seq !== loadSeq) return;
      renderMessage(message);
    } catch (err) {
      if (!active || host.signal.aborted || seq !== loadSeq) return;
      statusEl.textContent = `Could not load message: ${errorMessage(err)}`;
      statusEl.className = 'inbox-status inbox-error';
    }
  }

  return {
    mount(target: HTMLElement): void {
      const doc = resolveDocument(target);
      active = true;
      root = make(doc, 'div', 'inbox-root inbox-detail');

      const header = make(doc, 'header', 'inbox-header');
      const back = doc.createElement('a');
      back.className = 'inbox-link';
      back.textContent = '← Inbox';
      back.setAttribute('href', host.routes.plugin.href('/'));
      back.addEventListener('click', (event) => {
        host.routes.handleLinkClick(event as MouseEvent);
      });
      const labels = createSessionLabels(host, doc);
      header.append(back, labels.meta);

      const nav = make(doc, 'div', 'inbox-composer');
      prevButton = doc.createElement('button');
      prevButton.className = 'inbox-button';
      prevButton.setAttribute('type', 'button');
      prevButton.textContent = 'Previous';
      prevButton.addEventListener('click', () => {
        const numeric = Number(currentId);
        if (Number.isSafeInteger(numeric) && numeric > 1) navigateTo(numeric - 1);
      });
      nextButton = doc.createElement('button');
      nextButton.className = 'inbox-button';
      nextButton.setAttribute('type', 'button');
      nextButton.textContent = 'Next';
      nextButton.addEventListener('click', () => {
        const numeric = Number(currentId);
        if (Number.isSafeInteger(numeric) && numeric > 0) navigateTo(numeric + 1);
      });
      nav.append(prevButton, nextButton);

      statusEl = make(doc, 'p', 'inbox-status');
      contentEl = make(doc, 'section', 'inbox-message-content');
      root.append(header, nav, statusEl, contentEl);

      target.append(root);
      unsubSession = host.session.subscribe(() => labels.render());
      unsubTheme = host.theme.subscribe(() => labels.render());
      updateNav();
      void loadMessage(currentId);
    },

    update(nextProps: PanelRouteProps): void {
      // Same route `/messages/:id`, new param: reload data into the same view.
      const nextId = nextProps.params.id ?? '';
      if (nextId === currentId) return;
      currentId = nextId;
      updateNav();
      if (active) void loadMessage(currentId);
    },

    unmount(): void {
      active = false;
      loadSeq += 1;
      if (unsubSession !== null) {
        unsubSession();
        unsubSession = null;
      }
      if (unsubTheme !== null) {
        unsubTheme();
        unsubTheme = null;
      }
      root?.remove();
      root = null;
      statusEl = null;
      contentEl = null;
      prevButton = null;
      nextButton = null;
    },
  };
};
